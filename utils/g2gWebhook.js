const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const G2gSellerOrder = require("../models/G2gSellerOrder");
const openApi = require("./g2gOpenApi");

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const ORDER_EVENTS = new Set([
  "order.created", "order.confirmed", "order.delivery_status", "order.api_delivery",
  "order.cancelled", "order.refunded", "order.completed", "order.rollback_cancelled",
  "order.rollback_completed", "order.case_opened",
]);
const QUANTITIES = ["purchased_qty", "delivered_qty", "refunded_qty", "defected_qty", "replacement_qty"];
const PUBLIC_FIELDS = Object.fromEntries([
  "seller_id", "order_id", "order_status", "updated_at", "created_at",
  ...QUANTITIES, "currency", "amount", "unit_price",
].map(field => [field, 1]));
const projection = { ...PUBLIC_FIELDS, _id: 0 };
const inFlight = new Map();

function errorWithStatus(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function validSeller(id) {
  return typeof id === "string" && /^\d{1,32}$/.test(id);
}

function validItem(id) {
  return typeof id === "string" && id.length <= 128 && /^[A-Za-z0-9_][A-Za-z0-9_-]*-\d+$/.test(id);
}

function verifyWebhook(config, headers, nowMs = Date.now()) {
  const { callbackUrl, userId, webhookSecret } = config || {};
  const url = URL.canParse(callbackUrl) && new URL(callbackUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash ||
      !validSeller(userId) || typeof webhookSecret !== "string" || !webhookSecret.trim()) {
    throw errorWithStatus("G2G webhook configuration is incomplete", 503);
  }
  const signature = headers?.["g2g-signature"];
  const timestamp = headers?.["g2g-timestamp"];
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) ||
      typeof timestamp !== "string" || !/^\d{13}$/.test(timestamp) ||
      Math.abs(nowMs - Number(timestamp)) > MAX_CLOCK_SKEW_MS) return false;

  // G2G signs the registered URL exactly (including its path), seller and
  // transmission time. These headers do not authenticate the JSON body.
  const digest = createHmac("sha256", webhookSecret)
    .update(callbackUrl + userId + timestamp).digest();
  return timingSafeEqual(digest, Buffer.from(signature, "hex"));
}

function eventOrderId(body) {
  if (!body || typeof body.event_type !== "string" || !body.event_type) {
    throw errorWithStatus("G2G webhook is missing an event type", 400);
  }
  if (!ORDER_EVENTS.has(body.event_type)) return null;
  if (!validItem(body.payload?.order_id)) {
    throw errorWithStatus("G2G webhook is missing a valid order item ID", 400);
  }
  return body.payload.order_id;
}

function orderSummary(keys, itemId, order) {
  const invalid = () => errorWithStatus("G2G Open API returned an invalid order summary", 502);
  if (!order || String(order.seller_id) !== keys.userId || order.order_id !== itemId ||
      typeof order.order_status !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(order.order_status) ||
      !Number.isSafeInteger(order.updated_at) || order.updated_at <= 0) throw invalid();
  const summary = { seller_id: keys.userId, order_id: itemId, order_status: order.order_status, updated_at: order.updated_at };
  for (const name of ["created_at", ...QUANTITIES]) {
    if (order[name] == null) continue;
    if (!Number.isSafeInteger(order[name]) || order[name] < 0) throw invalid();
    summary[name] = order[name];
  }
  for (const name of ["amount", "unit_price"]) {
    if (order[name] == null) continue;
    if (!Number.isFinite(order[name]) || order[name] < 0) throw invalid();
    summary[name] = order[name];
  }
  if (order.currency != null) {
    if (typeof order.currency !== "string" || !/^[A-Z]{3}$/.test(order.currency)) throw invalid();
    summary.currency = order.currency;
  }
  return summary;
}

async function readAndSave(keys, itemId) {
  const order = await openApi.getOrder(keys, itemId);
  const summary = orderSummary(keys, itemId, order);
  const _id = keys.userId + ":" + itemId;
  // The version comparison and write run as one operation on the primary.
  // Late or repeated answers return the newest confirmed version.
  const pipeline = [{ $replaceWith: { $cond: [
    { $lt: [{ $ifNull: ["$updated_at", 0] }, summary.updated_at] },
    { $literal: { _id, ...summary } },
    "$$ROOT",
  ] } }];
  const options = { returnDocument: "after", projection, includeResultMetadata: false, maxTimeMS: 10000 };
  try {
    return await G2gSellerOrder.collection.findOneAndUpdate({ _id }, pipeline, { ...options, upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const row = await G2gSellerOrder.collection.findOneAndUpdate({ _id }, pipeline, options);
    if (!row) throw error;
    return row;
  }
}

async function refreshOrder(keys, itemId, eventId) {
  if (!validSeller(keys?.userId)) throw errorWithStatus("G2G seller ID is missing", 503);
  if (!validItem(itemId)) throw errorWithStatus("Invalid G2G order item ID", 400);
  if (typeof eventId !== "string" || !eventId || eventId.length > 128) return readAndSave(keys, itemId);
  // Only simultaneous copies of the same event share a read. A different
  // event can arrive after that read started and requires a fresh lookup.
  const id = createHash("sha256").update(JSON.stringify([
    keys.userId, keys.apiKey, keys.apiSecret, itemId, eventId,
  ])).digest("hex");
  if (inFlight.has(id)) return inFlight.get(id);
  const pending = readAndSave(keys, itemId).finally(() => inFlight.delete(id));
  inFlight.set(id, pending);
  return pending;
}

async function recentOrders(userId, limit = 25) {
  if (!validSeller(userId)) throw errorWithStatus("G2G seller ID is missing", 503);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw errorWithStatus("Invalid order history limit", 400);
  return G2gSellerOrder.find({ seller_id: userId }, projection)
    .sort({ updated_at: -1, _id: 1 }).limit(limit).maxTimeMS(10000).lean();
}

module.exports = { verifyWebhook, eventOrderId, refreshOrder, recentOrders };
