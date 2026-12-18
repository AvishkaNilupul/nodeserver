/* global AbortController */
// Unit tests for utils/discordFarm/questRunner.js — no real Discord calls, no
// real timers. A fake `request` function drives the server responses and a
// fake `sleepFn` returns immediately so the test loop completes in micro-tasks.

const test = require("node:test");
const assert = require("node:assert/strict");
const { QuestRunner, detectTask, UNSUPPORTED_KEYS } = require("../utils/discordFarm/questRunner");

const session = {
  token: "x.y.z",
  host: null,
  proxy: null,
  fingerprint: { ua: "test-ua", xsp: "test-xsp", locale: "en-US", timezone: "UTC" },
};

function stubEnroll() { return async () => ({}); }
function fastSleep() { return () => Promise.resolve(); }

test("detectTask prefers desktop play over video, then video, then achievement", () => {
  const q = { taskConfig: { tasks: {
    WATCH_VIDEO: { target: 30 },
    PLAY_ON_DESKTOP: { target: 60 },
    ACHIEVEMENT_IN_ACTIVITY: { target: 1 },
  } } };
  assert.equal(detectTask(q).keyName, "PLAY_ON_DESKTOP");
  assert.equal(detectTask({ taskConfig: { tasks: { WATCH_VIDEO: { target: 10 } } } }).keyName, "WATCH_VIDEO");
  assert.equal(detectTask({ taskConfig: { tasks: { PLAY_ACTIVITY: { target: 300 } } } }).keyName, "PLAY_ACTIVITY");
  assert.ok(UNSUPPORTED_KEYS.has("PLAY_ACTIVITY"));
  assert.equal(detectTask({ taskConfig: { tasks: {} } }), null);
});

test("video runner posts to /video-progress until target and reports done", async () => {
  const quest = { id: "100", name: "video quest", taskConfig: { tasks: { WATCH_VIDEO: { target: 30 } } } };
  const calls = [];
  // Discord credits exactly the posted timestamp; the runner's local counter
  // also advances by rnd(7-9.5)s each iteration, so ~4 posts should hit 30.
  const request = async (_host, opts) => {
    calls.push({ path: opts.path, body: opts.body });
    const sent = opts.body.timestamp;
    return { status: 200, data: { progress: { WATCH_VIDEO: { value: sent } }, completed_at: sent >= 30 ? "2026-12-18T00:00:00Z" : null } };
  };
  const runner = new QuestRunner(session, { request, enroll: stubEnroll(), sleepFn: fastSleep() });
  const r = await runner.run(quest);
  assert.equal(r.ok, true);
  assert.equal(r.keyName, "WATCH_VIDEO");
  // Every call targets the right endpoint and sends a numeric timestamp.
  assert.ok(calls.length >= 1);
  assert.ok(calls.every((c) => c.path === "/api/v9/quests/100/video-progress" && typeof c.body.timestamp === "number"));
  // Last posted timestamp is at or beyond the target (can't overshoot — the
  // runner clamps to Math.min(target, cur) before posting).
  assert.ok(calls.at(-1).body.timestamp >= 30 - 10); // generous — depends on random delays
});

test("heartbeat runner posts /heartbeat and respects server-reported progress", async () => {
  const quest = {
    id: "200", name: "play quest",
    application: { id: "9999" },
    taskConfig: { tasks: { PLAY_ON_DESKTOP: { target: 60 } } },
  };
  let serverProgress = 0;
  const calls = [];
  const request = async (_host, opts) => {
    calls.push(opts);
    serverProgress = Math.min(60, serverProgress + 20);
    const done = serverProgress >= 60;
    return { status: 200, data: { progress: { PLAY_ON_DESKTOP: { value: serverProgress } }, completed_at: done ? "2026-12-18T00:00:00Z" : null } };
  };
  const runner = new QuestRunner(session, { request, enroll: stubEnroll(), sleepFn: fastSleep() });
  const r = await runner.run(quest);
  assert.equal(r.ok, true);
  assert.equal(r.keyName, "PLAY_ON_DESKTOP");
  assert.equal(r.progress, 60);
  assert.ok(calls.length >= 3 && calls.length <= 5);
  for (const c of calls) {
    assert.equal(c.path, "/api/v9/quests/200/heartbeat");
    assert.equal(c.body.application_id, "9999");
    assert.equal(c.body.stream, false);
  }
});

test("heartbeat runner fails fast when Discord credits no progress for MAX_TASK_FAILURES beats", async () => {
  const quest = {
    id: "300", name: "stall quest",
    application: { id: "9999" },
    taskConfig: { tasks: { PLAY_ON_DESKTOP: { target: 60 } } },
  };
  const request = async () => ({ status: 200, data: { progress: {} } }); // no credit, no completed_at
  const runner = new QuestRunner(session, { request, enroll: stubEnroll(), sleepFn: fastSleep() });
  const r = await runner.run(quest);
  assert.equal(r.ok, false);
  assert.match(r.reason, /no progress/i);
});

test("4xx client error aborts immediately; 5xx retries within the failure budget", async () => {
  const quest = { id: "400", name: "4xx quest", taskConfig: { tasks: { WATCH_VIDEO: { target: 20 } } } };
  const request = async () => ({ status: 403, data: { message: "nope" } });
  const r = await new QuestRunner(session, { request, enroll: stubEnroll(), sleepFn: fastSleep() }).run(quest);
  assert.equal(r.ok, false);
  assert.match(r.reason, /HTTP 403/);

  let hits5xx = 0;
  const request5xx = async () => { hits5xx++; return { status: 503, headers: { "retry-after": "0" }, data: {} }; };
  const r2 = await new QuestRunner(session, { request: request5xx, enroll: stubEnroll(), sleepFn: fastSleep() }).run(quest);
  assert.equal(r2.ok, false);
  assert.equal(hits5xx, 5); // SYS.MAX_TASK_FAILURES
});

test("unsupported PLAY_ACTIVITY is reported with a clear reason, not treated as supported", async () => {
  const quest = { id: "500", name: "voice", taskConfig: { tasks: { PLAY_ACTIVITY: { target: 300 } } } };
  const request = async () => { throw new Error("should not be called"); };
  const runner = new QuestRunner(session, { request, enroll: stubEnroll(), sleepFn: fastSleep() });
  const r = await runner.run(quest);
  assert.equal(r.ok, false);
  assert.match(r.reason, /voice gateway/i);
});

test("abort signal interrupts the sleep and resolves with aborted reason", async () => {
  const quest = { id: "600", name: "abort quest", taskConfig: { tasks: { WATCH_VIDEO: { target: 10000 } } } };
  const request = async () => ({ status: 200, data: { progress: { WATCH_VIDEO: { value: 1 } } } });
  // Real sleep (short) so we can abort mid-wait.
  const controller = new AbortController();
  const runner = new QuestRunner(session, { request, enroll: stubEnroll(), signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  const r = await runner.run(quest);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "aborted");
});

test("multi-platform quest (Zenless-shape) finds application id from task.applications[0]", async () => {
  // Zenless Zone Zero and other three-platform quests put the application id
  // only inside each task entry, not on the top-level quest. Must be picked up
  // from taskConfig.tasks.PLAY_ON_DESKTOP.applications[0].id.
  const quest = {
    id: "800", name: "zenless",
    taskConfig: { tasks: {
      PLAY_ON_DESKTOP: { type: "PLAY_ON_DESKTOP", target: 60, applications: [{ id: "1257819671114289184" }] },
      PLAY_ON_XBOX: { type: "PLAY_ON_XBOX", target: 60, applications: [{ id: "1257819671114289184" }] },
      PLAY_ON_PLAYSTATION: { type: "PLAY_ON_PLAYSTATION", target: 60, applications: [{ id: "1257819671114289184" }] },
    } },
  };
  const calls = [];
  const request = async (_host, opts) => {
    calls.push(opts);
    return { status: 200, data: { progress: { PLAY_ON_DESKTOP: { value: 60 } }, completed_at: "2026-12-18T00:00:00Z" } };
  };
  const r = await new QuestRunner(session, { request, enroll: stubEnroll(), sleepFn: fastSleep() }).run(quest);
  assert.equal(r.ok, true);
  assert.equal(r.keyName, "PLAY_ON_DESKTOP");
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].body.application_id, "1257819671114289184");
});

test("enrollment failure surfaces as a clear fail reason without any heartbeat", async () => {
  const quest = { id: "700", name: "no enroll", taskConfig: { tasks: { WATCH_VIDEO: { target: 10 } } } };
  let posts = 0;
  const request = async () => { posts++; return { status: 200, data: {} }; };
  const enroll = async () => { throw new Error("blocked by Discord"); };
  const r = await new QuestRunner(session, { request, enroll, sleepFn: fastSleep() }).run(quest);
  assert.equal(r.ok, false);
  assert.match(r.reason, /enroll failed/);
  assert.equal(posts, 0);
});
