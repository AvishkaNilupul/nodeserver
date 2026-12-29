"use strict";
const express = require("express");
const rateLimit = require("express-rate-limit");
const path = require("node:path");
const { requireSuperadmin, enforce2fa } = require("../middleware/auth");
const reports = require("../utils/rewardsStudio");

function createRouters(options = {}) {
  const store = options.store || reports.createStore();
  const getConfig = options.getConfig || reports.readConfig;
  const guards = options.guards || [requireSuperadmin, enforce2fa];
  const router = express.Router(), reporter = express.Router();
  const noCache = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  const limiter = options.limiter || rateLimit({ windowMs: 60000, max: 12, standardHeaders: true, legacyHeaders: false });
  // This write-only publisher endpoint is mounted before admin body auditing.
  // It accepts only status counters; it cannot read data or issue worker commands.
  reporter.post("/api/rewards-studio/report", noCache, limiter, (req, res) => {
    const config = getConfig();
    const supplied = String(req.get("authorization") || "").replace(/^Bearer /, "");
    if (!config || !reports.matchesSecret(supplied, config.secret)) return res.status(401).json({ success: false, message: "Unauthorized" });
    try {
      store.save(reports.validateReport(req.body, config));
      res.json({ success: true });
    } catch (error) {
      res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Report could not be stored" });
    }
  });
  const root = path.join(__dirname, "../admin-pages/rewards-studio");
  router.get(["/rewards-studio", "/rewards-studio/"], noCache, ...guards, (_req, res) => res.sendFile(path.join(root, "index.html")));
  for (const [file, type] of [["app.js", "text/javascript"], ["style.css", "text/css"]]) {
    router.get("/rewards-studio/assets/" + file, noCache, ...guards, (_req, res) => res.type(type).sendFile(path.join(root, file)));
  }
  router.get("/api/rewards-studio/status", noCache, ...guards, (_req, res) => {
    try { res.json({ success: true, ...reports.dashboard(store.read()) }); }
    catch { res.status(500).json({ success: false, message: "Rewards status is unavailable" }); }
  });
  return { router, reporter };
}
const routes = createRouters();
module.exports = routes.router;
module.exports.reporter = routes.reporter;
module.exports.createRouters = createRouters;
