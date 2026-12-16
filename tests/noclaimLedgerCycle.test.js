const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Ledger = require("../models/UnclaimedAccount");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Events = require("../models/PoolUsageEvent");
const SystemEvent = require("../models/SystemEvent");
const settings = require("../utils/settings");
const log = mock.method(require("../utils/systemLog"), "logEvent", async () => {});
const usage = mock.method(require("../utils/poolUsageLog"), "recordPoolUsage", async () => {});
mock.method(require("../utils/autoFarmEventLog"), "recordAutoFarmEvent", async () => {});
const cycle = require("../utils/noclaimLedgerCycle");
const engine = require("../utils/unclaimedAutoList");
const spent = require("../routes/spentAccountsRoutes");
const stock = require("../utils/noclaimStock");
const id = () => new mongoose.Types.ObjectId();
const lean = (rows) => ({ lean: async () => rows });
const at = new Date("2026-12-14T00:00:00Z");
const later = new Date("2026-12-15T00:00:00Z");

test.after(() => mock.restoreAll());
for (const value of [undefined, false, null, 0, 1, "true"]) {
  test("closure is off for " + value, async (t) => {
    t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: value }));
    const read = t.mock.method(Ledger, "find", () => { throw Error("unexpected read"); });
    const write = t.mock.method(Ledger, "updateMany", () => { throw Error("unexpected write"); });
    assert.deepEqual(await cycle.closeRecycledCycles({ _id: id() }), { enabled: false, closed: 0 });
    assert.equal(read.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
  });
}

test("close selects both identities, only sold/removed, preserving timestamp fields", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: true }));
  const p = { _id: id(), username: "Renamed" };
  const rows = ["sold", "removed", "listed", "manual", "pending", "skipped"].map((status) => ({ _id: id(), status }));
  t.mock.method(Ledger, "find", (q) => {
    assert.deepEqual(q, { source: "noclaim", cycleClosedAt: null, $or: [{ poolAccountId: String(p._id) }, { loginLower: "renamed" }] });
    return lean(rows);
  });
  t.mock.method(Ledger, "updateMany", async (q, u, options) => {
    assert.equal(q.cycleClosedAt, null);
    assert.deepEqual(q._id.$in, rows.slice(0, 2).map((r) => r._id));
    assert.deepEqual(Object.keys(u.$set).sort(), ["cycleClosedAt", "cycleClosedBy"]);
    assert.equal(u.$set.cycleClosedBy, "spent-accounts");
    assert.equal(options.timestamps, false);
    return { modifiedCount: 2 };
  });
  const out = await cycle.closeRecycledCycles(p);
  assert.equal(out.closed, 2);
  assert.deepEqual(out.blocked.map((r) => r.status), ["listed", "manual", "pending", "skipped"]);
  assert.deepEqual(out.errors, []);
  assert.equal(usage.mock.calls.at(-1).arguments[1].note, "cycle closed — 2");
});

test("closure failure is returned without losing a successful recycle", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: true }));
  t.mock.method(Ledger, "find", () => lean([{ _id: id(), status: "sold" }]));
  t.mock.method(Ledger, "updateMany", async () => { throw Error("fixture failure"); });
  const out = await cycle.closeRecycledCycles({ _id: id() });
  assert.equal(out.closed, 0);
  assert.match(out.errors[0], /open ledgers remain blocked/);
});

for (const managed of [false, true]) {
  test("real recycler " + (managed ? "managed" : "farm spent") + " closes only after pool CAS", async (t) => {
    t.mock.method(require("../utils/botHosts"), "resolveHost", () => ({ id: "fixture" }));
    let updated = false;
    t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: true }));
    t.mock.method(Pool, "updateOne", async () => { updated = true; return { modifiedCount: 1 }; });
    t.mock.method(require("../utils/twitchInventory"), "fetchInventory", async () => ({ twitchId: "123" }));
    t.mock.method(require("../utils/dropScanner"), "scanAccountNow", async () => ({ ok: true }));
    t.mock.method(Bot, "findById", () => lean({ lastScanStatus: "ok" }));
    t.mock.method(Ledger, "find", () => { assert.equal(updated, true); return lean([]); });
    const p = { _id: id(), username: "Fixture", clientSecret: "fixture", soldGames: ["old"] };
    const row = { username: "Fixture", recyclable: true, _pool: p, botId: managed ? String(id()) : "", _facts: { farmSpent: true } };
    const out = await spent.recycleRow(row, new Set());
    assert.equal(out.recycled, true);
    assert.equal(out.cycleClosure.enabled, true);
    updated = false;
    const read = t.mock.method(Ledger, "find", () => { throw Error("must not close after lost pool CAS"); });
    t.mock.method(Pool, "updateOne", async () => ({ modifiedCount: 0 }));
    assert.equal((await spent.recycleRow(row, new Set())).recycled, false);
    assert.equal(read.mock.callCount(), 0);
  });
}

test("closed credentials and stale cached rows are refused before pool credentials", async (t) => {
  const row = { _id: id(), source: "noclaim", poolAccountId: String(id()), login: "fixture" };
  const poolRead = t.mock.method(Pool, "findById", () => { throw Error("password must not be read"); });
  for (const cached of [true, false]) {
    t.mock.method(Ledger, "findById", () => lean({ cycleClosedAt: at }));
    await assert.rejects(engine.credentialForLedger({ ...row, ...(cached ? { cycleClosedAt: at } : {}) }), { code: "LEDGER_CYCLE_CLOSED" });
  }
  assert.equal(poolRead.mock.callCount(), 0);
  assert.equal(log.mock.calls.at(-1).arguments[0].action, "closed_cycle_blocked");
});

for (const field of [undefined, null]) {
  test("legacy/current credential row remains readable: " + field, async (t) => {
    const row = { _id: id(), source: "noclaim", poolAccountId: String(id()), login: "fixture" };
    t.mock.method(Ledger, "findById", () => lean({ cycleClosedAt: field }));
    t.mock.method(Pool, "findById", () => lean({ password: "fixture-password" }));
    assert.equal((await engine.credentialForLedger(row)).password, "fixture-password");
  });
}

test("mark/release refuse exact closed ids, even a sold ledger outside release's manual filter", async (t) => {
  const row = { _id: id(), cycleClosedAt: at };
  t.mock.method(Ledger, "find", () => lean([row]));
  const write = t.mock.method(Ledger, "updateOne", async () => { throw Error("immutable"); });
  await assert.rejects(stock.releaseClaim([row._id]), { code: "LEDGER_CYCLE_CLOSED" });
  await assert.rejects(stock.markSold([row._id]), { code: "LEDGER_CYCLE_CLOSED" });
  assert.equal(write.mock.callCount(), 0);
});

for (const status of ["sold", "removed"]) {
  test("backfill requires a strictly later recycle and the correct fence: " + status, () => {
    const row = { source: "noclaim", status, soldAt: at, lastCheckedAt: at };
    assert.equal(cycle.backfillEligible(row, later), true);
    for (const evidence of [undefined, null, at, new Date(+at - 1)]) assert.equal(cycle.backfillEligible(row, evidence), false);
    assert.equal(cycle.backfillEligible({ ...row, cycleClosedAt: at }, later), false);
    if (row.status === "sold") {
      assert.equal(cycle.backfillEligible({ ...row, manualListing: "hand", manualDeliveredAt: null }, later), false);
      assert.equal(cycle.backfillEligible({ ...row, manualListing: "hand", manualDeliveredAt: at }, later), true);
    }
    assert.equal(cycle.backfillEligible({ ...row, soldAt: null, lastCheckedAt: null }, later), false);
  });
}

test("backfill default run does no writes; apply refuses when switch is off", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: false }));
  t.mock.method(Events, "aggregate", async () => []);
  const write = t.mock.method(Ledger, "updateMany", () => { throw Error("dry run write"); });
  const backfill = require("../scripts/close-recycled-ledger-cycles");
  assert.deepEqual(await backfill.run(), { candidates: 0, sold: 0, removed: 0, closed: 0 });
  await assert.rejects(backfill.run({ apply: true }), /must be true/);
  assert.equal(write.mock.callCount(), 0);
});

test("query and bulk middleware keep closed rows immutable without a Mongo listener", async (t) => {
  const writes = [];
  t.mock.method(Ledger.collection, "updateMany", async (q, u) => { writes.push([q, u]); return { modifiedCount: 0 }; });
  await Ledger.updateMany({}, { $set: { note: "stale action" } });
  assert.equal(writes[0][0].cycleClosedAt, null);
  await Ledger.updateMany({ cycleClosedAt: { $ne: null } }, { $set: { note: "stale action" } });
  assert.equal(writes[1][0].$and[1].cycleClosedAt, null);
  const ops = [{ updateMany: { filter: { status: "sold" }, update: { $set: { note: "stale" } } } }];
  await Ledger.hooks.execPre("bulkWrite", Ledger, [ops, {}]);
  assert.equal(ops[0].updateMany.filter.$and[1].cycleClosedAt, null);
});

test("G2G exact order ownership check logs and refuses a closed cycle", async (t) => {
  const lid = id(), ledgerId = id();
  t.mock.method(require("../models/MarketplaceListing"), "exists", async () => ({ _id: lid }));
  t.mock.method(Ledger, "findOne", () => lean({ _id: ledgerId, cycleClosedAt: at, poolAccountId: String(id()) }));
  await assert.rejects(require("../utils/g2gDeliveryOwnership").assertOutstandingOwnership(
    { _id: lid, noclaimStock: true }, { contentId: String(ledgerId), orderId: "old-order" }, "old-order",
  ), { code: "LEDGER_CYCLE_CLOSED" });
  assert.equal(log.mock.calls.at(-1).arguments[0].actor, "g2gDeliveryOwnership");
});

function nativeFixture(t, { closed = false, history = false } = {}) {
  const setId = String(id()), sourceId = String(id()), poolId = String(id());
  const set = { _id: setId, stockSource: "noclaim", items: [{ name: "Reward", itemKey: "reward|rainbow six siege", game: "Rainbow Six Siege", qty: 1 }] };
  const required = stock.requiredFromSet(set);
  const signature = require("node:crypto").createHash("sha256").update(JSON.stringify({ game: "rainbow six siege", required: [...required].sort() })).digest("hex");
  const row = { _id: sourceId, source: "noclaim", market: "z2u", manualListing: "fixture-anchor", set: setId, status: "manual",
    login: "fixture", loginLower: "fixture", poolAccountId: poolId, ...(closed ? { cycleClosedAt: at } : {}) };
  const batch = { _id: "fixture", offerId: "123", setId, count: 1, setSignature: signature, anchor: "fixture-anchor", sourceIds: [sourceId] };
  let disclosed = 0;
  const deps = {
    stock: { ...stock, deliveryEnabled: () => true }, readSet: async () => set, readBatch: async () => batch,
    claimedRows: async () => [row], saveBatch: async () => {}, context: async () => ({}),
    facts: async () => ({
      pool: { _id: poolId, status: "claimed", username: "fixture", clientSecret: "fixture", claimedNote: "noclaim-farm:Rainbow Six Siege", soldGames: [] },
      pools: [{ _id: poolId }], siblings: [row, ...(history ? [{ _id: String(id()), cycleClosedAt: at }] : [])],
      bots: [], candidates: [{ login: "fixture", clientSecret: "fixture" }], listings: [],
    }),
    inventory: async () => { throw Error("verification must stop before inventory"); },
    credential: async () => { disclosed++; return { login: "fixture", password: "fixture" }; },
  };
  return { adapter: require("../utils/z2u/stock").createZ2uStockAdapter({ adoptedOffers: [{ offerId: "123", setId }], deps }),
    args: { batchId: "fixture", offerId: "123", setId, count: 1 }, disclosed: () => disclosed };
}

test("Z2U native verification refuses a closed exact source and logs manual review", async (t) => {
  const f = nativeFixture(t, { closed: true });
  const out = await f.adapter.reserveExactBatch(f.args);
  assert.equal(out.status, "held");
  assert.deepEqual(out.units, []);
  assert.equal(f.disclosed(), 0);
  assert.equal(log.mock.calls.at(-1).arguments[0].actor, "z2u.stock");
});

test("Z2U virgin-unit guard still sees history siblings", async (t) => {
  const f = nativeFixture(t, { history: true });
  const out = await f.adapter.reserveExactBatch(f.args);
  assert.equal(out.status, "held");
  assert.equal(out.reason, "DUPLICATE_IDENTITY");
  assert.equal(f.disclosed(), 0);
});

test("skin pristine ownership queries include all ledger cycles", async () => {
  const seen = [];
  const model = (match) => ({ findOne(q) {
    seen.push(q);
    return { select() { return this; }, maxTimeMS() { return this; }, lean() { return this; }, exec: async () => match ? { _id: id(), cycleClosedAt: at } : null };
  } });
  const auditor = require("../utils/skinAccountOwnership").createAuditor({ models: {
    UnclaimedAccount: model(true), SuppliedAccount: model(false), Purchase: model(false), BulkOrder: model(false), MarketplaceListing: model(false),
  } });
  await assert.rejects(auditor.assertUnspent({ _id: id(), login: "fixture", twitchId: "123" }, { _id: id(), username: "fixture", twitchId: "123" }), /unclaimed-account ledger/);
  assert.ok(seen.every((q) => !JSON.stringify(q).includes("cycleClosedAt")));
});

test("backfill's actual bulk write preserves timestamps and compares the evidence fence", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: true }));
  const row = { _id: id(), status: "removed", lastCheckedAt: at };
  let write;
  t.mock.method(Ledger.collection, "bulkWrite", async (ops) => { write = ops[0].updateOne; return { modifiedCount: 1 }; });
  await cycle.closeIds([row._id], "cycle-backfill", [row]);
  assert.equal(write.filter.$and[0].lastCheckedAt.getTime(), at.getTime());
  assert.equal(write.filter.$and[1].cycleClosedAt, null);
  assert.deepEqual(Object.keys(write.update.$set).sort(), ["cycleClosedAt", "cycleClosedBy"]);
  assert.equal(write.update.$set.cycleClosedBy, "cycle-backfill");
  assert.equal(write.timestamps, false);
});

test("positive backfill dry run lists only dated open sale candidates and writes nothing", async (t) => {
  const p = { _id: id(), username: "fixture" };
  const row = { _id: id(), poolAccountId: String(p._id), loginLower: "fixture", source: "noclaim", status: "sold", soldAt: at };
  t.mock.method(Events, "aggregate", async () => [{ _id: p._id, at: later }]);
  t.mock.method(Pool, "find", () => lean([p]));
  t.mock.method(Ledger, "find", () => lean([row, { ...row, _id: id(), soldAt: later }, { ...row, _id: id(), soldAt: null }]));
  const write = t.mock.method(Ledger, "bulkWrite", async () => { throw Error("dry run writes nothing"); });
  assert.deepEqual(await require("../scripts/close-recycled-ledger-cycles").run(), { candidates: 1, sold: 1, removed: 0, closed: 0 });
  assert.equal(write.mock.callCount(), 0);
});

for (const market of ["eldorado", "playerauctions", "stock-resume", "archive-route"]) {
  test("old exact closed order discloses nothing through " + market, async (t) => {
    const row = { _id: id(), source: "noclaim", status: "sold", cycleClosedAt: at, login: "fixture", poolAccountId: String(id()) };
    t.mock.method(Ledger, "findById", () => lean(row));
    t.mock.method(Ledger, "find", () => ({ ...lean([row]), sort() { return this; }, limit() { return this; } }));
    const read = t.mock.method(Pool, "findById", () => { throw Error("must not read password"); });
    if (market === "eldorado") {
      await assert.rejects(require("../utils/eldoradoFulfiller").claimUnclaimedForGame("Overwatch", 1, { orderId: "old-order" }), { code: "LEDGER_CYCLE_CLOSED" });
    } else if (market === "playerauctions") {
      await assert.rejects(require("../utils/playerauctionsFulfiller").credentialsForUnits([{ contentId: String(row._id) }]), { code: "LEDGER_CYCLE_CLOSED" });
    } else if (market === "stock-resume") {
      t.mock.method(settings, "getNoclaimShopSettings", () => ({ enabled: true, autoDeliver: true }));
      const set = { stockSource: "noclaim", items: [{ itemKey: "reward|overwatch", qty: 1, game: "Overwatch" }] };
      await assert.rejects(stock.claimForSet(set, 1, { market: "eldorado", orderId: "old-order", listingId: "listing", mode: "sold" }), { code: "LEDGER_CYCLE_CLOSED" });
    } else {
      const route = require("../routes/unclaimedAutoRoutes").stack.find((layer) => layer.route?.path === "/api/unclaimed-auto/archive/account/:id/credential").route;
      let response;
      await route.stack.at(-1).handle({ params: { id: String(row._id) } }, { status() { return this; }, json(value) { response = value; } });
      assert.equal(response.success, false);
      assert.equal(response.password, undefined);
      assert.match(response.message, /cycle is closed/);
    }
    assert.equal(read.mock.callCount(), 0);
    assert.equal(log.mock.calls.at(-1).arguments[0].action, "closed_cycle_blocked");
  });
}

test("the final closure write also refuses a switched-off caller", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: false }));
  const write = t.mock.method(Ledger, "updateMany", () => { throw Error("must not write"); });
  await assert.rejects(cycle.closeIds([id()], "spent-accounts"), /is off/);
  assert.equal(write.mock.callCount(), 0);
});

test("spent history passes an atomic literal-safe pipeline through the real Mongoose query layer", async (t) => {
  let sent;
  t.mock.method(require("../models/NoclaimSpentAccount").collection, "updateOne", async (filter, pipeline, options) => {
    sent = { filter, pipeline, options };
    return { modifiedCount: 1 };
  });
  await require("../utils/noclaimSpentHistory").recordSpent({ loginLower: "fixture" }, { loginLower: "fixture", soldWhy: "$previous", sweptAt: at });
  assert.equal(sent.options.upsert, true);
  assert.equal(sent.pipeline.length, 1);
  assert.deepEqual(sent.pipeline[0].$set.soldWhy, { $literal: "$previous" });
  assert.deepEqual(sent.pipeline[0].$set.history.$cond[0], { $ne: [{ $type: "$_id" }, "missing"] });
  assert.equal(sent.pipeline[0].$set.history.$cond[1].$slice[1], -10);
});
