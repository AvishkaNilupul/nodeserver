// Run outside the restricted sandbox. All IO edges are synthetic; only a
// temporary local Mongo is used. No Twitch / market / fleet requests.
process.env.MONGOMS_RUNTIME_DOWNLOAD = "false";
const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Module = require("node:module");
const Pool = require("../models/AvailableAccount"),
  Bot = require("../models/BotAccount");
const Ledger = require("../models/UnclaimedAccount"),
  Drop = require("../models/DropLog");
const ReuseTest = require("../models/TwitchReuseTest"),
  Sets = require("../models/DropSet");
const Holding = require("../models/NoclaimHolding"),
  Campaign = require("../models/TwitchCampaign");
const Listing = require("../models/MarketplaceListing");
const settings = require("../utils/settings"),
  reuse = require("../utils/disconnectedGameReuse");
const guard = require("../utils/soldGameGuard"),
  hosts = require("../utils/botHosts");
const integrity = require("../utils/fleetIntegrity"),
  pristine = require("../utils/pristineReserve");
mock.method(require("../utils/systemLog"), "logEvent", async () => {});
mock.method(
  require("../utils/poolUsageLog"),
  "recordPoolUsage",
  async () => {},
);
const brain = require("../utils/autoFarmer"),
  fleet = require("../utils/noclaimFleet");
const decide = require("../utils/farm2/steps/decide");
const nh = require("../utils/noclaimHoldings");
const models = [
  Pool,
  Bot,
  Ledger,
  Drop,
  ReuseTest,
  Sets,
  Holding,
  Campaign,
  Listing,
];
const sale = new Date("2026-12-10T00:00:00Z"),
  finished = new Date("2026-12-11T00:00:00Z");
const later = new Date("2026-12-12T00:00:00Z");
let mem, games, reads;
test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("disconnected-game-reuse"));
  await Promise.all(models.map((m) => m.init()));
});
test.beforeEach(async () => {
  // Raw collection cleanup is fixture teardown, including immutable histories.
  await Promise.all(models.map((m) => m.collection.deleteMany({})));
  games = ["overwatch"];
  reads = [];
  mock.method(settings, "getAutoFarm", () => ({
    reuseDisconnectedSoldGames: games,
    noclaimRelistRecycled: true,
    poolReserve: 0,
    noclaimShopEnabled: true,
  }));
  mock.method(integrity, "claimFence", async () => ({
    exclude: [],
    taken: new Map(),
  }));
  mock.method(integrity, "readNoclaimHomes", async () => new Map());
  mock.method(integrity, "reportFencedRows", async () => {});
  mock.method(pristine, "farmClaimFilter", async () => ({}));
  mock.method(pristine, "farmGuard", async () => ({ protect: 0 }));
  mock.method(pristine, "noteClaimed", () => {});
  mock.method(
    require("../utils/accountTwins"),
    "twinIndex",
    async () => new Map(),
  );
  nh.invalidate();
  mongoose.set("debug", (collection, method, query, projection) =>
    reads.push({ collection, method, query, projection }),
  );
});
test.afterEach(() => {
  mongoose.set("debug", false);
  mock.restoreAll();
});
test.after(async () => {
  await mongoose.disconnect();
  if (mem) await mem.stop();
});
async function fixture() {
  const p = await Pool.create({
    username: "Fixture",
    usernameLower: "fixture",
    twitchId: "123",
    clientSecret: "fixture-token",
    password: "fixture-password",
    status: "available",
    claimedNote: "recycled after Overwatch",
    soldGames: ["overwatch"],
    lastCheckStatus: "ok",
  });
  const set = await Sets.create({
    name: "Fixture OW",
    coverGame: "Overwatch",
    items: [{ name: "Reward", game: "Overwatch", itemKey: "reward|overwatch" }],
  });
  const b = await Bot.create({
    login: "Fixture",
    twitchId: "123",
    clientSecret: p.clientSecret,
    soldAt: sale,
    soldSetId: String(set._id),
    credPassword: "fixture-password",
    hasPassword: true,
  });
  await Ledger.collection.insertOne({
    source: "noclaim",
    poolAccountId: String(p._id),
    loginLower: "fixture",
    game: "Overwatch",
    status: "sold",
    soldAt: sale,
    cycleClosedAt: finished,
  });
  // Test fixture only. Runtime code never writes this model/collection.
  await ReuseTest.collection.insertOne({
    login: "fixture",
    poolId: p._id,
    state: "verified",
    active: false,
    reason: "disconnected_relink_delivery_pending",
    holdReleasedAt: finished,
    finishedAt: finished,
    plan: { target: { login: "Fixture", userId: "123" } },
    result: {
      verified: true,
      authorizationRemoved: true,
      otherAppsUnchanged: true,
      inventoryStable: true,
      linkDisconnected: true,
      after: { link: { game: "Overwatch", connected: false } },
    },
    reuseAllowed: false,
  });
  return { p: p.toObject(), b: b.toObject(), set: set.toObject() };
}
async function evidence(p, opts) {
  return reuse.evidenceFor(await reuse.loadEvidence([p], opts), p, "overwatch");
}
for (const [name, field, value] of [
  ["wrong game", "result.after.link.game", "Rust"],
  ["wrong login", "plan.target.login", "other"],
  ["wrong indexed login", "login", "other"],
  ["wrong pool", "poolId", new mongoose.Types.ObjectId()],
  ["wrong userId", "plan.target.userId", "456"],
  ["active", "active", true],
  ["unverified", "state", "pending"],
  ["no hold release", "holdReleasedAt", null],
  ["early finishedAt", "finishedAt", sale],
  ["invalid finishedAt", "finishedAt", "bad"],
  ...[
    "verified",
    "authorizationRemoved",
    "otherAppsUnchanged",
    "inventoryStable",
    "linkDisconnected",
  ].map((f) => [f + " false", "result." + f, false]),
])
  test("Mongo rejects " + name, async () => {
    const { p } = await fixture();
    await ReuseTest.collection.updateOne(
      { login: "fixture" },
      { $set: { [field]: value } },
    );
    assert.equal(await evidence(p), null);
  });
test("Mongo reads CLOSED sale cycles and requires a new test after a second sale", async () => {
  const { p, b } = await fixture();
  assert.ok(await evidence(p));
  await Drop.collection.insertOne({
    account: b._id,
    login: "fixture",
    game: "Overwatch",
    soldAt: later,
    benefitId: "cycle2",
  });
  assert.equal(await evidence(p), null);
  await ReuseTest.collection.updateOne(
    { login: "fixture" },
    { $set: { finishedAt: new Date(+later + 1) } },
  );
  assert.ok(await evidence(p));
  await Ledger.collection.insertOne({
    source: "noclaim",
    poolAccountId: String(p._id),
    loginLower: "fixture",
    game: "Overwatch",
    status: "sold",
    soldAt: new Date(+later + 2),
    cycleClosedAt: new Date(+later + 3),
  });
  assert.equal(await evidence(p), null);
});
test("Mongo newest bot sale is game scoped; unknown/missing sale dates fail closed", async () => {
  const { p, b, set } = await fixture();
  await Bot.updateOne({ _id: b._id }, { $set: { soldAt: later } });
  assert.equal(await evidence(p), null);
  await Sets.updateOne(
    { _id: set._id },
    {
      $set: {
        coverGame: "Rust",
        items: [{ game: "Rust", itemKey: "reward|rust" }],
      },
    },
  );
  assert.ok(await evidence(p));
  await Ledger.collection.updateOne(
    { loginLower: "fixture" },
    { $unset: { soldAt: "" } },
  );
  assert.equal(await evidence(p), null);
});
test("Mongo newer linked twin vetoes; updatedAt cannot refresh an older lastSeenAt", async () => {
  const { p } = await fixture();
  // BotAccount.clientSecret is unique, so a renamed twin shares the Twitch id
  // and login history, not the token.
  const twin = await Bot.create({
    login: "old-name",
    clientSecret: "old-fixture-token",
    twitchId: "123",
  });
  await Drop.collection.insertOne({
    account: twin._id,
    login: "old-name",
    game: "Overwatch",
    connected: true,
    lastSeenAt: later,
  });
  assert.equal(await evidence(p), null);
  await Drop.collection.updateOne(
    { account: twin._id },
    { $set: { lastSeenAt: sale, updatedAt: later } },
  );
  assert.ok(await evidence(p));
});
function testReads() {
  return reads.filter(
    (r) => r.collection === ReuseTest.collection.name && r.method === "find",
  );
}
test("Mongo one projected batch per managed claim and farm2 count, no sale/history writes", async () => {
  const { p } = await fixture();
  const before = await Ledger.find({}).lean();
  const beforeTest = await ReuseTest.find({}).lean();
  reads = [];
  assert.equal(await decide.recycledPoolCount("Overwatch"), 1);
  assert.equal(testReads().length, 1);
  reads = [];
  const out = await brain.claimPoolAccounts(
    1,
    "auto-farm: Overwatch (fixture)",
    { preferGame: "Overwatch", recycledOnly: true },
  );
  assert.equal(out.length, 1);
  assert.equal(String(out[0]._id), String(p._id));
  assert.equal(testReads().length, 1);
  assert.deepEqual((await Pool.findById(p._id).lean()).soldGames, [
    "overwatch",
  ]);
  assert.deepEqual(await Ledger.find({}).lean(), before);
  assert.deepEqual(await ReuseTest.find({}).lean(), beforeTest);
});
test("Mongo no-claim spendable/claim compose proof with password, ledger and fleet fences", async () => {
  const { p } = await fixture();
  reads = [];
  assert.equal((await fleet.spendable("Overwatch")).spendable, 1);
  assert.equal(testReads().length, 1);
  reads = [];
  assert.equal((await fleet.claimForGame("Overwatch", 1)).length, 1);
  assert.equal(testReads().length, 1);
  await Pool.updateOne({ _id: p._id }, { $set: { status: "available" } });
  await Ledger.collection.insertOne({
    source: "noclaim",
    poolAccountId: String(p._id),
    loginLower: "fixture",
    status: "manual",
  });
  assert.equal((await fleet.claimForGame("Overwatch", 1)).length, 0);
});
test("Mongo OFF claim paths exclude recycled sold game with zero added evidence/history reads", async () => {
  await fixture();
  games = [];
  reads = [];
  assert.equal(await decide.recycledPoolCount("Overwatch"), 0);
  assert.equal(
    (
      await brain.claimPoolAccounts(1, "auto-farm: Overwatch (fixture)", {
        preferGame: "Overwatch",
      })
    ).length,
    0,
  );
  assert.equal((await fleet.spendable("Overwatch")).spendable, 0);
  assert.equal((await fleet.claimForGame("Overwatch", 1)).length, 0);
  assert.equal(testReads().length, 0);
  assert.equal(
    reads.filter((r) =>
      [Bot.collection.name, Drop.collection.name].includes(r.collection),
    ).length,
    0,
  );
});
test("Mongo stock excludes OLD awards and undated awards BEFORE counting, other games survive", async () => {
  const { p, b, set } = await fixture();
  await Drop.collection.insertMany([
    {
      account: b._id,
      game: "Overwatch",
      itemKey: "reward|overwatch",
      benefitId: "old",
      count: 10,
      awardedAt: sale,
    },
    {
      account: b._id,
      game: "Overwatch",
      itemKey: "reward|overwatch",
      benefitId: "unknown",
      count: 10,
    },
    {
      account: b._id,
      game: "Overwatch",
      itemKey: "reward|overwatch",
      benefitId: "new",
      count: 1,
      awardedAt: later,
    },
    {
      account: b._id,
      game: "Rust",
      itemKey: "reward|rust",
      benefitId: "rust",
      count: 3,
      awardedAt: sale,
    },
  ]);
  const ctx = await guard.prepareReuseContext([b._id], set);
  const rows = await Drop.aggregate([{ $match: guard.reuseStockMatch(ctx) }]);
  assert.deepEqual(rows.map((r) => r.benefitId).sort(), ["new", "rust"]);
  const before = await Drop.find({}).lean();
  assert.equal((await guard.sameGameTakenAccounts([b._id], set)).size, 0);
  assert.deepEqual(await Drop.find({}).lean(), before);
  assert.ok(reuse.evidenceFor(ctx, p, "Overwatch"));
});
test("Mongo no-claim holding waves need post-finishedAt earning proof", async () => {
  const { p } = await fixture();
  await Pool.updateOne(
    { _id: p._id },
    {
      $set: {
        status: "claimed",
        claimedAt: later,
        claimedNote: "noclaim-farm:Overwatch",
      },
    },
  );
  await Campaign.create([
    { campaignId: "old", name: "Old", game: "Overwatch", startAt: sale },
    { campaignId: "new", name: "New", game: "Overwatch", startAt: later },
  ]);
  await Holding.create({
    loginLower: "fixture",
    login: "Fixture",
    poolAccountId: String(p._id),
    inConfig: true,
    items: [
      {
        itemKey: "reward|overwatch",
        game: "Overwatch",
        qty: 5,
        waves: [
          { campaign: "Old", qty: 3 },
          { campaign: "New", qty: 2 },
        ],
      },
      { itemKey: "unknown|overwatch", game: "Overwatch", qty: 7 },
      { itemKey: "reward|rust", game: "Rust", qty: 1 },
    ],
    readAt: new Date(),
  });
  mock.method(
    require("../utils/listedLogins"),
    "loginsOnActiveListings",
    async () => new Set(),
  );
  reads = [];
  const base = await nh.snapshotBase({ force: true });
  assert.equal(testReads().length, 1);
  assert.deepEqual(
    base.holdings[0].items.map((i) => [i.itemKey, i.qty]),
    [
      ["reward|overwatch", 2],
      ["reward|rust", 1],
    ],
  );
  assert.equal(nh.freeReason(base.holdings[0], base, "overwatch"), "");
});
test("Mongo preview explicit game list measures available/claimed without changing settings", async () => {
  const { p } = await fixture();
  games = [];
  const preview =
    require("../utils/recycledReusePreview").countRecycledReuseAllowance;
  const off = await preview({});
  assert.deepEqual(off.chunkC, {});
  const out = await preview({}, ["overwatch"]);
  assert.deepEqual(out.chunkC, { overwatch: { available: 1, claimed: 0 } });
  await Pool.updateOne({ _id: p._id }, { $set: { status: "claimed" } });
  assert.deepEqual((await preview({}, ["Overwatch"])).chunkC, {
    overwatch: { available: 0, claimed: 1 },
  });
  assert.deepEqual(games, []);
});

test("Mongo operator consumes one evidence batch, keeps existing mover and OFF excludes it", async () => {
  const { p } = await fixture();
  const renter = {
    _id: new mongoose.Types.ObjectId(),
    username: "holder",
    botHost: "fixture",
    botFile: "fixture.json",
    maxAccounts: 10,
  };
  const stack = {
    host: "fixture",
    file: "fixture.json",
    remaining: 10,
    accounts: 0,
    running: true,
  };
  mock.method(require("../models/Renter"), "findOne", async () => renter);
  mock.method(
    require("../models/RenterAccount"),
    "countDocuments",
    async () => 0,
  );
  mock.method(hosts, "resolveHost", () => ({ id: "fixture" }));
  mock.method(hosts, "dockerPs", async () => ({
    fixture: { state: "running" },
  }));
  let moves = 0;
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename.endsWith("/utils/operatorFarm.js")) {
      if (request === "../routes/renterAdminRoutes")
        return {
          rentalStackOptions: async () => ({ bots: [stack] }),
          usableForHolder: () => true,
          gatherPoolEligibility: async () => ({
            eligible: await Pool.find({ status: "available" }).lean(),
          }),
          movePoolAccountToRenter: async (_r, _h, doc) => {
            moves++;
            return doc.username;
          },
        };
      if (request === "../routes/botConfigRoutes")
        return {
          containerForFile: () => "fixture",
          restartConfigContainer: async () => {},
        };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const operator = require("../utils/operatorFarm");
    games = [];
    reads = [];
    await assert.rejects(
      operator.farmFreshAccounts({ game: "Overwatch", days: 1 }),
      /No eligible pristine/,
    );
    assert.equal(testReads().length, 0);
    assert.equal(moves, 0);
    games = ["overwatch"];
    reads = [];
    assert.equal(
      (await operator.farmFreshAccounts({ game: "Overwatch", days: 1 })).added
        .length,
      1,
    );
    assert.equal(testReads().length, 1);
    assert.equal(moves, 1);
    assert.deepEqual((await Pool.findById(p._id).lean()).soldGames, [
      "overwatch",
    ]);
  } finally {
    Module._load = originalLoad;
  }
});

test("Mongo reservation stamps only new awards and uses ONE proof batch across pre/post checks", async () => {
  const { b, set } = await fixture();
  mock.method(require("../models/SkinAccount"), "find", () => ({
    select() {
      return this;
    },
    lean: async () => [],
  }));
  await Drop.collection.insertMany([
    {
      account: b._id,
      login: "fixture",
      game: "Overwatch",
      itemKey: "reward|overwatch",
      benefitId: "old",
      count: 10,
      awardedAt: sale,
      soldAt: null,
    },
    {
      account: b._id,
      login: "fixture",
      game: "Overwatch",
      itemKey: "reward|overwatch",
      benefitId: "new",
      count: 1,
      awardedAt: later,
      soldAt: null,
    },
  ]);
  reads = [];
  assert.equal(
    await require("../utils/dropReservation").reserveSetOnAccount(b._id, set, {
      soldToUsername: "fixture-buyer",
    }),
    true,
  );
  assert.equal(testReads().length, 1);
  assert.equal((await Drop.findOne({ benefitId: "old" }).lean()).soldAt, null);
  assert.ok((await Drop.findOne({ benefitId: "new" }).lean()).soldAt);
  assert.equal(
    (await guard.sameGameTakenAccounts([b._id], set)).has(String(b._id)),
    true,
  );
});

// Replace the existing inventory IO edge while loading the engine. This does
// not import any Twitch utility from this test or permit a request to escape.
function inventoryEngine(inventory) {
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (
      parent?.filename.endsWith("/utils/unclaimedAutoList.js") &&
      request === "./twitchInventory"
    )
      return {
        fetchInventory: async () => inventory,
      };
    return original.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve("../utils/unclaimedAutoList")];
    return require("../utils/unclaimedAutoList");
  } finally {
    Module._load = original;
  }
}
test("Mongo actual lister admits same-game proof in ONE batch; OFF retains six legacy reads", async () => {
  const { p } = await fixture();
  await Pool.updateOne(
    { _id: p._id },
    {
      $set: {
        status: "claimed",
        claimedAt: later,
        claimedNote: "noclaim-farm:Overwatch",
      },
    },
  );
  const path = "/fixture/bots/noclaim/1/Configuration/config.json";
  mock.method(hosts, "resolveHost", () => ({ id: "fixture" }));
  mock.method(hosts, "runShell", async () => ({ stdout: path }));
  mock.method(hosts, "readFiles", async () => ({
    [path]: {
      ok: true,
      text: JSON.stringify({
        FavouriteGames: ["Overwatch"],
        TwitchSettings: {
          TwitchUsers: [
            { Login: "Fixture", Id: "123", ClientSecret: p.clientSecret },
          ],
        },
      }),
    },
  }));
  mock.method(settings, "getUnclaimedPricing", () => ({ lots: false }));
  mock.method(settings, "gameCapFor", () => 0);
  const engine = inventoryEngine({
    login: "Fixture",
    twitchId: "123",
    inProgress: [],
  });
  reads = [];
  assert.equal((await engine.scanAndListPass()).candidates, 1);
  assert.equal(testReads().length, 1);
  games = [];
  reads = [];
  assert.equal((await engine.scanAndListPass()).candidates, 0);
  assert.equal(testReads().length, 0);
  // Chunk A remains on, so this is its existing five reads. Fully OFF uses
  // soldMapForSecrets' extra pool read (covered by the A suite too).
  mock.method(settings, "getAutoFarm", () => ({
    reuseDisconnectedSoldGames: [],
    noclaimRelistRecycled: false,
    // The retire pass is its own (unchanged) feature; keep it out of this
    // read-shape check as the A suite does.
    unclaimedRetireHandovers: false,
    unclaimedRetireSold: false,
  }));
  reads = [];
  assert.equal((await engine.scanAndListPass()).candidates, 0);
  assert.deepEqual(
    reads.map((r) => [r.collection, r.method]),
    [
      [Pool.collection.name, "find"],
      [Ledger.collection.name, "find"],
      [Bot.collection.name, "find"],
      [Pool.collection.name, "find"],
      [Ledger.collection.name, "find"],
      [Ledger.collection.name, "distinct"],
    ],
  );
});
test("Mongo live no-claim inventory keeps only post-test campaigns, not observation times", async () => {
  const { p } = await fixture();
  await Campaign.create([
    { campaignId: "old", name: "Old", game: "Overwatch", startAt: sale },
    { campaignId: "new", name: "New", game: "Overwatch", startAt: later },
  ]);
  const inProgress = [
    {
      name: "Old",
      game: "Overwatch",
      campaign: "Old",
      campaignId: "old",
      percent: 100,
      claimed: false,
    },
    {
      name: "New",
      game: "Overwatch",
      campaign: "New",
      campaignId: "new",
      percent: 100,
      claimed: false,
    },
    { name: "Undated", game: "Overwatch", percent: 100, claimed: false },
    { name: "Other", game: "Rust", percent: 100, claimed: false },
  ];
  const engine = inventoryEngine({
    login: "Fixture",
    twitchId: "123",
    inProgress,
  });
  mock.method(hosts, "resolveHost", () => ({ id: "fixture" }));
  reads = [];
  const out = await engine.inventoryForCandidate({
    source: "noclaim",
    login: "Fixture",
    twitchId: "123",
    clientSecret: p.clientSecret,
  });
  assert.deepEqual(
    out.sellable.map((d) => d.name),
    ["New", "Other"],
  );
  assert.equal(testReads().length, 1);
});

test("Mongo missing bot/drop sale dates cannot hide behind a valid closed-cycle sale", async () => {
  const { p, b } = await fixture();
  await Bot.collection.updateOne({ _id: b._id }, { $unset: { soldAt: "" } });
  assert.equal(await evidence(p), null);
  await Bot.collection.updateOne({ _id: b._id }, { $set: { soldAt: sale } });
  await Drop.collection.insertOne({
    account: b._id,
    login: "fixture",
    game: "Overwatch",
    benefitId: "undated-sale",
    soldSetId: "old-sale",
  });
  assert.equal(await evidence(p), null);
});

test("Mongo pre-reserved delivery ignores old tags but requires new own copies", async () => {
  const { b, set } = await fixture();
  await Drop.collection.insertMany([
    {
      account: b._id,
      login: "fixture",
      game: "Overwatch",
      itemKey: "old|overwatch",
      benefitId: "old-sale",
      soldAt: sale,
      soldSetId: String(new mongoose.Types.ObjectId()),
      soldToUsername: "old-buyer",
      awardedAt: sale,
      count: 1,
    },
    {
      account: b._id,
      login: "fixture",
      game: "Overwatch",
      itemKey: "reward|overwatch",
      benefitId: "unit",
      soldAt: later,
      soldSetId: String(set._id),
      soldToUsername: "new-market",
      awardedAt: later,
      count: 1,
    },
  ]);
  assert.equal((await guard.foreignHeldUnitAccounts([b._id], set)).size, 0);
  await Drop.collection.updateOne(
    { benefitId: "unit" },
    { $set: { awardedAt: sale } },
  );
  assert.equal(
    (await guard.foreignHeldUnitAccounts([b._id], set)).has(String(b._id)),
    true,
  );
});
