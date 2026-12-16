const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Ledger = require("../models/UnclaimedAccount");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Events = require("../models/PoolUsageEvent");
const SystemEvent = require("../models/SystemEvent");
const Spent = require("../models/NoclaimSpentAccount");
const Listing = require("../models/MarketplaceListing");
const DropSet = require("../models/DropSet");
const settings = require("../utils/settings");
const hosts = require("../utils/botHosts");
const cycle = require("../utils/noclaimLedgerCycle");
const stock = require("../utils/noclaimStock");
const engine = require("../utils/unclaimedAutoList");
const { recordSpent } = require("../utils/noclaimSpentHistory");
const { run: backfill } = require("../scripts/close-recycled-ledger-cycles");
const { countRecycledReuseAllowance } = require("../utils/recycledReusePreview");
const old = new Date("2026-12-10T00:00:00Z");
const recycled = new Date("2026-12-11T00:00:00Z");
const claimed = new Date("2026-12-12T00:00:00Z");
const models = [Ledger, Pool, Bot, Events, SystemEvent, Spent, Listing, DropSet];
let mem;
test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("noclaim-ledger-cycles"));
  await Promise.all(models.map((m) => m.init()));
});
test.beforeEach(async () => {
  // The model deliberately refuses to delete closed history.
  await Promise.all(models.map((m) => m.collection.deleteMany({})));
});
test.after(async () => { await mongoose.disconnect(); if (mem) await mem.stop(); mock.restoreAll(); });
const enabled = (t, value = true) => t.mock.method(settings, "getAutoFarm", () => ({ noclaimRelistRecycled: value, unclaimedRetireHandovers: false }));
async function pool(over = {}) {
  return (await Pool.create({ username: "fixture", usernameLower: "fixture", clientSecret: "fixture-token", password: "fixture-password",
    status: "claimed", claimedAt: claimed, claimedNote: "noclaim-farm:Rainbow Six Siege", soldGames: ["overwatch"], ...over })).toObject();
}
async function ledger(p, over = {}) {
  return (await Ledger.create({ source: "noclaim", login: p.username, loginLower: p.usernameLower, poolAccountId: String(p._id),
    status: "sold", soldAt: old, lastCheckedAt: old, game: "Overwatch", market: "eldorado", soldMarket: "eldorado", soldPriceUsd: 2.49,
    note: "eldorado order old-order", manualListing: "old-listing", manualDeliveredAt: old, ...over })).toObject();
}
const raw = (row) => Ledger.collection.findOne({ _id: row._id });
const saleOnly = ({ cycleClosedAt, cycleClosedBy, ...sale }) => sale;
const candidate = (p) => ({ source: "noclaim", login: p.username, loginLower: p.usernameLower, poolAccountId: String(p._id),
  clientSecret: p.clientSecret, game: "Rainbow Six Siege", botId: "1", container: "noclaim-bot-1" });
const ctx = (over = {}) => ({ status: "manual", market: "eldorado", listingId: "new-listing", now: new Date(), setId: new mongoose.Types.ObjectId(),
  drops: [{ name: "New reward", game: "Rainbow Six Siege" }], game: "Rainbow Six Siege", note: "manual no-claim listing — eldorado", ...over });

for (const value of [false, true]) {
  test("Mongo: null and missing fields preserve legacy current-reader results, switch " + value, async (t) => {
    enabled(t, value);
    const p = await pool();
    const a = await ledger(p, { status: "skipped", soldAt: null });
    const legacy = { ...a, _id: new mongoose.Types.ObjectId(), login: "legacy", loginLower: "legacy" };
    delete legacy.cycleClosedAt;
    await Ledger.collection.insertOne(legacy);
    const before = await Ledger.collection.find({}).toArray();
    assert.equal(String((await stock.ledgerForLogin("fixture"))._id), String(a._id));
    assert.equal(String((await stock.ledgerForLogin("legacy"))._id), String(legacy._id));
    if (!value) await cycle.closeRecycledCycles(p);
    assert.deepEqual(await Ledger.collection.find({}).toArray(), before);
  });
}

test("Mongo: recycler closes precisely open sold/removed and leaves every sale field identical", async (t) => {
  enabled(t);
  const p = await pool();
  const sold = await ledger(p);
  const removed = await ledger(p, { status: "removed", loginLower: "old-alias" });
  const alias = await ledger(p, { poolAccountId: "" });
  const closed = await ledger(p, { cycleClosedAt: recycled, cycleClosedBy: "prior" });
  const held = await ledger(p, { status: "manual" });
  const snapshots = await Ledger.collection.find({}).toArray();
  const out = await cycle.closeRecycledCycles(p);
  assert.equal(out.closed, 3);
  assert.equal(out.blocked.length, 1);
  for (const row of [sold, removed, alias]) {
    const after = await raw(row);
    assert.ok(after.cycleClosedAt instanceof Date);
    assert.equal(after.cycleClosedBy, "spent-accounts");
    assert.deepEqual(saleOnly(after), saleOnly(snapshots.find((s) => String(s._id) === String(row._id))));
  }
  for (const row of [closed, held]) assert.deepEqual(await raw(row), snapshots.find((s) => String(s._id) === String(row._id)));
  const firstClose = await raw(sold);
  await cycle.closeRecycledCycles(p);
  assert.deepEqual(await raw(sold), firstClose);
  assert.equal((await Events.findOne({ accountId: p._id, event: "cycle_closed" }).lean()).note, "cycle closed — 3");
});

test("Mongo: recycler never closes an undelivered hand sale and writes no note when nothing matches", async (t) => {
  enabled(t);
  const p = await pool();
  const pending = await ledger(p, { manualDeliveredAt: null });
  const before = await raw(pending);
  const out = await cycle.closeRecycledCycles(p);
  assert.equal(out.closed, 0);
  assert.deepEqual(out.blocked.map((b) => b.reason), ["hand sale not delivered yet"]);
  assert.deepEqual(await raw(pending), before);
  // closeIds' own filter refuses it too, even if a caller passes the id.
  await cycle.closeIds([pending._id], "test");
  assert.deepEqual(await raw(pending), before);
  const lonely = await pool({ username: "lonely", usernameLower: "lonely", clientSecret: "lonely-token" });
  assert.deepEqual(await cycle.closeRecycledCycles(lonely), { enabled: true, closed: 0, blocked: [], errors: [] });
  assert.equal(await Events.countDocuments({ accountId: lonely._id, event: "cycle_closed" }), 0);
});

test("Mongo: closed history rejects every update, bulk mutation, deletion and save", async (t) => {
  enabled(t);
  const p = await pool();
  const row = await ledger(p);
  const stale = await Ledger.findById(row._id);
  await cycle.closeRecycledCycles(p);
  const before = await raw(row);
  await Ledger.updateOne({ _id: row._id }, { $set: { note: "changed" } });
  await Ledger.updateMany({}, { $set: { note: "changed" } });
  await Ledger.findOneAndUpdate({ _id: row._id }, { $set: { soldPriceUsd: 99 } });
  await Ledger.bulkWrite([{ updateOne: { filter: { _id: row._id }, update: { $set: { note: "changed" } } } }]);
  await Ledger.deleteMany({});
  stale.note = "changed";
  await assert.rejects(stale.save(), (e) => e.name === "DocumentNotFoundError");
  assert.deepEqual(await raw(row), before);
});

test("Mongo: auto-list ledger upsert creates a second listed cycle without rewriting history", async (t) => {
  enabled(t);
  const p = await pool();
  const oldRow = await ledger(p);
  await cycle.closeRecycledCycles(p);
  const before = await raw(oldRow);
  const row = await engine.ledgerAccount(candidate(p), { _id: new mongoose.Types.ObjectId() }, "gameflip", null,
    [{ name: "New reward", game: "Rainbow Six Siege" }], "Rainbow Six Siege", 1, "new cycle");
  assert.equal(row.status, "listed");
  assert.notEqual(String(row._id), String(oldRow._id));
  assert.equal(await Ledger.countDocuments({ loginLower: p.usernameLower, source: "noclaim", cycleClosedAt: null }), 1);
  assert.deepEqual(await raw(oldRow), before);
});

for (const opens of [0, 1, 2]) {
  test("Mongo: commitLedger allows one open cycle, refuses two; open count " + opens, async (t) => {
    enabled(t);
    const p = await pool();
    await ledger(p, { cycleClosedAt: recycled });
    for (let i = 0; i < opens; i++) await ledger(p, { status: "skipped", soldAt: null });
    const commit = await stock.commitLedger(candidate(p), ctx());
    assert.equal(Boolean(commit), opens < 2);
    assert.equal(await Ledger.countDocuments({ cycleClosedAt: null }), opens < 2 ? 1 : 2);
  });
}

test("Mongo: hand sale also counts only open rows and refuses collisions", async (t) => {
  enabled(t);
  const p = await pool();
  await ledger(p, { cycleClosedAt: recycled });
  const result = await engine.handSellAccounts([candidate(p)], { game: "Rainbow Six Siege" });
  assert.equal(result[0].sold, true);
  assert.equal(await Ledger.countDocuments({ cycleClosedAt: null }), 1);
  await Pool.updateOne({ _id: p._id }, { $set: { manualSold: false } });
  await Ledger.updateMany({ cycleClosedAt: null }, { $set: { status: "skipped" } });
  await ledger(p, { status: "skipped", soldAt: null });
  const refused = await engine.handSellAccounts([candidate(p)], { game: "Rainbow Six Siege" });
  assert.equal(refused[0].sold, false);
  assert.match(refused[0].why, /two ledger/);
});

function fleet(t, p) {
  const path = "/home/ubuntu/twitchbot-noclaim/bots/1/Configuration/config.json";
  const files = { [path]: { ok: true, text: JSON.stringify({ TwitchSettings: { TwitchUsers: [{ ClientSecret: p.clientSecret }] } }) } };
  t.mock.method(hosts, "resolveHost", () => ({ id: "fixture" }));
  t.mock.method(hosts, "readFiles", async () => files);
  t.mock.method(hosts, "runShell", async (_, script, { input } = {}) => {
    if (script.includes(".personal")) return { stdout: "" };
    if (script.startsWith("ls ")) return { stdout: path };
    if (input) files[path].text = input;
    else if (script.includes(path)) return { stdout: files[path].text };
    return { stdout: "" };
  });
  return files;
}

test("Mongo: second manual listing sells then retires; a newer-id closed sale cannot mask it", async (t) => {
  enabled(t);
  const p = await pool();
  const first = await ledger(p);
  await cycle.closeRecycledCycles(p);
  const history = await raw(first);
  const commit = await stock.commitLedger(candidate(p), ctx());
  assert.equal((await Ledger.findById(commit.ledgerId).lean()).status, "manual");
  assert.equal(await stock.markSold([commit.ledgerId], { market: "eldorado", orderId: "second-order", priceUsd: 3 }), 1);
  await Ledger.updateOne({ _id: commit.ledgerId }, { $set: { soldAt: new Date(Date.now() - 2 * 3600000), manualDeliveredAt: new Date(Date.now() - 2 * 3600000) } });
  await ledger(p, { cycleClosedAt: recycled }); // after new sale in natural/_id order
  const files = fleet(t, p);
  const out = await engine.retireSoldFromBots([candidate(p)], new Map([[p.clientSecret, p]]));
  assert.deepEqual(out.errors, []);
  assert.equal(out.retired, 1);
  assert.equal(JSON.parse(Object.values(files)[0].text).TwitchSettings.TwitchUsers.length, 0);
  assert.match((await Pool.findById(p._id).lean()).claimedNote, /^spent/);
  assert.ok((await Ledger.findById(commit.ledgerId).lean()).manualSpentAt);
  assert.deepEqual(await raw(first), history);
});

test("Mongo: old closed orders cannot disclose credentials via engine, PA, Eldorado, stock resume/mark/release or archive route", async (t) => {
  enabled(t);
  const p = await pool();
  const prior = await ledger(p, { manualAt: old, manualListing: "old-listing" });
  await cycle.closeRecycledCycles(p);
  const history = await raw(prior);
  await ledger(p, { status: "listed", soldAt: null, note: "new cycle" });
  const closed = () => ({ code: "LEDGER_CYCLE_CLOSED" });
  await assert.rejects(engine.credentialForLedger(prior), closed()); // stale cached open document
  await assert.rejects(require("../utils/playerauctionsFulfiller").credentialsForUnits([{ contentId: String(prior._id), login: p.username }]), closed());
  await assert.rejects(require("../utils/eldoradoFulfiller").claimUnclaimedForGame("Overwatch", 1, { orderId: "old-order" }), closed());
  t.mock.method(settings, "getNoclaimShopSettings", () => ({ enabled: true, autoDeliver: true }));
  // Exact old order anchor remains visible to resume, never rebound to open row.
  const set = { _id: new mongoose.Types.ObjectId(), stockSource: "noclaim", items: [{ name: "Reward", itemKey: "reward|overwatch", game: "Overwatch", qty: 1 }] };
  await assert.rejects(stock.claimForSet(set, 1, { market: "eldorado", listingId: "old-listing", orderId: "old-order", mode: "sold" }), closed());
  await assert.rejects(stock.markSold([prior._id]), closed());
  await assert.rejects(stock.releaseClaim([prior._id]), closed());
  const route = require("../routes/unclaimedAutoRoutes").stack.find((layer) => layer.route?.path === "/api/unclaimed-auto/archive/account/:id/credential").route;
  let response, status;
  await route.stack.at(-1).handle({ params: { id: String(prior._id) } }, { status(value) { status = value; return this; }, json(value) { response = value; } });
  assert.equal(response.success, false);
  assert.equal(response.password, undefined);
  assert.equal(status, 500);
  assert.ok(await SystemEvent.countDocuments({ action: "closed_cycle_blocked" }) >= 6);
  assert.deepEqual(await raw(prior), history);
});

test("Mongo: capped spent history retains ten prior complete flat records", async () => {
  const filter = { loginLower: "fixture" };
  for (let i = 0; i < 13; i++) await recordSpent(filter, { login: "fixture", loginLower: "fixture", game: "game-" + i, sold: true, sweptAt: new Date(+old + i), actor: "fixture" });
  const row = await Spent.findOne(filter).lean();
  assert.equal(row.game, "game-12");
  assert.equal(row.history.length, 10);
  assert.deepEqual(row.history.map((h) => h.game), Array.from({ length: 10 }, (_, i) => "game-" + (i + 2)));
  assert.ok(row.history.every((h) => !h.history && h.sweptAt && h.createdAt));
  assert.equal(await Spent.countDocuments(), 1);
});

test("Mongo: backfill dry run is read-only; apply closes only dated prior sold/removed evidence", async (t) => {
  enabled(t);
  const p = await pool();
  const yes = await ledger(p);
  const removed = await ledger(p, { status: "removed" });
  await ledger(p, { soldAt: claimed });
  await ledger(p, { soldAt: null });
  await ledger(p, { status: "listed" });
  await Events.create({ accountId: p._id, event: "recycled", at: recycled });
  const before = await Ledger.collection.find({}).toArray();
  assert.deepEqual(await backfill(), { candidates: 2, sold: 1, removed: 1, closed: 0 });
  assert.deepEqual(await Ledger.collection.find({}).toArray(), before);
  assert.deepEqual(await backfill({ apply: true }), { candidates: 2, sold: 1, removed: 1, closed: 2 });
  for (const row of [yes, removed]) {
    const after = await raw(row);
    assert.equal(after.cycleClosedBy, "cycle-backfill");
    assert.deepEqual(saleOnly(after), saleOnly(before.find((b) => String(b._id) === String(row._id))));
  }
});

test("Mongo: preview chunkB counts only accounts whose sole blockers have backfill evidence", async (t) => {
  enabled(t);
  const p = await pool();
  await ledger(p);
  assert.equal((await countRecycledReuseAllowance({ noclaimRelistRecycled: true })).chunkB, 0);
  await Events.create({ accountId: p._id, event: "recycled", at: recycled });
  const before = await Ledger.collection.find({}).toArray();
  assert.equal((await countRecycledReuseAllowance({ noclaimRelistRecycled: true })).chunkB, 1);
  assert.deepEqual(await Ledger.collection.find({}).toArray(), before);
  await ledger(p, { status: "manual" });
  assert.equal((await countRecycledReuseAllowance({ noclaimRelistRecycled: true })).chunkB, 0);
});

test("Mongo: skin pristine ownership still sees closed sale history", async (t) => {
  const p = await pool({ twitchId: "1234" });
  await ledger(p, { cycleClosedAt: recycled });
  const empty = { findOne: () => ({ select() { return this; }, maxTimeMS() { return this; }, lean() { return this; }, exec: async () => null }) };
  const auditor = require("../utils/skinAccountOwnership").createAuditor({ models: {
    UnclaimedAccount: Ledger, SuppliedAccount: empty, Purchase: empty, BulkOrder: empty, MarketplaceListing: empty,
  } });
  await assert.rejects(auditor.assertUnspent({ _id: new mongoose.Types.ObjectId(), login: p.username, twitchId: "1234" }, p), /unclaimed-account ledger/);
});

test("Mongo: committed fleet identities ignore closed cycles, including login aliases", async (t) => {
  enabled(t);
  const p = await pool();
  await ledger(p, { cycleClosedAt: recycled });
  const fleet = require("../utils/noclaimFleet");
  let commitments = await fleet.committedLedgers();
  assert.equal(commitments.logins.includes(p.usernameLower), false);
  assert.equal(commitments.poolIds.includes(String(p._id)), false);
  await ledger(p, { status: "manual", loginLower: "live-alias" });
  commitments = await fleet.committedLedgers();
  assert.equal(commitments.logins.includes("live-alias"), true);
  assert.equal(commitments.poolIds.includes(String(p._id)), true);
});

test("Mongo: native Z2U production sibling query includes closed history", async (t) => {
  t.mock.method(settings, "getNoclaimShopSettings", () => ({ enabled: true, autoDeliver: true }));
  const p = await pool({ soldGames: [] });
  await ledger(p, { cycleClosedAt: recycled });
  const set = await DropSet.create({ name: "Fixture", stockSource: "noclaim", items: [{ name: "Reward", itemKey: "reward|rainbow six siege", game: "Rainbow Six Siege", qty: 1 }] });
  const anchor = "fixture-anchor";
  const row = await ledger(p, { set: set._id, status: "manual", soldAt: null, manualDeliveredAt: null, manualListing: anchor, market: "z2u" });
  const required = stock.requiredFromSet(set);
  const signature = require("node:crypto").createHash("sha256").update(JSON.stringify({ game: "rainbow six siege", required: [...required].sort() })).digest("hex");
  await mongoose.connection.db.collection("z2ustockbatches").deleteMany({});
  await mongoose.connection.db.collection("z2ustockbatches").insertOne({ _id: "fixture-batch", offerId: "123", setId: String(set._id), count: 1,
    anchor, setSignature: signature, sourceIds: [String(row._id)] });
  t.mock.method(require("../utils/noclaimHoldings"), "snapshotBase", async () => ({}));
  t.mock.method(engine, "collectNoClaimCandidates", async () => [candidate(p)]);
  t.mock.method(require("../utils/rentedAccounts"), "rentedIndex", async () => ({ secrets: new Set(), logins: new Set() }));
  const inventoryRead = t.mock.method(engine, "inventoryForCandidate", async () => { throw Error("must refuse before inventory/credentials"); });
  const adapter = require("../utils/z2u/stock").createZ2uStockAdapter({ adoptedOffers: [{ offerId: "123", setId: String(set._id) }] });
  const out = await adapter.reserveExactBatch({ batchId: "fixture-batch", offerId: "123", setId: String(set._id), count: 1, existingOnly: true });
  assert.equal(out.status, "held");
  assert.equal(out.reason, "DUPLICATE_IDENTITY");
  assert.deepEqual(out.units, []);
  assert.equal(inventoryRead.mock.callCount(), 0);
});

test("Mongo: spent overwrite also preserves a legacy record with no sweptAt", async () => {
  await Spent.collection.insertOne({ loginLower: "legacy", login: "Legacy", soldWhy: "old removal", legacyMarker: true });
  await recordSpent({ loginLower: "legacy" }, { loginLower: "legacy", login: "Legacy", sweptAt: new Date(), soldWhy: "new removal" });
  const row = await Spent.findOne({ loginLower: "legacy" }).lean();
  assert.equal(row.history.length, 1);
  assert.equal(row.history[0].soldWhy, "old removal");
  assert.equal(row.history[0].legacyMarker, true);
});

test("Mongo: adding the open predicate preserves every legacy reader shape on null/missing fixtures", async (t) => {
  enabled(t, false);
  const p = await pool();
  const set = new mongoose.Types.ObjectId();
  for (const status of ["listed", "manual", "sold", "removed", "skipped", "released", "expired"]) {
    for (const legacy of [false, true]) {
      const row = { source: "noclaim", loginLower: "fixture", poolAccountId: String(p._id), status, set, farm: "autofarm",
        manualListing: "listing", manualDeliveredAt: claimed, manualSpentAt: null, soldAt: old };
      if (!legacy) row.cycleClosedAt = null;
      await Ledger.collection.insertOne(row);
    }
  }
  const queries = [
    { source: "noclaim", loginLower: "fixture" },
    { $or: [{ poolAccountId: String(p._id) }, { loginLower: "fixture" }] },
    { source: "noclaim", status: { $nin: ["skipped", "released", "expired"] } },
    { status: { $in: ["listed", "sold", "removed", "manual"] } },
    { poolAccountId: String(p._id), status: "sold" },
    { source: "noclaim", farm: "autofarm", status: "sold", manualDeliveredAt: { $ne: null }, manualSpentAt: null },
    { status: "listed", set },
    { loginLower: { $in: ["fixture"] } },
  ];
  for (const query of queries) {
    const open = { ...query, cycleClosedAt: null };
    assert.deepEqual(await Ledger.find(open).sort({ _id: 1 }).lean(), await Ledger.find(query).sort({ _id: 1 }).lean());
    assert.equal(await Ledger.countDocuments(open), await Ledger.countDocuments(query));
    for (const field of ["loginLower", "poolAccountId"]) assert.deepEqual(await Ledger.distinct(field, open), await Ledger.distinct(field, query));
  }
});
