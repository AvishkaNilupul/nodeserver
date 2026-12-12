"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

for (const failure of [
  { code: "DELIVERY_RESULT_UNKNOWN", message: "an earlier quantity attempt is unresolved" },
  { code: "ETIMEDOUT", message: "quantity read-back timed out" },
]) {
  test("verified chat with " + failure.code + " requests review without telling the seller to increment", async t => {
    const id = "1700000000000TEST-1";
    const order = { orderItemId: id, offerId: "G123", buyerId: "201",
      title: "Test item", currency: "USD", amount: 1 };
    const unit = { orderId: id, login: "fixture", messagedAt: new Date(), deliveredAt: null };
    const listing = { _id: "fixture", externalId: order.offerId, units: [unit],
      g2gOrderProgress: [{ orderId: id, purchasedQty: 1, refundedQty: 0, initialDeliveredQty: 0 }] };
    const notices = [], logs = [];
    let sends = 0;
    const stubs = {
      "../models/MarketplaceListing": { findOne: async q => q.externalId ? listing : null },
      "../utils/settings": { getAutoFarm: () => ({ g2gAutoDeliver: true, g2gDeliverDryRun: false }) },
      "../utils/marketplaces": {
        g2gOrderCounts: async () => ({ delivering: 1 }),
        g2gPendingOrders: async () => [{ ...order }],
        g2gOrder: async () => ({
          order_item_id: id, offer_id: order.offerId, buyer_id: order.buyerId,
          order_item_status: "delivering", purchased_qty: 1, delivered_qty: 0, refunded_qty: 0,
        }),
        g2gSetDeliveredQty: async () => { throw Object.assign(Error(failure.message), failure); },
      },
      "../utils/g2gProofEvidence": { heldOrderIds: async () => new Set() },
      "../utils/g2gChat": { sendToBuyer: async () => { sends++; } },
      "../utils/eldoradoFulfiller": {},
      "../utils/g2gFarmService": { deliverFarmOrder: async () => null },
      "../utils/epicG2g": { deliverOrder: async () => null },
      "../utils/steamG2g": { deliverOrder: async () => null },
      "../utils/intakeWatch": { ok: async () => {} },
      "../utils/telegram": { sendTelegram: async text => {
        notices.push(text);
        return { sent: 1, failed: 0 };
      }},
    };
    const resolved = new Map(Object.entries(stubs).map(([name, stub]) => [require.resolve(name), stub]));
    const load = Module._load;
    t.mock.method(Module, "_load", function (name, parent) {
      const key = Module._resolveFilename(name, parent);
      return resolved.get(key) ?? load.apply(this, arguments);
    });
    t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
    const file = require.resolve("../utils/g2gFulfiller");
    delete require.cache[file];
    t.after(() => { delete require.cache[file]; });
    const g = require(file);
    for (let pass = 0; pass < 2; pass++) {
      const { results: [result] } = await g.deliverPendingOrders();
      assert.equal(result.sent, 1);
      assert.equal(result.awaitingConfirm, true);
      assert.match(result.detail, /delivered count is unconfirmed/);
      assert.ok(result.detail.includes(failure.message));
    }
    assert.equal(unit.deliveredAt, null);
    assert.equal(sends, 0);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Check the delivered quantity/);
    assert.match(notices[0], /Leave the count unchanged until all pending attempts are resolved/);
    assert.match(notices[0], /Do NOT send another account/);
    assert.match(logs.join("\n"), /check the delivered count/);
    assert.doesNotMatch([...logs, ...notices].join("\n"), /refused|mark it delivered|confirm it on G2G|would not take/i);
  });
}
