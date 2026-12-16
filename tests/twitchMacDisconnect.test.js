"use strict";
process.env.CRED_SECRET = "synthetic_mac_disconnect_key";
const test = require("node:test"),
  assert = require("node:assert/strict");
const m = require("mongoose"),
  { MongoMemoryServer } = require("mongodb-memory-server");
const Sessions = require("../models/TwitchSession"),
  Tests = require("../models/TwitchReuseTest");
const vault = require("../utils/twitchSessionVault");
const {
  createMacDisconnect,
  PUBLISHER,
} = require("../utils/twitchMacDisconnect");
let mongo, db, service, job, pool, clock, plan, inventory, body, farmChecks;
const LOGIN = "fixture",
  FARM = "synthetic_farm_token_123456789",
  WEB = "synthetic_web_token_123456789",
  NONCE = "synthetic_nonce_value",
  IP = "198.51.100.1";
test.before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await m.connect(mongo.getUri());
  db = m.connection.db;
  await Promise.all([Sessions.init(), Tests.init()]);
});
test.after(async () => {
  await m.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of await db.listCollections().toArray())
    await db.collection(c.name).deleteMany({});
  clock = new Date("2026-12-16T06:00:00Z");
  farmChecks = 0;
  pool = {
    usernameLower: LOGIN,
    username: LOGIN,
    twitchId: "12345",
    clientSecret: FARM,
    status: "available",
    claimedAt: null,
    claimedNote: "original",
    soldGames: ["overwatch"],
    usageHistory: [],
  };
  pool._id = (
    await db.collection("availableaccounts").insertOne(pool)
  ).insertedId;
  const jar = vault.normalizeJar(LOGIN, [
    {
      name: "auth-token",
      value: WEB,
      domain: ".twitch.tv",
      path: "/",
      expirationDate: 2200000000,
    },
    { name: "login", value: LOGIN, domain: ".twitch.tv", path: "/" },
  ]);
  await Sessions.create({
    login: LOGIN,
    userId: "12345",
    version: "session-v1",
    jarCipher: vault.sealJar(jar),
  });
  job = {
    login: LOGIN,
    userId: "12345",
    poolId: pool._id,
    active: true,
    state: "captured",
    localDisconnect: true,
    batchId: "fixture-batch",
    nonceHash: vault.fingerprint(NONCE),
    exitHash: vault.fingerprint(IP),
    farmHash: vault.fingerprint(FARM),
    holdReleasedAt: clock,
  };
  job._id = (
    await db.collection("twitchcapturejobs").insertOne(job)
  ).insertedId;
  await db
    .collection("twitchcapturedevices")
    .insertOne({ _id: "primary", currentJobId: job._id });
  await db
    .collection("twitchdisconnectbatches")
    .insertOne({
      _id: job.batchId,
      active: true,
      paused: false,
      executionHost: "mac",
    });
  await db
    .collection("twitchdisconnectitems")
    .insertOne({
      batchId: job.batchId,
      login: LOGIN,
      captureId: String(job._id),
    });
  await db
    .collection("unclaimedaccounts")
    .insertOne({
      login: LOGIN,
      loginLower: LOGIN,
      poolAccountId: String(pool._id),
      status: "sold",
      game: "Overwatch",
      soldAt: new Date("2026-09-01"),
      drops: [{ name: "Reward", game: "Overwatch", campaign: "Event" }],
    });
  await db
    .collection("campaigndrops")
    .insertOne({
      campaignId: "event",
      name: "Event",
      game: "Overwatch",
      drops: [{ name: "Reward", benefitId: "benefitA" }],
    });
  await db
    .collection("twitchcampaigns")
    .insertOne({
      campaignId: "event",
      startAt: new Date("2026-08-25"),
      endAt: new Date("2026-09-10"),
    });
  plan = {
    target: {
      login: LOGIN,
      userId: "12345",
      gameId: "515025",
      publisherClientId: PUBLISHER,
    },
    publisherName: "Blizzard Battle.Net",
    before: {
      login: LOGIN,
      userId: "12345",
      apps: [
        { clientID: PUBLISHER, clientName: "Blizzard Battle.Net" },
        { clientID: "otherApp", clientName: "Other" },
      ],
      link: {
        gameId: "515025",
        connected: true,
        inventoryDropIds: ["rewardA"],
      },
    },
  };
  inventory = {
    login: LOGIN,
    userId: "12345",
    inventory: {
      gameEventDrops: [
        {
          id: "rewardA",
          name: "Reward",
          totalCount: 1,
          lastAwardedAt: "2026-08-29T00:00:00Z",
          isConnected: true,
          benefit: {
            id: "benefitA",
            name: "Reward",
            game: { id: "515025", displayName: "Overwatch" },
          },
        },
      ],
      dropCampaignsInProgress: [],
    },
  };
  body = { nonce: NONCE, exitIp: IP, plan, inventory };
  service = createMacDisconnect({
    db,
    Sessions,
    Tests,
    now: () => clock,
    farmValidation: async (p) => {
      assert.equal(p.clientSecret, FARM);
      farmChecks++;
    },
  });
});
const id = () => String(job._id);
async function prepare() {
  return service.prepare(id(), body);
}
async function permit() {
  const p = await prepare();
  return service.permit(id(), { ...body, testId: p.testId }).then(() => p);
}
const after = () => ({
  ...plan.before,
  apps: [{ clientID: "otherApp", clientName: "Other" }],
  link: { ...plan.before.link, connected: false },
});
test("Mac permit persists the marker and hold before returning; proof restores fields and cleanup releases the slot", async () => {
  const p = await prepare();
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
  await service.permit(id(), { ...body, testId: p.testId });
  const marker = await Tests.findById(p.testId).lean();
  assert.ok(marker.attemptAt);
  assert.equal(marker.executionHost, "mac");
  assert.equal(marker.active, true);
  assert.equal(marker.state, "awaiting_verify");
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "claimed",
  );
  const r = await service.result(id(), {
    nonce: NONCE,
    exitIp: IP,
    testId: p.testId,
    after: after(),
  });
  assert.equal(r.verified, true);
  assert.equal(farmChecks, 1);
  const restored = await db
    .collection("availableaccounts")
    .findOne({ _id: pool._id });
  for (const k of [
    "status",
    "claimedAt",
    "claimedNote",
    "clientSecret",
    "soldGames",
    "usageHistory",
  ])
    assert.deepEqual(restored[k], pool[k]);
  assert.equal(
    (await db.collection("twitchcapturejobs").findOne({ _id: job._id })).active,
    true,
  );
  await service.finish(id(), {
    nonce: NONCE,
    exitIp: IP,
    cleanupVerified: true,
  });
  assert.equal(
    (await db.collection("twitchcapturejobs").findOne({ _id: job._id })).active,
    false,
  );
  assert.equal(
    (await db.collection("twitchcapturedevices").findOne({ _id: "primary" }))
      .currentJobId,
    undefined,
  );
});
test("a second permit never authorizes another disconnect", async () => {
  const p = await permit();
  await assert.rejects(
    service.permit(id(), { ...body, testId: p.testId }),
    /test_already_started/,
  );
  assert.equal(await Tests.countDocuments({ attemptAt: { $ne: null } }), 1);
});
test("a second prepare cannot replace the saved plan", async () => {
  await prepare();
  await assert.rejects(prepare(), /local_test_already_prepared/);
});
for (const [name, change, code] of [
  [
    "exit change",
    () => {
      body.exitIp = "198.51.100.2";
    },
    "local_exit_changed",
  ],
  [
    "wrong nonce",
    () => {
      body.nonce = "wrong";
    },
    "capture_nonce_mismatch",
  ],
  [
    "other publisher",
    () => {
      plan.target.publisherClientId = "otherApp";
    },
    "local_target_mismatch",
  ],
  [
    "other game",
    () => {
      plan.target.gameId = "otherGame";
    },
    "local_target_mismatch",
  ],
  [
    "wrong inventory identity",
    () => {
      inventory.userId = "999";
    },
    "local_inventory_identity_mismatch",
  ],
  [
    "different reward IDs",
    () => {
      plan.before.link.inventoryDropIds = ["otherReward"];
    },
    "local_reward_snapshot_mismatch",
  ],
  [
    "name-only claim collision",
    () => {
      inventory.inventory.gameEventDrops[0].benefit.id = "wrongBenefit";
    },
    "sold_reward_not_claimed",
  ],
])
  test("Mac preflight rejects " + name, async () => {
    change();
    await assert.rejects(prepare(), new RegExp(code));
    assert.equal(await Tests.countDocuments({ attemptAt: { $ne: null } }), 0);
  });
test("new unfulfilled sale before permit blocks the action and restores its hold", async () => {
  const p = await prepare();
  await db
    .collection("unclaimedaccounts")
    .insertOne({
      login: LOGIN,
      game: "Overwatch",
      status: "sold",
      soldAt: clock,
    });
  await assert.rejects(
    service.permit(id(), { ...body, testId: p.testId }),
    /local_permit_denied/,
  );
  assert.equal(await Tests.countDocuments({ attemptAt: { $ne: null } }), 0);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("incomplete proof retains the hold; duplicate or changed rewards cannot verify", async () => {
  const p = await permit();
  const r = await service.result(id(), {
    nonce: NONCE,
    exitIp: IP,
    testId: p.testId,
    after: plan.before,
  });
  assert.equal(r.verified, false);
  await assert.rejects(
    service.finish(id(), { nonce: NONCE, exitIp: IP, cleanupVerified: true }),
    /local_disconnect_unfinished/,
  );
  const bad = after();
  bad.link.inventoryDropIds = ["changed"];
  assert.equal(
    (
      await service.result(id(), {
        nonce: NONCE,
        exitIp: IP,
        testId: p.testId,
        after: bad,
      })
    ).verified,
    false,
  );
  assert.equal((await Tests.findById(p.testId).lean()).active, true);
});
test("verification and cleanup can finish after an operator pause without a second permit", async () => {
  const p = await permit();
  await db
    .collection("twitchdisconnectbatches")
    .updateOne({ _id: job.batchId }, { $set: { paused: true } });
  await service.result(id(), {
    nonce: NONCE,
    exitIp: IP,
    testId: p.testId,
    after: after(),
  });
  await assert.rejects(
    service.finish(id(), { nonce: NONCE, exitIp: IP, cleanupVerified: false }),
    /local_cleanup_unconfirmed/,
  );
  await service.finish(id(), {
    nonce: NONCE,
    exitIp: IP,
    cleanupVerified: true,
  });
});
test("abort never closes an attempted publisher action", async () => {
  await permit();
  await assert.rejects(
    service.abort(id(), {
      nonce: NONCE,
      exitIp: IP,
      reason: "publisher_not_connected",
    }),
    /local_attempt_requires_review/,
  );
});
test("pre-attempt eligibility skips close their plan and keep the sale history", async () => {
  await prepare();
  await service.abort(id(), {
    nonce: NONCE,
    exitIp: IP,
    reason: "sold_reward_not_claimed",
  });
  await service.finish(id(), {
    nonce: NONCE,
    exitIp: IP,
    cleanupVerified: true,
  });
  assert.equal(await Tests.countDocuments({ active: true }), 0);
  assert.deepEqual(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .soldGames,
    ["overwatch"],
  );
});

test("publisher permits and cleanup remain bound to the paired lane even with a valid other-lane nonce", async () => {
  await db
    .collection("twitchcapturejobs")
    .updateOne({ _id: job._id }, { $set: { deviceId: "secondary" } });
  const primarySlot = new m.Types.ObjectId();
  await db
    .collection("twitchcapturedevices")
    .updateOne({ _id: "primary" }, { $set: { currentJobId: primarySlot } });
  await db
    .collection("twitchcapturedevices")
    .insertOne({ _id: "secondary", currentJobId: job._id });
  const secondary = createMacDisconnect({
    db,
    Sessions,
    Tests,
    now: () => clock,
    deviceId: "secondary",
    farmValidation: async () => {},
  });
  await assert.rejects(prepare(), /capture_device_mismatch/);
  const p = await secondary.prepare(id(), body);
  await assert.rejects(
    service.permit(id(), { ...body, testId: p.testId }),
    /capture_device_mismatch/,
  );
  await secondary.permit(id(), { ...body, testId: p.testId });
  await assert.rejects(
    secondary.permit(id(), { ...body, testId: p.testId }),
    /test_already_started/,
  );
  assert.equal(await Tests.countDocuments({ attemptAt: { $ne: null } }), 1);
  await secondary.result(id(), {
    nonce: NONCE,
    exitIp: IP,
    testId: p.testId,
    after: after(),
  });
  await assert.rejects(
    service.finish(id(), { nonce: NONCE, exitIp: IP, cleanupVerified: true }),
    /capture_device_mismatch/,
  );
  await secondary.finish(id(), {
    nonce: NONCE,
    exitIp: IP,
    cleanupVerified: true,
  });
  const primary = await db
    .collection("twitchcapturedevices")
    .findOne({ _id: "primary" });
  const second = await db
    .collection("twitchcapturedevices")
    .findOne({ _id: "secondary" });
  assert.equal(String(primary.currentJobId), String(primarySlot));
  assert.equal(second.currentJobId, undefined);
});
