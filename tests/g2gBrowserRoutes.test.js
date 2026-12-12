const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../routes/g2gBrowserRoutes");

const root = "/marketplaces/g2g/browser";
const id = "1761234567890TEST-1";
const date = "2026-12-10T09:04:00.000Z";
const row = { orderItemId: id, title: "Game item", status: "Delivered", purchasedQty: 2,
  amount: 13.5, currency: "USD", extraBuyerData: "must stay private" };
const snapshot = { queue: "completed", counts: { completed: 44, unrelatedPrivateField: 7 },
  pagesRead: 1, complete: false, orders: [row], privateDebugData: "must stay private" };

async function harness(t, overrides = {}) {
  const calls = [];
  const client = {
    async status() { calls.push("status"); return { state: "ready", checkedAt: date, debugData: "must stay private" }; },
    async orders(queue) { calls.push(queue); return snapshot; },
    async detail(order) {
      calls.push(order);
      return { ...row, offerId: "G123TEST", serviceId: null, sellerStatus: "Completed", deliveredQty: 2,
        refundedQty: 0, unitPrice: 6.75, buyer: { email: "must stay private" } };
    },
    async openOrder(orderItemId) { calls.push(["desktop", orderItemId]); return { orderItemId, opened: true, secret: "hidden" }; },
    async openChat(orderItemId) { calls.push(["chat", orderItemId]); return { orderItemId, state: "operator_chat", secret: "hidden" }; },
    ...overrides,
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.get("x-role");
    if (role) req.session = { admin: { role, tfa: req.get("x-tfa") === "yes" } };
    next();
  });
  app.use(root, createRouter(client));
  const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  async function hit(path, options = {}) {
    const source = "http://127.0.0.1:" + server.address().port;
    const response = await fetch(source + root + path, {
      method: options.body ? "POST" : "GET",
      headers: { "content-type": "application/json", "x-role": options.role ?? "superadmin", "x-tfa": options.tfa ?? "yes",
        origin: options.origin ?? (process.env.PUBLIC_BASE_URL ? new URL(process.env.PUBLIC_BASE_URL).origin : source),
        ...options.headers },
      body: options.body && JSON.stringify(options.body),
    });
    return { status: response.status, reply: await response.json(), headers: response.headers };
  }
  return { hit, calls };
}

test("every seller browser operation requires a 2FA verified superadmin before contacting the worker", async t => {
  const { hit, calls } = await harness(t);
  for (const [path, body] of [["/status"], ["/orders", { queue: "all" }], ["/order", { orderItemId: id }], ["/open-order", { orderItemId: id }], ["/open-chat", { orderItemId: id }], ["/offer", { offerId: "GAB123" }]]) {
    assert.equal((await hit(path, { body, role: "" })).status, 401);
    assert.equal((await hit(path, { body, role: "admin" })).status, 403);
    assert.equal((await hit(path, { body, tfa: "no" })).status, 403);
  }
  assert.deepEqual(calls, []);
});

test("forwards only fixed reads, validates the response identity and projects the dashboard fields", async t => {
  const { hit, calls } = await harness(t);
  const status = await hit("/status");
  assert.deepEqual(status.reply, { success: true, data: { state: "ready", checkedAt: date } });
  assert.equal(status.headers.get("cache-control"), "no-store");
  const snap = await hit("/orders", { body: { queue: "completed", address: "unused" } });
  assert.deepEqual(snap.reply.data, { queue: "completed", counts: { completed: 44 }, pagesRead: 1, complete: false,
    orders: [{ orderItemId: id, title: row.title, purchasedQty: 2, status: "Delivered", amount: 13.5, currency: "USD" }] });
  const detail = await hit("/order", { body: { orderItemId: id } });
  assert.deepEqual(detail.reply.data, { orderItemId: id, title: row.title, purchasedQty: 2, status: "Delivered", currency: "USD",
    offerId: "G123TEST", serviceId: null, sellerStatus: "Completed", deliveredQty: 2, refundedQty: 0, unitPrice: 6.75 });
  assert.deepEqual(calls, ["status", "completed", "status", id]);
});

test("invalid IDs and arbitrary queue or URL values never reach the browser", async t => {
  const { hit, calls } = await harness(t);
  for (const value of [[], null, {}, "https://www.g2g.com/", "../", "__proto__", "x".repeat(140)]) {
    assert.equal((await hit("/orders", { body: { queue: value } })).status, 400);
    assert.equal((await hit("/order", { body: { orderItemId: value } })).status, 400);
  }
  assert.deepEqual(calls, []);
});

test("unexpected data cannot impersonate a requested order or an empty queue", async t => {
  const { hit } = await harness(t, {
    status: async () => ({ state: "unknown", checkedAt: date }),
    orders: async () => ({ ...snapshot, queue: "all" }),
    detail: async () => ({ ...row, orderItemId: "1110000111000OTHER-1" }),
  });
  assert.equal((await hit("/status")).status, 502);
  assert.equal((await hit("/orders", { body: { queue: "preparing" } })).status, 502);
  assert.equal((await hit("/order", { body: { orderItemId: id } })).status, 502);
});

test("signed-out, busy and offline browser errors report fixed diagnostics", async t => {
  let code;
  const { hit } = await harness(t, { orders: async () => { throw Object.assign(new Error("must stay private"), { code }); } });
  for (const [failure, status] of [["SIGN_IN_REQUIRED", 409], ["VERIFICATION_REQUIRED", 409],
    ["WRONG_SELLER", 409], ["WORKER_BUSY", 429], ["WORKER_OFFLINE", 503], ["Untrusted message", 503]]) {
    code = failure;
    const result = await hit("/orders", { body: { queue: "all" } });
    assert.equal(result.status, status);
    assert.equal(result.reply.success, false);
    assert.doesNotMatch(result.reply.message, /must stay private|Untrusted/);
  }
});

test("opening seller desktop order and buyer chat requires an explicit same-origin JSON request", async t => {
  const { hit, calls } = await harness(t);
  for (const path of ["/open-order", "/open-chat"]) {
    const body = { orderItemId: id };
    assert.equal((await hit(path, { body, origin: "" })).status, 403);
    assert.equal((await hit(path, { body, origin: "https://elsewhere.example" })).status, 403);
    assert.equal((await hit(path, { body, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await hit(path, { body, headers: { "content-type": "text/plain" } })).status, 415);
    assert.equal((await hit(path, { body: { orderItemId: "../" } })).status, 400);
  }
  assert.deepEqual(calls, []);
  const desktop = await hit("/open-order", { body: { orderItemId: id } });
  assert.deepEqual(desktop.reply, { success: true, data: { orderItemId: id, opened: true } });
  const chat = await hit("/open-chat", { body: { orderItemId: id } });
  assert.deepEqual(chat.reply, { success: true, data: { orderItemId: id, state: "operator_chat" } });
  assert.deepEqual(calls, [["desktop", id], ["chat", id]]);
});

test("unconfirmed chat identity explicitly returns the order page handoff", async t => {
  const { hit } = await harness(t, {
    openChat: async orderItemId => ({ orderItemId, state: "order_chat_link", internal: "hidden" }),
  });
  const response = await hit("/open-chat", { body: { orderItemId: id } });
  assert.deepEqual(response.reply, { success: true, data: { orderItemId: id, state: "order_chat_link" } });
});

test("offer lookup accepts only the exact requested ID and dashboard summary fields", async t => {
  const calls = [];
  let good = true;
  const { hit } = await harness(t, { offer: async id => {
    calls.push(id);
    return { externalId: good ? id : "GOTHER", title: "Game item", status: "live", stock: 0, reservedQty: 2,
      unitPrice: 3.21, currency: "USD", serviceId: "GAME-ITEMS", credentials: "private" };
  } });
  assert.equal((await hit("/offer", { body: { offerId: ["GVALID"] } })).status, 400);
  assert.equal((await hit("/offer", { body: { offerId: "G/../me" } })).status, 400);
  const offer = await hit("/offer", { body: { offerId: "GAB123" } });
  assert.deepEqual(offer.reply.data, { externalId: "GAB123", title: "Game item", status: "live", stock: 0,
    reservedQty: 2, unitPrice: 3.21, currency: "USD", serviceId: "GAME-ITEMS" });
  good = false;
  assert.equal((await hit("/offer", { body: { offerId: "GAB123" } })).status, 502);
  assert.deepEqual(calls, ["GAB123", "GAB123"]);
});
