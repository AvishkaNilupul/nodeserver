const test = require("node:test");
const assert = require("node:assert/strict");
const {
  confirmDeliveredQuantity,
  assertConfirmedHandover,
} = require("../utils/g2gDeliveredQuantity");
const { orderIdentity, intentKey } = require("../utils/g2gHandoverTransport");
const seller = "100";
const order = {
  orderItemId: "1234567890123ABCD-1",
  offerId: "G100",
  buyerId: "200",
  purchasedQty: 3,
  refundedQty: 0,
  deliveredQty: 0,
  title: "Fixture bundle",
  raw: { seller_id: seller },
};
const raw = (changes = {}) => ({
  order_item_id: order.orderItemId,
  seller_id: seller,
  buyer_id: order.buyerId,
  offer_id: order.offerId,
  purchased_qty: 3,
  refunded_qty: 0,
  delivered_qty: 0,
  payment_status: "paid",
  delivery_speed: "manual",
  order_item_status: "delivering",
  seller_sub_status: "delivering",
  ...changes,
});
function attemptStore() {
  const rows = new Map();
  const match = (r, q) => r && Object.entries(q).every(([k, v]) => r[k] === v);
  return {
    rows,
    async create(r) {
      if (rows.has(r._id))
        throw Object.assign(Error("duplicate"), { code: 11000 });
      rows.set(r._id, { ...r });
      return { ...r };
    },
    findOne(q) {
      return {
        lean: async () => {
          const r = rows.get(q._id);
          return r && { ...r };
        },
      };
    },
    async updateOne(q, u) {
      const r = rows.get(q._id);
      if (!match(r, q)) return { modifiedCount: 0 };
      Object.assign(r, u.$set);
      return { modifiedCount: 1 };
    },
  };
}
function fixture({
  ready = false,
  item = raw(),
  attempts = attemptStore(),
} = {}) {
  const calls = [],
    s = { item: { ...item }, ready, confirmed: true },
    deps = {
      seller,
      attempts,
      assertHandover: async () => {
        calls.push("handover");
        if (!s.confirmed) throw Error("handover not confirmed");
      },
      readMain: async () => {
        calls.push("main-read");
        return { ...s.item };
      },
      writeMain: async (add, onSend) => {
        calls.push(["main-write", add]);
        onSend();
        s.item.delivered_qty += add;
      },
      browser: {
        fulfillmentOrder: async () => {
          calls.push("browser-read");
          if (!s.ready)
            throw Object.assign(Error("signed out"), {
              code: "SIGN_IN_REQUIRED",
            });
          return { ...s.item };
        },
        advanceDelivery: async (_id, b) => {
          calls.push(["browser-write", b.targetQty]);
          s.item.delivered_qty = b.targetQty;
        },
      },
    };
  return {
    calls,
    s,
    deps,
    attempts,
    run: (o = order, target = 3) => confirmDeliveredQuantity(o, target, deps),
    writes: () => calls.filter((c) => Array.isArray(c)),
    state: () => [...attempts.rows.values()][0]?.state,
  };
}
test("signed-out browser selects main login before writing; only the outstanding increment is sent", async () => {
  const f = fixture({ item: raw({ delivered_qty: 1 }) });
  assert.equal((await f.run()).delivered_qty, 3);
  assert.deepEqual(f.calls, [
    "browser-read",
    "main-read",
    "handover",
    ["main-write", 2],
    "main-read",
  ]);
  assert.equal(f.state(), "confirmed");
  assert.equal((await f.run()).alreadyDelivered, true);
  assert.equal(f.writes().length, 1);
});
test("signed-in browser retains the native writer and never calls the main route", async () => {
  const f = fixture({ ready: true });
  assert.equal((await f.run()).delivered_qty, 3);
  assert.deepEqual(f.calls, [
    "browser-read",
    "handover",
    ["browser-write", 3],
    "browser-read",
  ]);
});
for (const code of [
  "VERIFICATION_REQUIRED",
  "WRONG_SELLER",
  "WORKER_OFFLINE",
  "SELLER_UI_UNAVAILABLE",
])
  test(
    code + " during browser read never selects the API fallback",
    async () => {
      const f = fixture();
      f.deps.browser.fulfillmentOrder = async () => {
        throw Object.assign(Error(code), { code });
      };
      await assert.rejects(f.run(), { code });
      assert.deepEqual(f.calls, []);
      assert.equal(f.state(), "rejected");
    },
  );
test("main-only installation uses the same guarded writer", async () => {
  const f = fixture();
  f.deps.browser = null;
  await f.run();
  assert.deepEqual(f.writes(), [["main-write", 3]]);
});
test("already marked by phone is a no-op even without current handover coverage", async () => {
  const f = fixture({
    item: raw({ delivered_qty: 3, order_item_status: "completed" }),
  });
  f.s.confirmed = false;
  assert.equal((await f.run()).alreadyDelivered, true);
  assert.deepEqual(f.writes(), []);
  assert.ok(!f.calls.includes("handover"));
});
test("partial phone delivery/refund subtracts both and never overcounts", async () => {
  const f = fixture({
    item: raw({ delivered_qty: 1, refunded_qty: 1, processed_qty: 2 }),
  });
  await f.run({ ...order, refundedQty: 1 }, 2);
  assert.deepEqual(f.writes(), [["main-write", 1]]);
});
test("unconfirmed chat cannot write through either route", async () => {
  for (const ready of [false, true]) {
    const f = fixture({ ready });
    f.s.confirmed = false;
    await assert.rejects(f.run(), /not confirmed/);
    assert.deepEqual(f.writes(), []);
    assert.equal(f.state(), "rejected");
  }
});
for (const patch of [
  { seller_id: "999" },
  { buyer_id: "999" },
  { offer_id: "G999" },
  { order_item_id: "other" },
  { purchased_qty: 4 },
  { refunded_qty: 1 },
  { delivered_qty: -1 },
  { delivered_qty: 1.5 },
  { delivered_qty: null },
  { delivered_qty: 4 },
])
  test(
    "changed/malformed order " +
      JSON.stringify(patch) +
      " refuses before writing",
    async () => {
      const f = fixture({ item: raw(patch) });
      await assert.rejects(f.run(), /identity or quantities/);
      assert.deepEqual(f.writes(), []);
    },
  );
for (const patch of [
  { payment_status: "unpaid" },
  { order_item_status: "cancelled" },
  { payment_dispute: "open" },
  { is_seller_refund: true },
  { report_case: true, report_case_status: "open" },
  { processed_qty: 3 },
  { processed_qty: 1.5 },
  { delivery_speed: "instant" },
  { seller_sub_status: "to_deliver" },
  { session_qty: 1 },
  { vod_review: true },
])
  test(
    "non-actionable " + JSON.stringify(patch) + " never increments",
    async () => {
      const f = fixture({ item: raw(patch) });
      await assert.rejects(f.run(), /not eligible/);
      assert.deepEqual(f.writes(), []);
    },
  );
for (const target of [0, -1, 1.5, 4, NaN, true])
  test("invalid target " + target + " creates no writer", async () => {
    const f = fixture();
    await assert.rejects(f.run(order, target), /invalid cumulative/);
    assert.equal(f.attempts.rows.size, 0);
  });
for (const mode of [
  "timeout",
  "5xx",
  "success without changed count",
  "read-back failure",
])
  test(
    mode + " remains held across a new caller/transport with no second PUT",
    async () => {
      const f = fixture();
      f.deps.writeMain = async (add, onSend) => {
        onSend();
        f.calls.push(["main-write", add]);
        if (mode === "timeout") throw Error("timeout");
        if (mode === "5xx")
          throw Object.assign(Error("server error"), {
            __g2g: true,
            status: 500,
          });
        if (mode === "read-back failure")
          f.deps.readMain = async () => {
            throw Error("read failed");
          };
      };
      await assert.rejects(f.run(), /operator review/);
      assert.equal(f.state(), "pending");
      const second = fixture({
        ready: true,
        attempts: f.attempts,
        item: f.s.item,
      });
      await assert.rejects(second.run(), /earlier quantity attempt/);
      assert.deepEqual(second.writes(), []);
      assert.equal(f.writes().length, 1);
    },
  );
test("timed-out API write that landed is confirmed by read-back, never repeated", async () => {
  const f = fixture();
  f.deps.writeMain = async (add, onSend) => {
    onSend();
    f.calls.push(["main-write", add]);
    f.s.item.delivered_qty += add;
    throw Error("lost response");
  };
  assert.equal((await f.run()).delivered_qty, 3);
  assert.equal(f.state(), "confirmed");
  await f.run();
  assert.equal(f.writes().length, 1);
});
test("a pending attempt later completed by phone is read-only success, without clearing/stealing the claim", async () => {
  const f = fixture();
  f.deps.writeMain = async (add, onSend) => {
    onSend();
    f.calls.push(["main-write", add]);
    throw Error("timeout");
  };
  await assert.rejects(f.run(), /operator review/);
  f.s.item.delivered_qty = 3;
  assert.equal((await f.run()).alreadyDelivered, true);
  assert.equal(f.state(), "pending");
  assert.equal(f.writes().length, 1);
});
for (const status of [400, 401, 403, 422])
  test(
    "plain API " + status + " is not replayed or switched to browser",
    async () => {
      const f = fixture();
      f.deps.writeMain = async (add, onSend) => {
        onSend();
        f.calls.push(["main-write", add]);
        throw Object.assign(Error("refusal"), { __g2g: true, status });
      };
      await assert.rejects(f.run(), /refused/);
      assert.equal(f.state(), "rejected");
      assert.deepEqual(f.writes(), [["main-write", 3]]);
    },
  );
test("pre-dispatch refusal releases the writer for a later normal retry", async () => {
  const f = fixture();
  f.deps.writeMain = async () => {
    throw Object.assign(Error("local cooldown"), { status: 440 });
  };
  await assert.rejects(f.run(), /local cooldown/);
  assert.equal(f.state(), "rejected");
  f.deps.writeMain = async (add, onSend) => {
    onSend();
    f.calls.push(["main-write", add]);
    f.s.item.delivered_qty += add;
  };
  await f.run();
  assert.equal(f.writes().length, 1);
});
test("browser advance failure never falls back, even after the browser becomes signed out", async () => {
  const f = fixture({ ready: true });
  f.deps.browser.advanceDelivery = async () => {
    f.calls.push(["browser-write", 3]);
    throw Error("RPC timeout");
  };
  await assert.rejects(f.run(), /operator review/);
  assert.equal(f.state(), "pending");
  f.s.ready = false;
  await assert.rejects(f.run(), /earlier quantity attempt/);
  assert.deepEqual(f.writes(), [["browser-write", 3]]);
});
test("concurrent API/browser callers contend on one durable claim", async () => {
  const attempts = attemptStore(),
    a = fixture({ attempts }),
    b = fixture({ ready: true, attempts });
  let resume, started;
  const entered = new Promise((r) => {
    started = r;
  });
  const blocked = new Promise((r) => {
    resume = r;
  });
  a.deps.writeMain = async (add, onSend) => {
    onSend();
    a.calls.push(["main-write", add]);
    started();
    await blocked;
    a.s.item.delivered_qty += add;
  };
  const first = a.run();
  await entered;
  await assert.rejects(b.run(), /earlier quantity attempt/);
  assert.deepEqual(b.writes(), []);
  resume();
  await first;
  assert.equal(a.writes().length, 1);
});
test("concurrent first claims before the first read still permit only one writer", async () => {
  const attempts = attemptStore(),
    a = fixture({ attempts }),
    b = fixture({ ready: true, attempts });
  const settled = await Promise.allSettled([a.run(), b.run()]);
  assert.equal(settled.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(a.writes().length + b.writes().length, 1);
});

function coverage({ pack = 1, baseline = 0, missing = null } = {}) {
  const count = (3 - baseline) * pack,
    total = 3 * pack;
  const units = Array.from({ length: count }, (_, i) => ({
    orderId: order.orderItemId,
    messagedAt: new Date(),
    g2gHandoverOrdinal: baseline * pack + i + 1,
    g2gHandoverTotal: total,
  }));
  const row = {
    externalId: order.offerId,
    title: "Fixture bundle",
    units,
    g2gOrderProgress: [
      { orderId: order.orderItemId, initialDeliveredQty: baseline },
    ],
    ...(pack > 1 ? { bulkOfferId: "fixture", bulkPackSize: pack } : {}),
  };
  const confirmed = new Set(
    units.map(
      (u) => intentKey(seller, order, "unit-" + u.g2gHandoverOrdinal)._id,
    ),
  );
  if (missing != null)
    confirmed.delete(intentKey(seller, order, "unit-" + missing)._id);
  const deps = {
    Listing: { find: () => ({ lean: async () => [row] }) },
    Farm: { findOne: () => ({ lean: async () => null }) },
    intents: {
      exists: async (q) =>
        q.orderKey === orderIdentity(order, seller) &&
        q.confirmed === true &&
        confirmed.has(q._id),
    },
  };
  return {
    row,
    deps,
    run: () => assertConfirmedHandover(order, seller, 3, deps),
  };
}
test("every account intent is required; one confirmed message cannot cover three accounts", async () => {
  const f = coverage({ missing: 3 });
  await assert.rejects(f.run(), /chat handover is not confirmed/);
});
test("whole-pack and prior-phone baseline coverage use the exact account ordinals", async () => {
  await coverage({ pack: 5 }).run();
  await coverage({ baseline: 1 }).run();
  await coverage({ pack: 5, baseline: 1 }).run();
});
for (const change of [
  (f) => (f.row.units[0].messagedAt = null),
  (f) => f.row.units.pop(),
  (f) => (f.row.units[0].g2gHandoverOrdinal = 2),
  (f) => (f.row.units[0].g2gHandoverTotal = 99),
  (f) => (f.row.externalId = "other"),
])
  test("incomplete/changed account coverage refuses", async () => {
    const f = coverage();
    change(f);
    await assert.rejects(f.run(), /coverage is incomplete/);
  });

test("confirmed existing farm handover is checked without changing any service offer", async () => {
  const farm = {
    offerId: order.offerId,
    buyerUsername: order.buyerId,
    quantity: 3,
    messageSentAt: new Date(),
    state: "sent",
    accounts: [{ poolId: "a" }, { poolId: "b" }, { poolId: "c" }],
  };
  const deps = {
    Listing: { find: () => ({ lean: async () => [] }) },
    Farm: { findOne: () => ({ lean: async () => farm }) },
    intents: {
      exists: async (q) =>
        q._id === intentKey(seller, order, "farm")._id &&
        q.orderKey === orderIdentity(order, seller) &&
        q.confirmed,
    },
  };
  await assertConfirmedHandover(order, seller, 3, deps);
  farm.messageSentAt = null;
  await assert.rejects(
    assertConfirmedHandover(order, seller, 3, deps),
    /farm handover coverage/,
  );
});

// Execute the actual connector AND request helper. Every HTTP boundary is a
// synthetic fixture, so this checks request shape and absence of implicit
// 401 replay without contacting G2G or loading production settings.
function connector({ refuse = false } = {}) {
  const fs = require("node:fs"),
    vm = require("node:vm");
  const src = fs.readFileSync(require.resolve("../utils/marketplaces"), "utf8");
  const f = fixture({ item: raw({ delivered_qty: 1 }) }),
    http = [];
  let renewals = 0;
  const ctx = {
    require: (id) => {
      if (id === "./g2gHandoverTransport")
        return { serviceConfigured: () => true };
      if (id === "./g2gBrowserClient") return f.deps.browser;
      if (id === "./g2gDeliveredQuantity")
        return {
          confirmDeliveredQuantity: (o, t, d) =>
            confirmDeliveredQuantity(o, t, {
              ...d,
              attempts: f.attempts,
              assertHandover: f.deps.assertHandover,
            }),
        };
      throw Error("unexpected dependency");
    },
    g2gSellerId: () => seller,
    requireKeys: () => ({ accessToken: "synthetic-access" }),
    g2gCheckSession: () => {},
    G2G_SLS: "https://example.invalid",
    G2G_WEB: "https://example.invalid",
    G2G_UA: "fixture",
    g2gRefreshAccess: async () => {
      renewals++;
      throw Error("must not renew/replay this write");
    },
    g2gError: (_what, e) => {
      throw Object.assign(Error("synthetic HTTP refusal"), {
        __g2g: true,
        status: e.response.status,
      });
    },
    axios: async (c) => {
      http.push(c);
      if (c.method === "put") {
        if (refuse)
          throw Object.assign(Error("synthetic refusal"), {
            response: { status: 401 },
          });
        f.s.item.delivered_qty += c.data.qty;
      }
      return { data: { code: 2000, payload: { ...f.s.item } } };
    },
  };
  vm.createContext(ctx);
  const a = src.indexOf("async function g2gRequest(");
  vm.runInContext(src.slice(a, src.indexOf("// The seller id", a)), ctx);
  const b = src.indexOf("async function g2gSetDeliveredQty(");
  vm.runInContext(
    src.slice(b, src.indexOf("async function g2gDeliveries(", b)),
    ctx,
  );
  return {
    run: () => ctx.g2gSetDeliveredQty(order.orderItemId, 3, { order }),
    http,
    renewals: () => renewals,
  };
}
test("real connector reads before and after the exact current website PUT {qty} with seller_id query", async () => {
  const c = connector();
  assert.equal((await c.run()).delivered_qty, 3);
  assert.deepEqual(
    c.http.map((x) => x.method),
    ["get", "put", "get"],
  );
  assert.deepEqual(
    c.http.map((x) => x.url.replace("https://example.invalid", "")),
    [
      "/order/item/" + order.orderItemId,
      "/order/item/" + order.orderItemId + "/delivered_qty",
      "/order/item/" + order.orderItemId,
    ],
  );
  const plain = (x) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(c.http[1].data), { qty: 2 });
  assert.deepEqual(plain(c.http[1].params), { seller_id: seller });
  assert.equal(c.renewals(), 0);
});
test("real request helper never renews/replays the incremental PUT on 401", async () => {
  const c = connector({ refuse: true });
  await assert.rejects(c.run(), /refused/);
  assert.equal(c.http.filter((x) => x.method === "put").length, 1);
  assert.equal(c.renewals(), 0);
});

test("post-write identity mismatch holds the writer instead of acknowledging or retrying", async () => {
  const f = fixture();
  f.deps.writeMain = async (add, onSend) => {
    onSend();
    f.calls.push(["main-write", add]);
    f.s.item.delivered_qty = 3;
    f.s.item.buyer_id = "999";
  };
  await assert.rejects(f.run(), /read-back is unconfirmed/);
  assert.equal(f.state(), "pending");
  assert.equal(f.writes().length, 1);
});
test("a different identity cannot take over an existing quantity attempt", async () => {
  const f = fixture();
  await f.run();
  await assert.rejects(
    f.run({ ...order, buyerId: "999" }),
    /writer identity changed/,
  );
  assert.equal(f.writes().length, 1);
});
test("pending lower cumulative target cannot be replaced by a higher target", async () => {
  const f = fixture();
  f.deps.writeMain = async (add, onSend) => {
    onSend();
    f.calls.push(["main-write", add]);
    throw Error("timeout");
  };
  await assert.rejects(f.run(order, 2), /operator review/);
  await assert.rejects(f.run(order, 3), /earlier quantity attempt/);
  assert.equal(f.writes().length, 1);
});
test("failure to durably claim a writer never reaches either transport", async () => {
  const f = fixture();
  f.deps.attempts = {
    create: async () => {
      throw Error("database unavailable");
    },
  };
  await assert.rejects(f.run(), /database unavailable/);
  assert.deepEqual(f.calls, []);
});
test("a corrupt writer record is not reclaimed", async () => {
  const f = fixture();
  await f.run();
  const saved = [...f.attempts.rows.values()][0];
  saved.state = "unknown";
  await assert.rejects(f.run(), /writer record is invalid/);
  assert.equal(f.writes().length, 1);
});
test("unowned and ambiguous handover records require review", async () => {
  const f = coverage();
  f.deps.Listing.find = () => ({ lean: async () => [] });
  await assert.rejects(f.run(), /ownership is missing or ambiguous/);
  f.deps.Listing.find = () => ({ lean: async () => [f.row, { ...f.row }] });
  await assert.rejects(f.run(), /ownership is missing or ambiguous/);
});

for (const ready of [true, false]) {
  const route = ready ? "browser" : "main";
  test(
    route +
      " cannot repeat a confirmed count after restart when the order read regresses",
    async () => {
      const first = fixture({ ready: !ready });
      await first.run(order, 2);
      const [saved] = first.attempts.rows.values();
      const snapshot = { ...saved };
      for (const target of [2, 1]) {
        const retry = fixture({ ready, attempts: first.attempts });
        await assert.rejects(
          retry.run(order, target),
          /below the confirmed quantity/,
        );
        assert.deepEqual(retry.writes(), []);
        assert.ok(!retry.calls.includes("handover"));
        assert.deepEqual(saved, snapshot);
        retry.s.item.delivered_qty = 2;
        assert.equal((await retry.run(order, target)).alreadyDelivered, true);
        assert.deepEqual(saved, snapshot);
        assert.deepEqual(retry.writes(), []);
      }
      assert.equal(first.writes().length, 1);
    },
  );

  test(
    route +
      " requires the previous confirmed quantity before incrementing a higher target",
    async () => {
      const first = fixture({ ready: !ready });
      await first.run(order, 2);
      const retry = fixture({
        ready,
        item: raw({ delivered_qty: 1 }),
        attempts: first.attempts,
      });
      await assert.rejects(retry.run(), /below the confirmed quantity/);
      assert.deepEqual(retry.writes(), []);
      const [saved] = retry.attempts.rows.values();
      assert.equal(saved.state, "confirmed");
      assert.equal(saved.targetQty, 2);
      assert.equal(saved.transport, ready ? "main" : "browser");
      const next = fixture({
        ready,
        item: raw({ delivered_qty: 2 }),
        attempts: first.attempts,
      });
      assert.equal((await next.run()).delivered_qty, 3);
      assert.deepEqual(next.writes(), [
        ready ? ["browser-write", 3] : ["main-write", 1],
      ]);
      assert.equal(saved.beforeQty, 2);
      assert.equal(saved.targetQty, 3);
      assert.equal(saved.state, "confirmed");
    },
  );

  test(
    route +
      " keeps a prior confirmation on failed checks and holds uncertain increases",
    async () => {
      const f = fixture({ ready });
      await f.run(order, 1);
      const [saved] = f.attempts.rows.values();
      f.s.confirmed = false;
      await assert.rejects(f.run(), /handover not confirmed/);
      assert.equal(saved.state, "confirmed");
      assert.equal(saved.targetQty, 1);
      assert.equal(f.writes().length, 1);
      f.s.confirmed = true;
      if (ready)
        f.deps.browser.advanceDelivery = async () => {
          throw Error("timeout");
        };
      else
        f.deps.writeMain = async (_, sent) => {
          sent();
          throw Error("timeout");
        };
      await assert.rejects(f.run(), /result is unconfirmed/);
      assert.equal(saved.state, "pending");
      assert.equal(saved.targetQty, 3);
      assert.equal(saved.beforeQty, 1);
      const restart = fixture({ ready: !ready, attempts: f.attempts });
      await assert.rejects(restart.run(order, 1), /earlier quantity attempt/);
      assert.deepEqual(restart.writes(), []);
    },
  );
}

test("a refused increase keeps the old confirmation across restarts", async () => {
  const f = fixture({ ready: true });
  await f.run(order, 2);
  const retry = fixture({ item: f.s.item, attempts: f.attempts });
  retry.deps.writeMain = async (_, sent) => {
    sent();
    throw Object.assign(Error("refused"), { __g2g: true, status: 422 });
  };
  await assert.rejects(retry.run(), /request was refused/);
  const [saved] = retry.attempts.rows.values();
  assert.equal(saved.state, "confirmed");
  assert.equal(saved.targetQty, 2);
  assert.equal(saved.transport, "browser");
  const restarted = fixture({ attempts: f.attempts });
  await assert.rejects(restarted.run(order, 2), /below the confirmed quantity/);
  assert.deepEqual(restarted.writes(), []);
});

test("a higher delivered count observed on a phone is the new lower bound", async () => {
  const f = fixture({ item: raw({ delivered_qty: 3 }) });
  assert.equal((await f.run(order, 1)).alreadyDelivered, true);
  f.s.item.delivered_qty = 1;
  await assert.rejects(f.run(), /below the confirmed quantity/);
  assert.deepEqual(f.writes(), []);
});

test("invalid persisted targets cannot be reused as permission to write", async () => {
  const f = fixture();
  await f.run(order, 1);
  const [saved] = f.attempts.rows.values();
  for (const value of [undefined, 0, -1, 1.5, 4, "1", true]) {
    saved.targetQty = value;
    await assert.rejects(f.run(), /writer record is invalid/);
  }
  assert.equal(f.writes().length, 1);
});
