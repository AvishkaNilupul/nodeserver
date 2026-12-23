const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { controls } = require("./arcadeStudioRoutes");

const CHANNEL = "wiznims";
const MOUNT = "/arcade-studio/wiznims";
const COOKIE = "__Secure-wiznims-studio";
const ROOT = path.join(__dirname, "../admin-pages/arcade-studio-guest");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const STATIC = new Map([["/guest.css", "guest.css"], ["/guest.js", "guest.js"]]);
const READ = new Set(["/", "/api/status", ...STATIC.keys(), ...controls.MEDIA.keys()]);
const WRITE = new Set(["/api/login", "/api/logout", "/api/start", "/api/stop"]);
const TTL = 8 * 60 * 60 * 1000;
const WINDOW = 15 * 60 * 1000;
const COOKIE_OPTIONS = { secure: true, httpOnly: true, sameSite: "strict", path: MOUNT };

function privateAccess() {
  try { return JSON.parse(fs.readFileSync("/etc/twitch-arcade/wiznims-guest.json", "utf8")); }
  catch { return null; }
}

function digest(key, purpose, value) {
  return createHmac("sha256", Buffer.from(key, "base64url")).update("wiznims-guest:" + purpose + "\0")
    .update(value).digest("base64url");
}
function equalToken(left, right) {
  return typeof left === "string" && TOKEN.test(left) && typeof right === "string" && TOKEN.test(right) &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right));
}
function credential(config) {
  if (!config || !TOKEN.test(config.signingKey || "")) return null;
  const verifier = config.passwordVerifier || (typeof config.password === "string" && /^\d{3}$/.test(config.password) &&
    digest(config.signingKey, "password", config.password));
  return TOKEN.test(verifier || "") ? { key: config.signingKey, verifier } : null;
}
function cookieValue(header) {
  const parts = (header || "").split(";").map(v => v.trim()).filter(v => v.startsWith(COOKIE + "="));
  if (parts.length !== 1) return null;
  const value = parts[0].slice(COOKIE.length + 1);
  return TOKEN.test(value) ? value : null;
}

function select(obj, keys) {
  const result = {};
  for (const key of keys) {
    const value = obj?.[key];
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) result[key] = value;
    else if (typeof value === "string") result[key] = value.slice(0, 240);
  }
  return result;
}
function guestState(raw, csrf) {
  const state = select(raw, ["channel", "state", "mode", "message", "started_at", "duration", "fps", "volume", "can_stop", "key_ready"]);
  state.csrf = csrf;
  state.twitch = { is_live: typeof raw.twitch?.is_live === "boolean" ? raw.twitch.is_live : null,
    checked_at: Number.isFinite(raw.twitch?.checked_at) ? raw.twitch.checked_at : null };
  state.telemetry = raw.telemetry ? select(raw.telemetry, ["game", "phase", "chat", "next_game", "updated_at", "started_at", "duration",
    "round", "entries", "total_entries", "commands", "players", "elapsed", "frame_interval", "fps", "volume", "mode"]) : null;
  state.leaderboard = Array.isArray(raw.leaderboard) ? raw.leaderboard.slice(0, 10).map(row => select(row, ["name", "points"])) : [];
  return state;
}

function createGuestRouter({ origin, port = 8820, privateAccess: readAccess = privateAccess,
  confirmations = controls.privateConfirmations, now = Date.now, ttlMs = TTL } = {}) {
  const sessions = new Map();
  let failures = { until: 0, total: 0, perIp: new Map() };
  const router = express.Router({ strict: true, caseSensitive: true });
  const request = (route, body, token) => controls.studioRequest(port, route, body, token);
  const status = async () => controls.readState(await request("/api/status"), CHANNEL);
  router.use(async (req, res) => {
    res.set({ "Cache-Control": "private, no-store", "Content-Security-Policy": controls.CSP, "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
    const error = (code, message) => res.status(code).json({ error: message });
    if (req.originalUrl === MOUNT && req.method === "GET") return res.redirect(302, MOUNT + "/");
    if (!req.originalUrl.startsWith(MOUNT + "/")) return error(404, "Studio route not found.");
    const suffix = req.originalUrl.slice(MOUNT.length);
    const route = /^\/api\/frame\?t=\d{1,16}$/.test(suffix) ? "/api/frame" : suffix;
    const mutation = WRITE.has(route);
    if (!mutation && !READ.has(route)) return error(404, "Studio route not found.");
    const method = mutation ? "POST" : "GET";
    if (req.method !== method) return res.set("Allow", method).status(405).json({ error: "Unsupported Studio method." });
    const site = req.get("Sec-Fetch-Site"), incoming = req.get("Origin");
    if (mutation && (!origin || incoming !== origin || site !== "same-origin")) return error(403, "Use the WizNims Studio page.");
    if (!mutation && ((incoming && incoming !== origin) || (route !== "/" && site && site !== "same-origin"))) return error(403, "Open the WizNims Studio page.");
    if (STATIC.has(route)) return res.sendFile(path.join(ROOT, STATIC.get(route)), { cacheControl: false, lastModified: false });
    if (mutation && !req.is("application/json")) return error(415, "Use a JSON request.");

    let config;
    try { config = credential(readAccess()); } catch { /* fail closed */ }
    if (!config) return error(503, "Channel access is temporarily unavailable.");
    const clock = now();
    for (const [id, expiry] of sessions) if (expiry <= clock) sessions.delete(id);
    const sessionKey = value => digest(config.key, "session", config.verifier + value);
    const cookie = cookieValue(req.get("Cookie"));
    const id = cookie && sessionKey(cookie);
    const active = id && sessions.has(id);
    if (route === "/") return res.sendFile(path.join(ROOT, active ? "index.html" : "login.html"), { cacheControl: false, lastModified: false });
    if (route === "/api/login") {
      if (failures.until <= clock) failures = { until: clock + WINDOW, total: 0, perIp: new Map() };
      const ip = req.ip || req.socket.remoteAddress;
      const count = failures.perIp.get(ip) || 0;
      if (count >= 5 || failures.total >= 20) {
        res.set("Retry-After", String(Math.max(1, Math.ceil((failures.until - clock) / 1000))));
        return error(429, "Too many attempts. Try again later.");
      }
      const pass = req.body?.password;
      if (!controls.onlyKeys(req.body, ["password"]) || typeof pass !== "string" || !/^\d{3}$/.test(pass) ||
          !equalToken(digest(config.key, "password", pass), config.verifier)) {
        failures.total++;
        failures.perIp.set(ip, count + 1);
        return error(401, "Incorrect channel password.");
      }
      if (active) sessions.delete(id);
      if (sessions.size >= 256) return error(503, "Try signing in again later.");
      const value = randomBytes(32).toString("base64url");
      sessions.set(sessionKey(value), clock + ttlMs);
      res.cookie(COOKIE, value, { ...COOKIE_OPTIONS, maxAge: ttlMs });
      return res.json({ ok: true });
    }
    if (!active) return error(401, "Sign in to WizNims Studio.");
    const csrf = digest(config.key, "csrf", id);
    if (mutation && !equalToken(req.get("X-Studio-Token"), csrf)) return error(403, "Refresh Studio to renew its control token.");
    if (route === "/api/logout") {
      if (!controls.onlyKeys(req.body, [])) return error(400, "Invalid logout request.");
      sessions.delete(id);
      res.clearCookie(COOKIE, COOKIE_OPTIONS);
      return res.json({ ok: true });
    }
    let issued = false;
    try {
      if (route === "/api/status") {
        try { return res.json(guestState(await status(), csrf)); }
        catch { return res.json(guestState({ channel: CHANNEL, state: "unavailable", message: "WizNims Studio is unavailable.",
          mode: null, key_ready: false, can_stop: false }, csrf)); }
      }
      if (controls.MEDIA.has(route)) {
        const result = await request(route);
        if (result.status !== 200 || result.type !== controls.MEDIA.get(route)) throw controls.allowedStatusError(result, "Studio media is unavailable.");
        return res.type(result.type).send(result.body);
      }
      let body = req.body;
      if (route === "/api/start") {
        if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "Choose valid stream settings.");
        const { confirmationCode, ...settings } = body;
        if (!controls.validSettings(settings)) return error(400, "Choose valid stream settings.");
        const state = await status();
        if (controls.alreadyRunningOrConfirm(CHANNEL, state, settings, confirmationCode, confirmations())) return res.json(guestState(state, csrf));
        issued = true;
        const result = await request(route, settings, state.csrf);
        if (result.status !== 200) throw controls.allowedStatusError(result, "Could not confirm the start.");
        return res.json(guestState(controls.readState(result, CHANNEL), csrf));
      }
      if (!controls.onlyKeys(body, [])) return error(400, "Invalid stop request.");
      const state = await status();
      issued = true;
      const result = await request("/api/stop", {}, state.csrf);
      if (result.status !== 200) throw controls.allowedStatusError(result, "Could not confirm the stop.");
      return res.json(guestState(controls.readState(result, CHANNEL), csrf));
    } catch (issue) {
      return error(issue.status || 503, issue.status ? issue.message : issued ? "Refresh the Studio to confirm the action." : "Studio is temporarily unavailable.");
    }
  });
  return router;
}

module.exports = createGuestRouter({ origin: process.env.TWITCH_CONTROLLER_PUBLIC_ORIGIN });
module.exports.MOUNT = MOUNT;
module.exports.createGuestRouter = createGuestRouter;
