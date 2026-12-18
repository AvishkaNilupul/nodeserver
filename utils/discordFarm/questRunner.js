// Single-account, single-quest driver that progresses a Discord quest from the
// server with no Discord client or browser. Ported from the "Orion" Discord
// Canary console script (v4.11.5) for cadence and retry semantics, reusing the
// enroll + listLiveQuests plumbing in discordQuestFarmer.js.
//
// Supports:
//   - WATCH_VIDEO / WATCH_VIDEO_ON_MOBILE via POST /quests/{id}/video-progress
//     with incrementing `timestamp`. Cadence 7-9.5 s matches Orion's VIDEO loop
//     (Orion line ~1651) — the real Discord player posts on that cadence, and
//     anything faster just doubles request count without finishing sooner
//     (Orion's observed 68 s target → 73 s in 18 requests).
//   - PLAY_ON_DESKTOP / STREAM_ON_DESKTOP / ACHIEVEMENT_IN_ACTIVITY via POST
//     /quests/{id}/heartbeat with { application_id, stream, terminal }. Cadence
//     19-22 s matches Orion's generic heartbeat loop (Orion line ~2266). Body
//     shape matches discordQuestFarmer.completePlayTask (observed working on
//     this project): `stream` boolean + application_id. Orion additionally
//     carries `stream_key`, but we can't synthesise a realistic one without a
//     voice gateway — the farmer's shape is accepted by Discord in practice.
//   - PLAY_ACTIVITY is NOT supported in v1: it needs a real voice stream_key,
//     which requires a Gateway VOICE_STATE_UPDATE. The fleet skips it with
//     reason "requires voice gateway".
//
// Abort protocol: pass `{ signal }` (an AbortSignal) to cancel mid-flight.
// Rejection bubbles out of the current sleep and the caller gets
// `{ ok: false, reason: "aborted" }`. Every sleep is cancellable so a stop is
// at most ~22 s late.
//
// This module never touches Mongo or the fleet directly; it emits a small set
// of events for the caller (fleet, tests) to observe.

const EventEmitter = require("events");
const { discordRequest } = require("./discordHttp");
const { discordHeaders, listLiveQuests, enrollQuest } = require("./discordQuestFarmer");

class AbortError extends Error {
  constructor() { super("aborted"); this.name = "AbortError"; this.aborted = true; }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new AbortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new AbortError()); };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}
const rnd = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

const SYS = Object.freeze({
  MAX_TIME_MS: 25 * 60 * 1000,
  MAX_TASK_FAILURES: 5,
  VIDEO_MIN_MS: 7000, VIDEO_MAX_MS: 9500,
  BEAT_MIN_MS: 19000, BEAT_MAX_MS: 22000,
});

const VIDEO_KEYS = new Set(["WATCH_VIDEO", "WATCH_VIDEO_ON_MOBILE"]);
const HEARTBEAT_KEYS = new Set(["PLAY_ON_DESKTOP", "STREAM_ON_DESKTOP", "ACHIEVEMENT_IN_ACTIVITY"]);
const UNSUPPORTED_KEYS = new Set(["PLAY_ACTIVITY"]);

// Pick the task variant to drive. Order mirrors discordQuestFarmer: desktop
// play beats video beats stream beats achievement, with mobile-video last so
// our Mac Chrome fingerprint stays internally consistent.
function detectTask(quest) {
  const tasks = quest.taskConfig?.tasks || {};
  const order = ["PLAY_ON_DESKTOP", "WATCH_VIDEO", "STREAM_ON_DESKTOP", "ACHIEVEMENT_IN_ACTIVITY", "WATCH_VIDEO_ON_MOBILE"];
  for (const key of order) {
    if (tasks[key]) return { keyName: key, target: Number(tasks[key].target) || 0 };
  }
  // Fallback: first supported key, then first unsupported-but-recognised (so
  // the caller can report a meaningful reason instead of "no task").
  for (const [key, val] of Object.entries(tasks)) {
    if (VIDEO_KEYS.has(key) || HEARTBEAT_KEYS.has(key)) return { keyName: key, target: Number(val.target) || 0 };
  }
  for (const key of Object.keys(tasks)) {
    if (UNSUPPORTED_KEYS.has(key)) return { keyName: key, target: Number(tasks[key].target) || 0, unsupported: true };
  }
  return null;
}

// Classify an HTTP error so the runner can distinguish "retry with backoff"
// (5xx / 429) from "give up fast" (4xx other than 429). Same split as
// Orion.ErrorHandler.classify.
function classify(status) {
  if (status === 429) return { retry: true, backoff: true };
  if (status >= 500 && status < 600) return { retry: true, backoff: false };
  if (status >= 400 && status < 500) return { retry: false, client: true };
  return { retry: false };
}

function parseRetryAfter(headers, fallbackMs) {
  const raw = headers && (headers["retry-after"] || headers["Retry-After"]);
  if (raw == null) return fallbackMs;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.ceil(n * 1000);
  return fallbackMs;
}

class QuestRunner extends EventEmitter {
  // session: { token, host, proxy, fingerprint } — same shape the admin routes
  //          pass to discordQuestFarmer.
  // options:
  //   signal    – AbortSignal to cancel the run
  //   now       – () => ms (injectable for tests)
  //   sleepFn   – (ms, signal) => Promise (injectable for tests)
  //   request   – override discordRequest (injectable for tests)
  //   enroll    – override enrollQuest (injectable for tests)
  //   list      – override listLiveQuests (injectable for tests)
  constructor(session, options = {}) {
    super();
    this.session = session;
    this.signal = options.signal || null;
    this.now = options.now || (() => Date.now());
    this.sleepFn = options.sleepFn || sleep;
    this.request = options.request || discordRequest;
    this.enroll = options.enroll || enrollQuest;
    this.list = options.list || listLiveQuests;
  }

  _checkAborted() { if (this.signal && this.signal.aborted) throw new AbortError(); }

  async run(quest) {
    this._checkAborted();
    const task = detectTask(quest);
    if (!task) return this._fail(quest, null, "no supported task in quest config");
    if (task.unsupported || UNSUPPORTED_KEYS.has(task.keyName)) {
      return this._fail(quest, task, "task type " + task.keyName + " requires voice gateway (not supported in v1)");
    }
    if (!task.target || task.target <= 0) return this._fail(quest, task, "task target is zero");
    // Enrollment is idempotent server-side; the farmer treats 409/already-
    // enrolled 400 as success, so we don't need to re-check status here.
    try { await this.enroll(this.session, quest.id); }
    catch (e) { return this._fail(quest, task, "enroll failed: " + (e && e.message || e)); }
    this._checkAborted();
    this.emit("start", { questId: quest.id, name: quest.name, keyName: task.keyName, target: task.target });
    const started = this.now();
    try {
      if (VIDEO_KEYS.has(task.keyName)) return await this._runVideo(quest, task, started);
      return await this._runHeartbeat(quest, task, started);
    } catch (e) {
      if (e && e.aborted) return this._fail(quest, task, "aborted");
      return this._fail(quest, task, e && e.message || String(e));
    }
  }

  _fail(quest, task, reason) {
    const payload = { questId: quest && quest.id, keyName: task && task.keyName, reason };
    this.emit("fail", payload);
    return { ok: false, questId: quest && quest.id, keyName: task && task.keyName, reason };
  }
  _done(quest, task, progress) {
    const payload = { questId: quest.id, keyName: task.keyName, target: task.target, progress };
    this.emit("done", payload);
    return { ok: true, questId: quest.id, keyName: task.keyName, target: task.target, progress };
  }

  async _runVideo(quest, task, startedAt) {
    let cur = 0;
    let failures = 0;
    while (cur < task.target) {
      this._checkAborted();
      const delayMs = rnd(SYS.VIDEO_MIN_MS, SYS.VIDEO_MAX_MS);
      await this.sleepFn(delayMs, this.signal);
      // Match Orion line 1655-1659: accumulate real elapsed seconds with small
      // execution jitter and round the server timestamp to 6 decimals — this
      // matches Discord's own player format. We stage the next value in a
      // local and only commit to `cur` after a successful POST, so a run of
      // 5xx retries can't silently walk the counter past target without
      // Discord ever crediting the time (Orion line 2311 — never invent
      // progress).
      const elapsedSec = (delayMs / 1000) + (Math.random() * 0.02 - 0.01);
      const candidate = Math.min(task.target, cur + elapsedSec);
      const payloadTs = Number(candidate.toFixed(6));
      let r;
      try {
        r = await this.request(this.session.host, {
          method: "POST",
          path: "/api/v9/quests/" + encodeURIComponent(quest.id) + "/video-progress",
          headers: discordHeaders(this.session),
          body: { timestamp: payloadTs },
          proxy: this.session.proxy,
        });
      } catch (netErr) {
        failures++;
        this.emit("warn", { questId: quest.id, keyName: task.keyName, cur, reason: "network: " + (netErr && netErr.message || netErr) });
        if (failures >= SYS.MAX_TASK_FAILURES) return this._fail(quest, task, "too many network failures");
        continue;
      }
      if (r.status !== 200) {
        const cls = classify(r.status);
        if (cls.client) return this._fail(quest, task, "video-progress HTTP " + r.status);
        failures++;
        if (cls.backoff) await this.sleepFn(parseRetryAfter(r.headers, 5000), this.signal);
        if (failures >= SYS.MAX_TASK_FAILURES) return this._fail(quest, task, "too many transient failures (HTTP " + r.status + ")");
        continue;
      }
      // Success: commit the staged advance and merge server-reported progress
      // (if Discord credited more than our local counter, respect that so the
      // target is reached earlier).
      failures = 0;
      cur = candidate;
      const serverVal = r.data && r.data.progress && (r.data.progress[task.keyName]?.value ?? r.data.progress.WATCH_VIDEO?.value);
      if (typeof serverVal === "number" && serverVal > cur) cur = Math.min(task.target, serverVal);
      this.emit("progress", { questId: quest.id, keyName: task.keyName, cur, target: task.target });
      if (r.data && r.data.completed_at) return this._done(quest, task, task.target);
      if (this.now() - startedAt > SYS.MAX_TIME_MS) return this._fail(quest, task, "timeout");
    }
    return this._done(quest, task, cur);
  }

  async _runHeartbeat(quest, task, startedAt) {
    // Discord puts the application id in several places depending on quest shape:
    //   - Older quests: top-level `application: {id}` on the quest.
    //   - Most 2026 quests: `config.application.id`.
    //   - Multi-platform quests (Zenless Zone Zero etc. with PLAY_ON_DESKTOP +
    //     PLAY_ON_XBOX + PLAY_ON_PLAYSTATION alternatives): the id only lives
    //     inside each task entry as `applications[0].id`. Without this third
    //     fallback every multi-platform quest would fail "no application id".
    const taskEntry = quest.taskConfig?.tasks?.[task.keyName];
    const appId = quest.application?.id
      || quest.config?.application?.id
      || taskEntry?.applications?.[0]?.id
      || taskEntry?.application_id;
    if (!appId) return this._fail(quest, task, "quest has no application id");
    const stream = task.keyName === "STREAM_ON_DESKTOP";
    let cur = 0;
    let failures = 0;
    let stalled = 0;
    while (cur < task.target) {
      this._checkAborted();
      let r;
      try {
        r = await this.request(this.session.host, {
          method: "POST",
          path: "/api/v9/quests/" + encodeURIComponent(quest.id) + "/heartbeat",
          headers: discordHeaders(this.session),
          // Body shape matches discordQuestFarmer.completePlayTask (observed
          // working in this codebase). Orion additionally sends stream_key +
          // terminal:false, but we can't produce a realistic stream_key from
          // the server; Discord accepts the farmer's shape.
          body: { stream, application_id: String(appId) },
          proxy: this.session.proxy,
        });
      } catch (netErr) {
        failures++;
        this.emit("warn", { questId: quest.id, keyName: task.keyName, cur, reason: "network: " + (netErr && netErr.message || netErr) });
        if (failures >= SYS.MAX_TASK_FAILURES) return this._fail(quest, task, "too many network failures");
        await this.sleepFn(rnd(SYS.BEAT_MIN_MS, SYS.BEAT_MAX_MS), this.signal);
        continue;
      }
      if (r.status !== 200) {
        const cls = classify(r.status);
        if (cls.client) return this._fail(quest, task, "heartbeat HTTP " + r.status);
        failures++;
        if (cls.backoff) await this.sleepFn(parseRetryAfter(r.headers, 5000), this.signal);
        if (failures >= SYS.MAX_TASK_FAILURES) return this._fail(quest, task, "too many transient failures (HTTP " + r.status + ")");
        continue;
      }
      failures = 0;
      // Discord returns progress.{keyName}.value for the task it credited,
      // and sometimes stream_progress_seconds at the top level (older shape).
      const reported = (r.data && r.data.progress && (r.data.progress[task.keyName]?.value
          ?? r.data.progress.PLAY_ON_DESKTOP?.value
          ?? r.data.progress.STREAM_ON_DESKTOP?.value))
        ?? (r.data && r.data.stream_progress_seconds);
      if (typeof reported === "number") { cur = reported; stalled = 0; }
      // Orion line 2311: never invent progress — if Discord credits nothing for
      // MAX_TASK_FAILURES beats in a row, fail rather than looping to the
      // 25-minute cap.
      else if (++stalled >= SYS.MAX_TASK_FAILURES) return this._fail(quest, task, "Discord credited no progress");
      this.emit("progress", { questId: quest.id, keyName: task.keyName, cur, target: task.target });
      if (r.data && r.data.completed_at) return this._done(quest, task, task.target);
      if (cur >= task.target) return this._done(quest, task, cur);
      if (this.now() - startedAt > SYS.MAX_TIME_MS) return this._fail(quest, task, "timeout");
      await this.sleepFn(rnd(SYS.BEAT_MIN_MS, SYS.BEAT_MAX_MS), this.signal);
    }
    return this._done(quest, task, cur);
  }
}

module.exports = {
  QuestRunner,
  detectTask,
  SYS,
  AbortError,
  VIDEO_KEYS,
  HEARTBEAT_KEYS,
  UNSUPPORTED_KEYS,
};
