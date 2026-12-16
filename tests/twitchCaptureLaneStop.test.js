"use strict";
process.env.CRED_SECRET = "synthetic_lane_stop_test_key";
const test = require("node:test"),
  assert = require("node:assert/strict"),
  mongoose = require("mongoose"),
  { MongoMemoryServer } = require("mongodb-memory-server");
const Devices = require("../models/TwitchCaptureDevice"),
  Jobs = require("../models/TwitchCaptureJob"),
  box = require("../utils/secretBox");
const { createCaptureControl } = require("../utils/twitchCaptureControl");
const { createSoldDisconnect } = require("../utils/twitchSoldDisconnect");
let mongo, db, controls, worker, stoppedJob, calls;
const BATCH = "synthetic-dual-lane-stop";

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
  calls = { execute: 0, recheck: 0 };
  const lab = {
    ready: async () => {},
    execute: async () => {
      calls.execute++;
      throw new Error("unexpected_execute");
    },
    recheck: async () => {
      calls.recheck++;
      throw new Error("unexpected_recheck");
    },
  };
  controls = Object.fromEntries(
    ["primary", "secondary"].map((deviceId) => [
      deviceId,
      createCaptureControl({
        db,
        Devices,
        Jobs,
        deviceId,
        lab,
        fleet: async () => ({ configs: 0, hits: 0 }),
      }),
    ]),
  );
  for (const c of Object.values(controls)) await c.ready();
  worker = createSoldDisconnect({
    db,
    lab,
    capture: controls.primary,
    captureFor: (id) => controls[id],
  });
  await worker.ready();
  await db.collection("twitchdisconnectbatches").insertOne({
    _id: BATCH,
    active: true,
    paused: false,
    state: "running",
    executionHost: "mac",
    deviceIds: ["primary", "secondary"],
    createdAt: new Date(),
  });
  await db.collection("availableaccounts").insertOne({
    username: "fixture",
    usernameLower: "fixture",
    twitchId: "12345",
    clientSecret: "synthetic_lane_stop_farm",
    password: box.encrypt("synthetic_lane_stop_password"),
    status: "available",
    soldGames: [],
  });
  stoppedJob = await Jobs.create({
    deviceId: "secondary",
    login: "other",
    active: true,
    state: "captured",
    localDisconnect: true,
    batchId: BATCH,
  });
  await Devices.updateOne(
    { _id: "secondary" },
    { $set: { currentJobId: stoppedJob._id, paused: false } },
  );
  await controls.primary.setPaused(false);
});

async function stopAndTick() {
  await controls.secondary.agentStop(
    "disconnect_requires_review",
    "local_verification_requires_review",
  );
  // agentStop already pauses the batch, so the ordinary worker lease must not
  // be required to propagate the stop to the peer browser.
  await worker.tick();
}

test("a companion review stop pauses every enrolled lane before the peer can receive queued credentials", async () => {
  const queued = (
    await controls.primary.enqueue(["fixture"], {
      localDisconnect: true,
      batchId: BATCH,
    })
  ).results[0];
  assert.equal(queued.success, true);
  await stopAndTick();
  const batch = await db
    .collection("twitchdisconnectbatches")
    .findOne({ _id: BATCH });
  assert.equal(batch.paused, true);
  assert.equal(batch.reason, "disconnect_requires_review");
  assert.equal((await controls.secondary.status()).device.paused, true);
  const response = await controls.primary.poll({
    exitIp: "198.51.100.1",
    version: "0.3.1",
  });
  assert.equal(response.command, "paused");
  assert.equal(response.job, undefined);
  assert.equal((await controls.primary.status()).device.paused, true);
  assert.equal((await Jobs.findById(queued.id).lean()).state, "queued");
  assert.equal(
    (
      await db
        .collection("availableaccounts")
        .findOne({ usernameLower: "fixture" })
    ).status,
    "available",
  );
  assert.deepEqual(calls, { execute: 0, recheck: 0 });
});

test("a peer review stop retains an already-permitted account and hold without execution, closure or requeue", async () => {
  const peer = await Jobs.create({
    deviceId: "primary",
    login: "fixture",
    active: true,
    state: "captured",
    localDisconnect: true,
    batchId: BATCH,
    holdReleasedAt: new Date(),
  });
  await Devices.updateOne(
    { _id: "primary" },
    { $set: { currentJobId: peer._id } },
  );
  const attempt = {
    login: "fixture",
    actor: "sold-batch:" + BATCH,
    captureJobId: peer._id,
    state: "awaiting_verify",
    active: true,
    attemptAt: new Date(),
    executionHost: "mac",
    holdCipher: "synthetic_existing_hold_evidence",
  };
  attempt._id = (
    await db.collection("twitchreusetests").insertOne(attempt)
  ).insertedId;
  await stopAndTick();
  assert.equal((await controls.primary.status()).device.paused, true);
  assert.equal(
    String((await controls.primary.status()).device.currentJobId),
    String(peer._id),
  );
  assert.deepEqual(
    await db.collection("twitchreusetests").findOne({ _id: attempt._id }),
    attempt,
  );
  assert.equal((await Jobs.findById(peer._id).lean()).active, true);
  assert.equal(await Jobs.countDocuments({ batchId: BATCH }), 2);
  assert.equal(
    await db
      .collection("twitchreusetests")
      .countDocuments({ attemptAt: { $ne: null } }),
    1,
  );
  assert.deepEqual(calls, { execute: 0, recheck: 0 });
});

test("an unenrolled stopping companion cannot pause another lane's batch or queued credentials", async () => {
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ _id: BATCH }, { $set: { deviceIds: ["primary"] } });
  const queued = (
    await controls.primary.enqueue(["fixture"], {
      localDisconnect: true,
      batchId: BATCH,
    })
  ).results[0];
  assert.equal(queued.success, true);
  await controls.secondary.agentStop(
    "disconnect_requires_review",
    "local_verification_requires_review",
  );
  const batch = await db
    .collection("twitchdisconnectbatches")
    .findOne({ _id: BATCH });
  assert.equal(batch.paused, false);
  assert.equal(batch.reason, undefined);
  assert.equal((await controls.primary.status()).device.paused, false);
  assert.equal((await controls.secondary.status()).device.paused, true);
  assert.equal(
    (await controls.primary.poll({ exitIp: "198.51.100.1", version: "0.3.1" }))
      .command,
    "login",
  );
});

test("a stale stop for a completed batch stays local and cannot pause the peer browser", async () => {
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ _id: BATCH }, { $set: { active: false, state: "complete" } });
  await controls.secondary.agentStop(
    "disconnect_requires_review",
    "local_verification_requires_review",
  );
  const batch = await db
    .collection("twitchdisconnectbatches")
    .findOne({ _id: BATCH });
  assert.equal(batch.state, "complete");
  assert.equal(batch.paused, false);
  assert.equal((await controls.primary.status()).device.paused, false);
  assert.equal((await controls.secondary.status()).device.paused, true);
  assert.deepEqual(calls, { execute: 0, recheck: 0 });
});
