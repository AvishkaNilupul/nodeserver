"use strict";

const { createHash } = require("node:crypto");
const { eligible } = require("./g2gBrowserProof");
const { assertConfirmedHandover } = require("./g2gDeliveredQuantity");
const { accountsForUnits } = require("./bulkPacks/packMath");

// Only a verified Game Items chat can produce this seller record. Account
// forms, instant delivery and custom orders have different evidence.
function receiptFacts(item, handover, mp, now, ref) {
  if (
    !mp.G2G_ITEMS_SERVICE ||
    item.service_id !== mp.G2G_ITEMS_SERVICE ||
    String(mp.g2gSellerId()) !== ref.sellerId ||
    ref.sellerId === ref.buyerId ||
    item.delivery_speed !== "manual" ||
    item.payment_status !== "paid" ||
    item.payment_dispute === "open" ||
    item.is_seller_refund ||
    item.vod_review ||
    item.session_qty ||
    (item.report_case && item.report_case_status !== "close") ||
    String(item.offer_currency).toUpperCase() !== "USD"
  )
    return null;

  const order = {
    ...ref,
    title: String(item.offer_title || ""),
    purchasedQty: Number(item.purchased_qty),
    refundedQty: Number(item.refunded_qty),
    deliveredQty: Number(item.delivered_qty),
  };
  const raw = item.amount ?? item.unit_price;
  if (
    typeof raw !== "number" &&
    !(typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw))
  )
    return null;
  const price = Number(raw) * (item.amount == null ? order.purchasedQty : 1);
  if (!(price > 0 && price <= 500) || eligible(item, order) !== 0) return null;

  const listing = handover.listing;
  const units = handover.units;
  if (
    handover.kind !== "chat" ||
    !Number.isSafeInteger(handover.accounts) ||
    handover.accounts !== accountsForUnits(listing, order.deliveredQty) ||
    (listing &&
      (String(listing.externalId) !== ref.offerId ||
        units.length !== handover.accounts))
  )
    return null;
  const stamps = listing ? units.map((u) => u.messagedAt) : [handover.sentAt];
  const times = stamps.map((value) =>
    value instanceof Date ? value.getTime() : NaN,
  );
  const created = Number(item.created_at || 0);
  if (
    !times.length ||
    times.some((t) => !Number.isFinite(t) || t <= 0 || t < created || t > now)
  )
    return null;

  // Never spread the order, listing, accounts or chat into the renderer.
  const fields = {
    market: "G2G · Seller-generated receipt",
    sellerName: "G2G seller " + ref.sellerId,
    orderId: ref.orderItemId,
    offerTitle: order.title || "G2G Game Items",
    accountCount: handover.accounts,
    itemCount: order.deliveredQty,
    when: new Date(Math.max(...times)),
    method: "G2G order chat",
    banner:
      "Seller record of the final confirmed account handover in G2G chat.",
  };
  return {
    order,
    fields,
    fingerprint: createHash("sha256")
      .update(JSON.stringify({ fields, price }))
      .digest("hex"),
  };
}

async function planSellerReceipt(item, handover, mp, now, ref) {
  const facts = receiptFacts(item, handover, mp, now, ref);
  if (!facts) return null;
  const { order, fields, fingerprint } = facts;
  // Full distinct local coverage is checked by the sweep. Also verify every
  // order/offer/buyer-bound send, including retries after a process restart.
  try {
    await assertConfirmedHandover(order, ref.sellerId, order.deliveredQty);
  } catch (error) {
    if (error.code === "DELIVERY_RESULT_UNKNOWN") return null;
    throw error;
  }

  return {
    fingerprint,
    // A new dispute, refund, video requirement, or price/title change can
    // invalidate this specific image between discovery and dispatch.
    matches: (fresh) =>
      receiptFacts(fresh, handover, mp, now, ref)?.fingerprint === fingerprint,
    render: () => require("./playerauctionsProof").renderProofPng(fields),
  };
}

module.exports = { planSellerReceipt };
