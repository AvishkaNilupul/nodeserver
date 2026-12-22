const express = require("express");
const path = require("path");
const rateLimit = require("express-rate-limit");
const { requireSuperadmin, enforce2fa } = require("../middleware/auth");
const Account = require("../models/AlienwareAccount");
const box = require("../utils/secretBox");
const dashboard = require("../utils/alienwareDashboard");

function createRouter(options = {}) {
  const router = express.Router();
  const Model = options.Model || Account;
  const getConfig = options.getConfig || dashboard.readSyncConfig;
  const guards = options.guards || [requireSuperadmin, enforce2fa];
  const limiter = options.limiter || rateLimit({ windowMs: 60000, max: 12, standardHeaders: true, legacyHeaders: false });
  const noCache = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  const handle = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (error) { res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Alienware data could not be processed" }); }
  };
  const phone = (req, res, next) => {
    const config = getConfig();
    const supplied = String(req.get("authorization") || "").replace(/^Bearer /, "");
    if (!config || !dashboard.matchesSecret(supplied, config.secret)) return res.status(401).json({ success: false, message: "Unauthorized" });
    req.alienwareScope = config.accounts;
    next();
  };

  // Intentionally self-authenticated, before the site's admin/2FA cascade.
  router.post("/api/alienware/phone-sync", noCache, limiter, phone, handle(async (req, res) => {
    const input = dashboard.validatePayload(req.body, req.alienwareScope);
    if (input.heartbeatOnly) {
      const updated = await Model.updateOne({ account: input.account }, { $set: { lastHeartbeatAt: new Date() } });
      if (!updated.matchedCount) return res.status(409).json({ success: false, code: "full_sync_required" });
      return res.json({ success: true, account: input.account, heartbeat: true });
    }
    const current = await Model.findOne({ account: input.account }).select("+keys.codeEncrypted +keys.codeHash +emailEncrypted").lean();
    const value = dashboard.mergeAccount(current, input);
    const filter = { account: input.account };
    if (current) filter.phoneReportedAt = current.phoneReportedAt;
    try {
      const saved = await Model.findOneAndUpdate(filter, { $set: value }, { upsert: !current, returnDocument: "after" }).lean();
      if (!saved) return res.status(409).json({ success: false, code: "newer_sync_exists" });
      res.json({ success: true, account: input.account, storedKeys: saved.keys.length });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ success: false, code: "newer_sync_exists" });
      throw error;
    }
  }));

  router.get("/alienware-accounts", noCache, ...guards, (_req, res) => {
    res.sendFile(path.join(__dirname, "../admin-pages/alienware-accounts.html"));
  });
  router.get("/api/alienware/accounts", noCache, ...guards, handle(async (_req, res) => {
    const rows = await Model.find({}).select("+emailEncrypted -keys.codeEncrypted -keys.codeHash").lean();
    res.json({ success: true, accounts: rows.map(dashboard.publicAccount), serverTime: new Date().toISOString() });
  }));
  router.post("/api/alienware/accounts/:account/keys/:giveawayId/reveal", noCache, ...guards, handle(async (req, res) => {
    if (!dashboard.sameOrigin(req)) return res.status(403).json({ success: false, message: "Same-origin request required" });
    if (!/^[1-9]\d{0,19}$/.test(req.params.giveawayId)) return res.status(400).json({ success: false, message: "Invalid giveaway ID" });
    const row = await Model.findOne({ account: req.params.account }).select("+keys.codeEncrypted").lean();
    const key = row?.keys.find(k => k.giveawayId === req.params.giveawayId);
    const code = key && box.decrypt(key.codeEncrypted);
    if (!code) return res.status(404).json({ success: false, message: "Saved code is unavailable" });
    res.json({ success: true, code });
  }));
  return router;
}
module.exports = createRouter();
module.exports.createRouter = createRouter;
