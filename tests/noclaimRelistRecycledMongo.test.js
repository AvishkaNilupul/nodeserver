const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Ledger = require("../models/UnclaimedAccount");
const Listing = require("../models/MarketplaceListing");
const DropSet = require("../models/DropSet");
const settings = require("../utils/settings");
const hosts = require("../utils/botHosts");
const inventory = require("../utils/twitchInventory");

mock.method(require("../utils/systemLog"), "logEvent", async () => {});
mock.method(
  require("../utils/poolUsageLog"),
  "recordPoolUsage",
  async () => {},
);
const engine = require("../utils/unclaimedAutoList");
const {
  countRecycledReuseAllowance,
} = require("../utils/recycledReusePreview");
let mem;
const claim = new Date("2026-12-16T00:00:00Z");
const old = new Date("2026-12-15T00:00:00Z");
const game = "Rainbow Six Siege";
const models = [Pool, Bot, Ledger, Listing, DropSet];

test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("noclaim-relist-recycled"));
  await Promise.all(models.map((m) => m.init()));
});
test.beforeEach(async () => {
  await Promise.all(models.map((m) => m.deleteMany({})));
});
test.after(async () => {
  mongoose.set("debug", false);
  await mongoose.disconnect();
  if (mem) await mem.stop();
  mock.restoreAll();
});

async function fixture(t, enabled, overrides = {}) {
  const p = await Pool.create({
    username: "Recycled",
    usernameLower: "recycled",
    clientSecret: "fixture-token",
    password: "fixture-password",
    status: "claimed",
    claimedNote: "noclaim-farm:" + game,
    claimedAt: claim,
    soldGames: ["overwatch"],
    ...overrides,
  });
  t.mock.method(settings, "getAutoFarm", () => ({
    noclaimRelistRecycled: enabled,
    unclaimedRetireSold: false,
    ggselEnabled: false,
    platiCategoryId: "",
  }));
  t.mock.method(settings, "getUnclaimedPricing", () => ({
    lots: false,
    floorUsd: 1,
  }));
  t.mock.method(settings, "gameCapFor", () => 0);
  t.mock.method(settings, "gameMarketsFor", () => ["gameflip"]);
  t.mock.method(
    require("../utils/unclaimedBundles"),
    "loadCatalog",
    async () => new Map(),
  );
  t.mock.method(hosts, "resolveHost", () => ({ id: "fixture" }));
  const path = "/fixture/bots/noclaim/1/Configuration/config.json";
  t.mock.method(hosts, "runShell", async () => ({ stdout: path }));
  t.mock.method(hosts, "readFiles", async () => ({
    [path]: {
      ok: true,
      text: JSON.stringify({
        FavouriteGames: [game],
        TwitchSettings: {
          TwitchUsers: [{ Login: p.username, ClientSecret: p.clientSecret }],
        },
      }),
    },
  }));
  const fetch = t.mock.method(inventory, "fetchInventory", async () => ({
    login: p.username,
    inProgress: [],
  }));
  // These tests use an existing queue head; publishing is never necessary.
  for (const method of [
    "gameflipPublish",
    "ggselPublish",
    "digisellerPublish",
  ]) {
    t.mock.method(require("../utils/marketplaces"), method, async () => {
      throw Error("unexpected marketplace call");
    });
  }
  return { p, fetch };
}

async function queueHead() {
  const set = await DropSet.create({
    name: "Fixture bundle",
    note: "Unclaimed auto-list",
    coverGame: game,
    price: 1,
    items: [{ itemKey: "reward|rainbow six siege", name: "Reward", game }],
  });
  await Listing.create({
    set: set._id,
    marketplace: "gameflip",
    externalId: "fixture-head",
    status: "active",
    origin: "unclaimed",
    accountLogin: "another-login",
  });
}

test("Mongo: off preserves the legacy six reads and does not read inventory", async (t) => {
  const { fetch } = await fixture(t, false);
  const reads = [];
  mongoose.set("debug", (collection, method, ...args) =>
    reads.push({ collection, method, args }),
  );
  try {
    const result = await engine.scanAndListPass();
    assert.equal(result.candidates, 0);
    assert.equal(fetch.mock.callCount(), 0);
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
  } finally {
    mongoose.set("debug", false);
  }
});

test("Mongo: different-game recycled account joins an existing queue with one ledger", async (t) => {
  const { p, fetch } = await fixture(t, true);
  await Bot.create({
    clientSecret: p.clientSecret,
    soldAt: old,
    soldBulkOrderId: "old-order",
  });
  await queueHead();
  fetch.mock.mockImplementation(async () => ({
    login: p.username,
    inProgress: [{ name: "Reward", game, percent: 100, claimed: false }],
  }));
  const result = await engine.scanAndListPass();
  assert.equal(result.listed, 1, JSON.stringify(result));
  const rows = await Ledger.find({ loginLower: "recycled" }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "listed");
  assert.equal(rows[0].game, game);
  assert.deepEqual((await Pool.findById(p._id).lean()).soldGames, [
    "overwatch",
  ]);
  assert.equal(await Listing.countDocuments(), 1);
});

for (const status of ["sold", "removed"]) {
  test(
    "Mongo: chunk A leaves an old " +
      status +
      " ledger byte-for-byte unchanged",
    async (t) => {
      const { p, fetch } = await fixture(t, true);
      const history = await Ledger.create({
        source: "noclaim",
        login: p.username,
        loginLower: "recycled",
        poolAccountId: String(p._id),
        status,
        soldAt: old,
        lastCheckedAt: old,
        manualListing: "old-listing",
      });
      const before = await Ledger.collection.findOne({ _id: history._id });
      assert.equal((await engine.scanAndListPass()).listed, 0);
      assert.equal(fetch.mock.callCount(), 0);
      assert.equal(await Ledger.countDocuments(), 1);
      assert.deepEqual(
        await Ledger.collection.findOne({ _id: history._id }),
        before,
      );
    },
  );
}

for (const [label, overrides] of [
  ["same game", { soldGames: ["rainbow six"] }],
  ["manual sold", { manualSold: true }],
  ["undated claim", { claimedAt: null }],
  ["foreign pool owner", { claimedNote: "rented to fixture" }],
]) {
  test("Mongo: enabled scan refuses " + label, async (t) => {
    const { fetch } = await fixture(t, true, overrides);
    assert.equal((await engine.scanAndListPass()).listed, 0);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(await Ledger.countDocuments(), 0);
  });
}

test("Mongo: current sale cannot be hidden by an older sold row", async (t) => {
  const { p, fetch } = await fixture(t, true);
  for (const soldAt of [new Date(claim.getTime() + 1), old]) {
    await Ledger.create({
      source: "noclaim",
      loginLower: "recycled",
      poolAccountId: String(p._id),
      status: "sold",
      soldAt,
    });
  }
  assert.equal((await engine.scanAndListPass()).candidates, 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await Ledger.countDocuments(), 2);
});

test("Mongo: preview has no writes and off has no reads", async (t) => {
  await fixture(t, true);
  const ops = [];
  mongoose.set("debug", (_collection, method) => ops.push(method));
  try {
    assert.equal((await countRecycledReuseAllowance({})).chunkA, 0);
    assert.deepEqual(ops, []);
    assert.deepEqual(
      await countRecycledReuseAllowance({ noclaimRelistRecycled: true }),
      {
        chunkA: 1,
        chunkB: 0,
        chunkC: null,
        historicalLedgersBlocked: 0,
      },
    );
    assert.deepEqual(ops.sort(), ["aggregate", "find", "find", "find"]);
  } finally {
    mongoose.set("debug", false);
  }
});
