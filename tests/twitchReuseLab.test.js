"use strict";
process.env.CRED_SECRET = "synthetic_test_key_never_production";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Sessions = require("../models/TwitchSession");
const Tests = require("../models/TwitchReuseTest");
const { createLab } = require("../utils/twitchReuseLab");
const { createClient } = require("../utils/twitchConnections");
const vault = require("../utils/twitchSessionVault");
const box = require("../utils/secretBox");
let mongo, db, lab, state, pool, clock;
const TOKEN = "synthetic_farm_123456789012345";
const WEB = "synthetic_web_1234567890123456";
const LOGIN = "fixture_login";
const jar = () => [
  {
    name: "auth-token",
    value: WEB,
    domain: ".twitch.tv",
    path: "/",
    expirationDate: 2200000000,
    secure: true,
  },
  { name: "login", value: LOGIN, domain: ".twitch.tv", path: "/" },
];
const target = {
  login: LOGIN,
  gameId: "515025",
  publisherClientId: "publisher_123",
};
const fleet = async () => {
  state.fleetCalls++;
  if (state.fleetFailsAt === state.fleetCalls)
    throw new vault.LabError("fleet_unreadable");
  return { configs: 75, hits: 0 };
};
const clientFactory = (options) =>
  createClient({
    ...options,
    request: async (req) => {
      if (state.failRead && req.method !== "DELETE")
        throw new Error("secret " + WEB);
      if (req.url.endsWith("/validate"))
        return {
          status: 200,
          body: {
            user_id: "123456",
            login: LOGIN,
            client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko",
          },
        };
      if (req.method === "DELETE") {
        state.deletes++;
        state.removed = true;
        if (state.timeout) throw new Error("secret " + WEB);
        if (state.markerCheck) await state.markerCheck();
        return { status: 204, body: "" };
      }
      const user = { id: "123456", login: LOGIN };
      const query = JSON.parse(req.body).query;
      if (query.includes("clientAuthorizations"))
        user.clientAuthorizations = [
          ...(!state.removed
            ? [{ clientID: "publisher_123", clientName: "Blizzard Battle.Net" }]
            : []),
          { clientID: "other_app", clientName: "Twitch for TV" },
        ];
      else
        user.inventory = {
          gameEventDrops: [1, 2].map((i) => ({
            id: "drop_" + i,
            game: null,
            benefit: { game: { id: "515025", displayName: "Overwatch 2" } },
            isConnected: state.unknownState
              ? null
              : !(state.removed && !state.lag),
          })),
        };
      return { status: 200, body: { data: { currentUser: user } } };
    },
  });
test.before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await mongoose.connect(mongo.getUri());
  db = mongoose.connection.db;
  await Promise.all([Sessions.init(), Tests.init()]);
});
test.after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of await db.listCollections().toArray())
    if (c.name !== "system.indexes") await db.collection(c.name).deleteMany({});
  state = { deletes: 0, removed: false, fleetCalls: 0 };
  clock = new Date("2026-12-15T16:00:00Z");
  pool = {
    username: LOGIN,
    usernameLower: LOGIN,
    twitchId: "123456",
    clientSecret: TOKEN,
    status: "available",
    claimedAt: null,
    claimedNote: "",
    soldGames: [],
    usageHistory: [],
  };
  pool._id = (
    await db.collection("availableaccounts").insertOne(pool)
  ).insertedId;
  lab = createLab({
    db,
    Sessions,
    Tests,
    fleet,
    clientFactory,
    claimGate: async () => {
      state.claimCalls = (state.claimCalls || 0) + 1;
      if (state.claimDenied)
        throw new vault.LabError("sold_reward_not_claimed");
      return { source: "synthetic_claim_fixture", rewards: [] };
    },
    now: () => clock,
    validate: async (_token, expected) => {
      assert.equal(expected.userId, "123456");
      return expected;
    },
  });
});
async function imported() {
  return lab.importJars({ login: LOGIN, cookies: jar() });
}
async function prepared() {
  await imported();
  return lab.prepare(target, "operator");
}
function clean(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(WEB));
  assert.ok(!text.includes(TOKEN));
  assert.ok(!text.includes("enc:v1:"));
}

test("vault encrypts cookies and returns metadata only", async () => {
  const result = await imported();
  assert.equal(result.results[0].success, true);
  clean(result);
  const stored = await Sessions.findOne({ login: LOGIN })
    .select("+jarCipher")
    .lean();
  assert.ok(stored.jarCipher.startsWith("enc:v1:"));
  assert.ok(!stored.jarCipher.includes(WEB));
  assert.equal(JSON.parse(box.decrypt(stored.jarCipher))[0].value, WEB);
  assert.equal(
    (await Sessions.findOne({ login: LOGIN }).lean()).jarCipher,
    undefined,
  );
  clean(await lab.listSessions());
});
test("harvester keyed export imports with verified numeric identity", async () => {
  const r = await lab.importJars({
    jars: { [LOGIN]: { cookies: jar(), capturedAt: "2026-12-15T12:00:00Z" } },
  });
  assert.equal(r.results[0].success, true);
  assert.equal(r.results[0].session.userId, "123456");
});
test("login mismatches and non-Twitch cookies fail without storing anything", async () => {
  let cookies = jar();
  cookies[1].value = "wrong_login";
  assert.equal(
    (await lab.importJars({ login: LOGIN, cookies })).results[0].error,
    "cookie_login_mismatch",
  );
  cookies = jar();
  cookies[0].domain = "twitch.tv.evil.test";
  assert.equal(
    (await lab.importJars({ login: LOGIN, cookies })).results[0].error,
    "invalid_cookie_domain",
  );
  assert.equal(await Sessions.countDocuments(), 0);
});
test("inspection resolves benefit games and keeps disconnected flags explicit", async () => {
  await imported();
  let r = await lab.inspect(LOGIN);
  assert.equal(r.games[0].gameId, "515025");
  state.removed = true;
  r = await lab.inspect(LOGIN);
  assert.equal(r.games[0].connected, false);
  clean(r);
});
test("one full test saves its marker before DELETE, verifies, releases exact hold and preserves soldGames", async () => {
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { soldGames: ["overwatch"] } });
  await db.collection("unclaimedaccounts").insertOne({
    login: LOGIN,
    status: "sold",
    game: "Overwatch",
    soldAt: new Date("2026-09-06"),
  });
  const job = await prepared();
  assert.equal(state.deletes, 0);
  state.markerCheck = async () => {
    const saved = await Tests.findById(job._id).lean();
    assert.ok(saved.attemptAt);
    assert.equal(saved.plan.before.link.inventoryDropIds.length, 2);
    const held = await db
      .collection("availableaccounts")
      .findOne({ _id: pool._id });
    assert.equal(held.status, "claimed");
  };
  const result = await lab.execute(String(job._id));
  assert.equal(result.state, "verified");
  assert.equal(result.reuseAllowed, false);
  assert.equal(result.active, false);
  assert.equal(state.deletes, 1);
  clean(result);
  const after = await db
    .collection("availableaccounts")
    .findOne({ _id: pool._id });
  assert.equal(after.status, "available");
  assert.equal(after.claimedNote, "");
  assert.deepEqual(after.soldGames, ["overwatch"]);
  assert.equal(after.clientSecret, TOKEN);
  await assert.rejects(lab.execute(String(job._id)), /test_already_started/);
  assert.equal(state.deletes, 1);
});
test("concurrent execute clicks can produce only one DELETE", async () => {
  const job = await prepared();
  const results = await Promise.allSettled([
    lab.execute(String(job._id)),
    lab.execute(String(job._id)),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(state.deletes, 1);
});
test("unique active-test index rejects duplicate plans", async () => {
  await prepared();
  await assert.rejects(
    lab.prepare(target, "operator"),
    (e) => e.code === 11000,
  );
});
test("delayed inventory retains hold and read-only recheck finishes it", async () => {
  const job = await prepared();
  state.lag = true;
  const r = await lab.execute(String(job._id));
  assert.equal(r.state, "awaiting_verify");
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "claimed",
  );
  state.lag = false;
  assert.equal((await lab.recheck(String(job._id))).state, "verified");
  assert.equal(state.deletes, 1);
});
test("ambiguous transport never retries and can recover using reads", async () => {
  const job = await prepared();
  state.timeout = true;
  const r = await lab.execute(String(job._id));
  assert.equal(r.result.accepted, null);
  clean(r);
  await assert.rejects(lab.execute(String(job._id)), /test_already_started/);
  await lab.recheck(String(job._id));
  assert.equal(state.deletes, 1);
});
test("restart after attempt marker uses persisted evidence and cannot execute again", async () => {
  const job = await prepared();
  const id = String(job._id);
  await Tests.updateOne(
    { _id: id },
    {
      $set: { state: "executing", attemptAt: new Date("2026-12-15T15:40:00Z") },
    },
  );
  await Tests.collection.updateOne(
    { _id: job._id },
    { $set: { updatedAt: new Date("2026-12-15T15:40:00Z") } },
  );
  state.removed = true;
  await assert.rejects(lab.execute(id), /test_already_started/);
  assert.equal((await lab.recheck(id)).state, "verified");
  assert.equal(state.deletes, 0);
});
test("fresh custody rejects an account listed after preparing", async () => {
  const job = await prepared();
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { listed: true } });
  const r = await lab.execute(String(job._id));
  assert.equal(r.state, "failed");
  assert.equal(state.deletes, 0);
});
test("a fleet failure under hold restores original claim fields", async () => {
  const job = await prepared();
  state.fleetFailsAt = 3;
  const r = await lab.execute(String(job._id));
  assert.equal(r.state, "failed");
  assert.ok(r.holdReleasedAt);
  assert.equal(state.deletes, 0);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("changed external hold cannot be overwritten on release", async () => {
  const job = await prepared();
  state.lag = true;
  await lab.execute(String(job._id));
  await db
    .collection("availableaccounts")
    .updateOne(
      { _id: pool._id },
      { $set: { claimedNote: "external_owner_hold" } },
    );
  await assert.rejects(
    lab.close(String(job._id)),
    /hold_changed_requires_review/,
  );
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .claimedNote,
    "external_owner_hold",
  );
});
test("import and delete cannot replace a session used by an active job", async () => {
  await prepared();
  assert.equal(
    (await imported()).results[0].error,
    "active_test_blocks_import",
  );
  await assert.rejects(lab.removeSession(LOGIN), /active_test_blocks_delete/);
});
test("expired plans and changed session version cannot execute", async () => {
  const job = await prepared();
  clock = new Date(clock.getTime() + 16 * 60000);
  await assert.rejects(lab.execute(String(job._id)), /plan_expired/);
  assert.equal(state.deletes, 0);
  clock = new Date("2026-12-15T16:00:00Z");
  await Sessions.updateOne(
    { login: LOGIN },
    { $set: { version: "new_version" } },
  );
  assert.equal((await lab.execute(String(job._id))).state, "failed");
  assert.equal(state.deletes, 0);
});
test("closing an unresolved test releases its hold without enabling reuse", async () => {
  const job = await prepared();
  state.lag = true;
  await lab.execute(String(job._id));
  const r = await lab.close(String(job._id));
  assert.equal(r.state, "closed_unresolved");
  assert.equal(r.reuseAllowed, false);
  assert.equal(r.active, false);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
for (const [name, collection, doc] of [
  [
    "pool twins",
    "availableaccounts",
    { usernameLower: "twin", clientSecret: TOKEN },
  ],
  [
    "listing unit",
    "marketplacelistings",
    { status: "active", units: [{ login: LOGIN }] },
  ],
  ["listed stock", "unclaimedaccounts", { login: LOGIN, status: "listed" }],
  ["renter lease", "renteraccounts", { login: LOGIN }],
  ["rent-farm order", "farmserviceorders", { accounts: [{ login: LOGIN }] }],
  [
    "bot assignment",
    "botaccounts",
    { login: LOGIN, configFile: "config_1.json" },
  ],
  [
    "market reservation",
    "droplogs",
    { login: LOGIN, soldAt: new Date(), soldToUsername: "g2g" },
  ],
  [
    "pending buyer delivery",
    "droplogs",
    {
      login: LOGIN,
      soldAt: new Date(),
      soldToUsername: "buyer",
      connected: false,
    },
  ],
  [
    "unknown sold ownership scope",
    "unclaimedaccounts",
    {
      login: LOGIN,
      status: "sold",
      soldAt: new Date("2026-09-01"),
      game: "Other Game",
    },
  ],
  [
    "recent sold access",
    "unclaimedaccounts",
    {
      login: LOGIN,
      status: "sold",
      soldAt: new Date("2026-12-14"),
      game: "Overwatch",
    },
  ],
])
  test("custody blocks " + name, async () => {
    await imported();
    await db.collection(collection).insertOne(doc);
    await assert.rejects(lab.prepare(target, "operator"), /custody_blocked/);
    assert.equal(state.deletes, 0);
  });
test("default reuse lifecycle uses server assignment custody without Pi or host reads", async () => {
  await imported();
  const local = createLab({
    db,
    Sessions,
    Tests,
    clientFactory,
    now: () => clock,
  });
  const plan = await local.prepare(target, "operator");
  assert.equal(plan.custody.fleet.source, "server_assignment_ledger");
  assert.equal(plan.custody.fleet.remoteHostReads, false);
  const result = await local.execute(String(plan._id));
  assert.equal(result.result.verified, true);
  assert.equal(result.active, false);
  assert.equal(state.deletes, 1);
  assert.equal(state.fleetCalls, 0);
});

test("sold claims are checked at prepare and again under the exact hold before DELETE", async () => {
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { soldGames: ["overwatch"] } });
  await db
    .collection("unclaimedaccounts")
    .insertOne({
      login: LOGIN,
      status: "sold",
      game: "Overwatch",
      soldAt: new Date("2026-09-01"),
    });
  const j = await prepared();
  assert.equal(state.claimCalls, 1);
  state.claimDenied = true;
  const r = await lab.execute(String(j._id));
  assert.equal(state.deletes, 0);
  assert.equal(state.claimCalls, 2);
  assert.equal(r.reason, "sold_reward_not_claimed");
  assert.equal(r.active, false);
  assert.ok(r.holdReleasedAt);
  assert.equal(
    (await db.collection("availableaccounts").findOne({ _id: pool._id }))
      .status,
    "available",
  );
});
test("eight-day-old fulfilled Overwatch sales qualify under the seven-day rule", async () => {
  await db
    .collection("availableaccounts")
    .updateOne({ _id: pool._id }, { $set: { soldGames: ["overwatch"] } });
  await db
    .collection("unclaimedaccounts")
    .insertOne({
      login: LOGIN,
      status: "sold",
      game: "Overwatch",
      soldAt: new Date(clock.getTime() - 8 * 86400000),
    });
  const j = await prepared();
  assert.equal(j.custody.claims.source, "synthetic_claim_fixture");
  assert.equal((await lab.execute(String(j._id))).state, "verified");
});
