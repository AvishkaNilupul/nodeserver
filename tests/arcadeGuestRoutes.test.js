const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac, randomBytes, randomInt } = require("node:crypto");
const http = require("node:http");
const express = require("express");
const { createGuestRouter, MOUNT } = require("../routes/arcadeGuestRoutes");
const adminStudio = require("../routes/arcadeStudioRoutes");

const origin = "https://studio.example.test";
const fromStudio = { origin, "sec-fetch-site": "same-origin" };
const settings = { mode: "live", duration: 180, fps: 30, volume: 70 };

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

async function fixture(t, options = {}) {
  const password = "0" + randomInt(10, 50);
  const confirmationCode = "0" + randomInt(50, 90);
  const key = randomBytes(32);
  const privateConfig = {
    signingKey: key.toString("base64url"),
    passwordVerifier: createHmac("sha256", key).update("wiznims-guest:password\0").update(password).digest("base64url"),
  };
  const workerToken = randomBytes(32).toString("base64url");
  const changes = [];
  let live = false;
  let workerAvailable = true;
  const port = await listen(t, async (req, res) => {
    if (!workerAvailable) return res.writeHead(503).end();
    if (req.url === "/api/frame") return res.writeHead(200, { "Content-Type": "image/jpeg" }).end("fixture frame");
    if (req.url === "/images/word.webp") return res.writeHead(200, { "Content-Type": "image/webp" }).end("fixture artwork");
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      changes.push({ path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) });
      if (req.url === "/api/start") live = true;
      else if (req.url === "/api/stop") live = false;
      else return res.writeHead(404).end();
    } else if (req.url !== "/api/status") return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      channel: "wiznims", csrf: workerToken, key_ready: true, state: live ? "live" : "idle",
      mode: live ? "live" : null, can_stop: live, unexpectedBackendField: "private fixture value",
      accounts: { internal: true }, events: [{ diagnostic: true }],
      twitch: { is_live: false, checked_at: 1700000000, privateField: "private fixture value" },
      telemetry: { round: 4, game: "Marble Circuit", internal: true },
    }));
  });
  const app = express();
  app.use(MOUNT, adminStudio.bodyParser);
  app.use(MOUNT, createGuestRouter({ port, origin, privateAccess: () => privateConfig,
    confirmations: () => ({ wiznims: confirmationCode }), ...options }));
  app.use(adminStudio.MOUNT, adminStudio.createRouter({ ports: { aviskarex: port, wiznims: port }, origin }));
  const base = "http://127.0.0.1:" + await listen(t, app);
  function get(path, cookie) {
    return fetch(base + MOUNT + path, { headers: { accept: "application/json", ...(cookie && { cookie }) }, redirect: "manual" });
  }
  function post(path, body, { cookie, csrf, headers = {} } = {}) {
    return fetch(base + MOUNT + path, { method: "POST", redirect: "manual",
      headers: { ...fromStudio, "content-type": "application/json", ...(cookie && { cookie }),
        ...(csrf && { "x-studio-token": csrf }), ...headers }, body: JSON.stringify(body) });
  }
  async function login() {
    const result = await post("/api/login", { password });
    assert.equal(result.status, 200);
    const setCookie = result.headers.get("set-cookie");
    assert.match(setCookie, /;\s*secure(?:;|$)/i);
    assert.match(setCookie, /;\s*httponly(?:;|$)/i);
    assert.match(setCookie, /;\s*samesite=strict(?:;|$)/i);
    const cookiePath = setCookie.match(/;\s*path=([^;]+)/i)?.[1];
    assert.ok(cookiePath === MOUNT || cookiePath === MOUNT + "/");
    return setCookie.split(";")[0];
  }
  return { base, password, confirmationCode, workerToken, get, post, login, changes,
    offline() { workerAvailable = false; } };
}

test("the WizNims link asks for its own password and issues a scoped guest cookie", async t => {
  const f = await fixture(t);
  const page = await f.get("/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /password/i);
  assert.match(page.headers.get("cache-control"), /no-store/);
  assert.equal((await f.get("/api/status")).status, 401);
  assert.equal((await f.get("/api/frame")).status, 401);
  assert.equal((await f.post("/api/login", { password: f.password }, { headers: { origin: "https://elsewhere.example.test" } })).status, 403);
  assert.equal((await f.post("/api/login", { password: String(800 + randomInt(100)) })).status, 401);
  const cookie = await f.login();
  const studioPage = await (await f.get("/", cookie)).text();
  assert.match(studioPage, /WizNims/);
  assert.match(studioPage, /Stream controls/i);
  assert.doesNotMatch(studioPage, /aviskarex|Admin console/i);
  assert.ok(!studioPage.includes("/admin/") && !studioPage.includes("api/provision"));
  const state = await (await f.get("/api/status", cookie)).json();
  assert.equal(state.channel, "wiznims");
  assert.equal(state.state, "idle");
  assert.equal(typeof state.csrf, "string");
  assert.notEqual(state.csrf, f.workerToken);
  assert.equal(state.unexpectedBackendField, undefined);
  assert.equal(state.accounts, undefined);
  assert.equal(state.events, undefined);
  assert.deepEqual(state.twitch, { is_live: false, checked_at: 1700000000 });
  assert.equal(state.telemetry.round, 4);
  assert.equal(state.telemetry.internal, undefined);
  assert.equal((await f.get("/api/frame?t=123", cookie)).headers.get("content-type"), "image/jpeg");
  assert.equal((await f.get("/images/word.webp", cookie)).headers.get("content-type"), "image/webp");
  for (const route of ["/api/channels", "/aviskarex/api/status"]) assert.equal((await f.get(route, cookie)).status, 404);
  assert.equal((await f.post("/api/provision", {}, { cookie, csrf: state.csrf })).status, 404);
  assert.equal((await f.post("/api/start-selected", {}, { cookie, csrf: state.csrf })).status, 404);
  for (const path of ["/api/channels", "/aviskarex/api/status", "/wiznims/api/status"]) {
    const admin = await fetch(f.base + adminStudio.MOUNT + path, { headers: { accept: "application/json", cookie } });
    assert.equal(admin.status, 401);
  }
  assert.deepEqual(f.changes, []);
});

test("the password and go-live code have independent scopes, and logout revokes the session", async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const second = await f.login();
  const { csrf } = await (await f.get("/api/status", cookie)).json();
  const other = await (await f.get("/api/status", second)).json();
  assert.notEqual(csrf, other.csrf);
  const valid = { ...settings, confirmationCode: f.confirmationCode };
  for (const mode of ["test", "live"]) {
    assert.equal((await f.post("/api/start", { ...settings, mode }, { cookie, csrf })).status, 403);
    assert.equal((await f.post("/api/start", { ...settings, mode, confirmationCode: f.password }, { cookie, csrf })).status, 403);
  }
  assert.equal((await f.post("/api/start", valid, { cookie, csrf: other.csrf })).status, 403);
  assert.equal((await f.post("/api/start", valid, { cookie, csrf, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.deepEqual(f.changes, []);
  assert.equal((await f.post("/api/start", valid, { cookie, csrf })).status, 200);
  assert.equal((await (await f.get("/api/status", cookie)).json()).state, "live");
  assert.equal((await f.post("/api/stop", {}, { cookie })).status, 403);
  assert.equal((await f.post("/api/stop", {}, { cookie, csrf })).status, 200);
  assert.deepEqual(f.changes.map(({ path, body }) => [path, body]), [["/api/start", settings], ["/api/stop", {}]]);
  for (const { headers } of f.changes) {
    assert.equal(headers.cookie, undefined);
    assert.equal(headers["x-studio-token"], f.workerToken);
  }
  assert.equal((await f.post("/api/logout", {}, { cookie })).status, 403);
  assert.ok((await f.post("/api/logout", {}, { cookie, csrf })).ok);
  assert.equal((await f.get("/api/status", cookie)).status, 401);
  assert.equal((await f.get("/api/status", second)).status, 200);
});

test("failed guest logins cool down, then a valid session expires at its deadline", async t => {
  let now = Date.now();
  const ttlMs = 60_000;
  const f = await fixture(t, { now: () => now, ttlMs });
  const wrongPassword = String(800 + randomInt(100));
  for (let n = 0; n < 5; n++) {
    const denied = await f.post("/api/login", { password: wrongPassword });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get("set-cookie"), null);
  }
  const limited = await f.post("/api/login", { password: f.password });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  now += 15 * 60_000 + 1;
  const cookie = await f.login();
  assert.equal((await f.get("/api/status", cookie)).status, 200);
  now += ttlMs + 1;
  assert.equal((await f.get("/api/status", cookie)).status, 401);
  assert.deepEqual(f.changes, []);
});

test("a guest can sign out during an encoder outage", async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  f.offline();
  const response = await f.get("/api/status", cookie);
  assert.equal(response.status, 200);
  const { state, csrf } = await response.json();
  assert.equal(state, "unavailable");
  assert.equal(typeof csrf, "string");
  assert.ok((await f.post("/api/logout", {}, { cookie, csrf })).ok);
  assert.equal((await f.get("/api/status", cookie)).status, 401);
  assert.deepEqual(f.changes, []);
});
