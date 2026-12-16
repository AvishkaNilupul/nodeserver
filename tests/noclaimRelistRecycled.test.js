const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  noclaimRelistEligibility: eligibility,
} = require("../utils/noclaimRelistEligibility");
const {
  countRecycledReuseAllowance,
} = require("../utils/recycledReusePreview");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Ledger = require("../models/UnclaimedAccount");
const Listing = require("../models/MarketplaceListing");
const settings = require("../utils/settings");
const hosts = require("../utils/botHosts");
const inventory = require("../utils/twitchInventory");
const engine = require("../utils/unclaimedAutoList");

const claim = new Date("2026-12-16T00:00:00Z");
const old = new Date("2026-12-15T00:00:00Z");
const newer = new Date("2026-12-17T00:00:00Z");
const pool = (over = {}) => ({
  _id: "pool-id",
  username: "recycled",
  clientSecret: "fixture-token",
  password: "fixture-password",
  status: "claimed",
  claimedNote: "noclaim-farm:Rainbow Six Siege",
  claimedAt: claim,
  soldGames: ["overwatch"],
  ...over,
});
const check = (over = {}) =>
  eligibility({ pool: pool(), game: "Rainbow Six Siege", ...over });

const cases = [
  ["different sold game", {}, true],
  ["fresh account", { pool: pool({ soldGames: [] }) }, true],
  ["missing pool", { pool: null }, false],
  ["manual sold", { pool: pool({ manualSold: true }) }, false],
  ["same game", { game: "Overwatch" }, false],
  ["keyword covers full game", { game: "Overwatch 2" }, false],
  [
    "full game covers keyword",
    { pool: pool({ soldGames: ["rainbow six siege"] }), game: "rainbow six" },
    false,
  ],
  [
    "normalized punctuation",
    { pool: pool({ soldGames: ["RAINBOW-SIX SIEGE"] }) },
    false,
  ],
  ["unknown game", { game: "" }, false],
  ["missing claim time", { pool: pool({ claimedAt: null }) }, false],
  ["invalid claim time", { pool: pool({ claimedAt: "bad" }) }, false],
  ["sold note", { pool: pool({ claimedNote: "sold elsewhere" }) }, false],
  ["malformed sold games", { pool: pool({ soldGames: "overwatch" }) }, false],
  ["unknown sold game", { pool: pool({ soldGames: [""] }) }, false],
  ["old bot sale", { botSales: [{ soldAt: old }] }, true],
  [
    "old bulk marker",
    { botSales: [{ soldAt: old, soldBulkOrderId: "old-order" }] },
    true,
  ],
  [
    "old reseller marker",
    { botSales: [{ soldAt: old, resellerId: "old-owner" }] },
    false,
  ],
  [
    "old bot sale on a row never recycled",
    { pool: pool({ soldGames: [] }), botSales: [{ soldAt: old }] },
    false,
  ],
  [
    "old bulk sale on a row never recycled",
    {
      pool: pool({ soldGames: [] }),
      botSales: [{ soldAt: old, soldBulkOrderId: "old-order" }],
    },
    false,
  ],
  ["current bot sale", { botSales: [{ soldAt: newer }] }, false],
  ["bot sale at claim", { botSales: [{ soldAt: claim }] }, false],
  ["undated reseller marker", { botSales: [{ resellerId: "owner" }] }, false],
  ["undated bulk marker", { botSales: [{ soldBulkOrderId: "order" }] }, false],
  ["invalid bot sale", { botSales: [{ soldAt: "bad" }] }, false],
  [
    "new bot marker cannot be hidden by old twin",
    { botSales: [{ soldAt: old }, { soldAt: newer }] },
    false,
  ],
  ["old sold ledger", { ledgers: [{ status: "sold", soldAt: old }] }, true],
  [
    "current sold ledger",
    { ledgers: [{ status: "sold", soldAt: newer }] },
    false,
  ],
  [
    "sold ledger at claim",
    { ledgers: [{ status: "sold", soldAt: claim }] },
    false,
  ],
  ["undated sold ledger", { ledgers: [{ status: "sold" }] }, false],
  [
    "invalid sold ledger date",
    { ledgers: [{ status: "sold", soldAt: "bad" }] },
    false,
  ],
  [
    "old removal fence",
    { ledgers: [{ status: "removed", lastCheckedAt: old }] },
    true,
  ],
  [
    "current removal fence",
    { ledgers: [{ status: "removed", lastCheckedAt: newer }] },
    false,
  ],
  [
    "removal at claim",
    { ledgers: [{ status: "removed", lastCheckedAt: claim }] },
    false,
  ],
  [
    "updatedAt alone cannot date removal",
    { ledgers: [{ status: "removed", updatedAt: old }] },
    false,
  ],
  [
    "invalid removal fence",
    { ledgers: [{ status: "removed", lastCheckedAt: "bad" }] },
    false,
  ],
  [
    "listed ledger is committed even if old",
    { ledgers: [{ status: "listed", listedAt: old }] },
    false,
  ],
  [
    "manual ledger is committed even if old",
    { ledgers: [{ status: "manual", manualAt: old }] },
    false,
  ],
  [
    "new sale cannot hide behind old sale",
    {
      ledgers: [
        { status: "sold", soldAt: newer },
        { status: "sold", soldAt: old },
      ],
    },
    false,
  ],
  [
    "old sale cannot hide a current listing",
    { ledgers: [{ status: "sold", soldAt: old }, { status: "listed" }] },
    false,
  ],
];
for (const [name, input, allowed] of cases) {
  test("recycled eligibility: " + name, () => {
    const before = structuredClone(input);
    const result = check(input);
    assert.equal(result.allowed, allowed);
    assert.equal(Boolean(result.reason), !allowed);
    assert.deepEqual(input, before);
  });
}

const lean = (data) => ({ sort() { return this; }, lean: async () => data });
// Actual engine pass with only IO edges stubbed. No host, marketplace or
// Twitch operation can escape this fixture. Empty inventory stops at the
// scan gate; the fallback-game test supplies a deliberately blocked reward.
function setup(
  t,
  toggle,
  { rows = [pool()], bots = [], ledgers = [], inv = {} } = {},
) {
  t.mock.method(require("../models/PoolUsageEvent"), "aggregate", async () => []);
  const reads = [];
  const record = (model, data) => (q, fields) => {
    reads.push([model, q, fields]);
    return lean(data);
  };
  t.mock.method(settings, "getAutoFarm", () => ({
    noclaimRelistRecycled: toggle,
    unclaimedRetireSold: false,
  }));
  t.mock.method(settings, "getUnclaimedPricing", () => ({ lots: false }));
  t.mock.method(settings, "gameCapFor", () => 0);
  t.mock.method(hosts, "resolveHost", () => ({ id: "fixture" }));
  const path = "/fixture/bots/noclaim/1/Configuration/config.json";
  t.mock.method(hosts, "runShell", async () => ({ stdout: path }));
  t.mock.method(hosts, "readFiles", async () => ({
    [path]: {
      ok: true,
      text: JSON.stringify({
        FavouriteGames: ["Rainbow Six Siege"],
        TwitchSettings: {
          TwitchUsers: rows.map((p) => ({
            Login: p.username,
            ClientSecret: p.clientSecret,
          })),
        },
      }),
    },
  }));
  t.mock.method(Pool, "find", record("pool.find", rows));
  t.mock.method(Bot, "find", record("bot.find", bots));
  t.mock.method(Ledger, "find", (q, fields) => {
    reads.push(["ledger.find", q, fields]);
    return lean(q.status === "listed" ? [] : ledgers);
  });
  t.mock.method(Ledger, "findOne", record("ledger.findOne", null));
  t.mock.method(Ledger, "distinct", async (...args) => {
    reads.push(["ledger.distinct", ...args]);
    return [];
  });
  t.mock.method(Listing, "find", record("listing.find", []));
  const fetch = t.mock.method(inventory, "fetchInventory", async () => ({
    inProgress: [],
    ...inv,
  }));
  return { reads, fetch };
}

test("switch defaults off", () =>
  assert.equal(settings.getAutoFarm().noclaimRelistRecycled, false));

for (const toggle of [undefined, false, null, 0, 1, "true"]) {
  test(
    "off scan keeps legacy read results and skips recycled accounts: " + toggle,
    async (t) => {
      const s = setup(t, toggle);
      const result = await engine.scanAndListPass();
      assert.equal(result.candidates, 0);
      assert.equal(result.listed, 0);
      assert.equal(s.fetch.mock.callCount(), 0);
      // Exactly the legacy six Mongo reads, including soldMapForSecrets' own
      // pool read. No added evidence, ledger or BotAccount read when OFF.
      assert.deepEqual(
        s.reads.map((r) => r[0]),
        [
          "pool.find",
          "ledger.find",
          "bot.find",
          "pool.find",
          "ledger.find",
          "ledger.distinct",
        ],
      );
      assert.deepEqual(s.reads[1].slice(1), [
        { cycleClosedAt: null, status: { $in: ["listed", "sold", "removed", "manual"] } },
        { loginLower: 1, source: 1 },
      ]);
      assert.deepEqual(s.reads[3].slice(1), [
        { clientSecret: { $in: ["fixture-token"] } },
        { clientSecret: 1, soldGames: 1, claimedNote: 1 },
      ]);
    },
  );
}

test("enabled scan reads different-game recycled inventory", async (t) => {
  const s = setup(t, true, {
    bots: [{ clientSecret: "fixture-token", soldAt: old }],
  });
  const result = await engine.scanAndListPass();
  assert.equal(result.candidates, 1);
  assert.equal(result.scanned, 1);
  assert.equal(s.fetch.mock.callCount(), 1);
  assert.equal(s.reads.filter((r) => r[0] === "pool.find").length, 1);
});

for (const status of ["sold", "removed"]) {
  test(
    "chunk A keeps historical " + status + " ledger unchanged and unlisted",
    async (t) => {
      const history = {
        _id: "old-ledger",
        source: "noclaim",
        loginLower: "recycled",
        poolAccountId: "pool-id",
        status,
        soldAt: old,
        lastCheckedAt: old,
      };
      const s = setup(t, true, { ledgers: [history] });
      const before = structuredClone(history);
      const result = await engine.scanAndListPass();
      assert.equal(result.candidates, 0);
      assert.equal(s.fetch.mock.callCount(), 0);
      assert.deepEqual(history, before);
    },
  );
}

test("pool identity catches a renamed login's historical sale", async (t) => {
  const s = setup(t, true, {
    ledgers: [
      {
        source: "noclaim",
        loginLower: "old-name",
        poolAccountId: "pool-id",
        status: "sold",
        soldAt: old,
      },
    ],
  });
  assert.equal((await engine.scanAndListPass()).candidates, 0);
  assert.equal(s.fetch.mock.callCount(), 0);
});

test("actual inventory game cannot fall back into a sold game", async (t) => {
  const s = setup(t, true, {
    inv: {
      inProgress: [
        { name: "Old reward", game: "Overwatch", percent: 100, claimed: false },
      ],
    },
  });
  const result = await engine.scanAndListPass();
  assert.equal(result.scanned, 1);
  assert.equal(result.listed, 0);
  assert.deepEqual(result.skipped, []);
  assert.equal(s.fetch.mock.callCount(), 1);
});

test("read-only preview: off does zero Mongo reads", async (t) => {
  for (const Model of [Pool, Bot, Ledger])
    t.mock.method(Model, "find", () => {
      throw Error("unexpected read");
    });
  for (const value of [undefined, false, "true", 1]) {
    assert.deepEqual(
      await countRecycledReuseAllowance({
        autoFarm: { noclaimRelistRecycled: value },
      }),
      {
        chunkA: 0,
        chunkB: 0,
        chunkC: null,
        historicalLedgersBlocked: 0,
      },
    );
  }
});

test("read-only preview counts newly allowed pool rows and reports the B hold", async (t) => {
  const rows = [
    pool(),
    pool({
      _id: "history",
      username: "history",
      clientSecret: "history-token",
    }),
    pool({ _id: "same", username: "same", soldGames: ["rainbow six"] }),
    pool({
      _id: "fresh",
      username: "fresh",
      clientSecret: "fresh-token",
      soldGames: [],
    }),
  ];
  const s = setup(t, true, {
    rows,
    ledgers: [
      {
        poolAccountId: "history",
        loginLower: "history",
        status: "sold",
        soldAt: old,
      },
    ],
  });
  assert.deepEqual(
    await countRecycledReuseAllowance({
      autoFarm: { noclaimRelistRecycled: true },
    }),
    {
      chunkA: 1,
      chunkB: 0,
      chunkC: null,
      historicalLedgersBlocked: 1,
    },
  );
  assert.equal(s.reads.length, 3);
  assert.equal(s.fetch.mock.callCount(), 0);
});
