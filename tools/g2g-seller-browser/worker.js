"use strict";

const fs = require("node:fs/promises");
const http = require("node:http");
const {
  SELLER_ORDERS,
  ITEM_ID,
  fail,
  classifyLocation,
  checkSellerPage,
  readOrderDetail,
} = require("../../utils/g2gBrowserDetail");
const { QUEUES, readSellerOrders } = require("../../utils/g2gBrowserOrders");

const {
  readSellerOffer,
  updateSellerOffer,
} = require("../../utils/g2gBrowserOffers");
const { openOrderChat } = require("../../utils/g2gBrowserChat");

const {
  JOB_ERRORS,
  readJob,
  receiveProof,
} = require("../../utils/g2gBrowserJobWire");
const {
  readFulfillmentPage,
  readFulfillmentOrder,
  advanceDelivery,
} = require("../../utils/g2gBrowserFulfillment");
const { deliverMessage } = require("../../utils/g2gBrowserDeliveryMessage");
const { uploadEvidence } = require("../../utils/g2gBrowserProof");
const DEFAULT_SOCKET = "/run/g2g-seller-browser/worker.sock";
const STATES = {
  SIGN_IN_REQUIRED: "sign_in_required",
  VERIFICATION_REQUIRED: "verification_required",
  WRONG_SELLER: "wrong_seller",
  UNVERIFIED_SELLER: "unverified_seller",
  SELLER_UI_UNAVAILABLE: "unavailable",
};
function reply(res, status, body) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function operation(method, path) {
  if (method === "GET" && ["/status", "/counts"].includes(path))
    return { name: path.slice(1) };
  const parts = path.split("/");
  if (method === "POST" && parts[1] === "jobs") {
    if (parts.length === 3 && parts[2] === "queue")
      return { name: "queue", job: true };
    if (
      parts.length === 4 &&
      ["item", "advance", "message", "proof", "account-unit"].includes(
        parts[2],
      ) &&
      ITEM_ID.test(parts[3])
    )
      return { name: parts[2], item: parts[3], job: true };
  }
  if (method === "GET" && parts.length === 3) {
    if (parts[1] === "orders" && Object.hasOwn(QUEUES, parts[2]))
      return { name: "orders", queue: parts[2] };
    if (parts[1] === "order" && ITEM_ID.test(parts[2]))
      return { name: "detail", item: parts[2] };
    if (parts[1] === "offer" && /^G[A-Za-z0-9]{2,64}$/.test(parts[2]))
      return { name: "offer", offerId: parts[2] };
  }
  if (
    method === "POST" &&
    parts.length === 4 &&
    parts[1] === "console" &&
    ["chat", "order"].includes(parts[2]) &&
    ITEM_ID.test(parts[3])
  )
    return { name: "open_" + parts[2], item: parts[3] };
  if (
    method === "PUT" &&
    parts.length === 5 &&
    parts[1] === "offer" &&
    /^G[A-Za-z0-9]{2,64}$/.test(parts[2]) &&
    ["stock", "unitPrice"].includes(parts[3]) &&
    /^\d{1,9}(?:\.\d{1,6})?$/.test(parts[4])
  ) {
    const value = Number(parts[4]);
    if (value >= 1 && (parts[3] !== "stock" || Number.isSafeInteger(value)))
      return { name: "edit_offer", offerId: parts[2], field: parts[3], value };
  }
  return null;
}

const knownErrors = new Set([
  ...Object.keys(STATES),
  ...JOB_ERRORS,
  "OFFER_UPDATE_UNCONFIRMED",
  "OFFER_UPDATE_UNAVAILABLE",
  "CHAT_RECIPIENT_UNVERIFIED",
  "CHAT_LINK_UNAVAILABLE",
  "ORDER_NOT_FOUND",
]);

function createWorker(context, sellerId, options = {}) {
  let busy = false,
    consolePage;
  const server = http.createServer(async (req, res) => {
    const op = operation(req.method, req.url);
    if (
      !op ||
      req.headers["transfer-encoding"] ||
      (!op.job && Number(req.headers["content-length"] || 0) !== 0)
    )
      return reply(res, 400, { code: "INVALID_REQUEST" });
    if (
      (op.job || req.headers["x-g2g-seller-id"] !== undefined) &&
      req.headers["x-g2g-seller-id"] !== sellerId
    )
      return reply(res, 409, { code: "WRONG_SELLER" });
    if (busy) return reply(res, 429, { code: "WORKER_BUSY" });
    busy = true;
    let page,
      deadline,
      retain = false,
      proofStarted = false;
    try {
      const input = op.job && op.name !== "proof" ? await readJob(req) : {};
      // Do not open or focus another tab over the operator's login/MFA form.
      const windows = context.pages();
      if (
        windows.length &&
        windows.every((p) => classifyLocation(p.url()) === "sign_in_required")
      )
        throw fail("SIGN_IN_REQUIRED");
      if (
        op.name.startsWith("open_") &&
        consolePage &&
        !consolePage.isClosed()
      ) {
        page = consolePage;
      } else {
        // Chromium may focus a newly opened tab. Return focus immediately to
        // the operator during automatic reads and scheduled stock jobs.
        const focused = [];
        for (const tab of windows) {
          if (await tab.evaluate(() => document.hasFocus()).catch(() => false))
            focused.push(tab);
        }
        page = await context.newPage();
        if (focused.length === 1)
          await focused[0].bringToFront().catch(() => {});
      }
      deadline = setTimeout(
        () => page.close().catch(() => {}),
        op.name === "proof" ? 300000 : op.job ? 180000 : 90000,
      );
      const counts = await checkSellerPage(page, sellerId);
      let data;
      switch (op.name) {
        case "queue":
          data = await readFulfillmentPage(page, { ...input, sellerId });
          break;
        case "item":
          data = await readFulfillmentOrder(page, op.item, sellerId);
          break;
        case "advance":
          data = await advanceDelivery(
            page,
            { ...input, orderItemId: op.item, sellerId },
            options,
          );
          break;
        case "account-unit":
          data =
            await require("../../utils/g2gBrowserAccountForm").submitClaimedAccountUnit(
              page,
              { ...input, orderItemId: op.item, sellerId },
              options,
            );
          break;
        case "message":
          data = await deliverMessage(page, op.item, input, sellerId, options);
          break;
        case "proof":
          data = await receiveProof(req, (evidence) => {
            proofStarted = true;
            return uploadEvidence(
              page,
              { ...evidence, orderItemId: op.item, sellerId },
              options,
            );
          });
          break;
        case "status":
          data = { state: "ready", checkedAt: new Date().toISOString() };
          break;
        case "counts":
          data = counts;
          break;
        case "orders":
          data = await readSellerOrders(page, {
            queue: op.queue,
            maxPages: 1,
            sellerId,
          });
          break;
        case "detail":
          data = await readOrderDetail(page, op.item, sellerId);
          break;
        case "offer":
          data = await readSellerOffer(page, { sellerId, offerId: op.offerId });
          break;
        case "edit_offer":
          data = await updateSellerOffer(page, {
            sellerId,
            offerId: op.offerId,
            [op.field]: op.value,
          });
          break;
        case "open_order":
          await readOrderDetail(page, op.item, sellerId);
          data = { orderItemId: op.item, opened: true };
          break;
        case "open_chat":
          data = await openOrderChat(page, op.item, sellerId);
          break;
      }
      if (op.name.startsWith("open_")) {
        await page.bringToFront();
        consolePage = page;
        retain = true;
      }
      reply(res, 200, data);
    } catch (error) {
      let code = knownErrors.has(error.code)
        ? error.code
        : "SELLER_UI_UNAVAILABLE";
      if (
        op.name === "proof" &&
        !proofStarted &&
        code === "SELLER_UI_UNAVAILABLE"
      )
        code = "PROOF_BEFORE_SUBMIT";
      if (op.name === "status")
        reply(res, 200, {
          state: STATES[code] || "unavailable",
          checkedAt: new Date().toISOString(),
        });
      else reply(res, 503, { code });
    } finally {
      clearTimeout(deadline);
      if (page && !retain) await page.close().catch(() => {});
      busy = false;
    }
  });
  server.requestTimeout = 300000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.maxConnections = 8;
  return server;
}

async function main() {
  const { chromium } = require("playwright");
  const profile = process.env.G2G_BROWSER_PROFILE;
  const socket = process.env.G2G_BROWSER_SOCKET || DEFAULT_SOCKET;
  const sellerId = process.env.G2G_BROWSER_SELLER_ID;
  if (
    !profile?.startsWith("/") ||
    !/^\d{1,20}$/.test(sellerId || "") ||
    !socket.startsWith("/")
  )
    throw new Error("Missing seller browser configuration");
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    chromiumSandbox: true,
    acceptDownloads: false,
    viewport: null,
    locale: "en-US",
    executablePath: process.env.G2G_BROWSER_EXECUTABLE || undefined,
    args: ["--no-first-run", "--start-maximized"],
  });
  const ownerPage = context.pages()[0] || (await context.newPage());
  await ownerPage
    .goto(SELLER_ORDERS, { waitUntil: "domcontentloaded", timeout: 25000 })
    .catch(() => {});
  const server = createWorker(context, sellerId, {
    journalDir: require("node:path").join(
      require("node:path").dirname(profile),
      "fulfillment-journal",
    ),
  });
  // This process is the only socket owner under the service manager.
  const prior = await fs.lstat(socket).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (prior) {
    if (!prior.isSocket()) throw new Error("Unexpected socket path");
    await fs.unlink(socket);
  }
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(socket, resolve),
  );
  await fs.chmod(socket, 0o660);
  async function stop() {
    server.close();
    await context.close().catch(() => {});
    process.exit(0);
  }
  context.on("close", () => {
    server.close();
    process.exit(0);
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
if (require.main === module)
  main().catch(() => {
    console.error("Seller browser startup failed");
    process.exit(1);
  });
module.exports = { createWorker, operation };
