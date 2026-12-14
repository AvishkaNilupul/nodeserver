"use strict";
process.env.CRED_SECRET ||= "offline";
const test = require("node:test");
const assert = require("node:assert/strict");
const ao = require("../utils/autofarmOffers");
const eg = require("../utils/g2gEvergreen");
const ncs = require("../utils/noclaimStock");
const settings = require("../utils/settings");
const game = "Brawlhalla";
const day = 86400000;
const reward = (name, qty = 1) => ({ game, name, qty, itemKey: name.toLowerCase() + "|brawlhalla" });

function matches(r, q) {
  return Object.entries(q).every(([k, v]) => {
    if (k === "$or") return v.some((part) => matches(r, part));
    if (v instanceof RegExp) return v.test(r[k] || "");
    if (v?.$in) return v.$in.includes(r[k]);
    if (v?.$gte) return new Date(r[k]) >= v.$gte;
    if (v?.$ne != null) return v.$ne !== r[k];
    if (v?.$not) return !v.$not.test(r[k] || "");
    return String(r[k] ?? "") === String(v ?? "");
  });
}

function model(rows, update) {
  const read = (value) => ({
    lean: async () => structuredClone(value),
    limit: (n) => read(value.slice(0, n)),
    sort: () => read(value),
  });
  return {
    find: (q) => read(rows.filter((r) => matches(r, q))),
    findById: (id) => read(rows.find((r) => r._id === id)),
    findOne: (q) => read(rows.find((r) => matches(r, q))),
    exists: async (q) => rows.some((r) => matches(r, q)),
    countDocuments: async (q) => rows.filter((r) => matches(r, q)).length,
    create: async () => assert.fail("no duplicate listing or new set"),
    updateOne: async (q, u) => {
      const r = rows.find((r) => matches(r, q));
      if (!r || update?.(r, u.$set) === false) return { modifiedCount: 0 };
      Object.assign(r, structuredClone(u.$set));
      return { modifiedCount: 1 };
    },
  };
}

function world(t, options = {}) {
  ao.resetMemory();
  const af = {
    autofarmOffers: true, eldoradoAutoDeliver: true, eldoradoDeliverDryRun: false,
    g2gAutoDeliver: true, g2gDeliverDryRun: false, g2gOneOfferPerGame: true,
    autofarmOfferCopyMarkets: ["g2g"], autofarmOfferCopiesPerDay: 2, ...options.af,
  };
  t.mock.method(settings, "getAutoFarm", () => af);
  const now = Date.now();
  const set = (id, name) => ({
    _id: id, stockSource: "noclaim", items: [reward(name, 2), reward("Shield")],
    coverGame: game, name, note: ao.SET_NOTE, createdAt: new Date(now - day),
  });
  const target = set("new", "Sword");
  const sets = [{ ...set("old", "Cape"), stockSource: "archive" }, target];
  const row = {
    _id: "same", marketplace: "g2g", origin: "auto", externalId: "G1", status: "active",
    title: "Old bundle", description: "Original", price: 1, set: "old", autoClaimSet: true,
    accountLogin: "kept", accountId: "account", autoPaused: false, lastError: "", note: "archive",
    createdAt: new Date(now - day * 10), units: [{ orderId: "O", accountId: "A", login: "sold", deliveredAt: new Date(now - day) }],
    g2gOrderProgress: [{ orderId: "O", purchasedQty: 1 }], ...options.row,
  };
  const source = { _id: "el", marketplace: "eldorado", status: "active", set: "new", noclaimStock: true, price: 0.99 };
  const rows = [source, row];
  const remote = { status: row.status === "active" && !row.autoPaused ? "live" : "delisted",
    title: row.title, description: row.description, unit_price: row.price };
  const calls = [], pages = [], published = [];
  const hooks = {};
  const holdings = Array.from({ length: 8 }, (_, i) => ({
    loginLower: "free" + i, farm: "autofarm", inConfig: true, pendingAt: new Date(now), items: target.items,
  }));
  const mp = {
    G2G_STATUS: { DELISTED: "delisted" },
    g2gGetOffer: async () => {
      if (remote.status !== "live") throw Object.assign(Error("off"), { status: 404 });
      return { ...remote };
    },
    g2gListOffers: async () => [{ offerId: "G1", title: remote.title, unitPrice: remote.unit_price }],
    g2gPendingOrders: async () => hooks.paid?.() || [],
    g2gDelist: async () => { calls.push("down"); remote.status = "delisted"; },
    g2gUpdateOffer: async (id, fields) => {
      assert.equal(id, "G1");
      assert.equal(remote.status, "delisted");
      assert.match(row.lastError, /^evergreen: rewriting/);
      calls.push("put");
      Object.assign(remote, { title: fields.title, description: fields.description, unit_price: fields.unitPrice });
      await hooks.put?.();
    },
    g2gSetQuantity: async (_, n) => {
      assert.equal(row.autoClaimSet, false);
      assert.equal(row.noclaimStock, true);
      assert.match(row.lastError, /^evergreen: rewriting/);
      calls.push("qty " + n);
      await hooks.quantity?.();
    },
    g2gRelist: async () => {
      calls.push("up");
      remote.status = "live";
      hooks.live?.();
    },
  };
  const deps = {
    MarketplaceListing: model(rows, (r, change) => {
      calls.push(change.set ? "move" : change.status === "delisted" ? "sweep" :
        !change.lastError ? "clear" : change.lastError.includes("STOPPED") ? "stop" : "mark");
      return hooks.write?.(r, change);
    }),
    DropSet: model(sets),
    mp, floor: 1, sleep: async () => {},
    ncs: { ...ncs, deliveryEnabled: () => true, stockForListing: async () => 4, freeCandidates: async () => holdings },
    nh: {
      snapshotBase: async () => ({ holdings }), advertiseLeadMs: () => day,
      waveGoneAt: () => now + day * 5, freeReason: () => "", isFresh: () => true, durableItems: (h) => h.items,
    },
    realStockFor: async (r) => { assert.equal(r.set, source.set); assert.equal(r._id, "same"); return 4; },
    g2gCategory: (g) => g === game ? { brandId: "B" } : null,
    ual: () => ({ listingDescription: () => "House", catalogForGames: async () => new Map() }),
    nl: () => ({ publishNoclaim: async (market, input) => {
      published.push({ market, input });
      return { success: true, id: "created", externalId: "new-offer", note: "created" + ao.COPY_MARK };
    } }),
    listingGame: () => game, delistCopy: () => mp.g2gDelist(),
    pricingEvidence: () => ({ evidenceFor: async () => ({}) }),
    pricing: () => ({ priceListing: () => ({ price: 1.81 }) }),
    logEvent: () => {}, sendTelegram: async (text) => pages.push(text),
  };
  const run = () => ao.runPass({ deps, now });
  return { row, remote, calls, deps, run, sets, set, rows, hooks, holdings, source, pages, published, af, now };
}

test("real copier converts a selling archive in place at the copy price and split quantity", async (t) => {
  const w = world(t, { af: { g2gTitleV2: true } });
  const before = structuredClone(w.row);
  const out = await w.run();
  assert.deepEqual(out.errors, []);
  assert.deepEqual(w.calls, ["mark", "down", "put", "move", "qty 4", "up", "clear"]);
  assert.equal(out.copies[0].rewritten, true);
  assert.equal(w.published.length, 0);
  assert.equal(w.rows.filter((x) => x.externalId === "G1").length, 1);
  for (const k of ["units", "accountLogin", "accountId", "externalId", "_id", "g2gOrderProgress", "createdAt"])
    assert.deepEqual(w.row[k], before[k]);
  assert.equal(w.row.title, "Twitch Drops | 3 Items: Sword + Shield +1 more | Brawlhalla");
  assert.equal(w.row.price, 1.09);
  assert.equal(w.remote.unit_price, 1.09);
  assert.equal(w.row.qtyTarget, 4);
  assert.deepEqual(w.row.requiredDrops, [{ name: "Sword", qty: 2 }, { name: "Shield", qty: 1 }]);
  assert.equal(w.row.set, "new");
  assert.ok(w.row.rebundledAt.getTime() >= w.now);
  assert.equal(eg.rowFacts(w.row).managed, false);
  assert.equal(w.row.lastError, "");
  assert.ok(w.row.note.includes(ao.COPY_MARK));
});

test("swept home reopens on next set, no owner rest, no ping-pong, daily cap survives restart", async (t) => {
  const w = world(t);
  assert.equal((await w.run()).copies[0].rewritten, true);
  assert.match(w.row.title, /^Brawlhalla Twitch Drops/);
  const advance = (id) => {
    const set = w.set(id, "Skin " + id);
    w.sets.push(set);
    w.source.set = id;
    for (const h of w.holdings) h.items = set.items;
  };
  advance("second");
  const down = await ao.sweepCopies({ deps: w.deps });
  assert.equal(down.length, 1);
  assert.equal(w.row.status, "delisted");
  assert.ok(w.row.note.endsWith(ao.SWEPT_MARK));
  const out = await w.run();
  assert.deepEqual(out.errors, []);
  assert.equal(out.copies[0].externalId, "G1");
  assert.equal(w.row.status, "active");
  assert.ok(!w.row.note.includes(ao.SWEPT_MARK));
  assert.deepEqual(w.row.g2gCopyHistory.map((x) => x.set), ["new", "second"]);
  ao.resetMemory();
  advance("third");
  assert.equal((await w.run()).skipped["copy: daily limit reached"], 1);
  w.af.autofarmOfferCopiesPerDay = 3;
  w.source.set = "new";
  for (const h of w.holdings) h.items = w.sets[1].items;
  assert.equal((await w.run()).skipped["copy: already copied on a home"], 1);
  assert.equal(w.published.length, 0);
});

test("no proven home publishes normally and requests explicit auto ownership", async (t) => {
  const w = world(t, { row: { units: [] } });
  assert.deepEqual((await w.run()).errors, []);
  assert.equal(w.published[0].input.g2gAutoCopy, true);
  assert.deepEqual(w.calls, []);
});

test("an uncertain PUT on a delisted home recovers the old row and never relists it", async (t) => {
  const w = world(t, { row: { status: "delisted" } });
  w.hooks.put = () => { throw Error("timeout"); };
  assert.match((await w.run()).errors[0], /left off sale/);
  assert.deepEqual(w.calls, ["mark", "put"]);
  assert.equal(w.row.set, "old");
  delete w.hooks.put;
  await eg.recoverParked(w.deps, w.now + 700000);
  assert.equal(w.remote.title, "Old bundle");
  assert.equal(w.row.lastError, "");
  assert.equal(w.row.status, "delisted");
  assert.equal(w.remote.status, "delisted");
  assert.equal(w.published.length, 0);
});

test("a live mismatch is STOPPED off sale and paged, no replacement", async (t) => {
  const w = world(t);
  w.hooks.live = () => { w.remote.description = "wrong"; };
  const out = await w.run();
  assert.match(out.errors[0], /description/);
  assert.match(w.row.lastError, /^evergreen: STOPPED/);
  assert.equal(w.remote.status, "delisted");
  assert.equal(w.pages.length, 1);
  assert.equal(w.published.length, 0);
});

test("a rewrite cannot proceed during a stale copy HOLD, delivery outage or paid order", async (t) => {
  const w = world(t);
  w.sets.push({ ...w.set("held", "Other"), note: " — HOLD: g2g copy 2025-01-01 01:00Z: publish started and never finished" });
  assert.equal((await w.run()).skipped["copy: unfinished copy HOLD"], 1);
  w.sets.pop();
  w.af.g2gDeliverDryRun = true;
  assert.equal((await w.run()).copies.length, 0);
  w.af.g2gDeliverDryRun = false;
  w.hooks.paid = () => [{ offerId: "G1" }];
  assert.match((await w.run()).errors[0], /paid order/);
  assert.deepEqual(w.calls, []);
  assert.equal(w.published.length, 0);
});

test("a second set covering the same stock blocks the rewrite", async (t) => {
  const w = world(t);
  w.sets.push({ ...w.set("second", "Shield"), items: [reward("Shield")] });
  w.rows.push({ ...w.source, _id: "other", set: "second", marketplace: "playerauctions" });
  assert.match((await w.run()).errors[0], /overlaps/);
  assert.deepEqual(w.calls, []);
  assert.equal(w.published.length, 0);
});

test("the row CAS losing ownership restores old text and price without creating a copy", async (t) => {
  const w = world(t);
  w.hooks.write = (_, change) => change.set ? false : true;
  assert.match((await w.run()).errors[0], /row changed/);
  assert.equal(w.remote.title, "Old bundle");
  assert.equal(w.remote.unit_price, 1);
  assert.equal(w.row.set, "old");
  assert.equal(w.published.length, 0);
});

test("read-only planner identifies the next G2G action even with the new switch off", async (t) => {
  const w = world(t, { af: { g2gOneOfferPerGame: false } });
  const before = structuredClone(w.rows);
  const plan = await ao.planHomes({ deps: w.deps, now: w.now });
  assert.equal(plan.enabled, false);
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.results, [{
    game, home: { offerId: "G1", rowId: "same", sales: 1, set: "old", status: "active", paused: false },
    next: { set: "new", action: "rewrite" },
  }]);
  assert.deepEqual(w.rows, before);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.pages, []);
  assert.deepEqual(w.published, []);
});

test("read-only plan shows paid and overlapping shelf refusals without attempting a rewrite", async (t) => {
  const w = world(t, { af: { g2gOneOfferPerGame: false } });
  w.hooks.paid = () => [{ offerId: "G1" }];
  const preview = async () => (await ao.planHomes({ deps: w.deps, now: w.now })).results[0].next;
  assert.match((await preview()).skip, /paid order/);
  delete w.hooks.paid;
  w.sets.push({ ...w.set("other", "Shield"), items: [reward("Shield")] });
  w.rows.push({ ...w.source, _id: "other", set: "other", marketplace: "playerauctions" });
  assert.match((await preview()).skip, /overlaps/);
  assert.deepEqual(w.calls, []);
});

test("an order arriving during the PUT rolls back the home before cutover", async (t) => {
  const w = world(t);
  w.hooks.put = () => { w.hooks.paid = () => [{ offerId: "G1" }]; };
  assert.match((await w.run()).errors[0], /paid order/);
  assert.equal(w.row.set, "old");
  assert.equal(w.remote.title, "Old bundle");
  assert.deepEqual(w.calls, ["mark", "down", "put", "put", "clear"]);
});

test("evergreen and recovery stay out while a home writer holds this offer", async (t) => {
  const w = world(t);
  let other;
  w.hooks.put = async () => {
    other = await eg.rewriteOffer({ ...w.deps, settings }, { kind: "upgrade", offerId: "G1" }, w.sets[1]);
    await eg.recoverParked(w.deps, w.now + day);
  };
  assert.equal((await w.run()).copies[0].rewritten, true);
  assert.equal(other.skipped, "offer busy");
  assert.equal(w.calls.filter((x) => x === "put").length, 1);
});

test("source or target movement during the write never relists stale stock", async (t) => {
  const w = world(t);
  w.hooks.put = () => { w.sets[1].items[0].name = "Another spelling"; };
  assert.match((await w.run()).errors[0], /at cutover/);
  assert.equal(w.row.set, "old");
  assert.equal(w.remote.title, "Old bundle");
  assert.ok(!w.calls.includes("up"));
});

test("source disappearing during quantity stops the converted home off sale", async (t) => {
  const w = world(t);
  w.hooks.quantity = () => { w.source.status = "delisted"; };
  assert.match((await w.run()).errors[0], /before relist/);
  assert.equal(w.row.set, "new");
  assert.match(w.row.lastError, /STOPPED/);
  assert.equal(w.remote.status, "delisted");
  assert.ok(!w.calls.includes("up"));
});

test("a lost relist response stays marked until recovery verifies live content", async (t) => {
  const w = world(t);
  w.hooks.live = () => { throw Error("timeout"); };
  assert.match((await w.run()).errors[0], /unanswered/);
  assert.match(w.row.lastError, /rewriting/);
  w.remote.description = "wrong";
  await eg.recoverParked(w.deps, w.now + day);
  assert.match(w.row.lastError, /STOPPED/);
  assert.equal(w.remote.status, "delisted");
});

test("sweep spares protected rows and preserves the first sale even before conversion", async (t) => {
  const w = world(t, { row: { note: ao.COPY_MARK, noclaimStock: true, autoClaimSet: false } });
  const sweep = () => ao.sweepCopies({ deps: w.deps });
  const old = structuredClone(w.row);
  for (const fields of [{ origin: "manual" }, { rentFarm: true }, { accountOffer: "account" },
    { bulkOfferId: "bulk" }, { lastError: "evergreen: STOPPED" }, { lastError: "copy: rewriting" },
    { title: "different than G2G" }]) {
    Object.assign(w.row, fields);
    assert.deepEqual(await sweep(), []);
    for (const k of Object.keys(fields)) w.row[k] = old[k];
  }
  assert.deepEqual(w.calls, []);
  assert.equal((await sweep()).length, 1);
  assert.deepEqual(w.row.g2gCopyHistory, [{ set: "old", at: old.createdAt }]);
  assert.equal(w.row.status, "delisted");
});

test("G2G publisher stamps a new automatic copy at creation, a form field cannot opt in", async (t) => {
  const nl = require("../utils/noclaimListings");
  const Listing = require("../models/MarketplaceListing");
  const mp = require("../utils/marketplaces");
  const rows = [];
  const af = { g2gOneOfferPerGame: false };
  t.mock.method(settings, "getAutoFarm", () => af);
  t.mock.method(settings, "getNoclaimShopSettings", () => ({ enabled: true, autoDeliver: true }));
  t.mock.method(ncs, "stockForListing", async () => 2);
  t.mock.method(ncs, "stockForSet", async () => ({ free: 4 }));
  t.mock.method(mp, "g2gPublish", async () => ({ externalId: "G" + rows.length }));
  t.mock.method(Listing, "exists", async ({ externalId }) => externalId === "G2");
  t.mock.method(Listing, "create", async (row) => { rows.push(row); return { ...row, _id: rows.length }; });
  const context = { set: { _id: "s", stockSource: "noclaim", items: [reward("Sword")] },
    title: "Drops", description: "House", priceUsd: 1, body: { g2gAutoCopy: true, g2g: { qty: 4 } } };
  assert.ok((await nl.publishNoclaim("g2g", context)).success);
  assert.match((await nl.publishNoclaim("g2g", { ...context, g2gAutoCopy: true })).message, /switched off/);
  af.g2gOneOfferPerGame = true;
  assert.ok((await nl.publishNoclaim("g2g", { ...context, g2gAutoCopy: true })).success);
  assert.match((await nl.publishNoclaim("g2g", { ...context, g2gAutoCopy: true })).message, /existing offer id/);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].origin, "manual");
  assert.equal(rows[1].origin, "auto");
  assert.equal(rows[1].qtyTarget, 2);
  assert.ok(rows[1].note.includes(ao.COPY_MARK));
});

test("both G2G switches leave the Gameflip copy request unchanged", async (t) => {
  const w = world(t, { af: { autofarmOfferCopyMarkets: ["gameflip"], g2gOneOfferPerGame: false } });
  w.holdings[0].items[0].waves = [{ campaign: "Winter", qty: 2 }];
  w.deps.vaultMinLifeMs = () => day;
  w.deps.vaultAllowed = () => true;
  w.deps.buildCover = async () => "fixture";
  w.deps.unlink = async () => {};
  await w.run();
  assert.equal(w.published[0].market, "gameflip");
  const before = structuredClone(w.published[0]);
  w.af.g2gOneOfferPerGame = true;
  w.af.g2gTitleV2 = true;
  await w.run();
  assert.deepEqual(w.published[1], before);
  assert.equal(w.calls.length, 0);
});

test("title v2 alone keeps ordinary G2G publication and its claim deadline", async (t) => {
  const w = world(t, { af: { g2gTitleV2: true, g2gOneOfferPerGame: false } });
  w.holdings[0].items[0].waves = [{ campaign: "Winter", qty: 2 }];
  await w.run();
  const { input } = w.published[0];
  assert.equal(input.g2gAutoCopy, undefined);
  assert.match(input.title, /^Twitch Drops \| 3 Items/);
  assert.match(input.description, /claim these before .* UTC\./);
  assert.equal(w.calls.length, 0);
});

test("a paused conversion checks the remote title before resuming and verifies the live description", async (t) => {
  const w = world(t);
  w.deps.realStockFor = async () => 0;
  assert.equal((await w.run()).copies[0].relisted, false);
  assert.equal(w.row.autoPaused, true);
  const { resume } = require("../utils/g2gHomeOffers");
  const run = () => resume({ ...w.deps, settings }, w.row, 3);
  w.remote.title = "Changed by hand";
  await assert.rejects(run(), /differs/);
  assert.ok(!w.calls.includes("up"));
  w.remote.title = w.row.title;
  w.deps.mp.g2gSetQuantity = async (_, n) => w.calls.push("resume " + n);
  w.hooks.live = () => { w.remote.description = "wrong"; };
  await assert.rejects(run(), /STOPPED/);
  assert.equal(w.remote.status, "delisted");
  assert.match(w.row.lastError, /STOPPED/);
});

test("stock sync can finish a delayed home relist after the copier switch is turned back off", async (t) => {
  const w = world(t);
  w.deps.realStockFor = async () => 0;
  await w.run();
  w.af.g2gOneOfferPerGame = false;
  w.deps.mp.g2gSetQuantity = async (_, n) => w.calls.push("resume " + n);
  await require("../utils/g2gHomeOffers").resume({ ...w.deps, settings }, w.row, 3);
  assert.ok(w.calls.includes("resume 3"));
  assert.equal(w.row.qtyTarget, 3);
  assert.equal(w.row.autoPaused, false);
  assert.equal(w.remote.status, "live");
});

test("ordinary evergreen rewrite also uses v2 instead of the absorbed set's legacy title", async (t) => {
  const w = world(t, { af: { g2gTitleV2: true, g2gOneOfferPerGame: false } });
  const target = w.sets[1];
  target.stockSource = "archive";
  w.deps.mp.g2gSetQuantity = async () => {};
  const result = await eg.rewriteOffer({ ...w.deps, settings }, {
    kind: "upgrade", offerId: "G1", fromSet: "old", title: "Legacy", description: "Already prefixed",
    price: 1, bundlePrice: 1,
  }, target);
  assert.equal(result.relisted, true);
  assert.match(w.remote.title, /^Twitch Drops \| 3 Items/);
  assert.equal(w.row.autoClaimSet, true);
  assert.equal(w.row.description, "House");
  assert.equal(w.row.g2gCopyHistory, undefined);
});
