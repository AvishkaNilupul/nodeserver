const { randomUUID } = require("crypto");
const settings = require("./settings");
const { key, guard, time } = require("./autoRecycleEvidence");
const LEASE_MS = 15 * 60000;
const RETRIES = 3;

// Dependency injection keeps scheduler/lease tests entirely offline. Runtime
// dependencies are lazy: disabled ticks do not load routes or read Mongo/configs.
function createAutoRecycler(deps = {}) {
  const getSettings = deps.getSettings || (() => settings.getAutoFarm());
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const state = () => deps.state || require("../models/AutoRecyclerState");
  const spent = () => deps.spent || require("../routes/spentAccountsRoutes");
  const evidence = deps.loadEvidence || ((rows) => require("./autoRecycleEvidence").loadEvidence(rows));
  const log = deps.log || ((event) => require("./systemLog").logEvent(event));
  let running = false, timer = null, nextTick = null, lastTick = null;
  let lastAttempt = null;

  async function acquire(owner) {
    try {
      return await state().findOneAndUpdate({ _id: "sweep", expiresAt: { $lte: new Date(now()) } }, {
        $set: { owner, expiresAt: new Date(now() + LEASE_MS) },
      }, { upsert: true, returnDocument: "after", projection: { unverified: 1 } }).lean();
    } catch (err) {
      if (err.code === 11000) return null; // another process holds the unique row
      throw err;
    }
  }
  async function renew(owner, fields = {}) {
    const lease = await state().findOneAndUpdate({ _id: "sweep", owner, expiresAt: { $gt: new Date(now()) } }, {
      $set: { expiresAt: new Date(now() + LEASE_MS), ...fields },
    }, { returnDocument: "after", projection: { _id: 1 } }).lean();
    if (!lease) throw Error("lease_lost");
  }
  async function tick() {
    const af = getSettings();
    if (af.autoRecycle !== true) return { status: "disabled", message: "autoFarm.autoRecycle is off" };
    if (running) return { status: "busy" };
    running = true;
    const owner = randomUUID();
    let lease, summary;
    const started = now();
    lastAttempt = started;
    try {
      lease = await acquire(owner);
      if (!lease) return { status: "leased" };
      summary = { status: "completed", at: new Date(started).toISOString(), counts: {}, attempted: 0, stoppedEarly: "", durationMs: 0, lastError: "" };
      const rows = await spent().gatherSpentAccounts({ autoHistory: true });
      const present = new Set(rows.filter((r) => r.status !== "available").map((r) => key(r.username)));
      const recycled = new Map(rows.map((r) => [key(r.username), time(r._pool?.lastRecycledAt)]));
      const records = (lease.unverified || []).filter((f) => present.has(f.login) &&
        !(Number.isFinite(time(f.at)) && recycled.get(f.login) > time(f.at)));
      const failures = new Map(records.map((f) => [f.login, f.count]));
      const attemptedAt = new Map(records.map((f) => [f.login, f.at]));
      const persist = () => renew(owner, { unverified: [...failures].map(([login, count]) => ({ login, count, at: attemptedAt.get(login) })) });
      let consecutive = 0, previous = null, homesDown = false;
      const cap = af.autoRecycleMaxPerTick;
      const count = (status) => { summary.counts[status] = (summary.counts[status] || 0) + 1; };
      const candidates = rows.filter((r) => {
        if (!r.recyclable) return false;
        if ((failures.get(key(r.username)) || 0) >= RETRIES) { count("stuck_unverified"); return false; }
        return true;
      });
      for (let i = 0; i < candidates.length && summary.attempted < cap;) {
        if (getSettings().autoRecycle !== true) { summary.stoppedEarly = "disabled"; break; }
        await persist(); // renew every batch, including batches with only holds
        const batch = candidates.slice(i, i + Math.min(spent().RECYCLE_BATCH, cap - summary.attempted));
        i += batch.length;
        const facts = await evidence(batch);
        const ready = batch.filter((row) => {
          const held = guard(row, facts, af.autoRecycleSettleDays, now());
          if (held) count(held.status);
          return !held;
        });
        if (!ready.length) continue;
        await spent().recycleBodies(ready.map((r) => ({ login: r.username })), {
          actor: "auto-recycler",
          // Fresh gather inside recycleBodies, then fresh auto-only evidence.
          prepare: async (fresh) => {
            const current = await evidence(fresh.filter((r) => r.recyclable));
            return (row) => guard(row, current, af.autoRecycleSettleDays, now());
          },
          shouldStop: () => homesDown || consecutive >= RETRIES || summary.attempted >= cap || getSettings().autoRecycle !== true,
          beforeEach: async () => {
            if (previous !== null) await sleep(Math.max(0, af.autoRecyclePaceMs - (now() - previous)));
            if (getSettings().autoRecycle !== true) throw Error("disabled");
            await renew(owner);
            previous = now();
          },
          beforeCommit: async (row) => {
            if (getSettings().autoRecycle !== true) throw Error("disabled");
            await renew(owner); // a long token scan cannot write under an expired lease
            // A hold that appeared during the token check skips this one
            // account; the run goes on with the rest.
            return guard(row, await evidence([row]), af.autoRecycleSettleDays, now());
          },
          onResult: async (result) => {
            summary.attempted++;
            count(result.status);
            const login = key(result.login);
            if (result.code === "bot_homes_unreadable") homesDown = true;
            if (result.status === "rescan_unverified") {
              consecutive++;
              failures.set(login, Math.min(RETRIES, (failures.get(login) || 0) + 1));
              attemptedAt.set(login, new Date(now()));
            } else {
              consecutive = 0;
              if (["recycled", "token_reclaimed"].includes(result.status)) failures.delete(login);
            }
            await persist(); // survive restarts, do not rely on process memory
          },
        });
        if (homesDown) { summary.stoppedEarly = "bot_homes_unreadable"; break; }
        if (consecutive >= RETRIES) { summary.stoppedEarly = "rescan_unverified"; break; }
      }
      if (getSettings().autoRecycle !== true && !summary.stoppedEarly) summary.stoppedEarly = "disabled";
      await persist();
      return summary;
    } catch (err) {
      // Error objects from token/config providers may contain credentials.
      // Persist/return only our fixed outcome codes.
      const reason = ["lease_lost", "disabled", "auto_guard_changed"].includes(err.message) ? err.message : "tick_failed";
      if (!summary) return { status: "error", lastError: reason };
      summary.status = reason === "disabled" ? "stopped" : "error";
      summary.stoppedEarly = reason;
      summary.lastError = reason === "disabled" ? "" : reason;
      return summary;
    } finally {
      if (summary) {
        summary.durationMs = Math.max(0, now() - started);
        lastTick = summary;
        if (summary.counts.recycled) {
          spent().invalidateListSnapshot?.();
          require("./recycleLifecycle").invalidate();
        }
        // This is the only summary event per acquired tick, including failures.
        try { await log({ category: "pool", action: "auto_recycle_tick", actor: "auto-recycler", count: summary.counts.recycled || 0,
          severity: summary.lastError ? "error" : "info", meta: summary }); } catch { /* diagnostic */ }
      }
      if (lease) {
        try { await state().updateOne({ _id: "sweep", owner }, { $set: {
          owner: "", expiresAt: new Date(0), ...(summary ? { lastTick: summary } : {}),
        } }); } catch { /* expires without release if Mongo is unavailable */ }
      }
      running = false;
      lastAttempt = now(); // cadence starts after completion (also for Run now)
      nextTick = getSettings().autoRecycle === true ? now() + getSettings().autoRecycleEveryMin * 60000 : null;
    }
  }
  async function poll() {
    const af = getSettings();
    // One lightweight settings-only poll; OFF schedules no tick/digest work and
    // does no Mongo/config reads. This permits live enable/disable without restart.
    if (af.autoRecycle === true) {
      if (lastAttempt === null || now() - lastAttempt >= af.autoRecycleEveryMin * 60000) await tick();
      nextTick = (lastAttempt ?? now()) + af.autoRecycleEveryMin * 60000;
    } else nextTick = null;
    if (af.recycleDigest === true) await (deps.digest || (() => require("./recycleDigest").sendDaily()))();
  }
  function start() {
    if (timer) return;
    timer = (deps.setInterval || setInterval)(() => { poll().catch(() => {}); }, 60000);
    if (timer.unref) timer.unref();
    poll().catch(() => {});
  }
  function stop() { if (timer) (deps.clearInterval || clearInterval)(timer); timer = null; }
  function status() {
    return { enabled: getSettings().autoRecycle === true, running, lastTick, nextTick: getSettings().autoRecycle === true && nextTick ? new Date(nextTick).toISOString() : null };
  }
  return { tick, start, stop, poll, status };
}
const service = createAutoRecycler();
module.exports = { ...service, createAutoRecycler, LEASE_MS, RETRIES };
