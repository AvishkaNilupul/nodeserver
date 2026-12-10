const { accountsForUnits } = require("./bulkPacks/packMath");
const { assertDistinctLogins } = require("./g2gDistinctLogins");

function orderQuantities(order) {
  const integer = (value, name, fallback) => {
    const n =
      value == null
        ? fallback
        : typeof value === "boolean" || String(value).trim() === ""
          ? NaN
          : Number(value);
    if (!Number.isSafeInteger(n) || n < 0)
      throw new Error("G2G invalid " + name + " quantity");
    return n;
  };
  const purchased = integer(order.purchasedQty, "purchased", NaN);
  const delivered = integer(order.deliveredQty, "delivered", 0);
  const refunded = integer(
    order.refundedQty ?? order.raw?.refunded_qty,
    "refunded",
    0,
  );
  if (!purchased || delivered > purchased || refunded > purchased)
    throw new Error(
      "G2G contradictory order quantities; operator review required",
    );
  return { purchased, delivered, refunded, target: purchased - refunded };
}

async function readFreshOrder(order) {
  const item = await require("./marketplaces").g2gOrder(
    String(order.orderItemId || ""),
    {source:order.source || order.raw?.g2g_transport},
  );
  if (
    !item ||
    String(item.order_item_id || "") !== String(order.orderItemId || "") ||
    !order.offerId ||
    String(item.offer_id || "") !== String(order.offerId) ||
    !order.buyerId ||
    String(item.buyer_id || "") !== String(order.buyerId)
  )
    throw new Error(
      "G2G fresh order identity/offer/buyer mismatch; nothing disclosed",
    );
  if (
    ["purchased_qty", "delivered_qty", "refunded_qty"].some(
      (field) => item[field] == null,
    )
  )
    throw new Error(
      "G2G fresh order quantities are incomplete; nothing disclosed",
    );
  const fresh = {
    ...order,
    raw: item,
    status: String(item.order_item_status || "").toLowerCase(),
    sellerStatus: item.seller_sub_status,
    purchasedQty: item.purchased_qty,
    deliveredQty: item.delivered_qty,
    refundedQty: item.refunded_qty ?? 0,
  };
  orderQuantities(fresh);
  return fresh;
}

function assertPaidOutstanding(order) {
  const quantities = orderQuantities(order);
  const item = order.raw;
  if (item?.g2g_transport === "seller_browser" &&
      (item.payment_status !== "paid" || item.payment_dispute === "open" ||
       item.is_seller_refund || (item.report_case && item.report_case_status !== "close")))
    throw new Error("G2G payment or case status prevents fulfillment");
  if (
    !["preparing", "delivering"].includes(
      String(order.status || "").toLowerCase(),
    ) ||
    quantities.delivered >= quantities.target
  )
    throw new Error(
      "G2G order is no longer awaiting a paid delivery; nothing disclosed",
    );
  return quantities;
}

async function assertFreshDisclosure(listing, order, unit) {
  const mine = (listing.units || []).filter(
    (u) => u.orderId === String(order.orderItemId),
  );
  assertDistinctLogins(mine);
  if (!mine.includes(unit) || unit.messagedAt)
    throw new Error("G2G credential is no longer outstanding on this order");
  // Fetch at the disclosure boundary, then the caller performs the final
  // ownership/rental read so this network wait cannot stale that check.
  const fresh = await readFreshOrder(order);
  const q = assertPaidOutstanding(fresh);
  const expected = orderQuantities(order);
  const progress = (listing.g2gOrderProgress || []).find(
    (p) => p.orderId === String(order.orderItemId),
  );
  const baseline = progress?.initialDeliveredQty || 0;
  if (
    q.purchased !== expected.purchased ||
    q.refunded !== expected.refunded ||
    (progress &&
      (progress.purchasedQty !== q.purchased ||
        progress.refundedQty !== q.refunded)) ||
    q.delivered !== baseline ||
    mine.length !== accountsForUnits(listing, q.target - baseline) ||
    mine.filter((u) => !u.messagedAt).length >
      accountsForUnits(listing, q.target - q.delivered)
  )
    throw new Error(
      "G2G fresh order quantity cannot be mapped to outstanding accounts; operator review required",
    );
  return fresh;
}

// The native Start deliver operation opens the details and verifies the new
// status. Keep legacy installations' two best-effort transitions compatible.
async function prepareDelivery(mp, order) {
  const id = String(order.orderItemId);
  if (order.source === "seller_browser" || order.raw?.g2g_transport === "seller_browser")
    return mp.g2gMarkDelivering(id, { source: "seller_browser", order: order.raw });
  await mp.g2gStartDeliver(id).catch(() => {});
  await mp.g2gMarkDelivering(id).catch(() => {});
}

module.exports = {
  prepareDelivery,
  orderQuantities,
  readFreshOrder,
  assertPaidOutstanding,
  assertFreshDisclosure,
};
