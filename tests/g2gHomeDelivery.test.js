"use strict";
process.env.CRED_SECRET ||= "offline";
const test = require("node:test");
const assert = require("node:assert/strict");
const mp = require("../utils/marketplaces");
const Listing = require("../models/MarketplaceListing");
const { orderPredatesRewrite, deliverOrder } = require("../utils/g2gFulfiller");
const { assertDistinctArchiveIdentities } = require("../utils/g2gStockEligibility");
const { loginsOnActiveListings } = require("../utils/listedLogins");
const at = Date.UTC(2026, 11, 15);
const listing = {
  _id: "row", set: "new", marketplace: "g2g", externalId: "offer", origin: "auto", title: "New drops",
  noclaimStock: true, rebundledAt: new Date(at), g2gCopyHistory: [{ set: "new", at: new Date(at) }],
  units: [{ login: "Alice", orderId: "earlier", accountId: "archive" }],
};

test("a converted no-claim row holds a late paid order before allocation, even after switch-off", async (t) => {
  t.mock.method(Listing, "findOne", async () => listing);
  t.mock.method(mp, "g2gOrder", async () => ({
    order_item_id: "late", offer_id: "offer", buyer_id: "buyer", order_item_status: "preparing",
    purchased_qty: 1, delivered_qty: 0, refunded_qty: 0, created_at: at - 1,
  }));
  const result = await deliverOrder({ orderItemId: "late", buyerId: "buyer", offerId: "offer" }, { dryRun: false });
  assert.match(result.error, /placed before/);
  assert.equal(listing.g2gOrderProgress, undefined);
  assert.match(orderPredatesRewrite(listing, {}), /could not be read/);
  assert.equal(orderPredatesRewrite(listing, { raw: { created_at: at } }), "");
});

test("archive proof after conversion still checks account aliases, ledger proof uses its own identity", async () => {
  const deps = { BotAccount: { find: () => ({ lean: async () => [
    { _id: "archive", twitchId: "same" }, { _id: "twin", twitchId: "same" },
  ] }) } };
  await assert.rejects(assertDistinctArchiveIdentities(listing, [...listing.units, { accountId: "twin" }], { deps }), /aliases/);
  assert.equal(await assertDistinctArchiveIdentities(listing, [{ contentId: "ledger" }], { deps }), true);
});

test("swept G2G home receipts keep their login exclusion without an active stock share", async (t) => {
  t.mock.method(Listing, "find", (query) => {
    assert.deepEqual(query.$or[0], { status: "active" });
    assert.deepEqual(query.$or[1], {
      marketplace: "g2g", status: "delisted", origin: "auto", "g2gCopyHistory.0": { $exists: true },
    });
    return { lean: async () => [{ ...listing, status: "delisted", accountLogin: "Bob" }] };
  });
  assert.deepEqual(await loginsOnActiveListings(), new Set(["bob", "alice"]));
});

test("a later payment does not override the earlier order id timestamp on a home", () => {
  const raw = { payment_success_at: at + 5000 };
  assert.match(orderPredatesRewrite(listing, { orderItemId: String(at - 1) + "X", raw }), /placed before/);
  assert.match(orderPredatesRewrite(listing, { raw }), /could not be read/);
});

test("stock sync does not reopen a paused home after its source moves", async (t) => {
  const settings = require("../utils/settings");
  t.mock.method(settings, "getAutoFarm", () => ({ g2gAutoDeliver: true, g2gDeliverDryRun: false }));
  t.mock.method(settings, "getNoclaimShopSettings", () => ({ enabled: true, autoDeliver: true }));
  const id = require.resolve("../utils/g2gFulfiller");
  const cached = require.cache[id];
  delete require.cache[id];
  t.after(() => { require.cache[id] = cached; });
  const { syncStock } = require("../utils/g2gFulfiller");
  const row = { ...listing, status: "active", autoPaused: true, save: async () => {} };
  t.mock.method(Listing, "find", () => ({ limit: async () => [row], lean: async () => [row] }));
  t.mock.method(Listing, "findOne", async () => row);
  t.mock.method(Listing, "exists", async (q) => {
    assert.equal(q.marketplace, "eldorado");
    assert.equal(q.set, row.set);
    return null;
  });
  t.mock.method(require("../utils/noclaimStock"), "stockForListing", async () => 5);
  const calls = [];
  t.mock.method(mp, "g2gDelist", async () => calls.push("down"));
  t.mock.method(mp, "g2gRelist", async () => calls.push("up"));
  t.mock.method(mp, "g2gSetQuantity", async () => calls.push("qty"));
  await syncStock();
  assert.deepEqual(calls, ["down"]);
  assert.equal(row.autoPaused, true);
});
