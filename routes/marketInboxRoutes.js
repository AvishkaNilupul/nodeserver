const express = require("express");
const path = require("node:path");
const { requireSuperadmin, enforce2fa } = require("../middleware/auth");
const { createInbox, InboxError } = require("../utils/marketInbox");

function createRouter(handle = createInbox()) {
  const router = express.Router();
  const guards = [
    requireSuperadmin,
    enforce2fa,
    (_req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      next();
    },
  ];
  router.get("/market-inbox.html", ...guards, (_req, res) => {
    res.sendFile("market-inbox.html", { root: path.resolve(__dirname, "../admin-pages") });
  });
  // All requests use same-origin JSON + a custom header. The app audit middleware
  // stores scalar fields, so the browser nests private input in a single object.
  router.post("/market-inbox/:market/:action", ...guards, async (req, res) => {
    if (
      !req.is("application/json") ||
      req.get("X-Market-Inbox") !== "1" ||
      (req.get("Sec-Fetch-Site") && req.get("Sec-Fetch-Site") !== "same-origin") ||
      (req.get("Origin") && req.get("Origin") !== req.protocol + "://" + req.get("host"))
    ) {
      return res.status(403).json({ code: "origin", message: "Reload the inbox from this site." });
    }
    try {
      const { market, action } = req.params;
      if (!req.sessionID || !req.body?.input) throw new InboxError("invalid");
      res.json(await handle(market, action, req.body.input, req.sessionID));
    } catch (e) {
      const err =
        e instanceof InboxError
          ? e
          : new InboxError(req.params.action === "send" ? "unconfirmed" : "unavailable");
      const status =
        { invalid: 400, changed: 409, duplicate: 409, not_found: 404, rate_limited: 429, busy: 429 }[
          err.code
        ] || 502;
      res.status(status).json({ code: err.code, message: err.message });
    }
  });
  return router;
}
module.exports = { createRouter };
