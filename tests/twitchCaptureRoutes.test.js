const { fetch } = globalThis;
const test = require("node:test"),
  assert = require("node:assert/strict"),
  express = require("express");
const { makeRouters } = require("../routes/twitchCaptureRoutes");
let server, url, last;
test.before(async () => {
  const { agent, admin } = makeRouters(
    () => ({
      ready: async () => {},
      auth: async (value) => {
        if (value !== "Bearer fixture_key")
          throw Object.assign(new Error("agent_unauthorized"), {
            code: "agent_unauthorized",
            status: 401,
          });
      },
      poll: async (body) => {
        last = body;
        return { command: "idle" };
      },
      complete: async (id, body) => {
        last = body;
        return { saved: true };
      },
      rotationResult: async (body) => {
        last = body;
        return { recorded: true };
      },
      status: async () => ({ device: { paused: true } }),
      checkpoint: async (id) => ({
        job: { id, state: "captured", active: false },
      }),
      agentStop: async (reason) => {
        last = { reason };
        return { paused: true };
      },
    }),
    () => ({
      permit: async (_id, body) => {
        last = body;
        return { permitted: true };
      },
    }),
  );
  const app = express();
  app.use(express.json());
  app.use("/agent", agent);
  app.use(admin);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  url = "http://127.0.0.1:" + server.address().port;
});
test.after(() => new Promise((r) => server.close(r)));
test("capture admin and observed-IP endpoints deny anonymous access", async () => {
  assert.equal((await fetch(url + "/api/twitch-capture")).status, 401);
  assert.equal((await fetch(url + "/agent/ip")).status, 401);
});
test("authenticated IP checkpoint reports the observed peer", async () => {
  const r = await fetch(url + "/agent/ip", {
    headers: { Authorization: "Bearer fixture_key" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal((await r.json()).ip, "127.0.0.1");
});
test("request-body and untrusted forwarded IPs cannot spoof the checkpoint", async () => {
  for (const path of [
    "/agent/poll",
    "/agent/jobs/123/capture",
    "/agent/vpn/result",
  ]) {
    await fetch(url + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer fixture_key",
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.9",
      },
      body: JSON.stringify({ exitIp: "203.0.113.9" }),
    });
    assert.equal(last.exitIp, "127.0.0.1");
  }
});
test("job checkpoint and local stop require the existing scoped agent key", async () => {
  assert.equal((await fetch(url + "/agent/jobs/123/checkpoint")).status, 401);
  assert.equal(
    (await fetch(url + "/agent/stop", { method: "POST" })).status,
    401,
  );
  const r = await fetch(url + "/agent/jobs/123/checkpoint", {
    headers: { Authorization: "Bearer fixture_key" },
  });
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal((await r.json()).job.state, "captured");
  const stop = await fetch(url + "/agent/stop", {
    method: "POST",
    headers: {
      Authorization: "Bearer fixture_key",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ reason: "capture_interrupted" }),
  });
  assert.equal((await stop.json()).paused, true);
  assert.equal(last.reason, "capture_interrupted");
});

test("local disconnect permit routes keep agent authentication and observed-IP binding", async () => {
  assert.equal(
    (
      await fetch(url + "/agent/jobs/123/local/permit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    ).status,
    401,
  );
  const r = await fetch(url + "/agent/jobs/123/local/permit", {
    method: "POST",
    headers: {
      Authorization: "Bearer fixture_key",
      "Content-Type": "application/json",
      "X-Forwarded-For": "198.51.100.99",
    },
    body: JSON.stringify({ exitIp: "198.51.100.99", nonce: "synthetic" }),
  });
  assert.equal(r.status, 200);
  assert.equal(last.exitIp, "127.0.0.1");
});

test("agent device selection comes only from its bearer key, ignoring body and query lane spoofing", async () => {
  const selected = [];
  const { agent } = makeRouters(
    (deviceId = "primary") => ({
      ready: async () => {},
      auth: async () => ({ _id: "secondary" }),
      poll: async () => {
        selected.push(deviceId);
        return { command: "idle" };
      },
    }),
    (deviceId) => ({
      permit: async () => {
        selected.push(deviceId);
        return { permitted: true };
      },
    }),
  );
  const app = express();
  app.use(express.json());
  app.use(agent);
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  try {
    const root = "http://127.0.0.1:" + srv.address().port;
    for (const path of ["/poll", "/jobs/123/local/permit"]) {
      const r = await fetch(root + path + "?deviceId=primary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "primary" }),
      });
      assert.equal(r.status, 200);
    }
    assert.deepEqual(selected, ["secondary", "secondary"]);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
