"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const reports = require("../utils/rewardsStudio");
const { createRouters } = require("../routes/rewardsStudioRoutes");
const SECRET = "synthetic-publisher-secret-for-tests-01234567890123456789";
const config = { secret: SECRET, account: "fixture-personal" };

function payload(at = new Date().toISOString()) {
  return { version: 1, account: config.account, reportedAt: at,
    runner: { enabled: true, hour: 10, timezone: "Asia/Tokyo", status: "checked", needsSession: false, needsBingSession: false,
      lastStartedAt: null, lastCheckedAt: at, lastAttemptAt: at, lastSearchAt: at, nextRunAfter: null },
    session: { saved: true, cookieCount: 30, restoreVerified: true, refreshedAt: at },
    progress: { level: "Member", availablePoints: 220, qualifyingPoints: 220, levelUpCompleted: 0,
      streaks: { "Bing Search Streak": { days: 1, target: 7, todayDone: 1, todayTarget: 1 }, "Daily Set Streak": { days: 1, target: 7, todayDone: 3, todayTarget: 3 }, "Bing App Streak": null },
      nitro: { months: 1, searchDays: 0, completedTasks: 0, taskCount: 4 } },
    history: [], device: { name: "MacBook Air 1", powerSource: "battery", batteryPercent: 77 } };
}

test("report schema refuses secrets, wrong publisher scope and invalid counters", () => {
  const good = payload();
  assert.equal(reports.validateReport(good, config).progress.availablePoints, 220);
  for (const field of ["cookies", "password", "token", "sessionKey"]) assert.throws(() => reports.validateReport({ ...good, [field]: "must-not-leak" }, config), /Unexpected/);
  assert.throws(() => reports.validateReport({ ...good, account: "another-account" }, config), /scope/);
  assert.throws(() => reports.validateReport({ ...good, reportedAt: "2020-01-01T00:00:00Z" }, config), /stale/);
  assert.throws(() => reports.validateReport({ ...good, progress: { ...good.progress, cookie: "must-not-leak" } }, config), /Unexpected/);
  assert.throws(() => reports.validateReport({ ...good, progress: { ...good.progress, availablePoints: -1 } }, config), /amount/);
  const offers = {status:'checked',checkedAt:good.reportedAt,lastSuccessAt:good.reportedAt,items:[{title:'Example free trial',url:'https://rewards.bing.com/earn/quest/example',kind:'trial'}]};
  assert.equal(reports.validateReport({...good,offers},config).offers.items.length,1);
  for(const url of ['https://evil.example/earn/quest/example','https://rewards.bing.com/earn/quest/example?token=secret','javascript:alert(1)']) assert.throws(()=>reports.validateReport({...good,offers:{...offers,items:[{...offers.items[0],url}]}},config),/URL/);
  assert.throws(()=>reports.validateReport({...good,offers:{...offers,items:[{...offers.items[0],title:'person@example.com'}]}},config),/title/);
  assert.throws(()=>reports.validateReport({...good,offers:{...offers,token:'secret'}},config),/Unexpected/);
});

test("private atomic reports reject old snapshots and keep heartbeat separate from account-check age", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rewards-report-"));
  try {
    const store = reports.createStore(dir), now = new Date();
    assert.equal(store.read(), null);
    const value = reports.validateReport(payload(), config);
    value.runner.lastCheckedAt = new Date(+now - 86400000).toISOString();
    store.save(value, now);
    assert.equal(fs.statSync(path.join(dir, "latest.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.throws(() => store.save(value), /Newer/);
    assert.equal(reports.dashboard(store.read(), now).stale, false);
    assert.equal(reports.dashboard(store.read(), new Date(+now + 16 * 60000)).stale, true);
    assert.equal(reports.dashboard(null).connected, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("real HTTP routes enforce superadmin/2FA and write-only publisher access", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rewards-routes-"));
  const settings = require("../utils/settings");
  const original = settings.getRequire2fa;
  settings.getRequire2fa = () => true;
  const { router, reporter } = createRouters({ store: reports.createStore(dir), getConfig: () => config, limiter: (_req, _res, next) => next() });
  const app = express(); app.use(express.json({ limit: "100kb" })); app.use(reporter);
  // Test-only session fixture; no such header or route is installed in the app.
  app.use((req, _res, next) => { if (req.get("x-test-role")) req.session = { admin: { role: req.get("x-test-role"), tfa: req.get("x-test-tfa") === "yes" } }; next(); });
  app.use(router);
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const headers = { Accept: "application/json", "x-test-role": "superadmin", "x-test-tfa": "yes" };
  try {
    for (const route of ["/rewards-studio", "/rewards-studio/assets/app.js", "/rewards-studio/assets/style.css", "/api/rewards-studio/status"]) {
      assert.equal((await fetch(base + route, { headers: { Accept: "application/json" } })).status, 401);
      assert.equal((await fetch(base + route, { headers: { ...headers, "x-test-role": "admin" } })).status, 403);
      assert.equal((await fetch(base + route, { headers: { ...headers, "x-test-tfa": "no" } })).status, 403);
      const res = await fetch(base + route, { headers });
      assert.equal(res.status, 200); assert.equal(res.headers.get("cache-control"), "no-store");
    }
    const send = (body, secret = SECRET) => fetch(base + "/api/rewards-studio/report", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret }, body: JSON.stringify(body) });
    assert.equal((await send(payload(), "wrong")).status, 401);
    assert.equal((await send({ ...payload(), cookies: ["must-not-leak"] })).status, 400);
    assert.equal((await send(payload())).status, 200);
    const res = await fetch(base + "/api/rewards-studio/status", { headers });
    const text = await res.text(); assert.equal(res.status, 200);
    assert.equal(JSON.parse(text).snapshot.progress.availablePoints, 220);
    assert.ok(!text.includes(SECRET)); assert.ok(!text.includes("must-not-leak")); assert.ok(!text.includes('"cookies"'));
    assert.equal((await fetch(base + "/api/rewards-studio/status", { headers: { Authorization: "Bearer " + SECRET } })).status, 401);
    assert.equal((await fetch(base + "/rewards-studio/assets/session.key", { headers })).status, 404);
  } finally {
    settings.getRequire2fa = original; await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true });
  }
});
