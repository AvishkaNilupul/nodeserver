"use strict";
process.env.CRED_SECRET = "synthetic_capture_test_key";
const test = require("node:test"),
  assert = require("node:assert/strict");
const mongoose = require("mongoose"),
  { MongoMemoryServer } = require("mongodb-memory-server");
const Devices = require("../models/TwitchCaptureDevice"),
  Jobs = require("../models/TwitchCaptureJob");
const { createCaptureControl } = require("../utils/twitchCaptureControl");
const box = require("../utils/secretBox");
let mongo, db, control, pool, clock, imports, fleetFails;
const PASSWORD = "synthetic_password_value",
  TOKEN = "synthetic_original_farm_token";
const first = "198.51.100.1",
  second = "198.51.100.2";
const input = (ip) => ({ exitIp: ip, version: "0.1.0" });
test.before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await mongoose.connect(mongo.getUri());
  db = mongoose.connection.db;
});
test.after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of await db.listCollections().toArray())
    await db.collection(c.name).deleteMany({});
  clock = new Date();
  imports = [];
  fleetFails = false;
  control = createCaptureControl({
    db,
    Devices,
    Jobs,
    now: () => clock,
    fleet: async () => {
      if (fleetFails)
        throw Object.assign(new Error("fleet_unreadable"), {
          code: "fleet_unreadable",
        });
      return { configs: 75, hits: 0 };
    },
    lab: {
      ready: async () => {},
      importJars: async (b) => {
        imports.push(b);
        return { results: [{ success: true, session: { cookieCount: 12 } }] };
      },
    },
  });
  await control.ready();
  pool = {
    username: "fixture",
    usernameLower: "fixture",
    twitchId: "12345",
    clientSecret: TOKEN,
    password: box.encrypt(PASSWORD),
    status: "available",
    claimedNote: "original note",
    claimedAt: null,
    soldGames: [],
  };
  pool._id = (
    await db.collection("availableaccounts").insertOne(pool)
  ).insertedId;
});
async function queued() {
  await control.enqueue(["fixture"]);
  await control.setPaused(false);
  return control.poll(input(first));
}
function noSecrets(value) {
  const s = JSON.stringify(value);
  for (const secret of [PASSWORD, TOKEN, "enc:v1:"])
    assert.ok(!s.includes(secret));
}
test("pairing key is stored hashed and rejected outside exact bearer authentication", async () => {
  const key = (await control.pair()).pairingKey;
  assert.equal(key.length, 64);
  assert.equal((await Devices.findById("primary").lean()).tokenHash, undefined);
  const raw = await Devices.findById("primary").select("+tokenHash").lean();
  assert.notEqual(raw.tokenHash, key);
  await control.auth("Bearer " + key);
  await assert.rejects(
    control.auth("Bearer " + "a".repeat(64)),
    /agent_unauthorized/,
  );
  noSecrets(await control.status());
});
test("paused queue hands out no credentials", async () => {
  await control.enqueue(["fixture"]);
  assert.equal((await control.poll(input(first))).command, "paused");
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("capture holds account before delivering one credential payload, saves and restores exact fields", async () => {
  const r = await queued();
  assert.equal(r.command, "login");
  assert.equal(r.job.password, PASSWORD);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "claimed",
  );
  const j = await Jobs.findById(r.job.id).select("+holdCipher").lean();
  assert.ok(j.holdCipher.startsWith("enc:v1:"));
  noSecrets(await control.status());
  const saved = await control.complete(r.job.id, {
    nonce: r.job.nonce,
    cookies: [],
    exitIp: first,
  });
  assert.equal(saved.saved, true);
  assert.equal(imports.length, 1);
  const after = await db
    .collection("availableaccounts")
    .findOne({ _id: pool._id });
  assert.equal(after.status, "available");
  assert.equal(after.claimedNote, "original note");
  assert.equal(after.clientSecret, TOKEN);
  assert.deepEqual(after.soldGames, []);
});
test("concurrent polls deliver credentials once", async () => {
  await control.enqueue(["fixture"]);
  await control.setPaused(false);
  const results = await Promise.all([
    control.poll(input(first)),
    control.poll(input(first)),
  ]);
  assert.equal(results.filter((r) => r.command === "login").length, 1);
});
test("same exit cannot start the next capture, changed exit can", async () => {
  const r = await queued();
  await control.complete(r.job.id, {
    nonce: r.job.nonce,
    cookies: [],
    exitIp: first,
  });
  await control.enqueue(["fixture"]);
  assert.equal((await control.poll(input(first))).command, "change_vpn");
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
  assert.equal((await control.poll(input(second))).command, "login");
});
test("empty queue is idle even when the last exit is unchanged", async () => {
  const r = await queued();
  await control.complete(r.job.id, {
    nonce: r.job.nonce,
    cookies: [],
    exitIp: first,
  });
  assert.equal((await control.poll(input(first))).command, "idle");
});
test("nonce and stable exit are required before importing cookies", async () => {
  const r = await queued();
  await assert.rejects(
    control.complete(r.job.id, { nonce: "wrong", cookies: [], exitIp: first }),
    /capture_nonce_mismatch/,
  );
  await assert.rejects(
    control.complete(r.job.id, {
      nonce: r.job.nonce,
      cookies: [],
      exitIp: second,
    }),
    /capture_exit_changed/,
  );
  assert.equal(imports.length, 0);
});
test("challenge pauses remaining jobs and releases only its own hold", async () => {
  const r = await queued();
  await control.failed(r.job.id, {
    nonce: r.job.nonce,
    reason: "login_challenge",
  });
  assert.equal((await control.status()).device.paused, true);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .claimedNote,
    "original note",
  );
});
test("fresh listing changes block capture before any credential handoff", async () => {
  await control.enqueue(["fixture"]);
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { listed: true } });
  await control.setPaused(false);
  const r = await control.poll(input(first));
  assert.equal(r.command, "paused");
  assert.equal(r.job, undefined);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("fleet outage pauses without taking a hold or exposing password", async () => {
  await control.enqueue(["fixture"]);
  await control.setPaused(false);
  fleetFails = true;
  const r = await control.poll(input(first));
  assert.equal(r.command, "paused");
  noSecrets(r);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("restart never hands the same credentials out again, stale job can be closed", async () => {
  const r = await queued();
  assert.equal((await control.poll(input(first))).command, "wait_active");
  await assert.rejects(control.close(r.job.id), /capture_in_progress/);
  clock = new Date(clock.getTime() + 4 * 60000);
  await control.close(r.job.id);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("external hold change is preserved and review remains active", async () => {
  const r = await queued();
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { claimedNote: "another hold" } });
  clock = new Date(clock.getTime() + 4 * 60000);
  await assert.rejects(control.close(r.job.id), /capture_hold_changed/);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .claimedNote,
    "another hold",
  );
  assert.equal((await Jobs.findById(r.job.id).lean()).state, "review");
});
test("running captures prevent replacing their device key", async () => {
  await queued();
  await assert.rejects(control.pair(), /capture_running/);
});
test("active unlink tests block capture queueing", async () => {
  await db
    .collection("twitchreusetests")
    .insertOne({ login: "fixture", active: true });
  const r = await control.enqueue(["fixture"]);
  assert.equal(r.results[0].success, false);
  assert.equal(r.results[0].error, "active_unlink_test");
});
