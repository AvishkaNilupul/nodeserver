"use strict";
process.env.CRED_SECRET = "synthetic_spent_custody_key";
const test = require("node:test"),
  assert = require("node:assert/strict"),
  m = require("mongoose"),
  { MongoMemoryServer } = require("mongodb-memory-server");
const Devices = require("../models/TwitchCaptureDevice"),
  Jobs = require("../models/TwitchCaptureJob"),
  Sessions = require("../models/TwitchSession"),
  Tests = require("../models/TwitchReuseTest");
const { custody } = require("../utils/twitchReuseCustody"),
  { createCaptureControl } = require("../utils/twitchCaptureControl"),
  { createLab } = require("../utils/twitchReuseLab"),
  vault = require("../utils/twitchSessionVault"),
  box = require("../utils/secretBox");
const LOGIN = "spent_fixture",
  FARM = "synthetic_spent_farm_token",
  WEB = "synthetic_spent_web_token",
  NOW = new Date("2026-12-16T08:00:00Z"),
  IP = "198.51.100.11";
let mongo, db, pool, control;
test.before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await m.connect(mongo.getUri());
  db = m.connection.db;
  await Promise.all([
    Devices.init(),
    Jobs.init(),
    Sessions.init(),
    Tests.init(),
  ]);
});
test.after(async () => {
  await m.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of await db.listCollections().toArray())
    await db.collection(c.name).deleteMany({});
  pool = {
    username: LOGIN,
    usernameLower: LOGIN,
    twitchId: "12345",
    clientSecret: FARM,
    password: box.encrypt("synthetic_spent_password"),
    status: "claimed",
    claimedAt: new Date("2026-10-01T00:00:00Z"),
    claimedNote: "spent — unclaimed auto-listed (eldorado sale)",
    manualSold: false,
    listed: false,
    soldGames: ["overwatch"],
    usageHistory: [
      { event: "sold", game: "overwatch", at: new Date("2026-10-01") },
    ],
  };
  pool._id = (
    await db.collection("availableaccounts").insertOne(pool)
  ).insertedId;
  await db.collection("unclaimedaccounts").insertOne({
    login: LOGIN,
    loginLower: LOGIN,
    poolAccountId: String(pool._id),
    status: "sold",
    game: "Overwatch",
    soldAt: new Date("2026-10-01T00:00:00Z"),
    drops: [{ name: "Reward", game: "Overwatch", campaign: "Event" }],
  });
  control = createCaptureControl({
    db,
    Devices,
    Jobs,
    now: () => NOW,
    fleet: async () => ({ remoteHostReads: false }),
    lab: {
      ready: async () => {},
      importJars: async () => ({
        results: [{ success: true, session: { cookieCount: 12 } }],
      }),
    },
  });
  await control.ready();
});
const freshPool = () =>
  db.collection("availableaccounts").findOne({ _id: pool._id });
const checkCustody = async () => custody(db, await freshPool(), { now: +NOW });
const updatePool = (set) =>
  db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: set });

test("an idle spent stamp with old owner-retained Overwatch sale evidence is a temporary-hold candidate", async () => {
  const result = await checkCustody();
  assert.equal(result.scope, "owner_retained_overwatch_drop_access");
  assert.deepEqual(await freshPool(), pool);
});

for (const [name, change] of [
  [
    "an arbitrary operator claim",
    () => updatePool({ claimedNote: "operator_review_hold" }),
  ],
  [
    "a rented claim",
    () => updatePool({ claimedNote: "rented to synthetic renter" }),
  ],
  [
    "a capture claim",
    () => updatePool({ claimedNote: "twitch-capture:synthetic" }),
  ],
  [
    "an inexact spent prefix",
    () => updatePool({ claimedNote: "spent - unclaimed auto-listed" }),
  ],
  ["manual-sold protection", () => updatePool({ manualSold: true })],
  ["a live pool listing flag", () => updatePool({ listed: true })],
  ["a suspended account", () => updatePool({ lastCheckStatus: "suspended" })],
  [
    "a mixed-game sold marker",
    () => updatePool({ soldGames: ["overwatch", "rocket league"] }),
  ],
  [
    "missing detailed sale evidence",
    () => db.collection("unclaimedaccounts").deleteMany({}),
  ],
  [
    "a sale inside seven full days",
    () =>
      db
        .collection("unclaimedaccounts")
        .updateMany({}, { $set: { soldAt: new Date(+NOW - 6 * 86400000) } }),
  ],
  [
    "another sold game in the ledger",
    () =>
      db.collection("unclaimedaccounts").insertOne({
        login: LOGIN,
        status: "sold",
        game: "Rocket League",
        soldAt: new Date("2026-10-02"),
      }),
  ],
  [
    "a stock ledger",
    () =>
      db
        .collection("unclaimedaccounts")
        .insertOne({ login: LOGIN, status: "listed", game: "Overwatch" }),
  ],
  [
    "a recorded bot assignment",
    () =>
      db
        .collection("botaccounts")
        .insertOne({ login: LOGIN, configFile: "synthetic_config.json" }),
  ],
  [
    "an undelivered marketplace unit",
    () =>
      db
        .collection("marketplacelistings")
        .insertOne({ status: "active", units: [{ login: LOGIN }] }),
  ],
  [
    "a marketplace reservation",
    () =>
      db.collection("droplogs").insertOne({
        login: LOGIN,
        soldAt: new Date("2026-10-01"),
        soldToUsername: "eldorado",
      }),
  ],
  [
    "an outstanding lease",
    () => db.collection("renteraccounts").insertOne({ login: LOGIN }),
  ],
  [
    "a paid farm-service assignment",
    () =>
      db
        .collection("farmserviceorders")
        .insertOne({ accounts: [{ login: LOGIN }] }),
  ],
  [
    "pending sold-drop delivery",
    () =>
      db.collection("droplogs").insertOne({
        login: LOGIN,
        soldAt: new Date("2026-10-01"),
        soldToUsername: "synthetic_buyer",
        connected: false,
      }),
  ],
]) {
  test("spent-state acceptance still rejects " + name, async () => {
    await change();
    await assert.rejects(checkCustody(), /custody_blocked/);
  });
}

async function captureStarted() {
  const queued = (await control.enqueue([LOGIN])).results[0];
  assert.equal(queued.success, true);
  await control.setPaused(false);
  const command = await control.poll({ exitIp: IP, version: "0.3.1" });
  assert.equal(command.command, "login");
  return command.job;
}

test("cookie capture holds and restores the exact claimed spent state without recycling", async () => {
  const job = await captureStarted();
  assert.match((await freshPool()).claimedNote, /^twitch-capture:/);
  await control.complete(job.id, { nonce: job.nonce, exitIp: IP, cookies: [] });
  assert.deepEqual(await freshPool(), pool);
  assert.equal((await Jobs.findById(job.id).lean()).active, false);
});

test("a failed normal sign-in restores the spent state and retains its skipped result", async () => {
  const job = await captureStarted();
  await control.failed(job.id, {
    nonce: job.nonce,
    reason: "login_challenge",
    cleanupVerified: true,
  });
  assert.deepEqual(await freshPool(), pool);
  const result = await Jobs.findById(job.id).lean();
  assert.equal(result.state, "skipped");
  assert.equal(result.active, false);
  assert.equal(result.reason, "login_challenge");
});

test("an externally changed spent capture hold is never overwritten by restoration", async () => {
  const job = await captureStarted();
  await updatePool({ claimedNote: "external_operator_hold" });
  await assert.rejects(
    control.close(job.id, "operator_closed", true),
    /capture_hold_changed/,
  );
  assert.equal((await freshPool()).claimedNote, "external_operator_hold");
  assert.equal((await Jobs.findById(job.id).lean()).state, "review");
});

async function makeLab({ rejectClaims = false, beforeAcquire } = {}) {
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
    userId: pool.twitchId,
    version: "spent_fixture_v1",
    jarCipher: vault.sealJar(jar),
  });
  let claimCalls = 0,
    deletes = 0,
    fleetCalls = 0,
    during;
  const plan = {
    target: {
      login: LOGIN,
      userId: pool.twitchId,
      gameId: "515025",
      publisherClientId: "publisher_fixture",
    },
  };
  const lab = createLab({
    db,
    Sessions,
    Tests,
    now: () => NOW,
    fleet: async () => {
      fleetCalls++;
      if (beforeAcquire && fleetCalls === 2) await beforeAcquire();
      return { remoteHostReads: false };
    },
    claimGate: async () => {
      claimCalls++;
      if (rejectClaims && claimCalls > 1)
        throw new vault.LabError("sold_reward_not_claimed");
      return {
        source: "synthetic_exact_claims",
        rewards: [{ benefitId: "fixture" }],
      };
    },
    clientFactory: () => ({
      prepare: async () => plan,
      disconnect: async (_target, options) => {
        during = await freshPool();
        await options.onPrepared(plan);
        deletes++;
        return { verified: true };
      },
    }),
  });
  return { lab, evidence: () => ({ claimCalls, deletes, during }) };
}

test("publisher test restores a claimed spent account after exactly one permitted attempt", async () => {
  const { lab, evidence } = await makeLab();
  const planned = await lab.prepare(
    { login: LOGIN, gameId: "515025", publisherClientId: "publisher_fixture" },
    "operator",
  );
  const result = await lab.execute(String(planned._id));
  assert.equal(result.state, "verified");
  assert.equal(result.active, false);
  assert.match(evidence().during.claimedNote, /^twitch-reuse-lab:/);
  assert.equal(evidence().deletes, 1);
  assert.ok(evidence().claimCalls >= 2);
  assert.deepEqual(await freshPool(), pool);
});

test("a failed final claim check restores the spent state before any publisher attempt", async () => {
  const { lab, evidence } = await makeLab({ rejectClaims: true });
  const planned = await lab.prepare(
    { login: LOGIN, gameId: "515025", publisherClientId: "publisher_fixture" },
    "operator",
  );
  const result = await lab.execute(String(planned._id));
  assert.equal(result.state, "failed");
  assert.equal(result.active, false);
  assert.equal(result.reason, "sold_reward_not_claimed");
  assert.equal(result.attemptAt, undefined);
  assert.equal(evidence().deletes, 0);
  assert.deepEqual(await freshPool(), pool);
});

test("a changed spent claim timestamp during capture planning prevents credential handoff", async () => {
  const externalAt = new Date("2026-12-16T07:59:00Z");
  let changed = false;
  const racing = createCaptureControl({
    db,
    Devices,
    Jobs,
    now: () => NOW,
    fleet: async () => {
      if (!changed) {
        changed = true;
        await updatePool({ claimedAt: externalAt });
      }
      return { remoteHostReads: false };
    },
    lab: { ready: async () => {} },
  });
  await racing.ready();
  assert.equal((await racing.enqueue([LOGIN])).results[0].success, true);
  await racing.setPaused(false);
  const response = await racing.poll({ exitIp: IP, version: "0.3.1" });
  assert.equal(response.command, "paused");
  assert.equal(response.job, undefined);
  const after = await freshPool();
  assert.equal(after.claimedNote, pool.claimedNote);
  assert.deepEqual(after.claimedAt, externalAt);
  assert.equal(after.clientSecret, pool.clientSecret);
});

test("a foreign claim change before publisher hold acquisition is preserved with no attempt", async () => {
  const externalAt = new Date("2026-12-16T07:59:00Z");
  const { lab, evidence } = await makeLab({
    beforeAcquire: () =>
      updatePool({
        claimedAt: externalAt,
        claimedNote: "external_operator_hold",
      }),
  });
  const planned = await lab.prepare(
    { login: LOGIN, gameId: "515025", publisherClientId: "publisher_fixture" },
    "operator",
  );
  const result = await lab.execute(String(planned._id));
  assert.equal(result.state, "failed");
  assert.equal(result.attemptAt, undefined);
  assert.equal(evidence().deletes, 0);
  const after = await freshPool();
  assert.equal(after.claimedNote, "external_operator_hold");
  assert.deepEqual(after.claimedAt, externalAt);
  assert.equal(after.clientSecret, pool.clientSecret);
});
