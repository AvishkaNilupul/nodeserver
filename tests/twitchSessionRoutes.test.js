"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { fetch } = globalThis;
const { makeRouter } = require("../routes/twitchSessionRoutes");
let server, root, calls;
test.before(async () => {
  calls = [];
  const app = express();
  app.use(express.json({ limit: "100kb" }));
  app.use((req, _res, next) => {
    if (req.get("x-test-role"))
      req.session = { admin: { role: req.get("x-test-role"), id: "fixture" } };
    next();
  });
  app.use(
    makeRouter(
      () => ({
        ready: async () => {},
        listSessions: async () => ({ sessions: [], productionLinked: false }),
        importJars: async (body) => {
          calls.push(body);
          return { results: [] };
        },
      }),
      () => ({
        status: async () => ({
          batch: null,
          productionLinked: false,
          reuseAllowed: false,
        }),
        start: async (actor) => {
          calls.push({ soldStart: actor });
          return { batch: { total: 1 } };
        },
        pause: async (paused) => {
          calls.push({ soldPaused: paused });
          return { batch: { paused } };
        },
      }),
    ),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  root = "http://127.0.0.1:" + server.address().port;
});
test.after(() => new Promise((r) => server.close(r)));
test("anonymous and regular admins cannot access session APIs", async () => {
  assert.equal((await fetch(root + "/api/twitch-sessions")).status, 401);
  assert.equal(
    (
      await fetch(root + "/api/twitch-sessions", {
        headers: { "x-test-role": "admin" },
      })
    ).status,
    403,
  );
});
test("superadmin receives no-store metadata", async () => {
  const r = await fetch(root + "/api/twitch-sessions", {
    headers: { "x-test-role": "superadmin" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal((await r.json()).productionLinked, false);
});
test("cross-origin mutations are rejected before service access", async () => {
  for (const extra of [
    { Origin: "https://other.test" },
    { "Sec-Fetch-Site": "cross-site" },
  ]) {
    const r = await fetch(root + "/api/twitch-sessions/import", {
      method: "POST",
      headers: {
        "x-test-role": "superadmin",
        "Content-Type": "application/json",
        ...extra,
      },
      body: "{}",
    });
    assert.equal(r.status, 403);
  }
  assert.equal(calls.length, 0);
});
test("same-origin JSON import is accepted and non-JSON rejected", async () => {
  let r = await fetch(root + "/api/twitch-sessions/import", {
    method: "POST",
    headers: {
      "x-test-role": "superadmin",
      Origin: root,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  assert.equal(r.status, 200);
  r = await fetch(root + "/api/twitch-sessions/import", {
    method: "POST",
    headers: { "x-test-role": "superadmin" },
    body: "secret",
  });
  assert.equal(r.status, 415);
});
test("unexpected errors cannot echo request credentials", async () => {
  const app = express();
  app.use((req, _res, next) => {
    req.session = { admin: { role: "superadmin" } };
    next();
  });
  app.use(
    makeRouter(() => ({
      ready: async () => {},
      listSessions: async () => {
        throw new Error("secret_cookie_12345");
      },
    })),
  );
  const s = app.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  try {
    const r = await fetch(
      "http://127.0.0.1:" + s.address().port + "/api/twitch-sessions",
    );
    assert.equal(r.status, 500);
    assert.ok(!(await r.text()).includes("secret_cookie"));
  } finally {
    await new Promise((r) => s.close(r));
  }
});

test("sold-account controls retain superadmin, JSON and same-origin requirements", async () => {
  for (const path of [
    "/sold-overwatch",
    "/sold-overwatch/start",
    "/sold-overwatch/pause",
  ]) {
    const write = path !== "/sold-overwatch";
    const response = await fetch(root + "/api/twitch-sessions" + path, {
      method: write ? "POST" : "GET",
      ...(write
        ? { headers: { "Content-Type": "application/json" }, body: "{}" }
        : {}),
    });
    assert.equal(response.status, 401);
  }
  const before = calls.length;
  const denied = await fetch(
    root + "/api/twitch-sessions/sold-overwatch/start",
    {
      method: "POST",
      headers: {
        "x-test-role": "superadmin",
        "Content-Type": "application/json",
        Origin: "https://other.test",
      },
      body: "{}",
    },
  );
  assert.equal(denied.status, 403);
  assert.equal(calls.length, before);
  const accepted = await fetch(
    root + "/api/twitch-sessions/sold-overwatch/start",
    {
      method: "POST",
      headers: {
        "x-test-role": "superadmin",
        "Content-Type": "application/json",
        Origin: root,
      },
      body: "{}",
    },
  );
  assert.equal(accepted.status, 200);
  assert.equal(calls.at(-1).soldStart, "fixture");
});
