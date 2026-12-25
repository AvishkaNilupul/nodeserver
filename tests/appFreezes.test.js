"use strict";
// The jobs that held the whole server for 0.5 to 13 s (2026-12-25) were sped up
// without changing an answer. These pin the new lookups to the plain definition
// of what they replaced.
const test = require("node:test");
const assert = require("node:assert");

const { breathe, paced, mapPaced } = require("../utils/breathe");
const { createInventoryService } = require("../utils/soop/inventory");
const A = require("../utils/priceTracker/analyze");
const pricing = require("../utils/pricing");
const reuse = require("../utils/disconnectedGameReuse");
const { evaluateArchiveRows } = require("../utils/g2gStockEligibility");

test("mapPaced gives what map gives, and lets others run in between", async () => {
  const list = Array.from({ length: 25 }, (_, i) => i);
  let turns = 0;
  let on = true;
  (async () => {
    while (on) {
      await breathe();
      turns += 1;
    }
  })();
  assert.deepStrictEqual(await mapPaced(list, (x, i) => x * 2 + i, 5), list.map((x, i) => x * 2 + i));
  on = false;
  assert.ok(turns >= 4, "others got " + turns + " turns");
  assert.deepStrictEqual(await mapPaced([], (x) => x), []);
});

test("paced sets a batch size on a query and leaves anything else alone", () => {
  const q = { batchSize(n) { return { ...this, n }; } };
  assert.strictEqual(paced(q, 7).n, 7);
  const plain = [1, 2];
  assert.strictEqual(paced(plain), plain);
  assert.strictEqual(paced(null), null);
});

test("SOOP totals() counts exactly what summary() counts", async () => {
  const now = Date.UTC(2026, 11, 26);
  const H = 3600e3;
  const at = (h) => new Date(now + h * H);
  const rows = [
    { division: "available", expiresAt: at(0) },
    { division: "available", expiresAt: at(72) },
    { division: "available", expiresAt: at(73) },
    { division: "available", expiresAt: at(-1) },
    { division: "available", expiresAt: null },
    { division: "acquired", expiresAt: at(5) },
    { division: "acquired", expiresAt: null },
    { division: "expired", expiresAt: at(5) },
    { division: "something else", expiresAt: at(5) },
  ].map((r, i) => ({ loginId: "a", name: "n" + i, kind: "code", gameNo: "1", gameName: "g", image: null, syncedAt: null, ...r }));
  const query = (v) => ({ select() { return this; }, lean() { return this; }, then: (ok, no) => Promise.resolve(v).then(ok, no) });
  const SoopInventoryItem = {
    find: () => query(rows),
    countDocuments: async (f) =>
      rows.filter(
        (r) => r.division === f.division && (!f.expiresAt || (r.expiresAt && r.expiresAt >= f.expiresAt.$gte && r.expiresAt <= f.expiresAt.$lte)),
      ).length,
  };
  const s = createInventoryService({ models: { SoopInventoryItem }, getClient: () => null, now: () => now });
  const totals = await s.totals();
  assert.deepStrictEqual(totals, (await s.summary()).totals);
  assert.deepStrictEqual(totals, { available: 5, acquired: 2, expired: 1, expiringSoon: 2 });
});

test("the price engine gives the same price through the shared lookup", () => {
  const now = Date.UTC(2026, 11, 26);
  const sales = [];
  const markets = ["eldorado", "g2g", "gameflip", "plati"];
  for (let i = 0; i < 240; i++) {
    sales.push({
      market: markets[i % 4],
      gameKey: ["rust", "ark", "wow"][i % 3],
      priceUsd: 0.2 + ((i * 37) % 90) / 20,
      priced: true,
      at: new Date(now - (i % 80) * 864e5),
      orderId: "o" + i,
      itemCount: 1 + (i % 6),
    });
  }
  const ctx = { sales, now };
  for (const market of markets) {
    for (const gameKey of ["rust", "ark", "wow", "never sold", "", undefined]) {
      for (const itemCount of [1, 4, 12]) {
        const evidence = A.evidenceFromLedger(sales, now, { market, gameKey }, A.pricedOf(ctx));
        const want = pricing.priceListing({ evidence, itemCount, marketplace: market });
        assert.deepStrictEqual(A.enginePriceOf(ctx, { market, gameKey, itemCount }), want, [market, gameKey, itemCount].join(" "));
      }
    }
  }
});

test("a candidate's pool row: exactly one match by id or login, else none", () => {
  const pools = [
    { _id: "1", usernameLower: "ann", twitchId: "11" },
    { _id: "2", username: " Bob ", twitchId: "22" },
    { _id: "3", usernameLower: "dup" },
    { _id: "4", usernameLower: "dup" },
  ];
  const ctx = { games: ["rust"], pools, byPool: new Map(), byAccount: new Map(), campaigns: [] };
  assert.strictEqual(reuse.candidatePool(ctx, { login: "ANN", poolAccountId: "1" }), pools[0]);
  assert.strictEqual(reuse.candidatePool(ctx, { login: "bob" }), pools[1]);
  assert.strictEqual(reuse.candidatePool(ctx, { login: "dup" }), null, "two rows share the login");
  assert.strictEqual(reuse.candidatePool(ctx, { login: "ann", poolAccountId: "2" }), null, "id and login name two rows");
  assert.strictEqual(reuse.candidatePool(ctx, { login: "renamed", poolAccountId: "1" }), null);
  assert.strictEqual(reuse.candidatePool(ctx, { login: "ann", twitchId: "99" }), null);
  assert.strictEqual(reuse.candidatePool(null, { login: "ann" }), null);
  assert.strictEqual(reuse.poolById(ctx, "2"), pools[1]);
  assert.strictEqual(reuse.poolById(ctx, "9"), undefined);
  assert.strictEqual(reuse.poolById(undefined, "1"), undefined);
});

test("G2G stock check still follows a chain of twins to a hold on the last one", () => {
  const now = Date.now();
  const base = {
    listing: { _id: "L", set: "S" },
    set: { items: [{ itemKey: "x|Rust", game: "Rust", name: "x", qty: 1 }] },
    // a and b share a token, b and c a Twitch id; d stands alone.
    accounts: [
      { _id: "d", login: "d", clientSecret: "sd", twitchId: "4" },
      { _id: "c", login: "c", clientSecret: "sc", twitchId: 2 },
      { _id: "b", login: "b", clientSecret: "same", twitchId: "2" },
      { _id: "a", login: "a", clientSecret: "same", twitchId: "1" },
    ],
    units: [{ accountId: "a", login: "A" }, { accountId: "d", login: "d" }],
    pools: [],
    skins: [],
    drops: ["a", "d"].map((account) => ({ account, itemKey: "x|Rust", game: "Rust", count: 1, awardedAt: new Date(now), name: "x" })),
    assignments: [],
    cutoff: new Date(now - 864e5),
    rented: null,
    isRented: () => false,
    reservation: "available",
  };
  const run = (more) => {
    const r = evaluateArchiveRows({ ...base, ...more });
    return [r.eligible.map((u) => u.accountId), r.rejected.map((x) => x.unit.accountId + ": " + x.reason)];
  };
  assert.deepStrictEqual(run({}), [["a", "d"], []]);
  assert.deepStrictEqual(run({ skins: [{ twitchId: "2" }] }), [["d"], ["a: whole-account skin hold"]]);
  assert.deepStrictEqual(run({ pools: [{ username: "C", soldGames: ["rust"] }] }), [["d"], ["a: this game was already sold"]]);
  assert.deepStrictEqual(run({ units: [...base.units, { accountId: "c", login: "c" }] }), [["a", "d"], ["c: duplicate physical account identity"]]);
  assert.deepStrictEqual(run({ assignments: [{ _id: "L", units: [{ accountId: "c", orderId: "o" }] }] }), [["d"], ["a: account is also assigned to another order"]]);
});
