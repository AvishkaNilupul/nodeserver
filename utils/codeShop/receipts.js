"use strict";

// Seller-side records. Store only the public copy and facts needed for a case.
// Do not persist messages, codes, credentials or raw marketplace responses.
const { createHash, createHmac } = require("node:crypto");
const DAY = 86400000;
const COLLECTION = "codeorderreceipts";
const digest = (s) => createHash("sha256").update(s).digest("hex");
function key(market, id) {
  const valid =
    market === "eldorado"
      ? /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
      : market === "playerauctions"
        ? /^\d{1,25}$/
        : null;
  return valid?.test(String(id)) ? market + ":" + String(id).toLowerCase() : null;
}
function date(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}
function plain(value, max = 2500) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\b(?:[a-z0-9]{4,6}-){2,}[a-z0-9]{4,6}\b|\S+@\S+|https?:\/\/\S+\?\S+/gi, "[withheld]")
    .slice(0, max);
}
function buyerReference(market, order) {
  const id = market === "eldorado" ? order.buyerId : order.name || order.detail?.orderInfo?.user?.name;
  if (!id || !process.env.CRED_SECRET) return null;
  return createHmac("sha256", process.env.CRED_SECRET)
    .update("repeat-purchase/" + market + "/" + String(id).trim().toLowerCase())
    .digest("hex");
}
function audit(product, units, codes) {
  const required = product.slots.map((s) => s.slotKey).sort();
  const all = codes.filter((c) => c.codeHash);
  const count = all.length,
    distinct = new Set(all.map((c) => c.codeHash)).size;
  const complete = units.filter((u) => {
    const received = codes
      .filter((c) => String(c.unit) === String(u._id))
      .map((c) => c.slotKey)
      .sort();
    return (
      required.length > 0 && required.length === received.length && required.every((v, i) => v === received[i])
    );
  }).length;
  const flagged = codes.filter((c) => c.problem || ["dead", "replaced"].includes(c.after?.status)).length;
  return {
    expected: units.length * required.length,
    recorded: codes.length,
    distinct,
    complete,
    flagged,
    consistent:
      !!units.length && complete === units.length && count === distinct && count === codes.length && !flagged,
  };
}
// Capture actual terms on Eldorado, or explicitly label local copy on markets
// where the paid order omits it. Old cases must never inherit today's policy.
function snapshot(market, order, listing, recovered) {
  const original = market === "eldorado" ? order.orderOfferDetails : null;
  const pa = order.detail?.orderInfo?.offerInfo;
  const originalText = original?.description;
  const title = original?.offerTitle || pa?.title || order.orderTitle;
  const image = original?.mainOfferImage?.originalSizeImage;
  const total = order.totalPrice;
  const usd =
    market === "playerauctions" && /^\$[0-9]+(?:\.\d{1,2})?$/.test(order.price)
      ? Number(order.price.slice(1))
      : null;
  // A public Eldorado UUID has three consecutive four-character groups.
  // Validate identifiers separately so free-text code redaction cannot mask it.
  const offerId = String(order.offerId || (!recovered && listing.externalId) || "");
  const fields = {
    title: plain(title || (!recovered && listing.title), 240),
    description: plain(originalText || (!recovered && listing.description)),
    descriptionSource: originalText
      ? "Marketplace order"
      : recovered
        ? "Unavailable at recovery"
        : "Seller listing at delivery",
    image: typeof image === "string" && /^[\w.-]+$/.test(image) ? image : "",
    offerId: key(market, offerId) ? offerId : "",
    ordered: Number.isInteger(order.purchaseQuantity) ? order.purchaseQuantity : null,
    total: total?.currency === "USD" && Number.isFinite(total.amount) ? total.amount : usd,
    orderedAt: date(order.createdDate),
    marketplaceDelivery: date(order.stateLogs?.find((x) => x.state === "Delivered")?.createdDate),
    paidAt: date(order.stateLogs?.find((x) => x.state === "Paid")?.createdDate),
  };
  return { ...fields, fingerprint: digest(JSON.stringify(fields)) };
}
async function capture(db, { market, orderId, order = {}, listing = {}, recovered = false, messageCount = null }) {
  const id = key(market, orderId);
  if (!id) return null;
  const ref = market === "eldorado" ? order.id : order.orderId || order.detail?.id;
  if (ref != null && String(ref) !== String(orderId)) return null;
  const store = db.collection(COLLECTION);
  const existing = await store.findOne({ _id: id });
  if (existing && !existing.recovered && existing.check.consistent) return existing;
  const units = await db
    .collection("suppliedaccounts")
    .find(
      { market, orderId: String(orderId), status: "sold" },
      {
        projection: { offer: 1, listing: 1, deliveredAt: 1, soldAt: 1 },
      },
    )
    .sort({ _id: 1 })
    .toArray();
  if (!units.length || units.some((u) => !u.deliveredAt || String(u.offer) !== String(units[0].offer)))
    return null;
  if (order.purchaseQuantity != null && Number(order.purchaseQuantity) !== units.length) return null;
  if (market === "eldorado" && recovered && order.id && !order.stateLogs?.some((x) => x.state === "Delivered"))
    return null;
  if (listing.accountOffer && String(listing.accountOffer) !== String(units[0].offer)) return null;
  const product = await db
    .collection("codeproducts")
    .findOne({ gameNo: "12", offer: units[0].offer }, { projection: { "slots.slotKey": 1, "slots.label": 1 } });
  if (!product) return null;
  const codes = await db
    .collection("codestocks")
    .find(
      { product: product._id, unit: { $in: units.map((u) => u._id) } },
      {
        projection: { unit: 1, slotKey: 1, codeHash: 1, problem: 1, "after.status": 1 },
      },
    )
    .toArray();
  const check = audit(product, units, codes);
  const record = {
    market,
    orderId: String(orderId),
    product: product._id,
    recovered,
    quantity: units.length,
    rewards: product.slots.map((s) => plain(s.label, 100)),
    createdAt: new Date(),
    deliveredAt: new Date(Math.max(...units.map((u) => +u.deliveredAt))),
    deliveryTimes: units.map((u) => u.deliveredAt),
    messageCount,
    buyerRef: buyerReference(market, order),
    terms: snapshot(market, order, listing, recovered),
  };
  if (
    existing?.recovered &&
    existing.terms.descriptionSource === "Unavailable at recovery" &&
    record.terms.descriptionSource === "Marketplace order"
  ) {
    await store.updateOne(
      { _id: id, "terms.descriptionSource": "Unavailable at recovery" },
      { $set: { terms: record.terms, buyerRef: record.buyerRef } },
    );
  }
  // First capture wins. Replays can repair a missing ledger check, but cannot
  // overwrite recorded offer terms, quantities or the original delivery times.
  await store.updateOne(
    { _id: id },
    { $setOnInsert: record, $set: { check, checkedAt: new Date() } },
    { upsert: true },
  );
  if (record.buyerRef) await store.updateOne({ _id: id, buyerRef: null }, { $set: { buyerRef: record.buyerRef } });
  return store.findOne({ _id: id });
}
async function recover(db, mp, market, orderId, order) {
  if (!key(market, orderId)) return null;
  const sold = await db
    .collection("suppliedaccounts")
    .findOne({ market, orderId, status: "sold", deliveredAt: { $ne: null } }, { projection: { offer: 1 } });
  if (
    !sold ||
    !(await db.collection("codeproducts").findOne({ offer: sold.offer, gameNo: "12" }, { projection: { _id: 1 } }))
  )
    return null;
  if (!order) {
    if (market === "eldorado") order = await mp.eldRequest("GET", "/api/orders/me/" + orderId);
    else {
      const d = await mp.playerauctionsOrderDetail(orderId);
      if (String(d?.id) !== orderId) throw Error("Wrong receipt order");
      order = { detail: d, offerId: mp.playerauctionsOfferIdFromUrl(d?.orderInfo?.offerInfo?.link) };
    }
  }
  if (market === "eldorado" && String(order.id) !== orderId) throw Error("Wrong receipt order");
  return capture(db, { market, orderId, order, recovered: true });
}
function afterDelivery(args) {
  // Never let reporting turn a successful handover into another delivery.
  const db = require("mongoose").connection.db;
  if (!db) return;
  capture(db, args).catch(() => console.error("[code-receipts] Capture failed. The periodic check will retry."));
}
async function previous(store, r) {
  if (!r.buyerRef) return null;
  return store.findOne(
    {
      market: r.market,
      product: r.product,
      buyerRef: r.buyerRef,
      _id: { $ne: r._id },
      deliveredAt: { $gte: new Date(+r.deliveredAt - DAY), $lte: r.deliveredAt },
      $or: [{ deliveredAt: { $lt: r.deliveredAt } }, { _id: { $lt: r._id } }],
    },
    { sort: { deliveredAt: -1 }, projection: { deliveredAt: 1, orderId: 1 } },
  );
}
module.exports = { capture, recover, afterDelivery, snapshot, previous, key, date, audit, COLLECTION, DAY };
