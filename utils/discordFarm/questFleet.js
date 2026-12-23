/* global AbortController */
// Process-level supervisor for Discord quest workers. Takes a set of
// (account, quest) pairs and runs them in parallel up to a concurrency cap,
// with a per-account single-flight guard so one account never has two quest
// runners firing at once (Discord races them and only credits one).
//
// Design notes:
//   - One fleet instance lives in the Node process (the admin routes get at
//     it via `getFleet()`). Multiple operator actions on the same account
//     simply add more quests to the queue; they do NOT spawn a second fleet.
//   - Abort is cooperative via AbortController per run — stopping a fleet
//     signals every live runner, who bubbles out of their next sleep.
//   - No mongo writes are inlined into the hot path: the runner emits events,
//     the fleet writes a single DiscordQuestRunLog document on start AND on
//     finish. This keeps the Mongo roundtrip count linear in the number of
//     runs, not in the number of heartbeats.
//   - SSE subscribers (admin UI) get a shallow projection of run state via
//     the `event` channel — no raw session data ever leaves the process.

const EventEmitter = require("events");
const { QuestRunner, detectTask, SYS, HEARTBEAT_KEYS, VIDEO_KEYS, UNSUPPORTED_KEYS } = require("./questRunner");

const DEFAULT_CONCURRENCY = 10;

class QuestFleet extends EventEmitter {
  // options:
  //   RunLog       – Mongoose model (DiscordQuestRunLog)
  //   createRunner – factory (session, { signal }) => QuestRunner (injectable for tests)
  //   now          – () => ms (injectable for tests)
  //   concurrency  – default max in-flight runners (10)
  constructor(options = {}) {
    super();
    this.RunLog = options.RunLog || require("../../models/DiscordQuestRunLog");
    this.createRunner = options.createRunner || ((session, opts) => new QuestRunner(session, opts));
    this.now = options.now || (() => Date.now());
    this.concurrency = Number(options.concurrency) || DEFAULT_CONCURRENCY;
    // active: Map<runKey, { accountId, userId, questId, questName, keyName, target,
    //                       startedAt, lastProgress, controller, logId, ipVia, requestCount }>
    this.active = new Map();
    // perAccount: Map<accountId, Set<runKey>>  — enforces single-flight per account
    this.perAccount = new Map();
    // waiting: Array<{ accountId, questId, questName, session, resolve, reject }>
    // Admitted in FIFO order up to concurrency cap and per-account guard.
    this.waiting = [];
    // Failure streak tracking per account for the 3× 401 pause rule.
    this.unauth = new Map(); // accountId -> count
    this.paused = new Map(); // accountId -> true once at 3 consecutive 401s
  }

  _runKey(accountId, questId) { return String(accountId) + "::" + String(questId); }

  // Public: queue one run. Resolves to the runner's return value.
  schedule({ account, quest }) {
    const accountId = String(account._id);
    if (this.paused.get(accountId)) {
      return Promise.resolve({ ok: false, questId: quest.id, reason: "account paused: needs-reauth" });
    }
    return new Promise((resolve, reject) => {
      this.waiting.push({ account, quest, resolve, reject });
      this._admit();
    });
  }

  // Public: start multiple runs from a plan. Returns a Promise that resolves
  // when all runs finish (either done or fail), with the aggregate result list.
  async start({ plans }) {
    const results = await Promise.all(plans.map((p) => this.schedule(p)));
    return results;
  }

  // Public: stop every in-flight run. Waiting items are rejected with
  // "fleet stopped". Returns the number of runs aborted.
  stop(reason = "fleet stopped") {
    const count = this.active.size;
    for (const entry of this.active.values()) entry.controller.abort();
    for (const w of this.waiting) w.resolve({ ok: false, questId: w.quest.id, reason });
    this.waiting.length = 0;
    return count;
  }

  // Public: shallow projection of current state (fed to SSE subscribers and
  // the /fleet/status endpoint). No session data, no proxy/token, no raw
  // Discord response fields.
  snapshot() {
    const runs = [];
    for (const [key, r] of this.active.entries()) {
      runs.push({
        key,
        accountId: r.accountId, userId: r.userId,
        questId: r.questId, questName: r.questName,
        keyName: r.keyName, target: r.target,
        startedAt: r.startedAt,
        lastProgress: r.lastProgress || 0,
        ipVia: r.ipVia || null,
        requestCount: r.requestCount || 0,
      });
    }
    return {
      concurrency: this.concurrency,
      activeCount: this.active.size,
      waitingCount: this.waiting.length,
      pausedAccounts: [...this.paused.keys()],
      runs,
    };
  }

  // Public: operator override — lift a pause after they rotate the token.
  resumeAccount(accountId) {
    this.paused.delete(String(accountId));
    this.unauth.delete(String(accountId));
  }

  // --- internals ---

  _admit() {
    while (this.waiting.length && this.active.size < this.concurrency) {
      const idx = this.waiting.findIndex((w) => {
        const aid = String(w.account._id);
        if (this.paused.get(aid)) return true; // handle below
        const inflight = this.perAccount.get(aid);
        return !(inflight && inflight.size > 0);
      });
      if (idx < 0) break;
      const next = this.waiting.splice(idx, 1)[0];
      const aid = String(next.account._id);
      if (this.paused.get(aid)) {
        next.resolve({ ok: false, questId: next.quest.id, reason: "account paused: needs-reauth" });
        continue;
      }
      this._launch(next);
    }
  }

  async _launch({ account, quest, resolve }) {
    const accountId = String(account._id);
    const userId = String(account.userId);
    const runKey = this._runKey(accountId, quest.id);
    const controller = new AbortController();
    const task = detectTask(quest) || {};
    const entry = {
      accountId, userId,
      questId: quest.id, questName: quest.name || quest.id,
      keyName: task.keyName || null, target: task.target || 0,
      startedAt: new Date(this.now()),
      lastProgress: 0, requestCount: 0, ipVia: null,
      controller, logId: null,
    };
    this.active.set(runKey, entry);
    if (!this.perAccount.has(accountId)) this.perAccount.set(accountId, new Set());
    this.perAccount.get(accountId).add(runKey);

    // Fire-and-forget: write the start log asynchronously; if Mongo is down
    // we still run — the run log is for audit, not for correctness.
    this._writeStartLog(entry).catch(() => {});

    const session = account._session; // sessionForAccount(acc) already attached by the route
    const runner = this.createRunner(session, { signal: controller.signal });

    // Observe for display + stop-tracking. Also piggyback on the runner's
    // underlying request shape to record ipVia (first response that has `via`).
    runner.on("progress", (p) => { entry.lastProgress = p.cur; entry.requestCount++; this.emit("event", { type: "progress", runKey, ...p }); });
    runner.on("warn", (w) => { entry.requestCount++; this.emit("event", { type: "warn", runKey, ...w }); });
    runner.on("start", (s) => this.emit("event", { type: "start", runKey, accountId, userId, ...s }));
    runner.on("done", (d) => this.emit("event", { type: "done", runKey, ...d }));
    runner.on("fail", (f) => this.emit("event", { type: "fail", runKey, ...f }));

    let result;
    try { result = await runner.run(quest); }
    catch (e) { result = { ok: false, reason: (e && e.message) || "runner crashed" }; }

    // 401 streak bookkeeping.
    const reason = String(result && result.reason || "");
    if (/HTTP 401\b/.test(reason)) {
      const n = (this.unauth.get(accountId) || 0) + 1;
      this.unauth.set(accountId, n);
      if (n >= 3) {
        this.paused.set(accountId, true);
        this.emit("event", { type: "pause", runKey, accountId, reason: "3 consecutive 401s" });
      }
    } else if (result && result.ok) {
      this.unauth.delete(accountId);
    }

    entry.finishedAt = new Date(this.now());
    entry.result = result.ok ? "done" : (reason === "aborted" ? "aborted" : "fail");
    entry.reason = result.ok ? null : reason;
    entry.lastProgress = (result && result.progress) ?? entry.lastProgress;
    this._writeFinishLog(entry).catch(() => {});

    this.active.delete(runKey);
    const set = this.perAccount.get(accountId);
    if (set) { set.delete(runKey); if (!set.size) this.perAccount.delete(accountId); }
    resolve(result);
    // Admit more waiting work now that a slot + this account are free.
    this._admit();
  }

  async _writeStartLog(entry) {
    const doc = await this.RunLog.create({
      accountId: entry.accountId, userId: entry.userId,
      questId: entry.questId, questName: entry.questName,
      keyName: entry.keyName, target: entry.target,
      startedAt: entry.startedAt, result: "fail", // placeholder; rewritten on finish
    });
    entry.logId = doc._id;
  }

  async _writeFinishLog(entry) {
    if (!entry.logId) return;
    await this.RunLog.updateOne({ _id: entry.logId }, {
      $set: {
        finishedAt: entry.finishedAt,
        result: entry.result,
        lastProgress: entry.lastProgress,
        reason: entry.reason,
        ipVia: entry.ipVia,
        requestCount: entry.requestCount,
      },
    });
  }
}

let singleton = null;
function getFleet(options) {
  if (!singleton) singleton = new QuestFleet(options);
  return singleton;
}
function resetFleetForTests() { singleton = null; }

module.exports = {
  QuestFleet,
  getFleet,
  resetFleetForTests,
  DEFAULT_CONCURRENCY,
  // re-exports convenient for the route layer
  detectTask, SYS, HEARTBEAT_KEYS, VIDEO_KEYS, UNSUPPORTED_KEYS,
};
