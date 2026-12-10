const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const test = require("node:test");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const G2gSellerOrder = require("../models/G2gSellerOrder");
const openApi = require("../utils/g2gOpenApi");
const { verifyWebhook, eventOrderId, refreshOrder, recentOrders } = require("../utils/g2gWebhook");

const config = { callbackUrl: "https://merchant.example/webhooks/g2g", userId: "102", webhookSecret: "test-only" };
const keys = { userId: config.userId, apiKey: "test-key", apiSecret: "test-secret" };
const timestamp = "1653278884000";
const item = "1234567890123TEST-1";

function headers() {
  return {
    "g2g-timestamp": timestamp,
    "g2g-signature": createHmac("sha256", config.webhookSecret)
      .update(config.callbackUrl + config.userId + timestamp).digest("hex"),
  };
}

function order(overrides = {}) {
  return {
    seller_id: keys.userId, order_id: item, order_status: "paid",
    purchased_qty: 3, refunded_qty: 0, delivered_qty: 0, updated_at: Number(timestamp),
    amount: 4.5, unit_price: 1.5, currency: "USD",
    buyer_id: "never-store-this", seller_store_name: "private",
    delivery_info: ["private"], ...overrides,
  };
}

test("webhook authenticates the exact registered URL, seller, and fresh transmission timestamp", () => {
  const now = Number(timestamp);
  // Official fixed example from message-signature-1237168m0.
  assert.equal(verifyWebhook({
    callbackUrl: "https://www.your_webhook_url.com", userId: "100000",
    webhookSecret: "gBW1wXgBNnA",
  }, {
    "g2g-timestamp": timestamp,
    "g2g-signature": "645343db00f974f5dab1f9e9ed8d4846a265e150291009fe40bfbdf437cfa16a",
  }, now), true);
  assert.equal(verifyWebhook(config, headers(), now), true);
  assert.equal(verifyWebhook({ ...config, callbackUrl: config.callbackUrl + "/" }, headers(), now), false);
  assert.equal(verifyWebhook({ ...config, userId: "103" }, headers(), now), false);
  assert.equal(verifyWebhook({ ...config, webhookSecret: keys.apiSecret }, headers(), now), false);
  assert.equal(verifyWebhook(config, headers(), now + 300000), true);
  assert.equal(verifyWebhook(config, headers(), now + 300001), false);
  assert.equal(verifyWebhook(config, headers(), now - 300001), false);
  assert.equal(verifyWebhook(config, { ...headers(), "g2g-signature": ["bad"] }, now), false);
  assert.equal(verifyWebhook(config, { ...headers(), "g2g-timestamp": [timestamp] }, now), false);
  assert.equal(verifyWebhook(config, { ...headers(), "g2g-signature": "x".repeat(64) }, now), false);
  assert.throws(() => verifyWebhook({}, headers(), now), { statusCode: 503 });
});

test("only a supported event with an exact order item ID triggers a lookup", () => {
  assert.equal(eventOrderId({ event_type: "order.refunded", payload: { order_id: item } }), item);
  assert.equal(eventOrderId({ event_type: "offer.low_stock", payload: { order_id: item } }), null);
  assert.throws(() => eventOrderId({ payload: { order_id: item } }), { statusCode: 400 });
  for (const id of [null, [], "1234567890123TEST", "../bad-1", "a".repeat(128) + "-1"]) {
    assert.throws(() => eventOrderId({ event_type: "order.completed", payload: { order_id: id } }), { statusCode: 400 });
  }
});

test.describe("official order snapshots", () => {
  let db;
  test.before(async () => {
    db = await MongoMemoryServer.create();
    await mongoose.connect(db.getUri("g2g_seller_order_test"));
    await G2gSellerOrder.init();
  });
  test.after(async () => {
    await mongoose.disconnect();
    if (db) await db.stop();
  });
  test.beforeEach(() => G2gSellerOrder.deleteMany({}));

  test("uses only the official response and omits the buyer, store name, and delivery content", async t => {
    const lookup = t.mock.method(openApi, "getOrder", async () => order());
    const id = eventOrderId({ event_type: "order.completed", payload: { order_id: item, order_status: "cancelled", purchased_qty: 500 } });
    const result = await refreshOrder(keys, id);
    assert.deepEqual(lookup.mock.calls[0].arguments, [keys, item]);
    assert.equal(result.order_status, "paid");
    assert.equal(result.purchased_qty, 3);
    const saved = await G2gSellerOrder.collection.findOne({ order_id: item });
    for (const attr of ["buyer_id", "seller_store_name", "delivery_info", "apiSecret", "apiKey"]) {
      assert.equal(attr in saved, false);
      assert.equal(attr in result, false);
    }
    assert.equal("_id" in result, false);
    assert.deepEqual(await recentOrders(keys.userId), [result]);
    assert.deepEqual(await recentOrders("103"), []);
    await assert.rejects(recentOrders(keys.userId, 101), { statusCode: 400 });
  });

  test("concurrent inserts and late responses keep the highest confirmed version", async t => {
    const version = Number(timestamp);
    let turn = 0;
    t.mock.method(openApi, "getOrder", async () => {
      const n = turn++;
      return order({ updated_at: version + n % 3, delivered_qty: n % 3 });
    });
    await Promise.all(Array.from({ length: 10 }, () => refreshOrder(keys, item)));
    const late = await refreshOrder(keys, item);
    assert.equal(late.updated_at, version + 2);
    assert.equal(late.delivered_qty, 2);
    assert.equal(await G2gSellerOrder.countDocuments(), 1);
  });

  test("only simultaneous identical deliveries share a lookup and failures permit retry", async t => {
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const lookup = t.mock.method(openApi, "getOrder", async () => { await barrier; return order(); });
    const pending = [
      refreshOrder(keys, item, "event-1"),
      refreshOrder(keys, item, "event-1"),
      refreshOrder(keys, item, "event-2"),
    ];
    assert.equal(lookup.mock.callCount(), 2);
    release();
    await Promise.all(pending);
    lookup.mock.mockImplementation(async () => { throw new Error("upstream unavailable"); });
    await assert.rejects(refreshOrder(keys, item, "event-2"), /upstream unavailable/);
    lookup.mock.mockImplementation(async () => order());
    assert.equal((await refreshOrder(keys, item, "event-2")).order_id, item);
    assert.equal(lookup.mock.callCount(), 4);
  });

  test("rejects foreign sellers, wrong items and invalid versions or quantities without recording them", async t => {
    const lookup = t.mock.method(openApi, "getOrder", async () => order());
    for (const overrides of [{ seller_id: "103" }, { order_id: item + "0" }, { updated_at: null }, { delivered_qty: -1 }]) {
      lookup.mock.mockImplementation(async () => order(overrides));
      await assert.rejects(refreshOrder(keys, item), { statusCode: 502 });
    }
    assert.equal(await G2gSellerOrder.countDocuments(), 0);
  });
});
