// JavaScript, Twitch capture service, Node.js 20, engine not applicable.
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
const nordInput = (ip, countryCode = "US") => ({
  ...input(ip),
  nord: { connected: true, countryCode },
});
test("automatic mode never hands out credentials without a connected bridge", async () => {
  await control.setVpn({ mode: "automatic", countries: ["JP", "US"] });
  const r = await queued();
  assert.equal(r.command, "bridge_required");
  assert.equal((await Jobs.findOne().lean()).state, "queued");
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("automatic mode issues one rotation and releases credentials only after changed-IP confirmation", async () => {
  await control.setVpn({ mode: "automatic", countries: ["JP", "US"] });
  await control.enqueue(["fixture"]);
  await control.setPaused(false);
  assert.equal((await control.poll(nordInput(first))).command, "wait_vpn");
  const polls = await Promise.all([
    control.poll(nordInput(first)),
    control.poll(nordInput(first)),
  ]);
  assert.equal(polls.filter((r) => r.command === "rotate_vpn").length, 1);
  const rotation = polls.find((r) => r.command === "rotate_vpn").rotation;
  assert.equal(rotation.countryCode, "JP");
  assert.equal(
    (await control.poll(nordInput(second, "JP"))).command,
    "wait_vpn",
  );
  assert.equal(
    (
      await control.rotationResult({
        id: rotation.id,
        ok: true,
        exitIp: second,
        countryCode: "JP",
      })
    ).verified,
    true,
  );
  const login = await control.poll(nordInput(second, "JP"));
  assert.equal(login.command, "login");
  assert.equal(login.job.vpnRequired, true);
  noSecrets(await control.status());
});
test("Rotate now works while paused and does not start queued accounts", async () => {
  await control.enqueue(["fixture"]);
  await control.poll(nordInput(first));
  await control.rotateNow();
  const r = await control.poll(nordInput(first));
  assert.equal(r.command, "rotate_vpn");
  await control.rotationResult({
    id: r.rotation.id,
    ok: true,
    exitIp: second,
    countryCode: "JP",
  });
  assert.equal((await control.poll(nordInput(second, "JP"))).command, "paused");
  assert.equal((await Jobs.findOne().lean()).state, "queued");
  assert.equal((await control.status()).device.paused, true);
});
test("unchanged exit or wrong country fails rotation and pauses the queue", async () => {
  await control.poll(nordInput(first));
  await control.rotateNow();
  const r = await control.poll(nordInput(first));
  assert.equal(
    (
      await control.rotationResult({
        id: r.rotation.id,
        ok: true,
        exitIp: first,
        countryCode: "JP",
      })
    ).verified,
    false,
  );
  const d = (await control.status()).device;
  assert.equal(d.rotation.state, "failed");
  assert.equal(d.paused, true);
  assert.equal((await control.poll(nordInput(first))).command, "paused");
});
test("uncertain rotations expire without reissuing a country switch", async () => {
  await control.poll(nordInput(first));
  await control.rotateNow();
  const r = await control.poll(nordInput(first));
  assert.equal(r.command, "rotate_vpn");
  clock = new Date(clock.getTime() + 121000);
  const timed = await control.poll(nordInput(second, "JP"));
  assert.equal(timed.error, "vpn_rotation_timeout");
  assert.equal((await control.poll(nordInput(second, "JP"))).command, "paused");
});
test("rotation and configuration cannot run during an account login", async () => {
  await control.poll(nordInput(first));
  await queued();
  await assert.rejects(control.rotateNow(), /capture_running/);
  await assert.rejects(
    control.setVpn({ mode: "automatic", countries: ["JP", "US"] }),
    /pause_before_vpn_change/,
  );
});
test("VPN configuration accepts bounded distinct countries only while paused", async () => {
  for (const countries of [["JP"], ["JP", "JP"], ["JP", "XX"], "JP,US"])
    await assert.rejects(
      control.setVpn({ mode: "automatic", countries }),
      /invalid_vpn_countries/,
    );
  await control.setVpn({ mode: "automatic", countries: ["SG", "JP", "US"] });
  assert.deepEqual((await control.status()).device.vpnCountries, [
    "SG",
    "JP",
    "US",
  ]);
});
test("default capture handoff uses server assignments without bot-host modules or Pi", async () => {
  const local = createCaptureControl({
    db,
    Devices,
    Jobs,
    now: () => clock,
    lab: { ready: async () => {}, importJars: async () => ({ results: [] }) },
  });
  await local.ready();
  await local.enqueue(["fixture"]);
  await local.setPaused(false);
  const r = await local.poll(input(first));
  assert.equal(r.command, "login");
  const j = await Jobs.findById(r.job.id).lean();
  assert.equal(j.custody.fleet.source, "server_assignment_ledger");
  assert.equal(j.custody.fleet.remoteHostReads, false);
  assert.equal(j.custody.fleet.assignments, 0);
});
test("recorded container-only placement blocks capture even with no config filename", async () => {
  await db.collection("botaccounts").insertOne({
    login: "fixture",
    container: "noclaim-bot-1",
    enabled: false,
  });
  const r = await control.enqueue(["fixture"]);
  assert.equal(r.results[0].success, false);
  assert.match(r.results[0].error, /custody_blocked_no_assignment/);
});
test("busy heartbeats update presence without issuing a queued account", async () => {
  await control.enqueue(["fixture"]);
  await control.setPaused(false);
  const r = await control.poll({ ...input(first), heartbeat: true });
  assert.equal(r.command, "heartbeat");
  assert.equal((await Jobs.findOne().lean()).state, "queued");
  assert.equal(
    (await Devices.findById("primary").lean()).currentJobId,
    undefined,
  );
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("busy heartbeats cannot consume a pending rotation command", async () => {
  await control.poll(nordInput(first));
  await control.rotateNow();
  assert.equal(
    (await control.poll({ ...nordInput(first), heartbeat: true })).command,
    "heartbeat",
  );
  assert.equal(
    (await Devices.findById("primary").lean()).rotationState,
    "pending",
  );
  assert.equal((await control.poll(nordInput(first))).command, "rotate_vpn");
});
test("completion persists the exit checkpoint before retiring its job despite a racing heartbeat", async () => {
  await db.collection("availableaccounts").insertOne({
    ...pool,
    _id: new mongoose.Types.ObjectId(),
    username: "next_fixture",
    usernameLower: "next_fixture",
    twitchId: "98765",
    clientSecret: "synthetic_next_farm_token",
  });
  await control.enqueue(["fixture", "next_fixture"]);
  await control.setPaused(false);
  const firstJob = await control.poll(input(first));
  const original = Jobs.updateOne;
  let raced = false;
  Jobs.updateOne = function (...args) {
    const q = original.apply(this, args);
    if (
      args[1]?.$set?.active !== false ||
      String(args[0]._id) !== firstJob.job.id
    )
      return q;
    return (async () => {
      const d = await Devices.findById("primary")
        .select("+lastExitHash")
        .lean();
      assert.equal(
        d.lastExitHash,
        require("../utils/twitchSessionVault").fingerprint(first),
      );
      const result = await q;
      raced = true;
      assert.equal(
        (await control.poll({ ...input(first), heartbeat: true })).command,
        "heartbeat",
      );
      return result;
    })();
  };
  try {
    await control.complete(firstJob.job.id, {
      nonce: firstJob.job.nonce,
      cookies: [],
      exitIp: first,
    });
  } finally {
    Jobs.updateOne = original;
  }
  assert.equal(raced, true);
  assert.equal(
    (await Jobs.findOne({ login: "next_fixture" }).lean()).state,
    "queued",
  );
  assert.equal((await control.poll(input(first))).command, "change_vpn");
});
test("a failed login consumes its exit and requires a different exit on retry", async () => {
  const r = await queued();
  await control.failed(r.job.id, {
    nonce: r.job.nonce,
    reason: "browser_unsupported",
  });
  assert.equal(
    (await Jobs.findById(r.job.id).lean()).reason,
    "browser_unsupported",
  );
  await control.enqueue(["fixture"]);
  await control.setPaused(false);
  assert.equal((await control.poll(input(first))).command, "change_vpn");
  assert.equal((await control.poll(input(second))).command, "login");
});
for (const reason of ["username_rejected", "login_tab_unavailable"])
  test(
    "capture history retains the symbolic " + reason + " failure",
    async () => {
      const r = await queued();
      await control.failed(r.job.id, { nonce: r.job.nonce, reason });
      const j = await Jobs.findById(r.job.id).lean();
      assert.equal(j.reason, reason);
      assert.equal(j.active, false);
      assert.equal(j.state, "cancelled"); // Old clients provide no cleanup proof.
      assert.ok(j.holdReleasedAt);
      assert.equal((await control.status()).device.paused, true);
    },
  );
for (const reason of [
  "username_rejected",
  "login_failed",
  "login_timeout",
  "login_tab_unavailable",
  "login_challenge",
  "browser_unsupported",
])
  test(
    "verified cleanup skips " + reason + " and hands out only the next account",
    async () => {
      const r = await queued();
      await db.collection("availableaccounts").insertOne({
        ...pool,
        _id: new mongoose.Types.ObjectId(),
        username: "next_fixture",
        usernameLower: "next_fixture",
        twitchId: "67890",
        clientSecret: "synthetic_next_token",
      });
      await control.enqueue(["next_fixture"]);
      const result = await control.failed(r.job.id, {
        nonce: r.job.nonce,
        reason,
        cleanupVerified: true,
      });
      assert.equal(result.skipped, true);
      assert.equal(result.continuing, true);
      const j = await Jobs.findById(r.job.id).lean();
      assert.equal(j.state, "skipped");
      assert.equal(j.reason, reason);
      assert.equal(j.active, false);
      assert.ok(j.holdReleasedAt);
      assert.equal(
        (await db.collection("availableaccounts").findOne({ _id: pool._id }))
          .status,
        "available",
      );
      assert.equal((await control.poll(input(first))).command, "change_vpn");
      const next = await control.poll(input(second));
      assert.equal(next.command, "login");
      assert.equal(next.job.login, "next_fixture");
      assert.equal((await control.poll(input(second))).command, "wait_active");
      assert.equal(imports.length, 0);
      noSecrets(result);
    },
  );
test("skip never resumes a queue paused by the operator", async () => {
  const r = await queued();
  await control.setPaused(true);
  const result = await control.failed(r.job.id, {
    nonce: r.job.nonce,
    reason: "username_rejected",
    cleanupVerified: true,
  });
  assert.equal(result.skipped, true);
  assert.equal(result.continuing, false);
  assert.equal(result.device.paused, true);
  assert.equal((await control.poll(input(second))).command, "paused");
});
test("global or unknown failures still pause after verified cleanup", async () => {
  const r = await queued();
  const result = await control.failed(r.job.id, {
    nonce: r.job.nonce,
    reason: "unclassified_capture_failure",
    cleanupVerified: true,
  });
  assert.equal(result.skipped, false);
  assert.equal(result.device.paused, true);
});
test("a changed hold prevents skipping and stops the queue for review", async () => {
  const r = await queued();
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { claimedNote: "external hold" } });
  await assert.rejects(
    control.failed(r.job.id, {
      nonce: r.job.nonce,
      reason: "username_rejected",
      cleanupVerified: true,
    }),
    /capture_hold_changed/,
  );
  const j = await Jobs.findById(r.job.id).lean();
  assert.equal(j.state, "review");
  assert.equal(j.active, true);
  assert.equal((await control.status()).device.paused, true);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .claimedNote,
    "external hold",
  );
});
test("skipping saves its exit before retiring the job despite a racing poll", async () => {
  const r = await queued(),
    original = Jobs.updateOne;
  let raced = false;
  Jobs.updateOne = async function (filter, update, ...rest) {
    if (update?.$set?.state === "skipped" && update.$set.active === false) {
      raced = true;
      const d = await Devices.findById("primary")
        .select("+lastExitHash")
        .lean();
      assert.equal(
        d.lastExitHash,
        require("../utils/twitchSessionVault").fingerprint(first),
      );
      assert.equal((await control.poll(input(first))).command, "wait_active");
    }
    return original.call(this, filter, update, ...rest);
  };
  try {
    await control.failed(r.job.id, {
      nonce: r.job.nonce,
      reason: "username_rejected",
      cleanupVerified: true,
    });
  } finally {
    Jobs.updateOne = original;
  }
  assert.equal(raced, true);
});
test("agent interruption pauses without releasing or replaying a handed-out credential", async () => {
  const r = await queued();
  await control.agentStop("capture_interrupted");
  assert.equal((await control.status()).device.paused, true);
  const j = await control.checkpoint(r.job.id);
  assert.equal(j.job.active, true);
  assert.equal(j.job.holdReleased, false);
  noSecrets(j);
  assert.ok(!JSON.stringify(j).includes(r.job.nonce));
  assert.equal((await control.poll(input(second))).command, "paused");
  await assert.rejects(
    control.agentStop("arbitrary_untrusted_text"),
    /invalid_stop_reason/,
  );
});

test("local disconnect capture retains its device slot after saving and restoring the pool hold", async () => {
  await control.enqueue(["fixture"], {
    localDisconnect: true,
    batchId: "local-batch",
  });
  await control.setPaused(false);
  const r = await control.poll({ ...input(first), version: "0.3.0" });
  assert.equal(r.job.localDisconnect, true);
  const saved = await control.complete(r.job.id, {
    nonce: r.job.nonce,
    cookies: [],
    exitIp: first,
  });
  assert.equal(saved.localDisconnect, true);
  const j = await Jobs.findById(r.job.id).lean();
  assert.equal(j.state, "captured");
  assert.equal(j.active, true);
  assert.ok(j.holdReleasedAt);
  assert.equal(
    String((await Devices.findById("primary").lean()).currentJobId),
    r.job.id,
  );
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
  assert.equal(
    (await control.poll({ ...input(first), version: "0.3.0" })).command,
    "wait_active",
  );
  await db
    .collection("twitchdisconnectbatches")
    .insertOne({ _id: "local-batch", active: true, paused: false });
  await control.agentStop("disconnect_requires_review");
  assert.equal(
    (
      await db
        .collection("twitchdisconnectbatches")
        .findOne({ _id: "local-batch" })
    ).paused,
    true,
  );
});
test("a capture slot cannot close while its publisher test still owns a hold", async () => {
  await control.enqueue(["fixture"], {
    localDisconnect: true,
    batchId: "local-batch",
  });
  await control.setPaused(false);
  const r = await control.poll({ ...input(first), version: "0.3.0" });
  await control.complete(r.job.id, {
    nonce: r.job.nonce,
    cookies: [],
    exitIp: first,
  });
  await db.collection("twitchreusetests").insertOne({
    captureJobId: new mongoose.Types.ObjectId(r.job.id),
    active: true,
  });
  await assert.rejects(control.close(r.job.id), /local_unlink_requires_review/);
});

test("separate pairing keys bind each browser to its own queue, slot and job callbacks", async () => {
  const secondary = createCaptureControl({
    db,
    Devices,
    Jobs,
    deviceId: "secondary",
    now: () => clock,
    fleet: async () => ({ configs: 75, hits: 0 }),
    lab: {
      ready: async () => {},
      importJars: async () => ({
        results: [{ success: true, session: { cookieCount: 12 } }],
      }),
    },
  });
  await secondary.ready();
  const key1 = (await control.pair()).pairingKey;
  const key2 = (await secondary.pair()).pairingKey;
  assert.equal((await control.auth("Bearer " + key1))._id, "primary");
  assert.equal((await control.auth("Bearer " + key2))._id, "secondary");
  const p2 = {
    ...pool,
    _id: new mongoose.Types.ObjectId(),
    username: "other",
    usernameLower: "other",
    twitchId: "56789",
    clientSecret: "synthetic_second_farm_token",
  };
  await db.collection("availableaccounts").insertOne(p2);
  await control.enqueue(["fixture"]);
  await secondary.enqueue(["other"]);
  await control.setPaused(false);
  await secondary.setPaused(false);
  const [a, b] = await Promise.all([
    control.poll(input(first)),
    secondary.poll(input(second)),
  ]);
  assert.equal(a.job.login, "fixture");
  assert.equal(b.job.login, "other");
  assert.equal((await control.status()).jobs.length, 1);
  assert.equal((await secondary.status()).jobs.length, 1);
  await assert.rejects(
    secondary.checkpoint(a.job.id),
    /capture_device_mismatch/,
  );
  await assert.rejects(
    secondary.complete(a.job.id, {
      nonce: a.job.nonce,
      cookies: [],
      exitIp: first,
    }),
    /capture_device_mismatch/,
  );
  await assert.rejects(
    control.close(b.job.id, "operator_closed", true),
    /capture_device_mismatch/,
  );
  await secondary.complete(b.job.id, {
    nonce: b.job.nonce,
    cookies: [],
    exitIp: second,
  });
  assert.equal(String((await control.status()).device.currentJobId), a.job.id);
  assert.equal((await control.status()).device.paused, false);
  await secondary.agentStop("capture_interrupted");
  assert.equal((await control.status()).device.paused, false);
  assert.equal((await Jobs.findById(a.job.id)).active, true);
});

test("legacy jobs stay with primary and duplicate accounts cannot enter another lane", async () => {
  const secondary = createCaptureControl({
    db,
    Devices,
    Jobs,
    deviceId: "secondary",
    lab: { ready: async () => {} },
  });
  await secondary.ready();
  const j = (await control.enqueue(["fixture"])).results[0];
  await Jobs.collection.updateOne({ _id: j.id }, { $unset: { deviceId: "" } });
  assert.equal(
    (await secondary.enqueue(["fixture"])).results[0].error,
    "already_queued",
  );
  await secondary.setPaused(false);
  assert.equal((await secondary.poll(input(second))).command, "idle");
  await control.setPaused(false);
  assert.equal((await control.poll(input(first))).job.login, "fixture");
});

test("cookie-only capture accepts owner-selected drop history without writing any pool field", async () => {
  await db
    .collection("availableaccounts")
    .updateOne(
      { _id: pool._id },
      {
        $set: {
          soldGames: ["rust"],
          usageHistory: [{ event: "sold", game: "rust" }],
        },
      },
    );
  await db
    .collection("unclaimedaccounts")
    .insertOne({
      loginLower: "fixture",
      status: "sold",
      game: "rust",
      soldAt: new Date(clock - 10 * 86400000),
    });
  assert.equal((await control.enqueue(["fixture"])).results[0].success, false);
  const before = await db
    .collection("availableaccounts")
    .findOne({ _id: pool._id });
  const originalCollection = db.collection.bind(db);
  const guardedDb = {
    collection(name) {
      const collection = originalCollection(name);
      if (name !== "availableaccounts") return collection;
      return new Proxy(collection, {
        get(target, key) {
          if (
            [
              "updateOne",
              "updateMany",
              "replaceOne",
              "findOneAndUpdate",
              "deleteOne",
              "deleteMany",
            ].includes(key)
          )
            return () => {
              throw Error("pool_write_forbidden");
            };
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
  control = createCaptureControl({
    db: guardedDb,
    Devices,
    Jobs,
    now: () => clock,
    lab: {
      ready: async () => {},
      importJars: async (body) => {
        imports.push(body);
        return { results: [{ success: true, session: { cookieCount: 12 } }] };
      },
    },
  });
  assert.equal(
    (await control.enqueue(["fixture"], { captureOnly: true })).results[0]
      .success,
    true,
  );
  await control.setPaused(false);
  const r = await control.poll(input(first));
  assert.equal(r.command, "login");
  const j = await Jobs.findById(r.job.id)
    .select("+holdCipher +captureBaselineHash")
    .lean();
  assert.equal(j.captureOnly, true);
  assert.equal(j.holdCipher, undefined);
  assert.ok(j.captureBaselineHash);
  assert.deepEqual(
    await db.collection("availableaccounts").findOne({ _id: pool._id }),
    before,
  );
  assert.equal(
    (
      await control.complete(r.job.id, {
        nonce: r.job.nonce,
        cookies: [],
        exitIp: first,
      })
    ).saved,
    true,
  );
  assert.deepEqual(
    await db.collection("availableaccounts").findOne({ _id: pool._id }),
    before,
  );
  assert.equal(imports.length, 1);
  assert.equal((await Jobs.findById(r.job.id).lean()).active, false);
  const { custody } = require("../utils/twitchReuseCustody");
  await assert.rejects(custody(db, before), /owner_retained_scope/);
});

test("cookie-only capture refuses publisher unlink and still respects assignment and pending-delivery guards", async () => {
  await assert.rejects(
    control.enqueue(["fixture"], { captureOnly: true, localDisconnect: true }),
    /capture_only_cannot_unlink/,
  );
  await db
    .collection("botaccounts")
    .insertOne({ login: "fixture", container: "active-farm" });
  assert.equal(
    (await control.enqueue(["fixture"], { captureOnly: true })).results[0]
      .success,
    false,
  );
  await db.collection("botaccounts").deleteMany({});
  await db
    .collection("droplogs")
    .insertOne({
      login: "fixture",
      soldAt: clock,
      connected: false,
      soldToUsername: "synthetic-buyer",
    });
  assert.equal(
    (await control.enqueue(["fixture"], { captureOnly: true })).results[0]
      .success,
    false,
  );
  assert.equal(await Jobs.countDocuments({ active: true }), 0);
});

test("cookie-only capture refuses changed pool state and cancellation never restores over an external change", async () => {
  await control.enqueue(["fixture"], { captureOnly: true });
  await control.setPaused(false);
  const r = await control.poll(input(first));
  assert.equal(r.command, "login");
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { claimedNote: "external change" } });
  await assert.rejects(
    control.complete(r.job.id, {
      nonce: r.job.nonce,
      cookies: [],
      exitIp: first,
    }),
    /capture_pool_changed/,
  );
  assert.equal(imports.length, 0);
  clock = new Date(+clock + 181000);
  await control.close(r.job.id);
  const after = await db
    .collection("availableaccounts")
    .findOne({ _id: pool._id });
  assert.equal(after.claimedNote, "external change");
  assert.equal(after.status, "available");
  assert.equal(after.clientSecret, TOKEN);
});
