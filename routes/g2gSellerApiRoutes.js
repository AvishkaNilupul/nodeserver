const express = require("express");
const rateLimit = require("express-rate-limit");
const { requireSuperadmin, enforce2fa } = require("../middleware/auth");
const config = require("../utils/g2gSellerConfig");
const orders = require("../utils/g2gWebhook");

const ADMIN = "/marketplaces/g2g/open-api";
const CALLBACK = "/webhooks/g2g/orders";
const CALLBACK_LIMIT = 64 * 1024;
const signedSeller = Symbol("G2G webhook seller");
// These errors originate in local validation. Never echo upstream HTTP
// response text, driver errors or submitted credential fields.
const setupErrors = new Set([
  "The API key must belong to the G2G seller configured on this server.",
  "Enter the numeric seller ID, API key and its matching secret.",
  "Enter the secret token configured on the G2G webhook.",
  "Configure an HTTPS PUBLIC_BASE_URL first.",
  "Verify the seller API credentials before setting up order events.",
  "Configure the G2G seller API credentials first.",
  "The saved G2G API credentials changed during verification. Test the current key again.",
]);

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function publicStatus(settings) {
  const { userId, keysPresent, keysVerified, webhookUrl, webhookConfigured } = settings.status();
  return { userId, keysPresent, keysVerified, webhookUrl, webhookConfigured };
}

function credentialsPresent(keys) {
  return Boolean(keys.userId && keys.apiKey && keys.apiSecret);
}

function respondToError(res, error) {
  if (error.status === 401 || error.status === 403 ||
      ["40100001", "40300001"].includes(error.upstreamCode)) {
    return fail(res, 502, "G2G rejected the seller API credentials. Check the key, secret and seller ID.");
  }
  if (error.status === 404 && error.upstreamCode === "40400001") {
    return fail(res, 404, "G2G could not find this record for the configured seller.");
  }
  if ([400, 409, 503].includes(error.statusCode) && setupErrors.has(error.message)) {
    return fail(res, error.statusCode, error.message);
  }
  if (error.statusCode === 400 || error.statusCode === 409) {
    return fail(res, error.statusCode, "The supplied settings or order information could not be accepted.");
  }
  if (error.statusCode === 503) return fail(res, 503, "Seller API configuration is unavailable.");
  if (error.statusCode === 502) return fail(res, 502, "G2G returned an unexpected order response.");
  if (error.status) return fail(res, 502, "G2G could not complete the seller API request.");
  return fail(res, 503, "The seller API request could not be completed. Try again later.");
}

function createRouter({ settings = config, orderService = orders } = {}) {
  const router = express.Router();
  router.use(ADMIN, requireSuperadmin, enforce2fa, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get(ADMIN + "/status", (req, res) => {
    res.json({ success: true, data: publicStatus(settings) });
  });

  router.put(ADMIN + "/keys", async (req, res) => {
    const { userId, apiKey, apiSecret } = req.body || {};
    const validSecret = (value) => typeof value === "string" &&
      value.length > 0 && value.length <= 512 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
    if (typeof userId !== "string" || !/^\d{1,32}$/.test(userId) || !validSecret(apiKey) || !validSecret(apiSecret)) {
      return fail(res, 400, "Enter the numeric seller ID, API key and API secret.");
    }
    await settings.saveVerifiedKeys({ userId, apiKey, apiSecret });
    res.json({ success: true, data: publicStatus(settings) });
  });

  router.put(ADMIN + "/webhook", async (req, res) => {
    const { webhookSecret } = req.body || {};
    if (typeof webhookSecret !== "string" || !webhookSecret.trim() || webhookSecret.length > 512) {
      return fail(res, 400, "Enter the G2G webhook secret.");
    }
    await settings.saveWebhookSecret(webhookSecret);
    res.json({ success: true, data: publicStatus(settings) });
  });

  router.post(ADMIN + "/test", async (req, res) => {
    const store = await settings.verifySavedKeys();
    const data = { userId: String(store.user_id), accountStatus: store.account_status, sellerStatus: store.seller_status };
    res.json({ success: true, detail: "Seller API connected", data });
  });

  router.get(ADMIN + "/orders", async (req, res) => {
    const { userId } = settings.getConfig();
    if (!userId) return fail(res, 503, "Configure the G2G seller ID first.");
    const { limit = "25" } = req.query;
    if (typeof limit !== "string" || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100) {
      return fail(res, 400, "Order limit must be between 1 and 100.");
    }
    res.json({ success: true, data: await orderService.recentOrders(userId, Number(limit)) });
  });

  router.post(ADMIN + "/orders/:id/refresh", async (req, res) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(req.params.id)) return fail(res, 400, "Invalid order ID.");
    const keys = settings.getConfig();
    if (!credentialsPresent(keys)) return fail(res, 503, "Configure the G2G seller API credentials first.");
    res.json({ success: true, data: await orderService.refreshOrder(keys, req.params.id) });
  });

  router.use(ADMIN, (error, req, res, next) => respondToError(res, error));

  const senderLimiter = rateLimit({
    windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false,
    handler: (req, res) => fail(res, 429, "Too many webhook requests."),
  });
  let verifyingOrders = 0;
  router.post(CALLBACK, senderLimiter, (req, res, next) => {
    const keys = settings.getConfig();
    if (!keys.webhookUrl || !keys.webhookSecret || !keys.userId) return res.sendStatus(404);
    const verified = orderService.verifyWebhook({
      callbackUrl: keys.webhookUrl, userId: keys.userId, webhookSecret: keys.webhookSecret,
    }, req.headers);
    if (!verified) return fail(res, 401, "Invalid webhook signature.");
    if (!req.is("application/json")) return fail(res, 415, "Expected application/json.");
    if (Number(req.get("content-length")) > CALLBACK_LIMIT ||
        (req.body && Buffer.byteLength(JSON.stringify(req.body)) > CALLBACK_LIMIT)) {
      return fail(res, 413, "Event too large.");
    }
    if (!credentialsPresent(keys)) return fail(res, 503, "Seller API unavailable.");
    req[signedSeller] = keys;
    next();
  }, express.json({ limit: CALLBACK_LIMIT, inflate: false }), async (req, res) => {
    const keys = req[signedSeller];
    const id = orderService.eventOrderId(req.body);
    if (id) {
      if (req.body.payload?.seller_id != null && String(req.body.payload.seller_id) !== String(keys.userId)) {
        return fail(res, 400, "Seller does not match.");
      }
      // The documented signature covers the destination, seller and timestamp.
      // Only the signed upstream order lookup can confirm actual order contents.
      if (verifyingOrders >= 8) {
        res.set("Retry-After", "2");
        return fail(res, 429, "Order verification busy. Retry later.");
      }
      verifyingOrders++;
      try {
        await orderService.refreshOrder(keys, id, req.body.id);
      } finally {
        verifyingOrders--;
      }
    }
    res.status(200).json({ success: true });
  });
  router.use(CALLBACK, (error, req, res, next) => {
    if (error.statusCode === 400 || error.type === "entity.parse.failed") return fail(res, 400, "Invalid event.");
    if (error.type === "entity.too.large") return fail(res, 413, "Event too large.");
    if (error.type === "encoding.unsupported" || error.type === "charset.unsupported") return fail(res, 415, "Unsupported encoding.");
    return fail(res, 503, "Could not verify or store the order. Retry later.");
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
