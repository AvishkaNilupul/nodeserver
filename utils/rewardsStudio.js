"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_DIR = process.env.REWARDS_STUDIO_REPORT_DIR || path.join(os.homedir(), ".local/share/redeemer/rewards-studio");
const STREAKS = ["Bing Search Streak", "Daily Set Streak", "Bing App Streak"];
const STATUSES = new Set(["waiting_for_session", "idle", "checking", "checked", "running", "completed", "needs_attention"]);
function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
function object(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) fail("Unexpected report fields");
  return value;
}
function amount(value, max = 1e9) {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 0 || value > max) fail("Invalid progress amount");
  return value;
}
function flag(value) { if (typeof value !== "boolean") fail("Invalid status flag"); return value; }
function date(value, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== "string" || value.length > 40 || !Number.isFinite(Date.parse(value))) fail("Invalid report date");
  return new Date(value).toISOString();
}
function choice(value, allowed, nullable = true) {
  if (value == null && nullable) return null;
  if (!allowed.includes(value)) fail("Invalid progress state");
  return value;
}
function progress(value) {
  object(value, ["level", "availablePoints", "qualifyingPoints", "levelUpCompleted", "streaks", "nitro"]);
  object(value.streaks, STREAKS);
  const streaks = {};
  for (const name of STREAKS) {
    const item = value.streaks[name];
    if (item == null) { streaks[name] = null; continue; }
    object(item, ["days", "target", "todayDone", "todayTarget"]);
    streaks[name] = { days: amount(item.days, 366), target: amount(item.target, 366), todayDone: amount(item.todayDone, 10000), todayTarget: amount(item.todayTarget, 10000) };
  }
  object(value.nitro, ["months", "searchDays", "completedTasks", "taskCount"]);
  return { level: choice(value.level, ["Member", "Silver", "Gold"]), availablePoints: amount(value.availablePoints),
    qualifyingPoints: amount(value.qualifyingPoints), levelUpCompleted: amount(value.levelUpCompleted, 6), streaks,
    nitro: { months: choice(value.nitro.months, [1, 3]), searchDays: amount(value.nitro.searchDays, 5), completedTasks: amount(value.nitro.completedTasks, 16), taskCount: amount(value.nitro.taskCount, 16) } };
}
function offers(value) {
  if (value == null) return null;
  object(value, ["status", "checkedAt", "lastSuccessAt", "items"]);
  if (!Array.isArray(value.items) || value.items.length > 12) fail("Invalid offer list");
  const items = value.items.map(item => {
    object(item, ["title", "url", "kind", "claimStatus"]);
    if (typeof item.title !== "string" || !item.title.trim() || item.title.length > 240 || /[\r\n@]|https?:\/\/|[A-Za-z0-9_-]{48,}|(?:token|password|cookie|secret)\s*[:=]/i.test(item.title)) fail("Invalid offer title");
    if (typeof item.url !== "string" || !/^https:\/\/rewards\.bing\.com\/(?:earn\/quest|redeem\/sku)\/[A-Za-z0-9_-]{1,150}$/.test(item.url)) fail("Invalid offer URL");
    const result = { title: item.title, url: item.url, kind: choice(item.kind, ["trial", "quest", "free_offer"], false) };
    if (item.claimStatus != null) result.claimStatus = choice(item.claimStatus, ["awaiting_tasks", "needs_app", "requires_mobile", "requires_activation", "held_for_gold", "needs_review", "claim_unverified", "claimed", "stored", "ready"], false);
    return result;
  });
  return { status: choice(value.status, ["checked", "needs_session", "unavailable"], false), checkedAt: date(value.checkedAt), lastSuccessAt: date(value.lastSuccessAt), items };
}
function validateReport(body, config, now = new Date()) {
  object(body, ["version", "account", "reportedAt", "runner", "session", "progress", "history", "device", "offers"]);
  if (body.version !== 1 || body.account !== config.account) fail("Publisher scope mismatch", 403);
  const reportedAt = date(body.reportedAt, true);
  if (Math.abs(+now - Date.parse(reportedAt)) > 10 * 60000) fail("Reporter clock is stale");
  const r = object(body.runner, ["enabled", "hour", "timezone", "status", "lastStartedAt", "lastCheckedAt", "lastAttemptAt", "lastSearchAt", "nextRunAfter", "needsSession", "needsBingSession"]);
  if (!STATUSES.has(r.status) || r.timezone !== "Asia/Tokyo") fail("Invalid runner state");
  const hour = amount(r.hour, 23); if (hour == null) fail("Missing daily time");
  const runner = { enabled: flag(r.enabled), hour, timezone: r.timezone, status: r.status, needsSession: flag(r.needsSession), needsBingSession: flag(r.needsBingSession) };
  for (const name of ["lastStartedAt", "lastCheckedAt", "lastAttemptAt", "lastSearchAt", "nextRunAfter"]) runner[name] = date(r[name]);
  const s = object(body.session, ["saved", "cookieCount", "restoreVerified", "refreshedAt"]);
  const session = { saved: flag(s.saved), cookieCount: amount(s.cookieCount, 250), restoreVerified: flag(s.restoreVerified), refreshedAt: date(s.refreshedAt) };
  const d = object(body.device, ["name", "powerSource", "batteryPercent"]);
  if (d.name !== "MacBook Air 1") fail("Unexpected device");
  const device = { name: d.name, powerSource: choice(d.powerSource, ["battery", "ac", "unknown"], false), batteryPercent: amount(d.batteryPercent, 100) };
  if (!Array.isArray(body.history) || body.history.length > 14) fail("Invalid run history");
  const history = body.history.map(item => {
    object(item, ["status", "checkedAt", "points", "bingDays", "dailySetDays"]);
    if (!STATUSES.has(item.status)) fail("Invalid historical status");
    return { status: item.status, checkedAt: date(item.checkedAt), points: amount(item.points), bingDays: amount(item.bingDays, 366), dailySetDays: amount(item.dailySetDays, 366) };
  });
  return { version: 1, account: config.account, reportedAt, runner, session, device, progress: progress(body.progress), history, offers: offers(body.offers) };
}
function matchesSecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || expected.length < 40) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function readConfig(dir = DEFAULT_DIR) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dir, "publisher.json"), "utf8"));
    if (!/^[a-z0-9-]{1,60}$/.test(config.account) || typeof config.secret !== "string" || config.secret.length < 40) return null;
    return config;
  } catch { return null; }
}
function createStore(dir = DEFAULT_DIR) {
  const file = path.join(dir, "latest.json");
  return {
    read() { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { if (error.code === "ENOENT") return null; throw error; } },
    save(report, now = new Date()) {
      const current = this.read();
      if (current && Date.parse(current.reportedAt) >= Date.parse(report.reportedAt)) fail("Newer report already stored", 409);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
      const temp = file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
      try {
        fs.writeFileSync(temp, JSON.stringify({ ...report, receivedAt: now.toISOString() }), { mode: 0o600, flag: "wx" });
        fs.renameSync(temp, file);
      } finally { fs.rmSync(temp, { force: true }); }
    },
  };
}
function dashboard(row, now = new Date()) {
  if (!row) return { connected: false, stale: true, snapshot: null, serverTime: now.toISOString() };
  return { connected: true, stale: +now - Date.parse(row.receivedAt) > 15 * 60000, snapshot: row, serverTime: now.toISOString() };
}
module.exports = { DEFAULT_DIR, STREAKS, validateReport, matchesSecret, readConfig, createStore, dashboard };
