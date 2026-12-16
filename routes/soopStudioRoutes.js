"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const express = require("express");
const router = express.Router();
let importer;
router.post("/internal/soop-studio/import", async (req, res) => {
  res.set("Cache-Control", "no-store");
  // SSH-side helper only. Forwarded requests (including the public reverse
  // proxy's loopback connection) are rejected regardless of their bearer.
  const ip = req.socket.remoteAddress;
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip) || req.headers["x-forwarded-for"] || req.headers.forwarded || req.headers.origin) return res.status(403).json({ ok: false, reason: "local_only" });
  let key;
  try { key = fs.readFileSync(path.join(__dirname, "../.soop-studio-key"), "utf8").trim(); } catch {}
  const supplied = Buffer.from(String(req.headers.authorization || "").replace(/^Bearer /, ""));
  const expected = Buffer.from(key || "");
  if (expected.length < 32 || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return res.status(401).json({ ok: false, reason: "authentication_failed" });
  try {
    if (!importer) {
      const mongoose = require("mongoose");
      importer = require("../utils/soop/studioImport").createImporter({
        farm: require("../utils/soopFarm"), accounts: require("../models/SoopAccount"), sessions: require("../models/TwitchSession"),
        receipts: mongoose.connection.db.collection("soopstudioimports"), db: mongoose.connection.db,
        custody: require("../utils/twitchReuseCustody").custody, openJar: require("../utils/twitchSessionVault").openJar,
        validateToken: require("../utils/twitchSessionVault").validateToken,
        jar: require("../utils/soop/twitchJar"), client: require("../utils/soopClient").makeClient,
      });
    }
    return res.json(await importer(req.body));
  } catch (err) {
    const reason = /^[a-z_]{1,80}$/.test(err.message || "") ? err.message : "farm_transfer_failed";
    return res.status(400).json({ ok: false, reason });
  }
});
module.exports = router;
