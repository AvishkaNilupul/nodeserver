const express = require("express");
const fs = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
const multer = require("multer");
const { CHUNK_SIZE } = require("../utils/g2gEvidenceChunks");
const evidence = require("../utils/g2gProofEvidence");
const { requireSuperadmin } = require("../middleware/auth");
const browser = require("../utils/g2gBrowserClient");
const { projectOrder, fail } = require("../utils/g2gBrowserDetail");

const { QUEUES, ITEM_ID } = browser;
const states = new Set(["ready", "sign_in_required", "verification_required", "wrong_seller", "unverified_seller", "unavailable"]);
const validItem = id => typeof id === "string" && id.length <= 128 && /^[A-Za-z0-9]+-\d+$/.test(id);
const errors = new Map([
  ["CHAT_LINK_UNAVAILABLE", [409, "Open the order on the private seller desktop and use its Chat button."]],
  ["CHAT_RECIPIENT_UNVERIFIED", [409, "Open the order on the private seller desktop to check the buyer conversation."]],
  ["ORDER_NOT_FOUND", [404, "G2G could not find this seller order."]],
  ["PROOF_REVIEW_BUSY", [409, "This upload may still be in progress. Check the gallery again in six minutes."]],
  ["PROOF_REVIEW_CONFLICT", [409, "The gallery count changed or another review is in progress. Open the order in G2G to check it."]],
  ["PROOF_UPLOAD_SESSION", [404, "This upload expired or belongs to another order. Choose the file again."]],
  ["PROOF_CHUNK_INVALID", [409, "The file bytes changed during upload. Choose the original file again."]],
  ["PROOF_CHUNK_MISSING", [409, "Part of the file is missing. Choose the file again to resume."]],
  ["PROOF_UPLOAD_CAPACITY", [429, "Other evidence uploads are in progress. Try again shortly."]],
  ["PROOF_FILE_TYPE", [415, "Choose an original delivery screenshot or video in a supported format."]],
  ["PROOF_FILE_SIZE", [413, "Images support up to 25 MB and videos up to 100 MB."]],
  ["LIMIT_FILE_SIZE", [413, "Videos support up to 100 MB."]],
  ["PROOF_REQUIRED_FIELDS", [409, "G2G has not confirmed this order is eligible for delivery proof."]],
  ["INVALID_ORDER", [400, "Enter a valid G2G order item ID."]],
  ["SIGN_IN_REQUIRED", [409, "Sign in to G2G on the private seller desktop."]],
  ["MAIN_SESSION_UNAVAILABLE", [503, "Could not read the order through the saved G2G login. Check the saved session and try again."]],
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

function sameOrigin(req, res, next) {
  const origin = req.get("origin");
  const site = req.get("sec-fetch-site");
  const baseUrl = process.env.PUBLIC_BASE_URL || req.protocol + "://" + req.get("host");
  if (!URL.canParse(baseUrl) || !origin || origin !== new URL(baseUrl).origin || (site && site !== "same-origin")) {
    return res.status(403).json({ success: false, message: "Open the seller desktop from this dashboard." });
  }
  next();
}
function desktopRequest(req, res, next) {
  if (!req.is("application/json")) return res.status(415).json({ success: false, message: "Use a JSON request." });
  if (typeof req.body?.orderItemId !== "string" || !ITEM_ID.test(req.body.orderItemId)) {
    return res.status(400).json({ success: false, message: errors.get("INVALID_ORDER")[1] });
  }
  return sameOrigin(req,res,next);
}

// The dashboard lookup and proof endpoints must make the same decision.
// Only explicit sign-out is a fallback signal, including a race after status.
async function readWithSellerLogin(client, readDesktop, readMain) {
  const { state } = await client.status();
  if (state === "sign_in_required") return readMain();
  if (state !== "ready") {
    if (["verification_required", "wrong_seller", "unverified_seller"].includes(state))
      throw fail(state.toUpperCase());
    throw fail("SELLER_UI_UNAVAILABLE");
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await readDesktop();
    } catch (error) {
      if (error.code === "SIGN_IN_REQUIRED") return readMain();
      // The worker may still be closing its status tab after replying.
      // Retry only the read, once, on the same desktop.
      if (attempt || error.code !== "WORKER_BUSY") throw error;
      await delay(200);
    }
  }
}

async function mainOrder(id, mp = require("../utils/marketplaces")) {
  const seller = String(mp.g2gSellerId());
  if (!/^\d{1,20}$/.test(seller)) throw fail("UNVERIFIED_SELLER");
  let item;
  try {
    item = await mp.g2gOrder(id, { source: "main_session" });
  } catch (error) {
    if (error.status === 404) throw fail("ORDER_NOT_FOUND");
    if (error.status === 401 || error.status === 440) throw fail("MAIN_SESSION_UNAVAILABLE");
    throw error;
  }
  if (String(item?.seller_id) !== seller) throw fail("WRONG_SELLER");
  if (item.order_item_id !== id) throw fail("PROOF_REQUIRED_FIELDS");
  return { item, seller };
}

function readEvidenceOrder(id, client = browser, mp = require("../utils/marketplaces")) {
  const readMain = async () => (await mainOrder(id, mp)).item;
  if (!client.installed?.()) return readMain();
  return readWithSellerLogin(client, () => mp.g2gOrder(id, { source: "seller_browser" }), readMain);
}

function createRouter(client = browser, store = evidence, mp) {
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
    const row = await readWithSellerLogin(client, () => client.detail(id), async () => {
      const { item, seller } = await mainOrder(id, mp);
      return { ...projectOrder(item, id, seller), source: "main_session" };
    });
    expectResponse(row?.orderItemId === id);
    const data = { ...summary(row), offerId: field(row.offerId, "id"), serviceId: field(row.serviceId, "id"),
      sellerStatus: field(row.sellerStatus, "text"), deliveredQty: field(row.deliveredQty, "quantity"),
      refundedQty: field(row.refundedQty, "quantity"), unitPrice: field(row.unitPrice, "amount") };
    if (row.source === "main_session") data.source = "main_session";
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
  const intake = multer({storage:multer.diskStorage({destination:(_req,_file,cb) => store.temp().then(dir => cb(null,dir),cb)}),
    limits:{files:1,fields:0,parts:2,fileSize:evidence.VIDEO_LIMIT}}).single("media");

  async function orderForEvidence(id) {
    if (!ITEM_ID.test(id)) throw Object.assign(new Error("Invalid order"),{code:"INVALID_ORDER"});
    const item = await readEvidenceOrder(id, client, mp);
    if (String(item?.order_item_id) !== id) throw Object.assign(new Error("Order mismatch"),{code:"PROOF_REQUIRED_FIELDS"});
    return item;
  }
  async function eligibleForIntake(id) {
    const item = await orderForEvidence(id);
    if (!["delivering","completed"].includes(item.order_item_status) ||
        !(item.require_delivery_proof === true || item.require_delivery_proof_to_credit_income === true || Number(item.total_uploaded_proofs)>0))
      throw Object.assign(new Error("Proof is unavailable"),{code:"PROOF_REQUIRED_FIELDS"});
    evidence.bind(item);
    return item;
  }
  router.post("/evidence/:id/uploads",sameOrigin,async (req,res) => {
    if (!req.is("application/json")) return res.sendStatus(415);
    const item = await eligibleForIntake(req.params.id);
    const data = await store.chunks.start(item,req.session.admin.id,req.body);
    res.json({success:true,data});
  });
  router.put("/evidence/:id/uploads/:uploadId/:index",sameOrigin,async (req,res,next) => {
    if (!req.is("application/octet-stream")) return res.sendStatus(415);
    if (!ITEM_ID.test(req.params.id) || !/^[a-f0-9]{64}$/.test(req.params.uploadId) || !/^\d{1,2}$/.test(req.params.index))
      return res.status(400).json({success:false,message:"Invalid upload."});
    next();
  },express.raw({type:"application/octet-stream",limit:CHUNK_SIZE,inflate:false}),async (req,res) => {
    const {id,uploadId,index} = req.params;
    await store.chunks.put(id,req.session.admin.id,uploadId,Number(index),req.body);
    res.json({success:true});
  });
  router.post("/evidence/:id/uploads/:uploadId/finish",sameOrigin,async (req,res) => {
    if (!req.is("application/json")) return res.sendStatus(415);
    const item = await eligibleForIntake(req.params.id);
    const result = await store.chunks.finish(item,req.session.admin.id,req.params.uploadId);
    res.json({success:true,data:{state:result.state}});
  });
  router.get("/evidence/:id",async (req,res) => {
    const item = await orderForEvidence(req.params.id);
    const records = await store.list(evidence.bind(item));
    res.json({success:true,data:records.map(({sha256,state,createdAt,contentType,size,receiptFingerprint}) => ({
      sha256,state,createdAt,contentType,size,
      ...(receiptFingerprint ? {kind:"seller_receipt"} : {}),
    }))});
  });
  router.get("/evidence/:id/:sha256/original",async (req,res,next) => {
    if (!/^[a-f0-9]{64}$/.test(req.params.sha256)) return res.sendStatus(400);
    const item = await orderForEvidence(req.params.id);
    const original = await store.originalForReview(item,req.params.sha256);
    res.type(original.contentType).download(original.path,original.name,{cacheControl:false,dotfiles:"allow"},error => {if (error) next(error);});
  });
  router.post("/evidence/:id/review",sameOrigin,async (req,res) => {
    const {id} = req.params;
    const {sha256,disposition} = req.body || {};
    if (!req.is("application/json") || !ITEM_ID.test(id) || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
        !["in_gallery","absent"].includes(disposition)) return res.status(400).json({success:false,message:"Invalid evidence review."});
    const item = await orderForEvidence(id);
    const result = await store.resolveReview(item,sha256,disposition);
    res.json({success:true,data:result});
  });
  router.post("/evidence/:id",sameOrigin,async (req,res,next) => {
    if (!req.is("multipart/form-data")) return res.status(415).json({success:false,message:"Choose a screenshot or video file."});
    req.g2gEvidenceOrder = await eligibleForIntake(req.params.id);
    next();
  },intake,async (req,res) => {
    if (!req.file) return res.status(400).json({success:false,message:"Choose a screenshot or video file."});
    try {
      const result = await store.stage(req.g2gEvidenceOrder,req.file);
      res.status(200).json({success:true,data:{state:result.state}});
    } finally {await fs.rm(req.file.path,{force:true});}
  });
  router.use((err, req, res, next) => {
    if (err?.type === "entity.too.large") return res.status(413).json({success:false,message:"File part too large."});
    if (err instanceof multer.MulterError && err.code !== "LIMIT_FILE_SIZE") return res.status(400).json({success:false,message:"Choose one original screenshot or video file."});
    const [status, message] = errors.get(err?.code) || [503, "The seller browser request failed. Try again."];
    if (status === 429) res.set("Retry-After", "3");
    res.status(status).json({ success: false, message });
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
module.exports.readEvidenceOrder = readEvidenceOrder;
