"use strict";
process.env.CRED_SECRET = "synthetic_batch_secret";
const test = require("node:test"),
  assert = require("node:assert/strict");
const m = require("mongoose"),
  { MongoMemoryServer } = require("mongodb-memory-server");
const { createSoldDisconnect } = require("../utils/twitchSoldDisconnect");
let mongo, db, service, device, calls, clock, failGate, disconnected;
const login = "fixture";
const coded = (code) => Object.assign(new Error(code), { code });
test.before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await m.connect(mongo.getUri());
  db = m.connection.db;
});
test.after(async () => {
  await m.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of await db.listCollections().toArray())
    await db.collection(c.name).deleteMany({});
  clock = new Date("2026-12-16T05:00:00Z");
  device = { online: true, paired: true, paused: true };
  calls = { capture: 0, execute: 0, recheck: 0, custody: 0 };
  failGate = "";
  disconnected = false;
  await db.collection("unclaimedaccounts").insertOne({
    login,
    loginLower: login,
    game: "Overwatch",
    status: "sold",
    soldAt: new Date("2026-09-01"),
  });
  await db.collection("availableaccounts").insertOne({
    usernameLower: login,
    twitchId: "123",
    status: "available",
    soldGames: ["overwatch"],
  });
  service = createSoldDisconnect({
    db,
    executionHost: "server",
    now: () => clock,
    checkCustody: async () => {
      calls.custody++;
    },
    claimGate: async () => {
      if (failGate)
        throw failGate instanceof Error ? failGate : coded(failGate);
      return { rewards: [{ benefitId: "benefit" }] };
    },
    capture: {
      status: async () => ({ device }),
      setPaused: async (paused) => {
        device.paused = paused;
      },
      enqueue: async (_logins, options = {}) => {
        calls.options = options;
        calls.capture++;
        const r = await db.collection("twitchcapturejobs").insertOne({
          login,
          active: true,
          state: "queued",
          createdAt: clock,
          ...options,
        });
        return { results: [{ success: true, id: r.insertedId }] };
      },
    },
    lab: {
      validateSession: async () => ({ valid: true }),
      inspect: async () => ({
        apps: disconnected
          ? []
          : [{ clientName: "Blizzard Battle.Net", clientID: "publisher" }],
        games: [{ gameId: "515025", connected: !disconnected }],
      }),
      prepare: async (_body, actor) => {
        const row = {
          login,
          actor,
          active: true,
          state: "planned",
          createdAt: clock,
        };
        row._id = (
          await db.collection("twitchreusetests").insertOne(row)
        ).insertedId;
        return row;
      },
      execute: async (id) => {
        calls.execute++;
        await db
          .collection("twitchreusetests")
          .updateOne(
            { _id: new m.Types.ObjectId(id) },
            { $set: { state: "verified", attemptAt: clock, active: false } },
          );
        return db
          .collection("twitchreusetests")
          .findOne({ _id: new m.Types.ObjectId(id) });
      },
      recheck: async (id) => {
        calls.recheck++;
        return db
          .collection("twitchreusetests")
          .findOne({ _id: new m.Types.ObjectId(id) });
      },
      close: async (id) => {
        await db
          .collection("twitchreusetests")
          .updateOne(
            { _id: new m.Types.ObjectId(id) },
            { $set: { active: false, state: "cancelled" } },
          );
      },
    },
  });
  await service.ready();
});
const item = () => db.collection("twitchdisconnectitems").findOne({ login });
async function session() {
  await db.collection("twitchsessions").insertOne({ login });
}
test("capture is stored and hold retired before one disconnect; sale history stays intact", async () => {
  await service.start("operator");
  await service.tick();
  assert.equal(calls.capture, 1);
  assert.equal((await item()).state, "capturing");
  await service.tick();
  assert.equal(calls.execute, 0);
  assert.equal(calls.capture, 1);
  await session();
  await db
    .collection("twitchcapturejobs")
    .updateOne({ login }, { $set: { active: false, state: "captured" } });
  await service.tick();
  assert.equal((await item()).state, "unlinking");
  assert.equal(calls.execute, 0);
  await Promise.all([service.tick(), service.tick()]);
  assert.equal(calls.execute, 1);
  assert.equal((await item()).state, "verified");
  await service.tick();
  assert.equal((await service.status()).batch.state, "complete");
  assert.deepEqual(
    (await db.collection("availableaccounts").findOne({ usernameLower: login }))
      .soldGames,
    ["overwatch"],
  );
  assert.equal(
    await db.collection("unclaimedaccounts").countDocuments({ status: "sold" }),
    1,
  );
});
test("existing valid cookies skip browser capture", async () => {
  await session();
  await service.start();
  await service.tick();
  await service.tick();
  assert.equal(calls.capture, 0);
  assert.equal(calls.execute, 1);
});
test("every known sold source enters the snapshot, including missing ledgers", async () => {
  await db
    .collection("availableaccounts")
    .insertOne({ usernameLower: "pool_only", soldGames: ["overwatch"] });
  await db.collection("droplogs").insertOne({
    login: "drop_only",
    game: "Overwatch",
    soldAt: clock,
    soldToUsername: "buyer",
  });
  assert.equal((await service.start()).batch.total, 3);
});
test("incomplete claims skip before capture or disconnect", async () => {
  failGate = "sold_reward_not_claimed";
  await service.start();
  await service.tick();
  assert.equal((await item()).state, "skipped");
  assert.equal(calls.capture + calls.execute, 0);
});
test("infrastructure failure pauses with recoverable pending work", async () => {
  failGate = "transport_failed";
  await service.start();
  await service.tick();
  assert.equal((await service.status()).batch.paused, true);
  assert.equal(device.paused, true);
  assert.equal((await item()).state, "pending");
});
test("failed browser account is skipped without another login", async () => {
  await service.start();
  await service.tick();
  await db.collection("twitchcapturejobs").updateOne(
    { login },
    {
      $set: { active: false, state: "skipped", reason: "username_rejected" },
    },
  );
  await service.tick();
  await service.tick();
  assert.equal((await item()).state, "skipped");
  assert.equal(calls.capture, 1);
  assert.equal(calls.execute, 0);
});
test("a prior failed login is not automatically requeued", async () => {
  await db.collection("twitchcapturejobs").insertOne({
    login,
    active: false,
    state: "skipped",
    createdAt: new Date("2026-12-15"),
  });
  await service.start();
  await service.tick();
  assert.equal((await item()).reason, "prior_capture_failure_no_retry");
  assert.equal(calls.capture, 0);
});
test("operator pause stops dispatch until explicitly resumed", async () => {
  await service.start();
  await service.pause(true);
  await service.tick();
  assert.equal(calls.capture, 0);
  await service.pause(false);
  await service.tick();
  assert.equal(calls.capture, 1);
});
test("offline companion and active queue block starting a batch", async () => {
  device.online = false;
  await assert.rejects(service.start(), /capture_companion_offline/);
  device.online = true;
  await db
    .collection("twitchcapturejobs")
    .insertOne({ login: "other", active: true });
  await assert.rejects(service.start(), /capture_queue_not_idle/);
});
test("second batch and concurrent starts cannot bypass the active index", async () => {
  const r = await Promise.allSettled([service.start(), service.start()]);
  assert.equal(r.filter((v) => v.status === "fulfilled").length, 1);
});
test("already disconnected requires no publisher grant and explicit false", async () => {
  disconnected = true;
  await session();
  await service.start();
  await service.tick();
  assert.equal((await item()).state, "already_disconnected");
  assert.equal(calls.execute, 0);
});
test("prior verified attempt is read-only even with a new batch", async () => {
  await db.collection("twitchreusetests").insertOne({
    login,
    actor: "old",
    state: "verified",
    attemptAt: new Date("2026-12-15"),
    active: false,
  });
  await service.start();
  await service.tick();
  assert.equal((await item()).state, "previously_verified");
  assert.equal(calls.execute, 0);
  assert.equal(calls.recheck, 1);
});
test("restart recovery finds a plan saved before its item reference", async () => {
  await session();
  const s = await service.start();
  await db.collection("twitchreusetests").insertOne({
    login,
    actor: "sold-batch:" + s.batch._id,
    active: true,
    state: "planned",
  });
  await service.tick();
  assert.equal(calls.execute, 1);
  await service.tick();
  assert.equal(calls.execute, 1);
});
test("restart recovery finds an enqueued job saved before its item reference", async () => {
  await service.start();
  await db
    .collection("twitchcapturejobs")
    .insertOne({ login, active: false, state: "skipped", createdAt: clock });
  await service.tick();
  assert.equal((await item()).state, "capturing");
  await service.tick();
  assert.equal((await item()).state, "skipped");
  assert.equal(calls.capture, 0);
});
test("two runner instances share a database lease", async () => {
  await service.start();
  await db.collection("twitchdisconnectbatches").updateOne(
    { active: true },
    {
      $set: {
        leaseOwner: "other",
        leaseUntil: new Date(clock.getTime() + 60000),
      },
    },
  );
  await service.tick();
  assert.equal(calls.capture, 0);
  clock = new Date(clock.getTime() + 61000);
  await service.tick();
  assert.equal(calls.capture, 1);
});

test("uncertain prior publisher attempts never execute again", async () => {
  await db.collection("twitchreusetests").insertOne({
    login,
    actor: "earlier",
    state: "closed_unresolved",
    attemptAt: new Date("2026-12-15"),
    active: false,
  });
  await service.start();
  await service.tick();
  assert.equal((await item()).state, "review");
  assert.equal(calls.execute, 0);
  assert.equal(calls.recheck, 1);
});
test("verification is bounded and pauses while retaining the original attempted test", async () => {
  const s = await service.start();
  const id = (
    await db.collection("twitchreusetests").insertOne({
      login,
      actor: "sold-batch:" + s.batch._id,
      state: "awaiting_verify",
      attemptAt: clock,
      active: true,
      createdAt: clock,
    })
  ).insertedId;
  for (let i = 0; i < 12; i++) {
    await service.tick();
    clock = new Date(clock.getTime() + 16000);
  }
  assert.equal((await item()).state, "review");
  assert.equal((await service.status()).batch.paused, true);
  assert.equal(calls.execute, 0);
  assert.equal(calls.recheck, 12);
  assert.equal(
    (await db.collection("twitchreusetests").findOne({ _id: id })).active,
    true,
  );
});

test("unknown failures keep only secret-free class and source location", async () => {
  failGate = new TypeError("secret_cookie_value");
  await service.start();
  await service.tick();
  const s = await service.status();
  assert.equal(s.batch.paused, true);
  assert.equal(s.batch.errorClass, "TypeError");
  assert.ok(!JSON.stringify(s).includes("secret_cookie_value"));
});

test("Mac mode queues a local capture even when a stored jar exists, without server disconnects", async () => {
  await session();
  await service.start();
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ active: true }, { $set: { executionHost: "mac" } });
  await service.tick();
  assert.equal(calls.capture, 1);
  assert.equal(calls.execute, 0);
  assert.equal(calls.options.localDisconnect, true);
  const itemRow = await item();
  const j = await db
    .collection("twitchcapturejobs")
    .findOne({ _id: new m.Types.ObjectId(itemRow.captureId) });
  assert.equal(j.localDisconnect, true);
  const t = {
    login,
    executionHost: "mac",
    captureJobId: j._id,
    state: "verified",
    active: false,
    holdReleasedAt: clock,
  };
  t._id = (await db.collection("twitchreusetests").insertOne(t)).insertedId;
  await db.collection("twitchcapturejobs").updateOne(
    { _id: j._id },
    {
      $set: {
        state: "captured",
        active: false,
        localOutcome: "verified",
        localTestId: t._id,
      },
    },
  );
  await service.tick();
  assert.equal((await item()).state, "verified");
  assert.equal(calls.execute, 0);
});
test("migration to Mac preserves the previous successful capture and creates only one local job", async () => {
  await service.start();
  await service.tick();
  const old = (await item()).captureId;
  await db
    .collection("twitchcapturejobs")
    .updateOne(
      { _id: new m.Types.ObjectId(old) },
      { $set: { active: false, state: "captured" } },
    );
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ active: true }, { $set: { executionHost: "mac" } });
  await service.tick();
  const r = await item();
  assert.equal(r.priorCaptureId, old);
  assert.notEqual(r.captureId, old);
  await service.tick();
  assert.equal(calls.capture, 2);
  assert.equal(calls.execute, 0);
});

test("a device-level VPN pause propagates to the batch while a capture is only queued", async () => {
  await service.start();
  device.paused = true;
  device.status = "vpn_failed";
  device.rotation = { state: "failed", reason: "vpn_rotation_timeout" };
  await service.tick();
  const s = await service.status();
  assert.equal(s.batch.paused, true);
  assert.equal(s.batch.reason, "capture_vpn_rotation_timeout");
  assert.equal(calls.capture, 0);
});
test("explicit pre-attempt local recovery creates one fresh context without retrying a publisher request", async () => {
  const s = await service.start();
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ active: true }, { $set: { executionHost: "mac" } });
  const old = (
    await db
      .collection("twitchcapturejobs")
      .insertOne({
        login,
        localDisconnect: true,
        batchId: s.batch._id,
        state: "captured",
        active: false,
        createdAt: clock,
      })
  ).insertedId;
  await db
    .collection("twitchdisconnectitems")
    .updateOne(
      { login },
      { $set: { forceFreshLocal: true, priorCaptureId: String(old) } },
    );
  await service.tick();
  assert.equal(calls.capture, 1);
  assert.equal((await item()).forceFreshLocal, false);
  assert.notEqual((await item()).captureId, String(old));
  await service.tick();
  assert.equal(calls.capture, 1);
  assert.equal(calls.execute, 0);
});

async function parallelFixture({ claimGate } = {}) {
  for (const name of ["second", "third"]) {
    await db
      .collection("unclaimedaccounts")
      .insertOne({
        login: name,
        loginLower: name,
        game: "Overwatch",
        status: "sold",
        soldAt: new Date("2026-09-01"),
      });
    await db
      .collection("availableaccounts")
      .insertOne({
        usernameLower: name,
        twitchId: name,
        status: "available",
        soldGames: ["overwatch"],
      });
  }
  const devices = Object.fromEntries(
    ["primary", "secondary"].map((id) => [
      id,
      {
        id,
        online: true,
        paired: true,
        paused: true,
        vpnReady: true,
        vpnMode: "automatic",
        rotation: {},
      },
    ]),
  );
  const captureFor = (id) => ({
    ready: async () => {},
    status: async () => ({ device: devices[id] }),
    setPaused: async (paused) => {
      devices[id].paused = paused;
    },
    enqueue: async (names, options) => {
      const row = {
        login: names[0],
        deviceId: id,
        active: true,
        state: "queued",
        createdAt: clock,
        ...options,
      };
      row._id = (
        await db.collection("twitchcapturejobs").insertOne(row)
      ).insertedId;
      return { results: [{ success: true, id: row._id }] };
    },
  });
  const runner = createSoldDisconnect({
    db,
    now: () => clock,
    capture: captureFor("primary"),
    captureFor,
    claimGate:
      claimGate || (async () => ({ rewards: [{ benefitId: "benefit" }] })),
    checkCustody: async () => {},
    lab: {
      execute: async () => {
        throw new Error("server must never disconnect Mac jobs");
      },
    },
  });
  await runner.ready();
  const started = await runner.start();
  await runner.pause(true);
  await runner.setLanes(["primary", "secondary"]);
  await runner.pause(false);
  return { runner, devices, batch: started.batch };
}

test("worker catch preserves a companion pause during eligibility and pauses both lanes", async () => {
  let batchId;
  const stop = {
    paused: true,
    reason: "disconnect_requires_review",
    errorDeviceId: "secondary",
    localError: "local_operation_failed",
  };
  const { runner, devices, batch } = await parallelFixture({
    claimGate: async () => {
      // The worker holds its lease when the companion records this stop.
      await db.collection("twitchdisconnectbatches").updateOne(
        { _id: batchId, paused: false },
        { $set: stop },
      );
      devices.secondary.paused = true;
      return { rewards: [{ benefitId: "benefit" }] };
    },
  });
  batchId = batch._id;
  const poolBefore = await db.collection("availableaccounts").find().toArray();
  const salesBefore = await db.collection("unclaimedaccounts").find().toArray();
  await runner.tick();
  const saved = await db
    .collection("twitchdisconnectbatches")
    .findOne({ _id: batchId });
  for (const [key, value] of Object.entries(stop))
    assert.equal(saved[key], value, key);
  assert.equal(devices.primary.paused, true);
  assert.equal(devices.secondary.paused, true);
  await runner.tick();
  assert.equal(await db.collection("twitchcapturejobs").countDocuments(), 0);
  assert.equal(await db.collection("twitchreusetests").countDocuments(), 0);
  assert.deepEqual(
    await db.collection("availableaccounts").find().toArray(),
    poolBefore,
  );
  assert.deepEqual(
    await db.collection("unclaimedaccounts").find().toArray(),
    salesBefore,
  );
});

test("two browser lanes overlap accounts, keep one job per lane, and drain exact membership after cleanup", async () => {
  const { runner, batch } = await parallelFixture();
  await runner.tick();
  await runner.tick();
  await Promise.all([runner.tick(), runner.tick()]);
  const active = await db
    .collection("twitchcapturejobs")
    .find({ active: true })
    .toArray();
  assert.equal(active.length, 2);
  assert.deepEqual(active.map((j) => j.deviceId).sort(), [
    "primary",
    "secondary",
  ]);
  assert.equal(new Set(active.map((j) => j.login)).size, 2);
  const done = active.find((j) => j.deviceId === "secondary");
  const held = active.find((j) => j.deviceId === "primary");
  const testRow = {
    captureJobId: done._id,
    executionHost: "mac",
    active: false,
    state: "verified",
    holdReleasedAt: clock,
  };
  testRow._id = (
    await db.collection("twitchreusetests").insertOne(testRow)
  ).insertedId;
  // Verified proof alone cannot release a lane: browser cleanup still owns it.
  await db
    .collection("twitchcapturejobs")
    .updateOne(
      { _id: done._id },
      {
        $set: {
          localOutcome: "verified",
          localTestId: testRow._id,
          state: "captured",
        },
      },
    );
  await runner.tick();
  assert.equal(await db.collection("twitchcapturejobs").countDocuments({}), 2);
  await db
    .collection("twitchcapturejobs")
    .updateOne({ _id: done._id }, { $set: { active: false } });
  await runner.tick();
  const completed = await db
    .collection("twitchdisconnectitems")
    .findOne({ login: done.login });
  assert.equal(completed.state, "verified");
  await runner.tick();
  const next = await db
    .collection("twitchcapturejobs")
    .findOne({ active: true, _id: { $ne: held._id } });
  assert.equal(next.deviceId, "secondary");
  assert.notEqual(next.login, held.login);
  assert.equal((await runner.status()).batch.active, true);
  const all = await db
    .collection("twitchdisconnectitems")
    .find({ batchId: batch._id })
    .toArray();
  assert.equal(all.length, 3);
  assert.equal(all.filter((i) => i.state === "verified").length, 1);
  assert.equal(all.filter((i) => i.state === "capturing").length, 2);
});

test("parallel lane enrollment requires a paused idle batch and both isolated companions ready", async () => {
  const { runner, devices } = await parallelFixture();
  await assert.rejects(
    runner.setLanes(["primary"]),
    /pause_batch_before_lane_change/,
  );
  await runner.pause(true);
  devices.secondary.online = false;
  await assert.rejects(
    runner.setLanes(["primary", "secondary"]),
    /capture_lane_not_ready/,
  );
  devices.secondary.online = true;
  await runner.setLanes(["primary", "secondary"]);
  await runner.pause(false);
  await runner.tick();
  await runner.pause(true);
  await assert.rejects(runner.setLanes(["primary"]), /capture_queue_not_idle/);
  assert.deepEqual((await runner.status()).batch.deviceIds, [
    "primary",
    "secondary",
  ]);
});

test("a second-lane failure pauses both lanes without replaying either account", async () => {
  const { runner, devices } = await parallelFixture();
  await runner.tick();
  await runner.tick();
  devices.secondary.paused = true;
  devices.secondary.status = "disconnect_requires_review";
  await runner.tick();
  const s = await runner.status();
  assert.equal(s.batch.paused, true);
  assert.equal(s.batch.errorDeviceId, "secondary");
  assert.equal(devices.primary.paused, true);
  await runner.tick();
  assert.equal(await db.collection("twitchcapturejobs").countDocuments({}), 2);
});

test("legacy successful capture migrations wait for a free lane while completed local proofs still finalize", async () => {
  const fourth = "fourth";
  await db
    .collection("unclaimedaccounts")
    .insertOne({
      login: fourth,
      loginLower: fourth,
      game: "Overwatch",
      status: "sold",
      soldAt: new Date("2026-09-01"),
    });
  await db
    .collection("availableaccounts")
    .insertOne({
      usernameLower: fourth,
      twitchId: "456",
      status: "available",
      soldGames: ["overwatch"],
    });
  const legacy = [];
  for (const name of [login, "second", "third", fourth]) {
    const row = {
      login: name,
      active: false,
      state: "captured",
      createdAt: new Date(clock.getTime() - 60000),
    };
    row._id = (
      await db.collection("twitchcapturejobs").insertOne(row)
    ).insertedId;
    legacy.push(row);
  }
  const { runner, devices, batch } = await parallelFixture();
  // These completed captures were produced by the old capture-only/server
  // path. Their durable item references survive the switch to Mac execution.
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ _id: batch._id }, { $set: { executionHost: "server" } });
  for (const row of legacy)
    await db
      .collection("twitchdisconnectitems")
      .updateOne(
        { batchId: batch._id, login: row.login },
        { $set: { state: "capturing", captureId: String(row._id) } },
      );
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ _id: batch._id }, { $set: { executionHost: "mac" } });
  const localJobs = () =>
    db
      .collection("twitchcapturejobs")
      .find({ batchId: batch._id, localDisconnect: true })
      .toArray();
  await runner.tick();
  await runner.tick();
  const first = await localJobs();
  assert.equal(first.length, 2);
  assert.deepEqual(first.map((j) => j.deviceId).sort(), [
    "primary",
    "secondary",
  ]);
  for (const row of first) devices[row.deviceId].currentJobId = row._id;
  await runner.tick();
  await runner.tick();
  assert.equal((await localJobs()).length, 2);
  const done = first.find((j) => j.deviceId === "secondary");
  const held = first.find((j) => j.deviceId === "primary");
  const proof = {
    captureJobId: done._id,
    executionHost: "mac",
    active: false,
    state: "verified",
    holdReleasedAt: clock,
  };
  proof._id = (
    await db.collection("twitchreusetests").insertOne(proof)
  ).insertedId;
  // finish() first marks the capture inactive, then clears its device slot.
  // Finalize the saved proof even during the gap before that slot is cleared.
  await db
    .collection("twitchcapturejobs")
    .updateOne(
      { _id: done._id },
      {
        $set: {
          active: false,
          state: "captured",
          localOutcome: "verified",
          localTestId: proof._id,
        },
      },
    );
  await runner.tick();
  const completed = await db
    .collection("twitchdisconnectitems")
    .findOne({ batchId: batch._id, login: done.login });
  assert.equal(completed.state, "verified");
  assert.equal((await localJobs()).length, 2);
  await runner.tick();
  assert.equal((await localJobs()).length, 2);
  delete devices.secondary.currentJobId;
  await runner.tick();
  const after = await localJobs();
  assert.equal(after.length, 3);
  const next = after.find(
    (j) => !first.some((prior) => String(prior._id) === String(j._id)),
  );
  assert.equal(next.deviceId, "secondary");
  assert.notEqual(next.login, held.login);
  assert.notEqual(next.login, done.login);
  const migrated = await db
    .collection("twitchdisconnectitems")
    .findOne({ batchId: batch._id, login: next.login });
  assert.equal(
    migrated.priorCaptureId,
    String(legacy.find((row) => row.login === next.login)._id),
  );
  await runner.tick();
  assert.equal((await localJobs()).length, 3);
  assert.equal(
    await db
      .collection("twitchcapturejobs")
      .countDocuments({
        _id: { $in: legacy.map((j) => j._id) },
        state: "captured",
        active: false,
      }),
    4,
  );
});
