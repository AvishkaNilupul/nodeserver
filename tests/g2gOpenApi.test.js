const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const { getOrder, getStore, signedHeaders } = require("../utils/g2gOpenApi");

const keys = { userId: "4242", apiKey: "test-key", apiSecret: "synthetic-secret" };
const orderId = "1750000000000TEST-1";
const success = (payload) => ({ status: 200, data: { code: 20000001, payload } });

test("signs the canonical path with the key ID, seller ID and millisecond timestamp", () => {
  const headers = signedHeaders(keys, "/v2/store?ignored=true", 1750000000000);
  assert.deepEqual(headers, {
    "g2g-api-key": "test-key",
    "g2g-userid": "4242",
    "g2g-signature": "696f7140b68380666156296b865af7fefd4fea5e6f34b3e079be0b83bade9a36",
    "g2g-timestamp": "1750000000000",
    "Content-Type": "application/json",
  });
});

test("reads the configured store with a bounded request and never follows redirects", async (t) => {
  const store = { user_id: "4242", account_status: "active", seller_status: "active" };
  const get = t.mock.method(axios, "get", async (url, options) => {
    assert.equal(url, "https://open-api.g2g.com/v2/store");
    assert.equal(options.maxRedirects, 0);
    assert.ok(options.timeout > 0 && options.timeout <= 30000);
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(options.maxContentLength > 0);
    assert.equal(options.headers["g2g-api-key"], "test-key");
    assert.equal(options.headers.cookie, undefined);
    assert.equal(options.headers.authorization, undefined);
    return success(store);
  });
  assert.equal(await getStore({ ...keys, cookie: "browser-session" }), store);
  assert.equal(get.mock.callCount(), 1);
});

test("gets a single matching seller order without dropping its item suffix", async (t) => {
  const order = { order_id: orderId, seller_id: "4242", purchased_qty: 2, delivered_qty: 1 };
  t.mock.method(axios, "get", async (url) => {
    assert.equal(url, "https://open-api.g2g.com/v2/orders/" + orderId);
    return { status: 200, data: { code: "20000001", payload: order } };
  });
  assert.equal(await getOrder(keys, orderId), order);
});

test("rejects missing credentials and malformed order paths before making a request", async (t) => {
  const get = t.mock.method(axios, "get", () => assert.fail("unexpected request"));
  for (const id of ["../store", "https://example.com", "x?y", "x%2fy", null, "", ["id"]]) {
    await assert.rejects(getOrder(keys, id), /valid order ID/);
  }
  for (const invalid of [{ userId: "" }, { apiSecret: "" }, { apiKey: "\n" }]) {
    await assert.rejects(getStore({ ...keys, ...invalid }), /requires a seller ID/);
  }
  assert.equal(get.mock.callCount(), 0);
});

test("rejects HTTP, logical and malformed successes without leaking upstream data", async (t) => {
  const failure = { code: 40100001, message: keys.apiSecret };
  const get = t.mock.method(axios, "get");
  for (const [status, data, upstreamCode] of [
    [302, "<html>", null], [401, failure, "40100001"], [200, failure, "40100001"],
    [200, {}, null], [200, { code: keys.apiSecret }, null],
  ]) {
    get.mock.mockImplementation(async () => ({ status, data }));
    await assert.rejects(getStore(keys), (error) => {
      assert.equal(error.status, status);
      assert.equal(error.upstreamCode, upstreamCode);
      assert.equal(error.message.includes(keys.apiSecret), false);
      return true;
    });
  }
  get.mock.mockImplementation(async () => success([]));
  await assert.rejects(getStore(keys), /invalid payload/);
});

test("rejects responses for a different store, seller or order", async (t) => {
  const get = t.mock.method(axios, "get", async () => success({ user_id: "999" }));
  await assert.rejects(getStore(keys), /unexpected store identity/);
  for (const payload of [{ order_id: orderId, seller_id: "999" },
    { order_id: orderId.slice(0, -2), seller_id: keys.userId }]) {
    get.mock.mockImplementation(async () => success(payload));
    await assert.rejects(getOrder(keys, orderId), /unexpected order or seller identity/);
  }
});

test("transport errors expose neither Axios config nor its underlying error", async (t) => {
  t.mock.method(axios, "get", async () => {
    throw Object.assign(new Error(keys.apiSecret), { code: "ETIMEDOUT", config: { keys } });
  });
  await assert.rejects(getStore(keys), (error) => {
    assert.equal(error.message, "G2G Open API timed out");
    assert.equal(error.config, undefined);
    assert.equal(error.cause, undefined);
    return true;
  });
});
