// utils/marketplaces.gameflipRefundedOrders — the one read that can see a
// Gameflip refund.
//
// Gameflip records a refund on the ORDER ("exchange" status "rescinded"); the
// listing stays "sold" for good. Whoever calls this takes a SALE off the books
// for every order it returns, so what matters is what it may return: only
// orders Gameflip itself calls rescinded, whatever comes back. This file drives
// the real function over a scripted HTTP client.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

const LIMITED = { status: "FAILURE", data: null, error: { message: "Too many attempts - Retry later", code: 429, http_status: 429 } };
const httpError = (status, data) => Object.assign(new Error("Request failed with status code " + status), { response: { status, data } });

// A fresh utils/marketplaces.js over a scripted axios: `get(url, config)`
// answers each GET (or throws).
function load(get) {
  const calls = [];
  const stubAxios = {
    get: async (url, config = {}) => {
      calls.push({ path: url.replace(/^.*\/api\/v1/, ""), params: config.params || null, auth: (config.headers || {}).Authorization || "" });
      return get(url, config, calls.length);
    },
    patch: async () => ({ data: {} }),
    delete: async () => ({ data: {} }),
    post: async () => ({ data: {} }),
    put: async () => ({ data: {} }),
    create: () => stubAxios,
    defaults: { headers: {} },
    interceptors: { request: { use() {} }, response: { use() {} } },
  };
  const stubSettings = {
    loadSettings: () => ({ marketplaces: { gameflip: { apiKey: "k", apiSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP" } } }),
    saveSettings: () => {},
    getAutoFarm: () => ({}),
    getUnclaimedPricing: () => ({}),
  };
  const realLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const fromMarketplaces = parent && /marketplaces\.js$/.test(parent.filename || "");
    if (request === "axios") return stubAxios;
    if (fromMarketplaces && request === "./settings") {
      return { ...realLoad.call(this, request, parent, isMain), ...stubSettings };
    }
    if (fromMarketplaces && request === "./secretBox") {
      return { ...realLoad.call(this, request, parent, isMain), decrypt: (v) => String(v || "") };
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try {
    const path = require.resolve("../utils/marketplaces");
    delete require.cache[path];
    const mod = require("../utils/marketplaces");
    delete require.cache[path];
    return { mod, calls };
  } finally {
    Module._load = realLoad;
  }
}

// One order as Gameflip sends it (the fields this reads; made-up ids).
const order = (n, status = "rescinded", extra = {}) => ({
  id: "ex-" + n,
  listing_id: "listing-" + n,
  status,
  price: 149,
  created: "2026-01-05T10:00:00.000Z",
  settled: "2026-01-05T10:01:00.000Z",
  updated: "2026-01-05T11:30:00.000Z",
  buyer: "us-east-1:someone",
  ...extra,
});
// The envelope Gameflip answers an order search in (read live 2026-10-12).
const page = (exchanges, found) => ({ data: { status: "SUCCESS", data: { exchanges, found: found == null ? exchanges.length : found, start: 0 } } });

test("one read: our own orders as SELLER that read rescinded — each with its listing, and nothing that names the buyer", async () => {
  const { mod, calls } = load(() => page([order(1), order(2, "rescinded", { price: 800 })]));
  const out = await mod.gameflipRefundedOrders();
  assert.deepStrictEqual(out, {
    orders: [
      { listingId: "listing-1", settled: "2026-01-05T10:01:00.000Z", updated: "2026-01-05T11:30:00.000Z", priceUsd: 1.49 },
      { listingId: "listing-2", settled: "2026-01-05T10:01:00.000Z", updated: "2026-01-05T11:30:00.000Z", priceUsd: 8 },
    ],
    found: 2,
    read: 2,
  });
  assert.strictEqual(calls.length, 1, "one GET");
  assert.strictEqual(calls[0].path, "/exchange");
  assert.deepStrictEqual(calls[0].params, { role: "seller", status: "rescinded", limit: 100, start: 0 });
  assert.match(calls[0].auth, /^GFAPI k:\d{6}$/);
});

test("only what Gameflip itself calls RESCINDED is returned — a filter it ignores must not turn every order we ever had into a refund", async () => {
  // Asked for rescinded, answered with everything: completed sales, payments
  // that never settled, an order with no listing, junk.
  const { mod } = load(() =>
    page(
      [
        order(1, "complete"),
        order(2, "settled"),
        order(3, "cancelled", { settled: null }),
        order(4, "rescinded"),
        order(5, "pending_rescinding"),
        order(6, "RESCINDED"),
        order(7, "rescinded", { listing_id: "" }),
        // Rescinded before it ever settled: nothing was delivered, and its
        // listing is back on sale — a later sale of it is a real one.
        order(8, "rescinded", { settled: null }),
        order(9, "rescinded", { settled: undefined }),
        null,
        "rescinded",
      ],
      11,
    ),
  );
  const out = await mod.gameflipRefundedOrders();
  assert.deepStrictEqual(out.orders.map((o) => o.listingId), ["listing-4"]);
  assert.strictEqual(out.found, 11, "and what Gameflip counted is passed on…");
  assert.strictEqual(out.read, 11, "…with how many were looked at: all of them, so nothing was missed");
});

test("more than a page: read page by page, `maxPages` at most — and `found` says when there are more than were read", async () => {
  const full = (from) => Array.from({ length: 100 }, (_, i) => order(from + i));
  let w = load((url, config, nth) => page(nth === 1 ? full(0) : nth === 2 ? full(100) : [order(200), order(201)], 202));
  let out = await w.mod.gameflipRefundedOrders();
  assert.strictEqual(out.orders.length, 202);
  assert.strictEqual(out.found, 202);
  assert.strictEqual(out.read, 202);
  assert.deepStrictEqual(w.calls.map((c) => c.params.start), [0, 100, 200]);

  // Three full pages and Gameflip says there are more: not asked a fourth time.
  w = load((url, config, nth) => page(full((nth - 1) * 100), 950));
  out = await w.mod.gameflipRefundedOrders();
  assert.strictEqual(w.calls.length, 3);
  assert.strictEqual(out.orders.length, 300);
  assert.strictEqual(out.read, 300);
  assert.strictEqual(out.found, 950, "the caller sees that 650 were not looked at");

  // A short page ends it, whatever `found` says.
  w = load(() => page([order(1)], 1));
  out = await w.mod.gameflipRefundedOrders({ maxPages: 5 });
  assert.strictEqual(w.calls.length, 1);
});

test("nothing refunded, or an answer in another shape: an empty list, never a guess", async () => {
  for (const body of [page([]), { data: { status: "SUCCESS", data: null } }, { data: {} }, { data: { data: { exchanges: "none" } } }]) {
    const { mod } = load(() => body);
    assert.deepStrictEqual(await mod.gameflipRefundedOrders(), { orders: [], found: 0, read: 0 });
  }
  // A bare array (the shape the listing search answers in) is read as one.
  const { mod } = load(() => ({ data: { data: [order(3)] } }));
  assert.deepStrictEqual((await mod.gameflipRefundedOrders()).orders.map((o) => o.listingId), ["listing-3"]);
});

test("Gameflip's limiter, or any failed read, throws with its status — nothing is returned for the caller to act on", async () => {
  let w = load(() => {
    throw httpError(429, LIMITED);
  });
  await assert.rejects(w.mod.gameflipRefundedOrders(), (e) => {
    assert.strictEqual(e.status, 429);
    assert.match(e.message, /^Gameflip refunded orders: /);
    assert.match(e.message, /Too many attempts/);
    return true;
  });
  // A second page that fails loses the first as well: all or nothing.
  w = load((url, config, nth) => {
    if (nth === 2) throw httpError(500, { error: "boom" });
    return page(Array.from({ length: 100 }, (_, i) => order(i)), 150);
  });
  await assert.rejects(w.mod.gameflipRefundedOrders(), /Gameflip refunded orders/);
});
