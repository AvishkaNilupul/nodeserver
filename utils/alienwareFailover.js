// Decides which device runs the Alienware accounts: the main one, or the
// fail-safe while the main one is down. Used by scripts/alienware-failover.js.
// The device side is scripts/alienware-daily/guard.py.
//
// The one rule that matters: the two devices must NEVER run together. They share
// one session and one spending journal. So:
// 1. Only one device holds a lease, and a device without a lease stops itself.
// 2. Before a grant is sent we write down how long it could live, even if the
//    answer never comes. The other device is started only when the first one
//    says it has stopped, or when that time (plus a margin) has passed.
//    grant() itself checks this, whatever asked for the grant.
// 3. While a device does not answer AND the other one is ready, no new grant is
//    sent, or that time would never pass.
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const DEFAULTS = {
  ttlMs: 15 * MIN, // a device that is cut off stops itself after this
  marginMs: 3 * MIN,
  callMs: 60 * 1000, // longest a call to a device may take
  giveUpMs: 4 * MIN, // a restart of the Pi (1-2 min) is not a reason to move
  returnMs: 30 * MIN, // the main device must be steady this long first
  copyMs: 5 * MIN,
  workFailMs: 130 * MIN, // visits retry hourly: two or three in a row failed
  workHoldMs: 6 * HOUR,
  maxWaitIdleMs: 3 * HOUR,
  standbyDownMs: HOUR,
  bothDownMs: 10 * MIN,
  remindMs: 6 * HOUR,
  minFreeMb: 1024,
  lowBattery: 30, // percent; the phone loses 2-3 an hour, so about 12 hours before it is empty
};
const MODES = ["auto", "main", "backup", "off"];
const other = (role) => (role === "main" ? "backup" : "main");
// Reasons that belong to the device or its line. An expired sign-in would fail
// on the other device too, so it is not one of them.
const DEVICE_ERRORS = new Set(["network_blocked", "transport_or_storage_error"]);

const cap = (text) => text[0].toUpperCase() + text.slice(1);

const fresh = () => ({
  active: "main",
  epoch: 1,
  paused: false,
  leaseUntil: { main: 0, backup: 0 },
  okSince: { main: 0, backup: 0 },
  failSince: { main: 0, backup: 0 },
  has: { main: 0, backup: 0 }, // how fresh the account state on each device is
  copied: { at: 0, stamp: null },
  moveNotBefore: 0,
  moving: null,
  holdMainUntil: 0,
  workFailSince: 0,
  noBatterySince: 0,
  told: {},
  queue: [],
});

// call(role, command, args, { input, timeoutMs }) -> { ok, json, data, error }
function createFailover({ names, call, send, save, log = () => {}, saved = null, options = {}, now = Date.now }) {
  const cfg = { ...DEFAULTS, ...options };
  const s = { ...fresh(), ...(saved || {}) };
  // Nothing remembered: a device may still hold a lease that we do not know of.
  if (!saved) for (const role of ["main", "backup"]) s.leaseUntil[role] = now() + cfg.callMs + cfg.ttlMs;
  const last = { main: null, backup: null };

  const say = (text) => {
    log(text.replace(/\n/g, " | "));
    s.queue = [...s.queue, text].slice(-10);
  };
  // Says a lasting problem once, then every few hours, and when it is over.
  function problem(key, on, text, over) {
    const at = s.told[key] || 0;
    if (on && now() - at >= cfg.remindMs) {
      s.told[key] = now();
      say(text());
    } else if (!on && at) {
      delete s.told[key];
      if (over) say(over);
    }
  }

  function record(role, answer) {
    const j = answer.json;
    const good = !!(answer.ok && j && j.ok && j.guard);
    last[role] = { good, json: j && j.ok ? j : null, error: answer.error || (j && j.error) || (j && !j.guard ? "guard_not_running" : null) };
    if (j && j.ok) s.epoch = Math.max(s.epoch, j.lowestEpoch || 0, (j.lease && j.lease.epoch) || 0);
    if (good) {
      if (!s.okSince[role]) s.okSince[role] = now();
      s.failSince[role] = 0;
    } else {
      s.okSince[role] = 0;
      if (!s.failSince[role]) s.failSince[role] = now();
    }
    return last[role];
  }

  const stopped = (role) => s.leaseUntil[role] === 0 || now() > s.leaseUntil[role] + cfg.marginMs;

  async function grant(role) {
    const second = other(role);
    if (!stopped(second)) {
      if (last[second] && last[second].json) await revoke(second);
      if (!stopped(second)) {
        log(`${names[role]} waits until ${names[second]} has surely stopped`);
        return record(role, await call(role, "status", [], { timeoutMs: cfg.callMs }));
      }
    }
    s.leaseUntil[role] = now() + cfg.callMs + cfg.ttlMs;
    save(s); // rule 2: written down before it is sent
    return record(role, await call(role, "grant", ["--epoch", String(s.epoch), "--ttl", String(Math.round(cfg.ttlMs / 1000)), "--sent", (now() / 1000).toFixed(3)], { timeoutMs: cfg.callMs }));
  }

  async function revoke(role) {
    const epoch = s.epoch;
    s.epoch += 1; // the device refuses the old number from now on
    save(s);
    const r = await call(role, "revoke", ["--epoch", String(epoch)], { timeoutMs: cfg.callMs });
    if (r.json && r.json.ok && r.json.stopped) s.leaseUntil[role] = 0;
    return record(role, r);
  }

  async function copy(from, to) {
    const out = await call(from, "export", [], { timeoutMs: cfg.callMs });
    if (!out.ok || !out.data || !out.data.length) return { ok: false, error: `export: ${out.error || "empty"}` };
    const put = await call(to, "import", [], { input: out.data, timeoutMs: cfg.callMs });
    if (!put.ok || !put.json || !put.json.ok) return { ok: false, error: `import: ${(put.json && put.json.error) || put.error}` };
    s.has[from] = s.has[to] = now();
    return { ok: true };
  }

  const ready = (role) => !!(last[role] && last[role].good);
  const busy = (role) => !!(last[role] && last[role].json && last[role].json.accounts.some((a) => a.status === "running"));

  function workFailing(j) {
    const rows = (j && j.accounts) || [];
    if (rows.some((a) => a.status === "running")) return; // between two results
    const bad = rows.length > 0 && rows.every((a) => a.status === "failed" && DEVICE_ERRORS.has(a.error));
    if (!bad) s.workFailSince = 0;
    else if (!s.workFailSince) s.workFailSince = now();
  }

  const WHY = {
    down: (from) => `${cap(names[from])} stopped answering.`,
    work: (from) => `Alienware did not work from ${names[from]} for over two hours.`,
    steady: () => `${cap(names.main)} has been steady for ${Math.round(cfg.returnMs / MIN)} minutes.`,
    mode: () => "You asked for it.",
  };

  async function move() {
    const { to, why } = s.moving;
    const from = other(to);
    // It came back before the other one was started: nothing has to move.
    if (why === "down" && ready(from) && s.leaseUntil[from]) {
      log(`${names[from]} is back, staying there`);
      s.moving = null;
      return grant(from);
    }
    if (!ready(to)) {
      log(`waiting: ${names[to]} is not ready (${last[to] && last[to].error})`);
      s.moving = null;
      return undefined;
    }
    if (s.leaseUntil[from] && last[from].json) await revoke(from);
    if (!stopped(from)) return log(`waiting until ${names[from]} has surely stopped`);

    // Take the newest state along. A planned move without it is not worth it.
    const reachable = !!last[from].json;
    const taken = reachable ? await copy(from, to) : { ok: false, error: "not reachable" };
    if (!taken.ok && why !== "down" && why !== "work") {
      log(`move cancelled, state not copied (${taken.error})`);
      s.moving = null;
      s.moveNotBefore = now() + cfg.returnMs; // each try stops the jobs, so not every minute
      return grant(from);
    }
    if (!s.has[to]) {
      s.moving = null;
      problem("nocopy", true, () => `⚠️ Alienware is stopped: ${names[from]} is down and ${names[to]} has no copy of the accounts yet.`);
      return undefined;
    }
    const age = Math.round((now() - s.has[to]) / MIN);
    s.epoch += 1;
    s.active = to;
    s.moving = null;
    s.workFailSince = 0;
    if (why === "work") s.holdMainUntil = now() + cfg.workHoldMs;
    delete s.told.nocopy;
    save(s);
    const r = await grant(to);
    say(
      `🔁 Alienware now runs on ${names[to]}.\n${WHY[why](from)}` +
        (taken.ok ? "" : `\nIt continues from a copy that is ${age} min old.`) +
        (to === "backup" ? `\nPoints keep being earned. Spending (Scion, token shop) waits for ${names.main}.` : ""),
    );
    return r;
  }

  async function step(mode = "auto") {
    const active = s.active;
    const idle = other(active);

    if (mode === "off") {
      s.moving = null;
      if (!s.paused) {
        await revoke(active);
        s.paused = true;
        say(`⏸ Alienware is switched off on both devices.`);
      } else record(active, await call(active, "status", [], { timeoutMs: cfg.callMs }));
      record(idle, await call(idle, "status", [], { timeoutMs: cfg.callMs }));
      return finish();
    }
    if (s.paused) {
      s.paused = false;
      s.epoch += 1;
      say(`▶️ Alienware is switched on again (${names[active]}).`);
    }

    record(idle, await call(idle, "status", [], { timeoutMs: cfg.callMs }));
    // Rule 3: a silent device gets no new lease while the other one could take over.
    const silent = s.failSince[active] && now() - s.failSince[active] >= cfg.giveUpMs;
    const allowed = mode === "auto" || mode === idle;
    if (s.moving || (silent && ready(idle) && allowed)) record(active, await call(active, "status", [], { timeoutMs: cfg.callMs }));
    else await grant(active);
    workFailing(last[active].json);
    if (ready(active)) s.has[active] = now();

    if (s.moving && s.moving.why === "mode" && s.moving.to !== mode) s.moving = null;
    if (!s.moving) {
      const start = (to, why) => (s.moving = { to, why, since: now() });
      if (mode !== "auto") {
        if (mode !== active && ready(mode) && now() >= s.moveNotBefore) start(mode, "mode");
      } else if (silent && !ready(active)) {
        if (ready(idle)) start(idle, "down");
      } else if (active === "main") {
        if (ready("backup") && s.workFailSince && now() - s.workFailSince >= cfg.workFailMs) start("backup", "work");
      } else if (ready("main") && now() - s.okSince.main >= cfg.returnMs && now() >= Math.max(s.holdMainUntil, s.moveNotBefore)) {
        // Not in the middle of a video, unless that never ends.
        if (!s.waitIdleSince) s.waitIdleSince = now();
        if (!busy("backup") || now() - s.waitIdleSince >= cfg.maxWaitIdleMs) start("main", "steady");
      } else s.waitIdleSince = 0;
      if (s.moving) {
        s.waitIdleSince = 0;
        log(`moving to ${names[s.moving.to]} (${s.moving.why})`);
      }
    }
    if (s.moving) await move();
    else if (ready(active) && ready(idle)) {
      const stamp = last[active].json.stamp;
      if (stamp !== s.copied.stamp && now() - s.copied.at >= cfg.copyMs) {
        const r = await copy(active, idle);
        if (r.ok) s.copied = { at: now(), stamp };
        else log(`copy to ${names[idle]} failed (${r.error})`);
      }
    }
    return finish();
  }

  // Only the waiting device: the active phone's own reporter watches its battery
  // (phone_health.py), and nothing runs there while it waits.
  function battery(idle) {
    const b = last[idle] && last[idle].json && last[idle].json.battery;
    if (!b || !b.error) s.noBatterySince = 0;
    else if (!s.noBatterySince) s.noBatterySince = now();
    if (!b) return; // no battery, or no answer (that has its own message)
    const name = cap(names[idle]);
    problem(`battery-unread-${idle}`, !!b.error && now() - s.noBatterySince >= cfg.standbyDownMs, () => `⚠️ I cannot read the battery of ${names[idle]}, so I cannot warn you when it runs low.`, `✅ I can read the battery of ${names[idle]} again.`);
    if (b.error) return;
    if (!b.plugged && b.percent <= cfg.lowBattery) problem(`battery-${idle}`, true, () => `🔋 ${name} is at ${b.percent}% and not charging. Please plug it in: it is the second device for Alienware.`);
    // Well above the limit, so a loose cable does not send a message each time.
    else if (b.percent >= cfg.lowBattery + 10) problem(`battery-${idle}`, false, null, `✅ ${name} is charged again (${b.percent}%).`);
  }

  async function finish() {
    const since = (role) => (s.failSince[role] ? now() - s.failSince[role] : 0);
    const bothDown = since("main") >= cfg.bothDownMs && since("backup") >= cfg.bothDownMs;
    problem("both", bothDown, () => `🔴 Alienware is stopped: ${names.main} and ${names.backup} are both down.`, "✅ Alienware has a working device again.");
    const idle = other(s.active);
    problem("standby", !bothDown && since(idle) >= cfg.standbyDownMs, () => `⚠️ Alienware runs on ${names[s.active]}, but ${names[idle]} is down (${last[idle] && last[idle].error}). There is no second device now.`, `✅ Alienware has two devices again.`);
    for (const role of ["main", "backup"]) {
      const j = last[role] && last[role].json;
      if (j) problem(`disk-${role}`, j.freeMb < cfg.minFreeMb, () => `⚠️ ${cap(names[role])} has only ${j.freeMb} MB of storage left.`);
    }
    battery(idle);
    save(s);
    while (s.queue.length) {
      if (!(await send(s.queue[0]).catch(() => false))) break; // tried again next time
      s.queue = s.queue.slice(1);
      save(s);
    }
    return view();
  }

  const view = () => ({ active: s.active, epoch: s.epoch, moving: s.moving, main: last.main, backup: last.backup, has: s.has });
  return { step, view, state: s };
}

module.exports = { createFailover, DEFAULTS, MODES };
