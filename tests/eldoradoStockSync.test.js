// The Eldorado stock sync reads the seller's own offer list once and looks at an
// offer on its own only when something differs. It must decide exactly what it
// decided when it read every offer, stop at a 429 and carry on from there, and
// never record a pause or a resume that did not happen.
// Also: a delivery refused with 429 is retried before anyone is paged, and never
// hands a second set of accounts to the same order.
// No database and no network.
//
// Run: node --test tests/eldoradoStockSync.test.js
const test = require("node:test");
const assert = require("node:assert");

process.env.CRED_SECRET = "test-only";
const settings = require("../utils/settings");
settings.getAutoFarm = () => ({ eldoradoAutoDeliver: true, eldoradoDeliverDryRun: false });
let candidates = [];
require("../routes/shopRoutes").availableAccountsForSet = async () => candidates;
require("../utils/listedLogins").loginsOnActiveListings = async () => new Set();
const reserved = [];
require("../utils/dropReservation").reserveSetOnAccount = async (id) => (reserved.push(id), true);

const mp = require("../utils/marketplaces");
const MarketplaceListing = require("../models/MarketplaceListing");
const DropSet = require("../models/DropSet");
const DropLog = require("../models/DropLog");
const BotAccount = require("../models/BotAccount");
const supplied = require("../utils/suppliedStock");
const f = require("../utils/eldoradoFulfiller");

const lean = (v) => ({ lean: async () => v });
const err = (status) => Object.assign(new Error("Eldorado failed (HTTP " + status + ")"), { status });
let rows, offers, stock, calls, fail, listFails, pages;

supplied.stockFor = async (row) => stock[row.externalId];
MarketplaceListing.find = async () => rows;
mp.keyStatus = () => ({ eldorado: { configured: true } });
mp.eldoradoMyListings = async (page, size) => {
  pages.push(page);
  if (listFails) throw listFails;
  const all = Object.values(offers);
  return { totalPages: Math.ceil(all.length / size) || 1, results: all.slice((page - 1) * size, page * size).map((o) => ({ ...o })) };
};
const call = (name, act) => async (id, arg) => {
  calls.push(name + " " + id + (arg === undefined ? "" : " " + arg));
  const e = fail[name + " " + id];
  if (e) throw e;
  return act(id, arg);
};
mp.eldoradoOffer = call("read", (id) => (offers[id] ? { ...offers[id] } : null));
mp.eldoradoDelist = call("pause", (id) => void (offers[id].offerState = "Paused"));
mp.eldoradoRelist = call("resume", (id) => void (offers[id].offerState = "Active"));
mp.eldoradoSetQuantity = call("quantity", (id, q) => void (offers[id].quantity = q));

function add(id, offerState, quantity, real, autoPaused = false) {
  rows.push({ _id: "row-" + id, externalId: id, title: id, accountOffer: "o", autoPaused, lastError: autoPaused ? "paused" : "", saves: 0, async save() { this.saves++; } });
  offers[id] = { id, offerState, quantity };
  stock[id] = real;
}
const row = (id) => rows.find((r) => r.externalId === id);
const sync = (o) => f.syncBundleStock({ readGapMs: 0, ...o });

test.beforeEach(() => {
  rows = []; offers = {}; stock = {}; calls = []; fail = {}; listFails = null; pages = [];
  f.stockSync.next = null;
  f.stockSync.limited = false;
  f.stockSync.unreadable.clear();
});

test("offers that already match cost no request of their own", async () => {
  for (let i = 0; i < 120; i++) add("same" + i, "Active", 5, 5);
  add("empty", "Paused", 3, 0, true);
  add("owner", "Paused", 4, 4, false);
  assert.deepEqual(await sync(), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(pages, [1, 2, 3]);
});

test("every kind of change is still made, on a fresh read", async () => {
  add("dry", "Active", 5, 0);
  add("back", "Paused", 5, 2, true);
  add("less", "Active", 5, 3);
  await sync();
  assert.deepEqual(calls, ["read dry", "pause dry", "read back", "resume back", "quantity back 2", "read less", "quantity less 3"]);
  assert.equal(row("dry").autoPaused, true);
  assert.equal(row("back").autoPaused, false);
});

test("a stale list never decides a change", async () => {
  add("moved", "Active", 5, 4);
  const page = mp.eldoradoMyListings;
  mp.eldoradoMyListings = async (...a) => {
    const r = await page(...a);
    offers.moved.quantity = 4; // sold one after the list was read
    return r;
  };
  try { await sync(); } finally { mp.eldoradoMyListings = page; }
  assert.deepEqual(calls, ["read moved"]);
});

test("an offer missing from the list is read on its own, a dead one is logged once", async () => {
  add("gone", "Active", 1, 1);
  delete offers.gone;
  fail["read gone"] = err(404);
  const lines = [];
  const error = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try { await sync(); await sync(); } finally { console.error = error; }
  assert.deepEqual(calls, ["read gone", "read gone"]);
  assert.equal(lines.length, 1);
  assert.equal(f.stockSync.next, null);
});

test("a 429 ends the pass, and the next one starts after that listing", async () => {
  for (const id of ["a", "b", "c", "d"]) add(id, "Active", 5, 3);
  fail["read b"] = err(429);
  await sync();
  assert.deepEqual(calls, ["read a", "quantity a 3", "read b"]);
  assert.equal(f.stockSync.next, "row-c");
  assert.equal(f.stockSync.limited, true);
  calls = []; fail = {};
  await sync();
  assert.deepEqual(calls, ["read c", "quantity c 3", "read d", "quantity d 3", "read b", "quantity b 3"]);
  assert.equal(f.stockSync.next, null);
  assert.equal(f.stockSync.limited, false);
});

test("a 429 on the list itself makes no other request", async () => {
  add("a", "Active", 5, 3);
  listFails = err(429);
  await sync();
  assert.deepEqual(calls, []);
  assert.equal(f.stockSync.next, "row-a");
});

test("without the list every offer is read, a capped number per pass, none left out", async () => {
  for (let i = 0; i < 250; i++) add("o" + i, "Active", 5, 5);
  listFails = err(500);
  const seen = new Set();
  for (let pass = 0; pass < 3; pass++) {
    calls = [];
    await sync();
    assert.ok(calls.length <= f.STOCK_READS_PER_PASS);
    calls.forEach((c) => seen.add(c));
  }
  assert.equal(seen.size, 250);
});

test("a pause or resume that failed is not recorded, and is tried again", async () => {
  add("dry", "Active", 5, 0);
  add("back", "Paused", 2, 2, true);
  fail["pause dry"] = err(500);
  fail["resume back"] = err(500);
  await sync();
  assert.equal(row("dry").autoPaused, false);
  assert.equal(row("back").autoPaused, true);
  assert.equal(row("dry").saves + row("back").saves, 0);
  fail = {};
  await sync();
  assert.equal(offers.dry.offerState, "Paused");
  assert.equal(offers.back.offerState, "Active");
  assert.equal(row("dry").autoPaused, true);
  assert.equal(row("back").autoPaused, false);
});

test("a dry run changes nothing", async () => {
  add("dry", "Active", 5, 0);
  add("less", "Active", 5, 3);
  assert.equal((await sync({ dryRun: true })).length, 2);
  assert.deepEqual(calls, ["read dry", "read less"]);
});

// --- delivery ---------------------------------------------------------------
const pages429 = [];
require("../utils/telegram").sendTelegram = async (t) => void pages429.push(t);
require("../utils/eldoradoFarmService").deliverFarmOrder = async () => null;
require("../utils/operatorFarm").previewFreshAccounts = async () => ({ eligibleTotal: 9999 });
mp.eldoradoEnsureFreshSession = async () => {};
DropSet.findById = () => lean({ _id: "s1", name: "Set", items: [{ name: "Drop" }] });
DropLog.find = () => lean([]);
BotAccount.findById = (id) => lean({ login: "login-" + id, credPassword: require("../utils/secretBox").encrypt("test-only") });

function setOrder(id) {
  const listing = { _id: "l", externalId: "x", autoClaimSet: true, set: "s1", units: [], markModified() {}, async save() {} };
  MarketplaceListing.findOne = async () => listing;
  candidates = [{ accountId: "a1", login: "login-a1" }, { accountId: "a2", login: "login-a2" }];
  reserved.length = pages429.length = 0;
  mp.eldoradoPaidOrders = async () => [{ id, offerId: "x", sellerId: "s", purchaseQuantity: 1, talkJsConversationId: "chat" }];
  return listing;
}

test("a 429 on marking delivered sends the same account again, never a second one", async () => {
  const listing = setOrder("r1");
  const sent = [];
  let marks = 0;
  mp.eldoradoSendOrderMessage = async (o, text) => void sent.push(text);
  mp.eldoradoMarkDelivered = async () => { if (++marks === 1) throw err(429); };
  await f.deliverPaidOrders();
  await f.deliverPaidOrders();
  assert.deepEqual(reserved, ["a1"]);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.equal(listing.units.length, 1);
  assert.equal(pages429.length, 0);
  assert.equal(f.setClaims.size, 0);
});

test("a delivery refused with 429 pages only when it keeps happening", async () => {
  setOrder("r2");
  mp.eldoradoSendOrderMessage = async () => { throw err(429); };
  for (let i = 1; i < f.RATE_LIMIT_PAGE_AFTER; i++) await f.deliverPaidOrders();
  assert.equal(pages429.length, 0);
  await f.deliverPaidOrders();
  await f.deliverPaidOrders();
  assert.equal(pages429.length, 1);
  assert.deepEqual(reserved, ["a1"]);
  f.setClaims.clear();
});

test("a set order with no account left to hand over pages", () => {
  assert.equal(f.alertsOperator("only 0 of 1 accounts still held the full set UNCLAIMED at delivery time"), true);
});

test("policy retry waits for real stock, preserves pauses and never edits a closed or invalid tier offer", async (t) => {
  function item(id, state, quantity, tiers = []) {
    add(id, state, quantity, quantity);
    Object.assign(offers[id], {
      gameId: "235", category: "CustomItem", offerTitle: "Rust Twitch Drops",
      description: "One Twitch account", volumeDiscounts: tiers,
    });
  }
  item("sold", "Closed", 0);
  item("discount", "Paused", 4, [{ quantity: 5, percentage: 10 }]);
  item("new", "Active", 4);
  item("held", "Paused", 1);
  item("other", "Active", 1);
  offers.other.category = "Account";
  const mirror = [];
  t.mock.method(MarketplaceListing, "updateOne", async (filter, patch) => {
    assert.equal(filter.marketplace, "eldorado");
    assert.equal(filter.description, "One Twitch account");
    assert.deepEqual(Object.keys(patch.$set), ["description"]);
    mirror.push(filter.externalId);
  });
  t.mock.method(mp, "eldoradoUpdateOffer", async (id, patch) => {
    assert.deepEqual(Object.keys(patch).sort(), ["description", "expectedOffer"]);
    assert.deepEqual(patch.expectedOffer, offers[id]);
    assert.match(patch.description, /^BEFORE BUYING & REFUND POLICY/);
    offers[id].description = patch.description;
    return offers[id];
  });
  await sync({ dryRun: true });
  assert.deepEqual(mirror, []);
  await sync();
  assert.deepEqual(mirror, ["new", "held"]);
  assert.equal(offers.held.offerState, "Paused");
  assert.equal(offers.sold.quantity, 0);
  await sync();
  assert.equal(mirror.length, 2);
  offers.sold.offerState = "Active";
  offers.sold.quantity = stock.sold = 1;
  offers.discount.quantity = stock.discount = 5;
  await sync();
  assert.deepEqual(mirror, ["new", "held", "sold", "discount"]);
  assert.deepEqual(calls, []);
});

test("policy catch-up is limited to two offers and stops on a rate limit", async t => {
  for (const id of ["x", "y", "z"]) {
    add(id, "Active", 2, 2);
    Object.assign(offers[id], {
      gameId: "235", category: "CustomItem", offerTitle: "Game Twitch Drops", description: "Twitch inventory",
    });
  }
  t.mock.method(MarketplaceListing, "updateOne", async () => {});
  const updates = t.mock.method(mp, "eldoradoUpdateOffer", async (id, patch) => {
    offers[id].description = patch.description;
    return offers[id];
  });
  updates.mock.mockImplementationOnce(async () => { throw err(429); });
  await sync();
  assert.equal(updates.mock.callCount(), 1);
  assert.equal(f.stockSync.limited, true);
  await sync();
  assert.equal(updates.mock.callCount(), 3);
  await sync();
  assert.equal(updates.mock.callCount(), 4);
});

// --- the last one sold ------------------------------------------------------
// A sale took the only account of a set and the offer stayed on sale
// for 15 minutes, until the next stock sync.
function soldRow(t, id, quantity, real, extra = {}) {
  add(id, "Active", quantity, real);
  const r = Object.assign(row(id), extra);
  const marks = [];
  t.mock.method(MarketplaceListing, "findOne", async (q) => {
    assert.equal(q.status, "active");
    assert.equal(q.bulkOfferId, null);
    return q.externalId === id ? r : null;
  });
  t.mock.method(MarketplaceListing, "updateOne", async (q, patch) => {
    assert.deepEqual(q, { _id: "row-" + id, status: "active" });
    marks.push(patch.$set);
  });
  return marks;
}

test("delivering the last account takes the offer off sale in the same tick", async (t) => {
  setOrder("last1");
  offers.x = { id: "x", offerState: "Active", quantity: 1 };
  candidates = [{ accountId: "a1", login: "login-a1" }];
  mp.eldoradoSendOrderMessage = async () => {};
  mp.eldoradoMarkDelivered = async () => { calls.push("delivered"); candidates = []; };
  const marks = [];
  t.mock.method(MarketplaceListing, "updateOne", async (q, patch) => void marks.push(patch.$set));
  const r = await f.deliverPaidOrders();
  assert.equal(r.results[0].delivered, 1);
  assert.deepEqual(calls, ["delivered", "read x", "pause x"]);
  assert.deepEqual(marks, [{ autoPaused: true, lastError: "paused: no claimable stock" }]);
});

test("two orders for one offer are both delivered before it is paused, once", async (t) => {
  setOrder("two1");
  offers.x = { id: "x", offerState: "Active", quantity: 2 };
  mp.eldoradoPaidOrders = async () => ["two1", "two2"].map((id) => ({ id, offerId: "x", sellerId: "s", purchaseQuantity: 1, talkJsConversationId: "chat" }));
  mp.eldoradoSendOrderMessage = async () => {};
  mp.eldoradoMarkDelivered = async (id) => { calls.push("delivered " + id); candidates = candidates.slice(1); };
  t.mock.method(MarketplaceListing, "updateOne", async () => {});
  await f.deliverPaidOrders();
  assert.deepEqual(calls, ["delivered two1", "delivered two2", "read x", "pause x"]);
});

test("after a sale the quantity is only ever lowered", async (t) => {
  const marks = soldRow(t, "less", 5, 3);
  await f.lowerSoldStock("less");
  assert.deepEqual(calls, ["read less", "quantity less 3"]);
  calls = [];
  stock.less = 9;
  assert.equal(await f.lowerSoldStock("less"), null);
  assert.deepEqual(calls, ["read less"]);
  assert.deepEqual(marks, []);
});

test("an offer already paused, closed or unknown is left alone", async (t) => {
  soldRow(t, "p", 1, 0);
  for (const state of ["Paused", "Closed"]) {
    offers.p.offerState = state;
    assert.equal(await f.lowerSoldStock("p"), null);
  }
  assert.equal(await f.lowerSoldStock("not-ours"), null);
  assert.deepEqual(calls, ["read p", "read p"]);
});

test("a stock count that failed never pauses an offer", async (t) => {
  soldRow(t, "c", 1, null);
  assert.equal(await f.lowerSoldStock("c"), null);
  const shop = require("../routes/shopRoutes");
  t.mock.method(shop, "availableAccountsForSet", async () => { throw new Error("database down"); });
  t.mock.method(console, "error", () => {});
  Object.assign(row("c"), { accountOffer: null, autoClaimSet: true, set: "s1" });
  assert.equal(await f.lowerSoldStock("c"), null);
  assert.deepEqual(calls, []);
});

test("a no-claim offer is counted from the no-claim shelf", async (t) => {
  const marks = soldRow(t, "n", 1, 7, { noclaimStock: true, autoClaimSet: true });
  t.mock.method(require("../utils/noclaimStock"), "stockForListing", async () => 0);
  await f.lowerSoldStock("n");
  assert.deepEqual(calls, ["read n", "pause n"]);
  assert.equal(marks.length, 1);
});

test("a pause that failed is not recorded, and the delivery still counts", async (t) => {
  const marks = soldRow(t, "e", 1, 0);
  t.mock.method(console, "error", () => {});
  fail["pause e"] = err(500);
  assert.equal(await f.lowerSoldStock("e"), null);
  assert.deepEqual(marks, []);
});
