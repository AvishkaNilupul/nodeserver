const express = require("express");
const { requireSuperadmin } = require("../middleware/auth");
const browser = require("../utils/g2gBrowserClient");

const { QUEUES, ITEM_ID } = browser;
const states = new Set(["ready", "sign_in_required", "verification_required", "wrong_seller", "unverified_seller", "unavailable"]);
const validItem = id => typeof id === "string" && id.length <= 128 && /^[A-Za-z0-9]+-\d+$/.test(id);
const errors = new Map([
  ["CHAT_LINK_UNAVAILABLE", [409, "Open the order on the private seller desktop and use its Chat button."]],
  ["CHAT_RECIPIENT_UNVERIFIED", [409, "Open the order on the private seller desktop to check the buyer conversation."]],
  ["ORDER_NOT_FOUND", [404, "G2G could not find this seller order."]],
  ["INVALID_ORDER", [400, "Enter a valid G2G order item ID."]],
  ["SIGN_IN_REQUIRED", [409, "Sign in to G2G on the private seller desktop."]],
  ["VERIFICATION_REQUIRED", [409, "Complete G2G verification on the private seller desktop."]],
  ["WRONG_SELLER", [409, "Sign in with the configured seller on the private seller desktop."]],
  ["UNVERIFIED_SELLER", [409, "Open the configured seller account on the private seller desktop and check again."]],
  ["SELLER_UI_UNAVAILABLE", [502, "The seller browser could not confirm the G2G page."]],
  ["WORKER_BUSY", [429, "The seller browser is busy. Try again shortly."]],
  ["WORKER_OFFLINE", [503, "The seller browser is offline."]],
  ["INVALID_QUEUE", [400, "Select a supported Seller Orders queue."]],
]);

function expectResponse(ok) {
  if (!ok) throw Object.assign(new Error("Unexpected seller browser response"), { code: "SELLER_UI_UNAVAILABLE" });
}

function field(value, type) {
  if (value == null || value === "" && ["id", "text"].includes(type)) return null;
  if (type === "id" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (type === "id") expectResponse(typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value));
  if (type === "text") expectResponse(typeof value === "string" && value.length <= 1024);
  if (type === "amount") expectResponse(Number.isFinite(value) && value >= 0);
  if (type === "quantity") expectResponse(Number.isSafeInteger(value) && value >= 0);
  return value;
}

function summary(row) {
  expectResponse(validItem(row?.orderItemId));
  return {
    orderItemId: row.orderItemId, title: field(row.title, "text"), status: field(row.status, "text"),
    purchasedQty: field(row.purchasedQty, "quantity"), currency: field(row.currency, "text"),
  };
}

function publicSnapshot(data, queue) {
  expectResponse(data?.queue === queue && Array.isArray(data.orders) && data.orders.length <= 1000 &&
    data.counts && typeof data.counts === "object" && !Array.isArray(data.counts) &&
    Number.isSafeInteger(data.pagesRead) && data.pagesRead > 0 && typeof data.complete === "boolean");
  const counts = {};
  for (const name of QUEUES) {
    if (data.counts[name] !== undefined) counts[name] = field(data.counts[name], "quantity");
  }
  return { queue, counts, pagesRead: data.pagesRead, complete: data.complete,
    orders: data.orders.map(row => ({ ...summary(row), amount: field(row.amount, "amount") })) };
}

function desktopRequest(req, res, next) {
  if (!req.is("application/json")) return res.status(415).json({ success: false, message: "Use a JSON request." });
  const origin = req.get("origin");
  const site = req.get("sec-fetch-site");
  const baseUrl = process.env.PUBLIC_BASE_URL || req.protocol + "://" + req.get("host");
  if (!URL.canParse(baseUrl) || !origin || origin !== new URL(baseUrl).origin || (site && site !== "same-origin")) {
    return res.status(403).json({ success: false, message: "Open the seller desktop from this dashboard." });
  }
  if (typeof req.body?.orderItemId !== "string" || !ITEM_ID.test(req.body.orderItemId)) {
    return res.status(400).json({ success: false, message: errors.get("INVALID_ORDER")[1] });
  }
  next();
}

function createRouter(client = browser) {
  const router = express.Router();
  router.use(requireSuperadmin, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!req.session.admin.tfa) {
      return res.status(403).json({ success: false, message: "Two-factor authentication is required." });
    }
    next();
  });
  router.get("/status", async (req, res) => {
    const data = await client.status();
    expectResponse(states.has(data?.state) && typeof data.checkedAt === "string" && Number.isFinite(Date.parse(data.checkedAt)));
    res.json({ success: true, data: { state: data.state, checkedAt: new Date(data.checkedAt).toISOString() } });
  });
  router.post("/orders", async (req, res) => {
    const queue = req.body?.queue;
    if (!QUEUES.has(queue)) {
      return res.status(400).json({ success: false, message: errors.get("INVALID_QUEUE")[1] });
    }
    res.json({ success: true, data: publicSnapshot(await client.orders(queue), queue) });
  });
  router.post("/order", async (req, res) => {
    const id = req.body?.orderItemId;
    if (typeof id !== "string" || !ITEM_ID.test(id)) return res.status(400).json({ success: false, message: errors.get("INVALID_ORDER")[1] });
    const row = await client.detail(id);
    expectResponse(row?.orderItemId === id);
    const data = { ...summary(row), offerId: field(row.offerId, "id"), serviceId: field(row.serviceId, "id"),
      sellerStatus: field(row.sellerStatus, "text"), deliveredQty: field(row.deliveredQty, "quantity"),
      refundedQty: field(row.refundedQty, "quantity"), unitPrice: field(row.unitPrice, "amount") };
    res.json({ success: true, data });
  });
  router.post("/offer", async (req, res) => {
    const id = req.body?.offerId;
    if (typeof id !== "string" || !/^G[A-Za-z0-9]{2,64}$/.test(id)) {
      return res.status(400).json({ success: false, message: "Enter the G2G offer ID beginning with G." });
    }
    const row = await client.offer(id);
    expectResponse(row?.externalId === id);
    const data = { externalId: id, title: field(row.title, "text"), status: field(row.status, "text"),
      stock: field(row.stock, "amount"), reservedQty: field(row.reservedQty, "amount"),
      unitPrice: field(row.unitPrice, "amount"), currency: field(row.currency, "text"), serviceId: field(row.serviceId, "id") };
    res.json({ success: true, data });
  });
  router.post("/open-order", desktopRequest, async (req, res) => {
    const id = req.body.orderItemId;
    const result = await client.openOrder(id);
    expectResponse(result?.orderItemId === id && result.opened === true);
    res.json({ success: true, data: { orderItemId: id, opened: true } });
  });
  router.post("/open-chat", desktopRequest, async (req, res) => {
    const id = req.body.orderItemId;
    const result = await client.openChat(id);
    expectResponse(result?.orderItemId === id && ["operator_chat", "order_chat_link"].includes(result.state));
    res.json({ success: true, data: { orderItemId: id, state: result.state } });
  });
  router.use((err, req, res, next) => {
    const [status, message] = errors.get(err?.code) || [503, "The seller browser request failed. Try again."];
    if (status === 429) res.set("Retry-After", "3");
    res.status(status).json({ success: false, message });
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
