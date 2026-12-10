const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const express = require("express");
const { createRouter } = require("../routes/g2gSellerApiRoutes");
const webhook = require("../utils/g2gWebhook");

const admin = "/marketplaces/g2g/open-api";
const callback = "/webhooks/g2g/orders";
const item = "1711234567890TEST-1";
const credentials = {
  userId: "1234", apiKey: "demo-key", apiSecret: "demo-secret",
  webhookUrl: "https://seller.example" + callback, webhookSecret: "demo-webhook-secret",
};
const event = { id: "demo-event", event_type: "order.created", payload: { order_id: item, seller_id: "1234" } };

function signature() {
  const timestamp = String(Date.now());
  const digest = createHmac("sha256", credentials.webhookSecret)
    .update(credentials.webhookUrl + credentials.userId + timestamp).digest("hex");
  return { "g2g-timestamp": timestamp, "g2g-signature": digest };
}

async function harness(t, options = {}) {
  t.mock.method(require("../utils/settings"), "getRequire2fa", () => true);
  const calls = [];
  const summary = { seller_id: "1234", order_id: item, order_status: "delivered" };
  const settings = {
    getConfig: () => ({ ...credentials }),
    status: () => ({ ...credentials, keysPresent: true, keysVerified: true, webhookConfigured: true }),
    saveVerifiedKeys: async (keys) => calls.push(["save", keys]),
    saveWebhookSecret: async (secret) => calls.push(["webhook", secret]),
    verifySavedKeys: async () => {
      calls.push(["verifySavedKeys"]);
      return { user_id: "1234", account_status: "active", seller_status: "active", private: "hidden" };
    },
    ...options.settings,
  };
  const orderService = {
    ...webhook,
    refreshOrder: async (keys, id, eventId) => { calls.push(["refresh", id, eventId]); return summary; },
    recentOrders: async (owner, limit) => { calls.push(["list", owner, limit]); return [summary]; },
    ...options.orderService,
  };
  const app = express();
  const router = createRouter({ settings, orderService });
  app.post(callback, router);
  app.use(admin, express.json());
  app.use((req, res, next) => {
    const role = req.get("x-test-role");
    req.session = role ? { admin: { role, tfa: req.get("x-missing-2fa") !== "true" } } : {};
    next();
  });
  app.use(router);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  async function request(path, method = "GET", body, headers = {}) {
    const res = await fetch(origin + path, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, data: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  }
  return { request, calls, summary };
}

const superadmin = { "x-test-role": "superadmin" };

test("every seller admin operation requires superadmin and enrollment", async (t) => {
  const { request, calls } = await harness(t);
  for (const [path, method] of [["/status", "GET"], ["/test", "POST"], ["/keys", "PUT"],
    ["/webhook", "PUT"], ["/orders", "GET"], ["/orders/" + item + "/refresh", "POST"]]) {
    const target = admin + path;
    assert.equal((await request(target, method)).status, 401);
    assert.equal((await request(target, method, undefined, { "x-test-role": "admin" })).status, 403);
    assert.equal((await request(target, method, undefined, { ...superadmin, "x-missing-2fa": "true" })).status, 403);
  }
  assert.deepEqual(calls, []);
});

test("key and webhook updates pass only validated credential fields; status responses omit every secret", async (t) => {
  const { request, calls } = await harness(t);
  const invalid = await request(admin + "/keys", "PUT", { userId: "1234" }, superadmin);
  assert.equal(invalid.status, 400);
  const { userId, apiKey, apiSecret, webhookSecret } = credentials;
  for (const reply of [
    await request(admin + "/keys", "PUT", { userId, apiKey, apiSecret, role: "unexpected" }, superadmin),
    await request(admin + "/webhook", "PUT", { webhookSecret, webhookUrl: "https://foreign.example" }, superadmin),
    await request(admin + "/status", "GET", undefined, superadmin),
  ]) {
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.data.data, {
      userId, keysPresent: true, keysVerified: true, webhookConfigured: true, webhookUrl: credentials.webhookUrl,
    });
    assert.doesNotMatch(reply.text, /demo-key|demo-secret|demo-webhook-secret/);
  }
  assert.deepEqual(calls, [["save", { userId, apiKey, apiSecret }], ["webhook", webhookSecret]]);
});

test("store check and history expose scoped data and bound the list size", async (t) => {
  const { request, calls, summary } = await harness(t);
  const store = await request(admin + "/test", "POST", undefined, superadmin);
  assert.deepEqual(store.data.data, { userId: "1234", accountStatus: "active", sellerStatus: "active" });
  assert.equal((await request(admin + "/orders?limit=101", "GET", undefined, superadmin)).status, 400);
  assert.deepEqual((await request(admin + "/orders?limit=3", "GET", undefined, superadmin)).data.data, [summary]);
  assert.deepEqual((await request(admin + "/orders/" + item + "/refresh", "POST", undefined, superadmin)).data.data, summary);
  assert.deepEqual(calls, [["verifySavedKeys"], ["list", "1234", 3], ["refresh", item, undefined]]);
});

test("a rejected candidate or test reports G2G credentials as a gateway failure; no secret is exposed", async (t) => {
  const reject = async () => { throw Object.assign(new Error(credentials.apiSecret), { status: 401, upstreamCode: "40100001" }); };
  const { request } = await harness(t, { settings: { saveVerifiedKeys: reject, verifySavedKeys: reject } });
  for (const reply of [await request(admin + "/keys", "PUT", credentials, superadmin),
    await request(admin + "/test", "POST", undefined, superadmin)]) {
    assert.equal(reply.status, 502);
    assert.match(reply.data.message, /G2G rejected/);
    assert.equal(reply.text.includes(credentials.apiSecret), false);
  }
});

test("operator setup replies allow only predetermined diagnostics", async (t) => {
  const collision = "The saved G2G API credentials changed during verification. Test the current key again.";
  let reason = collision;
  const { request } = await harness(t, { settings: { verifySavedKeys() {
    throw Object.assign(new Error(reason), { statusCode: 409 });
  } } });
  const check = () => request(admin + "/test", "POST", undefined, superadmin);
  assert.equal((await check()).data.message, collision);
  reason += " " + credentials.apiSecret;
  const unknown = await check();
  assert.equal(unknown.status, 409);
  assert.ok(!unknown.text.includes(credentials.apiSecret));
});

test("disabled receiver and invalid or stale signatures perform zero order reads", async (t) => {
  let configured = false;
  const { request, calls } = await harness(t, {
    settings: { getConfig: () => ({ ...credentials, webhookSecret: configured ? credentials.webhookSecret : "" }) },
  });
  assert.equal((await request(callback, "POST", event, signature())).status, 404);
  configured = true;
  assert.equal((await request(callback, "POST", event)).status, 401);
  assert.equal((await request(callback, "POST", event, { ...signature(), "g2g-timestamp": "1600000000000" })).status, 401);
  assert.deepEqual(calls, []);
});

test("valid callback uses the official order lookup, acknowledges repeats, and ignores unrelated events", async (t) => {
  const { request, calls } = await harness(t);
  const deliver = (body) => request(callback, "POST", body, signature());
  assert.equal((await deliver({ event_type: "offer.low_stock" })).status, 200);
  assert.equal((await deliver({ ...event, payload: {} })).status, 400);
  assert.equal((await deliver({ ...event, payload: { ...event.payload, seller_id: "4321" } })).status, 400);
  assert.equal((await deliver({ ...event, payload: { ...event.payload, email: "x".repeat(70_000) } })).status, 413);
  assert.equal((await deliver(event)).status, 200);
  assert.equal((await deliver(event)).status, 200);
  assert.deepEqual(calls, [["refresh", item, event.id], ["refresh", item, event.id]]);
});

test("database failure requests retry and a subsequent redelivery can succeed", async (t) => {
  let attempts = 0;
  const { request } = await harness(t, { orderService: { refreshOrder: async () => {
    if (++attempts === 1) throw new Error(credentials.apiSecret);
  } } });
  const failed = await request(callback, "POST", event, signature());
  assert.equal(failed.status, 503);
  assert.equal(failed.text.includes(credentials.apiSecret), false);
  assert.equal((await request(callback, "POST", event, signature())).status, 200);
  assert.equal(attempts, 2);
});

test("limits simultaneous upstream order checks and releases capacity after completion", async (t) => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let ready;
  const saturated = new Promise(resolve => { ready = resolve; });
  let calls = 0;
  const { request } = await harness(t, { orderService: { refreshOrder: async () => {
    if (++calls === 8) ready();
    await blocked;
  } } });
  const send = (i) => request(callback, "POST", { ...event, id: "event-" + i }, signature());
  const pending = Array.from({ length: 8 }, (_, i) => send(i));
  try {
    await saturated;
    assert.equal((await send(8)).status, 429);
    assert.equal(calls, 8);
  } finally {
    release();
  }
  assert.deepEqual((await Promise.all(pending)).map(r => r.status), Array(8).fill(200));
  assert.equal((await send(8)).status, 200);
});
