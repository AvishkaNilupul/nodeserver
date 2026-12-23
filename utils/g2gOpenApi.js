const { createHmac } = require("node:crypto");
const axios = require("axios");

const ORIGIN = "https://open-api.g2g.com";
const TIMEOUT_MS = 15000;

// https://docs.g2g.com/verifying-signatures-1237154m0
function signedHeaders(keys, path, timestamp = Date.now()) {
  if (!keys || !/^\d+$/.test(keys.userId) ||
      ![keys.apiKey, keys.apiSecret].every(value =>
        typeof value === "string" && value.trim() && !/[\x00-\x1f\x7f]/.test(value))) {
    throw new Error("G2G Open API requires a seller ID, API key and API secret");
  }
  const pathOnly = path.split("?")[0];
  const canonical = pathOnly + keys.apiKey + keys.userId + timestamp;
  return {
    "g2g-api-key": keys.apiKey,
    "g2g-userid": String(keys.userId),
    "g2g-signature": createHmac("sha256", keys.apiSecret).update(canonical).digest("hex"),
    "g2g-timestamp": String(timestamp),
    "Content-Type": "application/json",
  };
}

async function read(keys, path) {
  const headers = signedHeaders(keys, path);
  let response;
  try {
    response = await axios.get(ORIGIN + path, {
      headers,
      timeout: TIMEOUT_MS,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      maxRedirects: 0,
      maxContentLength: 1024 * 1024,
      validateStatus: () => true,
    });
  } catch (error) {
    // Axios includes our signed headers in error.config. Expose only a fresh,
    // credential-free error to callers and their loggers.
    const timedOut = ["ERR_CANCELED", "ECONNABORTED", "ETIMEDOUT"].includes(error.code);
    throw new Error(timedOut ? "G2G Open API timed out" : "G2G Open API request failed");
  }
  const { data, status } = response;
  const code = String(data?.code ?? "");
  if (status !== 200 || code !== "20000001") {
    const upstreamCode = /^\d{8}$/.test(code) ? code : null;
    const detail = upstreamCode ? ` (code ${upstreamCode})` : "";
    const error = new Error(`G2G Open API returned HTTP ${status}${detail}`);
    error.status = status;
    error.upstreamCode = upstreamCode;
    throw error;
  }
  if (!data.payload || typeof data.payload !== "object" || Array.isArray(data.payload)) {
    throw new Error("G2G Open API returned an invalid payload");
  }
  return data.payload;
}

async function getStore(keys) {
  const store = await read(keys, "/v2/store");
  if (String(store.user_id) !== String(keys.userId)) {
    throw new Error("G2G Open API returned an unexpected store identity");
  }
  return store;
}

async function getOrder(keys, orderId) {
  if (typeof orderId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(orderId)) {
    throw new Error("G2G Open API requires a valid order ID");
  }
  const order = await read(keys, "/v2/orders/" + orderId);
  if (order.order_id !== orderId || String(order.seller_id) !== String(keys.userId)) {
    throw new Error("G2G Open API returned an unexpected order or seller identity");
  }
  return order;
}

module.exports = { getStore, getOrder, signedHeaders };
