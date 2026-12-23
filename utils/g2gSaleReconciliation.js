// G2G sales are the marketplace's paid quantities, not the number of credentials
// we disclosed. Keep immutable handover history and qualify it by this outcome.
const { accountsForUnits } = require("./bulkPacks/packMath");
function canonicalOrderId(value) {
  return String(value || "")
    .trim()
    .replace(/-R\d+$/i, "");
}
function validDate(value) {
  if (!value) return null;
  const d = new Date(
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
  );
  return Number.isFinite(d.getTime()) ? d : null;
}
function quantity(value) {
  const n = Number(value);
  if (
    value == null ||
    typeof value === "boolean" ||
    String(value).trim() === ""
  )
    return null;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function receiptFromOrder(orderItemId, item, now = new Date()) {
  if (!item || String(item.order_item_id || "") !== orderItemId) {
    throw new Error("G2G reconciliation: order identity mismatch");
  }
  const currency = String(
    item.offer_currency || item.currency || "",
  ).toUpperCase();
  const price = Number(item.unit_price);
  const purchasedQty = quantity(item.purchased_qty),
    deliveredQty = quantity(item.delivered_qty),
    refundedQty = quantity(item.refunded_qty == null ? 0 : item.refunded_qty);
  if ([purchasedQty, deliveredQty, refundedQty].some((n) => n == null))
    throw new Error("G2G reconciliation: malformed quantity");
  return {
    orderItemId,
    offerId: String(item.offer_id || ""),
    status: String(item.order_item_status || ""),
    purchasedQty,
    deliveredQty,
    refundedQty,
    currency,
    unitPriceUsd:
      currency === "USD" && Number.isFinite(price) && price > 0 ? price : null,
    deliveredAt:
      validDate(item.order_delivered_at) || validDate(item.order_completed_at),
    checkedAt: new Date(now),
  };
}
function paidDeliveredQuantity(receipt) {
  if (!receipt || !["completed", "delivering"].includes(receipt.status))
    return 0;
  const purchased = quantity(receipt.purchasedQty),
    delivered = quantity(receipt.deliveredQty),
    refunded = quantity(receipt.refundedQty);
  if ([purchased, delivered, refunded].some((n) => n == null)) return 0;
  return Math.min(delivered, Math.max(0, purchased - refunded));
}
function realisedSalesFromReceipts(rows, receipts, since = new Date(0)) {
  const owners = new Map();
  for (const row of rows || []) {
    if (String(row.marketplace).toLowerCase() !== "g2g") continue;
    for (const u of row.units || []) {
      const id = canonicalOrderId(u.orderId);
      if (!id) continue;
      const current = owners.get(id);
      // Prefer the original purchase reference over an R1 replacement, then
      // keep one owner globally even if two listing rows contain the order.
      if (!current || (String(u.orderId) === id && !current.primary)) {
        owners.set(id, { row, primary: String(u.orderId) === id });
      }
    }
  }
  const out = [],
    seen = new Set();
  for (const r of receipts || []) {
    const id = String(r.orderItemId || "");
    if (seen.has(id) || !owners.has(id)) continue;
    seen.add(id);
    const qty = paidDeliveredQuantity(r),
      at = validDate(r.deliveredAt),
      price = Number(r.unitPriceUsd);
    if (
      !qty ||
      !at ||
      at < new Date(since) ||
      r.currency !== "USD" ||
      !(price > 0)
    )
      continue;
    out.push({
      orderItemId: id,
      listingId: String(owners.get(id).row._id || ""),
      qty,
      price,
      at,
    });
  }
  return out;
}
async function loadRealisedSales(rows, since, { Receipt } = {}) {
  const ids = [
    ...new Set(
      (rows || [])
        .filter((r) => r.marketplace === "g2g")
        .flatMap((r) => (r.units || []).map((u) => canonicalOrderId(u.orderId)))
        .filter(Boolean),
    ),
  ];
  if (!ids.length) return [];
  const Model = Receipt || require("../models/G2gOrderReceipt");
  const receipts = await Model.find({ orderItemId: { $in: ids } }).lean();
  return realisedSalesFromReceipts(rows, receipts, since);
}
let pending;
async function reconcileRecordedOrders(options = {}) {
  if (pending) return pending;
  pending = reconcile(options).finally(() => {
    pending = null;
  });
  return pending;
}
async function reconcile({
  limit = 20,
  force = false,
  now = new Date(),
  deps = {},
} = {}) {
  const Listing = deps.Listing || require("../models/MarketplaceListing");
  const Receipt = deps.Receipt || require("../models/G2gOrderReceipt");
  const mp = deps.mp || require("./marketplaces");
  const rows = await Listing.find(
    {
      marketplace: "g2g",
      units: { $elemMatch: { orderId: { $nin: ["", null] } } },
    },
    {
      units: 1,
      bulkPackSize: 1,
      bulkOfferId: 1,
      g2gOrderProgress: 1,
      externalId: 1,
    },
  ).lean();
  const owners = new Map();
  for (const row of rows)
    for (const u of row.units || []) {
      const id = canonicalOrderId(u.orderId);
      if (!id) continue;
      if (!owners.has(id)) owners.set(id, []);
      if (!owners.get(id).includes(row)) owners.get(id).push(row);
    }
  const old = await Receipt.find(
    { orderItemId: { $in: [...owners.keys()] } },
    {
      orderItemId: 1,
      checkedAt: 1,
      attemptedAt: 1,
      lastReadFailedAt: 1,
      status: 1,
    },
  ).lean();
  const checks = new Map(old.map((r) => [r.orderItemId, r]));
  const stamp = (value) => validDate(value)?.getTime() || 0;
  const ids = [...owners.keys()]
    .filter((id) => {
      if (force || !checks.has(id)) return true;
      const r = checks.get(id);
      const failed =
        r.status === "unknown" ||
        stamp(r.lastReadFailedAt) >= stamp(r.checkedAt);
      const last = stamp(r.attemptedAt) || stamp(r.checkedAt);
      return (
        new Date(now).getTime() - last >=
        (failed ? 5 * 60 * 1000 : 6 * 60 * 60 * 1000)
      );
    })
    .sort(
      (a, b) =>
        (stamp(checks.get(a)?.attemptedAt) || stamp(checks.get(a)?.checkedAt)) -
        (stamp(checks.get(b)?.attemptedAt) || stamp(checks.get(b)?.checkedAt)),
    )
    .slice(0, limit);
  const result = { checked: 0, stamped: 0, cancelled: 0, unknown: 0 };
  for (const id of ids) {
    let receipt;
    try {
      receipt = receiptFromOrder(id, await mp.g2gOrder(id), now);
    } catch (e) {
      // Failed authentication/transport is not a new marketplace outcome.
      // Keep the last validated purchase and its original as-of timestamp.
      const status = Number(e.status || e.response?.status);
      const kind = [401, 440].includes(status)
        ? "authentication"
        : status === 404
          ? "not_found"
          : /^G2G reconciliation:/.test(String(e.message))
            ? "invalid_response"
            : "unavailable";
      await Receipt.updateOne(
        { orderItemId: id },
        {
          $set: {
            attemptedAt: new Date(now),
            lastReadFailedAt: new Date(now),
            lastReadErrorKind: kind,
          },
          $setOnInsert: { status: "unknown", checkedAt: new Date(now) },
        },
        { upsert: true },
      );
      result.unknown++;
      continue;
    }
    await Receipt.updateOne(
      { orderItemId: id },
      {
        $set: {
          ...receipt,
          attemptedAt: new Date(now),
          lastReadFailedAt: null,
          lastReadErrorKind: "",
          source: "seller_api",
        },
      },
      { upsert: true },
    );
    result.checked++;
    if (receipt.status === "cancelled") result.cancelled++;
    if (
      !receipt.deliveredAt ||
      receipt.status !== "completed" ||
      receipt.deliveredQty <
        Math.max(0, receipt.purchasedQty - receipt.refundedQty)
    )
      continue;
    const primaryOwners = owners
      .get(id)
      .filter((row) => (row.units || []).some((u) => u.orderId === id));
    if (primaryOwners.length !== 1) continue;
    for (const row of primaryOwners) {
      const primary = (row.units || []).filter((u) => u.orderId === id);
      const baseline = (row.g2gOrderProgress || []).find(
        (p) => p.orderId === id,
      );
      const netPurchased = Math.max(
        0,
        receipt.purchasedQty - receipt.refundedQty,
      );
      const initial = baseline ? quantity(baseline.initialDeliveredQty) : 0;
      if (
        initial == null ||
        initial > netPurchased ||
        (baseline &&
          (quantity(baseline.purchasedQty) !== receipt.purchasedQty ||
            quantity(baseline.refundedQty) !== receipt.refundedQty))
      )
        continue;
      const expectedAccounts = accountsForUnits(row, netPurchased - initial);
      // Never infer which subset of an over-delivered or partly evidenced
      // reservation corresponds to the purchase. Supplemental audit rows stay.
      if (
        !primary.length ||
        primary.length !== expectedAccounts ||
        primary.some((u) => !u.messagedAt)
      )
        continue;
      if (!primary.some((u) => !u.deliveredAt)) continue;
      const update = await Listing.updateOne(
        { _id: row._id },
        {
          $set: { "units.$[u].deliveredAt": receipt.deliveredAt },
        },
        {
          arrayFilters: [
            {
              "u.orderId": id,
              "u.messagedAt": { $ne: null },
              "u.deliveredAt": null,
            },
          ],
        },
      );
      result.stamped += Number(update.modifiedCount || 0);
    }
  }
  if (result.checked || result.unknown) {
    const pricing = require.cache[require.resolve("./pricingEvidence")];
    if (pricing) pricing.exports.invalidate();
  }
  return result;
}
module.exports = {
  canonicalOrderId,
  receiptFromOrder,
  paidDeliveredQuantity,
  realisedSalesFromReceipts,
  loadRealisedSales,
  reconcileRecordedOrders,
};
