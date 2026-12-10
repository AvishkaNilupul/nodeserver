"use strict";

const http = require("node:http");
const fs = require("node:fs");
const {
  MAX_PROOF,
  MAX_JOB,
  JOB_ERRORS,
  proofMetadata,
} = require("./g2gBrowserJobWire");
const SOCKET = "/run/g2g-seller-browser/worker.sock";
const QUEUES = new Set([
  "all",
  "verifying_payment",
  "preparing",
  "delivering",
  "completed",
  "cancelled",
  "issues",
  "to_pay",
]);
const CODES = new Set([
  ...JOB_ERRORS,
  "SIGN_IN_REQUIRED",
  "VERIFICATION_REQUIRED",
  "SELLER_UI_UNAVAILABLE",
  "UNVERIFIED_SELLER",
  "OFFER_UPDATE_UNCONFIRMED",
  "OFFER_UPDATE_UNAVAILABLE",
  "CHAT_LINK_UNAVAILABLE",
  "CHAT_RECIPIENT_UNVERIFIED",
  "WRONG_SELLER",
  "WORKER_BUSY",
  "WORKER_OFFLINE",
  "INVALID_QUEUE",
  "INVALID_ORDER",
]);
const ITEM_ID = /^[0-9]{10,16}[A-Z0-9]{2,16}-[1-9][0-9]{0,5}$/i;
function error(code) {
  return Object.assign(new Error(code), { code });
}
function buildClient(socketPath = SOCKET) {
  function read(path, method = "GET", sellerId, upload) {
    if (sellerId !== undefined && !/^\d{1,20}$/.test(sellerId))
      return Promise.reject(error("WRONG_SELLER"));
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path,
          method,
          agent: false,
          headers: {
            ...(sellerId ? { "X-G2G-Seller-ID": sellerId } : {}),
            ...upload?.headers,
          },
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on("data", (chunk) => {
            total += chunk.length;
            if (total > 256 * 1024) req.destroy(error("SELLER_UI_UNAVAILABLE"));
            else chunks.push(chunk);
          });
          res.on("error", () => reject(error("SELLER_UI_UNAVAILABLE")));
          res.on("end", () => {
            let body;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              return reject(error("SELLER_UI_UNAVAILABLE"));
            }
            if (
              res.statusCode !== 200 ||
              !body ||
              typeof body !== "object" ||
              Array.isArray(body)
            )
              return reject(
                error(
                  CODES.has(body?.code) ? body.code : "SELLER_UI_UNAVAILABLE",
                ),
              );
            resolve(body);
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(error("SELLER_UI_UNAVAILABLE")),
        path.startsWith("/jobs/proof/")
          ? 315000
          : path.startsWith("/jobs/")
            ? 195000
            : 95000,
      );
      req.on("close", () => clearTimeout(timer));
      if (upload?.stream) {
        upload.stream.once("error", () =>
          req.destroy(error("INVALID_EVIDENCE")),
        );
        req.once("close", () => upload.stream.destroy());
        upload.stream.pipe(req);
      } else req.end(upload?.buffer);
      req.on("error", (err) =>
        reject(error(CODES.has(err.code) ? err.code : "WORKER_OFFLINE")),
      );
    });
  }
  function job(name, item, input, sellerId) {
    if (!/^\d{1,20}$/.test(sellerId || "") || (item && !ITEM_ID.test(item)))
      return Promise.reject(error("INVALID_REQUEST"));
    const buffer = Buffer.from(JSON.stringify(input));
    if (buffer.length > MAX_JOB)
      return Promise.reject(error("INVALID_REQUEST"));
    return read("/jobs/" + name + (item ? "/" + item : ""), "POST", sellerId, {
      buffer,
      headers: {
        "content-type": "application/json",
        "content-length": buffer.length,
      },
    });
  }
  async function uploadEvidence(id, input) {
    if (!ITEM_ID.test(id) || !/^\d{1,20}$/.test(input?.sellerId || ""))
      throw error("INVALID_EVIDENCE");
    const meta = proofMetadata(input);
    const file = await fs.promises.open(
      input.path,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_PROOF)
        throw error("INVALID_EVIDENCE");
      return await read("/jobs/proof/" + id, "POST", input.sellerId, {
        stream: file.createReadStream(),
        headers: {
          "content-type": "application/octet-stream",
          "content-length": stat.size,
          "x-g2g-evidence": Buffer.from(JSON.stringify(meta)).toString(
            "base64url",
          ),
        },
      });
    } finally {
      await file.close();
    }
  }
  return {
    fulfillmentPage: (input, sellerId) => job("queue", null, input, sellerId),
    fulfillmentOrder: (id, sellerId) => job("item", id, {}, sellerId),
    advanceDelivery: (id, input, sellerId) =>
      job("advance", id, input, sellerId),
    deliverMessage: (id, input, sellerId) =>
      job("message", id, input, sellerId),
    submitClaimedAccountUnit: (id, input, sellerId) =>
      job("account-unit", id, input, sellerId),
    uploadEvidence,
    status: () => read("/status"),
    counts: (sellerId) => read("/counts", "GET", sellerId),
    orders: (queue) =>
      QUEUES.has(queue)
        ? read("/orders/" + queue)
        : Promise.reject(error("INVALID_QUEUE")),
    openOrder: (item) =>
      typeof item === "string" && ITEM_ID.test(item)
        ? read("/console/order/" + item, "POST")
        : Promise.reject(error("INVALID_ORDER")),
    openChat: (item) =>
      typeof item === "string" && ITEM_ID.test(item)
        ? read("/console/chat/" + item, "POST")
        : Promise.reject(error("INVALID_ORDER")),
    offer: (id) =>
      /^G[A-Za-z0-9]{2,64}$/.test(id)
        ? read("/offer/" + id)
        : Promise.reject(error("OFFER_UPDATE_UNAVAILABLE")),
    updateOffer: (id, field, value, sellerId) => {
      if (
        !/^G[A-Za-z0-9]{2,64}$/.test(id) ||
        !["stock", "unitPrice"].includes(field) ||
        typeof value !== "number" ||
        !/^\d{1,9}(?:\.\d{1,6})?$/.test(String(value)) ||
        value < 1 ||
        (field === "stock" && !Number.isSafeInteger(value))
      )
        return Promise.reject(error("OFFER_UPDATE_UNAVAILABLE"));
      return read("/offer/" + id + "/" + field + "/" + value, "PUT", sellerId);
    },
    detail: (item) =>
      typeof item === "string" && ITEM_ID.test(item)
        ? read("/order/" + item)
        : Promise.reject(error("INVALID_ORDER")),
  };
}
module.exports = {
  ...buildClient(),
  buildClient,
  QUEUES,
  ITEM_ID,
  installed: () => require("node:fs").existsSync(SOCKET),
};
