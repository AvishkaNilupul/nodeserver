const test = require("node:test");
const assert = require("node:assert/strict");
const sales = require("../utils/g2gSaleReconciliation");
const at = new Date("2026-09-20T12:00:00Z");
const receipt = (fields) => ({
  orderItemId: "123ABC-1",
  offerId: "offer",
  status: "completed",
  purchasedQty: 3,
  deliveredQty: 3,
  refundedQty: 0,
  currency: "USD",
  unitPriceUsd: 1.25,
  deliveredAt: at,
  ...fields,
});
const row = (id, refs) => ({
  _id: id,
  marketplace: "g2g",
  price: 99,
  units: refs.map((orderId) => ({ orderId, messagedAt: at, deliveredAt: at })),
});
test("cancelled and unknown marketplace outcomes never become paid sales", () => {
  const rows = [row("one", ["123ABC-1"])];
  for (const status of ["cancelled", "unknown", "preparing"])
    assert.deepEqual(
      sales.realisedSalesFromReceipts(rows, [receipt({ status })]),
      [],
    );
  assert.deepEqual(sales.realisedSalesFromReceipts(rows, []), []);
});
test("canonical replacements and duplicated listing rows share a single purchased cap and actual unit price", () => {
  const rows = [
    row("one", ["123ABC-1", "123ABC-1", "123ABC-1", "123ABC-1-R1"]),
    row("two", ["123ABC-1", "123ABC-1-R1"]),
  ];
  const result = sales.realisedSalesFromReceipts(rows, [receipt(), receipt()]);
  assert.equal(result.length, 1);
  assert.equal(result[0].qty, 3);
  assert.equal(result[0].price, 1.25);
  assert.equal(result[0].orderItemId, "123ABC-1");
  assert.equal(rows[0].units[3].orderId, "123ABC-1-R1");
});
test("refund cap counts a refunded undelivered unit only once and never exceeds delivered quantity", () => {
  assert.equal(
    sales.paidDeliveredQuantity(
      receipt({ purchasedQty: 3, deliveredQty: 2, refundedQty: 1 }),
    ),
    2,
  );
  assert.equal(
    sales.paidDeliveredQuantity(
      receipt({ purchasedQty: 3, deliveredQty: 3, refundedQty: 1 }),
    ),
    2,
  );
  assert.equal(
    sales.paidDeliveredQuantity(receipt({ purchasedQty: 1, deliveredQty: 3 })),
    1,
  );
});
test("unpriced currencies, missing outcome timestamp and old sales cannot anchor current USD prices", () => {
  const rows = [row("one", ["123ABC-1"])];
  for (const r of [
    receipt({ currency: "MYR" }),
    receipt({ deliveredAt: null }),
    receipt({ unitPriceUsd: null }),
  ])
    assert.deepEqual(sales.realisedSalesFromReceipts(rows, [r]), []);
  assert.deepEqual(
    sales.realisedSalesFromReceipts(rows, [receipt()], new Date("2026-10-01")),
    [],
  );
});
test("order snapshots reject identity mismatch and preserve authoritative unit price and timestamp", () => {
  assert.throws(
    () => sales.receiptFromOrder("123ABC-1", { order_item_id: "different" }),
    /identity mismatch/,
  );
  const r = sales.receiptFromOrder("123ABC-1", {
    order_item_id: "123ABC-1",
    order_item_status: "completed",
    purchased_qty: 2,
    delivered_qty: 2,
    offer_currency: "USD",
    unit_price: "1.25",
    order_delivered_at: at.getTime(),
  });
  assert.equal(r.unitPriceUsd, 1.25);
  assert.deepEqual(r.deliveredAt, at);
});
test("reconciliation stamps proof-complete purchases independently, preserves cancelled/supplemental handover history", async () => {
  const rows = [
    row("one", ["123ABC-1"]),
    row("two", ["456ABC-1"]),
    row("three", ["123ABC-1-R1"]),
  ];
  rows[0].units[0].deliveredAt = null;
  rows[2].units[0].deliveredAt = null;
  const writes = [],
    snapshots = [];
  const Listing = {
    find: () => ({ lean: async () => rows }),
    updateOne: async (q, u, opts) => {
      writes.push({ q, u, opts });
      return { modifiedCount: 1 };
    },
  };
  const Receipt = {
    find: () => ({ lean: async () => [] }),
    updateOne: async (q, u) => snapshots.push({ q, u }),
  };
  const mp = {
    g2gOrder: async (id) => ({
      order_item_id: id,
      order_item_status: id === "456ABC-1" ? "cancelled" : "completed",
      purchased_qty: 1,
      delivered_qty: 1,
      refunded_qty: id === "456ABC-1" ? 1 : 0,
      offer_currency: "USD",
      unit_price: 1.25,
      order_delivered_at: at.getTime(),
      total_uploaded_proofs: 1,
    }),
  };
  const result = await sales.reconcileRecordedOrders({
    deps: { Listing, Receipt, mp },
    force: true,
  });
  assert.equal(result.checked, 2);
  assert.equal(result.cancelled, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].q._id, "one");
  assert.deepEqual(writes[0].u, { $set: { "units.$[u].deliveredAt": at } });
  assert.equal(rows[2].units[0].orderId, "123ABC-1-R1");
  assert.equal(snapshots.length, 2);
});
test("unseen order read failures stay unknown without stamping or releasing stock", async () => {
  const writes = [],
    receiptWrites = [];
  const result = await sales.reconcileRecordedOrders({
    force: true,
    deps: {
      Listing: {
        find: () => ({ lean: async () => [row("one", ["123ABC-1"])] }),
        updateOne: async () => writes.push(1),
      },
      Receipt: {
        find: () => ({ lean: async () => [] }),
        updateOne: async (q, u) => receiptWrites.push(u),
      },
      mp: {
        g2gOrder: async () => {
          throw Error("404");
        },
      },
    },
  });
  assert.equal(result.unknown, 1);
  assert.deepEqual(writes, []);
  assert.equal(receiptWrites[0].$setOnInsert.status, "unknown");
});

test("malformed quantities cannot silently turn a refund into a paid unit", () => {
  assert.equal(sales.paidDeliveredQuantity(receipt({ refundedQty: "bad" })), 0);
  assert.throws(
    () =>
      sales.receiptFromOrder("123ABC-1", {
        order_item_id: "123ABC-1",
        purchased_qty: 3,
        delivered_qty: 3,
        refunded_qty: "bad",
      }),
    /malformed quantity/,
  );
});

test("stamping accounts for saved external deliveries and ignores stale pack sizes on ordinary rows", async () => {
  const r = row("one", ["123ABC-1"]);
  r.units[0].deliveredAt = null;
  r.bulkPackSize = 6; // No bulkOfferId: this remains one account per item.
  r.g2gOrderProgress = [
    {
      orderId: "123ABC-1",
      purchasedQty: 3,
      refundedQty: 0,
      initialDeliveredQty: 2,
    },
  ];
  let stamped = 0;
  const deps = {
    Listing: {
      find: () => ({ lean: async () => [r] }),
      updateOne: async () => {
        stamped++;
        return { modifiedCount: 1 };
      },
    },
    Receipt: {
      find: () => ({ lean: async () => [] }),
      updateOne: async () => {},
    },
    mp: {
      g2gOrder: async () => ({
        order_item_id: "123ABC-1",
        order_item_status: "completed",
        purchased_qty: 3,
        delivered_qty: 3,
        refunded_qty: 0,
        order_delivered_at: at.getTime(),
      }),
    },
  };
  await sales.reconcileRecordedOrders({ force: true, deps });
  assert.equal(stamped, 1);
  r.g2gOrderProgress[0].initialDeliveredQty = 1;
  await sales.reconcileRecordedOrders({ force: true, deps });
  assert.equal(stamped, 1, "a short local handover is not silently stamped");
});
test("ambiguous primary handovers on multiple listing rows are never inferred as one confirmed purchase", async () => {
  let writes = 0;
  const result = await sales.reconcileRecordedOrders({
    force: true,
    deps: {
      Listing: {
        find: () => ({
          lean: async () => [
            row("one", ["123ABC-1"]),
            row("two", ["123ABC-1"]),
          ],
        }),
        updateOne: async () => {
          writes++;
          return { modifiedCount: 1 };
        },
      },
      Receipt: {
        find: () => ({ lean: async () => [] }),
        updateOne: async () => {},
      },
      mp: {
        g2gOrder: async () => ({
          order_item_id: "123ABC-1",
          order_item_status: "completed",
          purchased_qty: 1,
          delivered_qty: 1,
          order_delivered_at: at.getTime(),
        }),
      },
    },
  });
  assert.equal(result.checked, 1);
  assert.equal(writes, 0);
});

test("authentication failure preserves the last validated paid outcome and retries without waiting six hours", async () => {
  const previous = receipt({ checkedAt: at, attemptedAt: at });
  let calls = 0;
  const deps = {
    Listing: {
      find: () => ({ lean: async () => [row("one", ["123ABC-1"])] }),
      updateOne: async () =>
        assert.fail("must not infer a fresh delivery on a failed read"),
    },
    Receipt: {
      find: () => ({ lean: async () => [previous] }),
      updateOne: async (q, u) => {
        Object.assign(previous, u.$set);
      },
    },
    mp: {
      g2gOrder: async () => {
        calls++;
        throw Object.assign(Error("expired"), { status: 440 });
      },
    },
  };
  const failedAt = new Date(at.getTime() + 7 * 3600000);
  await sales.reconcileRecordedOrders({ now: failedAt, deps });
  assert.equal(previous.status, "completed");
  assert.deepEqual(previous.checkedAt, at);
  assert.equal(previous.lastReadErrorKind, "authentication");
  assert.equal(sales.paidDeliveredQuantity(previous), 3);
  await sales.reconcileRecordedOrders({
    now: new Date(+failedAt + 4 * 60000),
    deps,
  });
  assert.equal(calls, 1, "failed order lookup has a short backoff");
  await sales.reconcileRecordedOrders({
    now: new Date(+failedAt + 6 * 60000),
    deps,
  });
  assert.equal(
    calls,
    2,
    "it retries after five minutes despite a recent failed attempt",
  );
});
