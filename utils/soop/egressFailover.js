// Two egresses for the SOOP farm, one of them live at a time.
//
// The farm reaches SOOP through ONE local SOCKS port. This module sits behind
// that port and forwards to the main egress or, when that has failed for a
// while, to the backup — and back once the main has been good for long enough.
// Which of the phone and the Pi is the main is a setting. It runs as its own small process
// (scripts/soop-egress-switch.js) so an app restart does not move the farm and
// a crash here cannot take the app down.
//
// Three rules the rest depends on:
//   1. Every live connection is cut on a switch. SOOP credits minutes only while
//      the country claimed at join matches the connection, so a socket opened
//      through one country must not live on beside sockets from the other.
//   2. The state file is written BEFORE anything is cut. The farm compares its
//      `epoch` to know that a remembered country belongs to the old egress
//      (utils/soop/geo.js), and sessions reconnect the moment they are cut.
//   3. It never sends anything direct: no usable egress = refused connection.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const MIN = 60 * 1000;

const DEFAULT_RULES = Object.freeze({
  failsToSwitch: 4, // failed checks in a row on the live egress...
  minDownMs: 40 * 1000, // ...lasting at least this long, before leaving it
  holdMs: 15 * MIN, // the main must be good this long before going back
  maxHoldMs: 2 * 60 * MIN, // an unstable main has to prove itself for longer
  missesToReset: 2, // missed checks in a row that end a good spell; one alone is noise
  flapWindowMs: 6 * 60 * MIN, // failures of the main counted for that
  staleMs: 2 * MIN, // a check older than this proves nothing about the other egress
});

const blank = () => ({ ok: null, cc: null, error: null, at: 0, fails: 0, failingSince: null, okSince: null });

// The saved state says "main" or "backup", so swapping the two routes in the
// settings would silently change what it means: the switcher would start on the
// other egress with the old epoch, and the farm would go on claiming the old
// country and earn nothing. After a swap the live egress stays the live one
// under its new role, and the new main has to prove itself like any main that
// comes back (holdMs), which moves the farm with a proper switch.
function adoptRoles(saved, names) {
  const was = saved && saved.names;
  if (!was || !names || (was.main === names.main && was.backup === names.backup)) return saved;
  const live = was[saved.active === "backup" ? "backup" : "main"];
  if (live === names.main || live === names.backup) {
    return { ...saved, active: live === names.main ? "main" : "backup", leftMain: [] };
  }
  // Neither route is the one the farm was on: start on the main as a switch.
  const epoch = Number.isInteger(saved.epoch) && saved.epoch > 0 ? saved.epoch : 0;
  return { ...saved, active: "main", epoch: epoch + 1, since: undefined, leftMain: [] };
}

// Pure decisions: feed it check results, it says which egress is live.
function createPolicy({ rules = {}, saved = null, now = Date.now } = {}) {
  const r = { ...DEFAULT_RULES, ...rules };
  const health = { main: blank(), backup: blank() };
  const other = { main: "backup", backup: "main" };
  let active = saved && saved.active === "backup" ? "backup" : "main";
  let epoch = saved && Number.isInteger(saved.epoch) && saved.epoch > 0 ? saved.epoch : 1;
  let since = saved && Number.isFinite(saved.since) ? saved.since : now();
  let leftMain = (saved && Array.isArray(saved.leftMain) ? saved.leftMain : []).filter(Number.isFinite);

  function record(name, res) {
    const h = health[name];
    const t = now();
    h.at = t;
    h.ok = !!(res && res.ok);
    h.cc = (res && res.cc) || null;
    h.error = h.ok ? null : (res && res.error) || "no answer";
    if (h.ok) {
      h.fails = 0;
      h.failingSince = null;
      if (h.okSince == null) h.okSince = t;
    } else {
      h.fails += 1;
      if (h.failingSince == null) h.failingSince = t;
      if (h.fails >= r.missesToReset) h.okSince = null;
    }
  }

  const fresh = (h) => h.ok === true && now() - h.at <= r.staleMs;
  const isDown = (h) => h.ok === false && h.fails >= r.failsToSwitch && now() - h.failingSince >= r.minDownMs;

  // 15 min after one failure, 30 after two in the window, 60, then the cap.
  function holdMs() {
    const t = now();
    leftMain = leftMain.filter((at) => t - at < r.flapWindowMs);
    return Math.min(r.maxHoldMs, r.holdMs * 2 ** Math.max(0, leftMain.length - 1));
  }

  function moveTo(name, why) {
    const from = active;
    if (from === "main") leftMain.push(now());
    active = name;
    epoch += 1;
    since = now();
    return { from, to: name, why, epoch, at: since };
  }

  // Returns the switch that has to happen now, or null.
  function decide() {
    const live = health[active];
    const spare = health[other[active]];
    if (isDown(live) && fresh(spare)) return moveTo(other[active], "down");
    if (active === "backup" && fresh(health.main) && health.main.okSince != null && now() - health.main.okSince >= holdMs()) {
      return moveTo("main", "recovered");
    }
    return null;
  }

  return {
    record,
    decide,
    holdMs,
    isDown: (name) => isDown(health[name]),
    get active() {
      return active;
    },
    snapshot: () => ({
      active,
      epoch,
      since,
      leftMain: [...leftMain],
      health: { main: { ...health.main }, backup: { ...health.backup } },
    }),
  };
}

// The local SOCKS port: a plain byte pipe to the live egress (which speaks
// SOCKS itself), so nothing here reads or alters the farm's traffic.
function createForwarder({ portOf, host = "127.0.0.1", connectMs = 10000 }) {
  const pairs = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(portOf(), host);
    const pair = { client, upstream };
    pairs.add(pair);
    const forget = () => {
      if (client.destroyed && upstream.destroyed) pairs.delete(pair);
    };
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    const timer = setTimeout(drop, connectMs);
    upstream.once("connect", () => clearTimeout(timer));
    for (const [s, peer] of [[client, upstream], [upstream, client]]) {
      s.setNoDelay(true);
      s.setKeepAlive(true, 30000);
      s.on("error", drop);
      s.on("close", () => {
        clearTimeout(timer);
        // Not destroy(): the last bytes may still be on their way to the peer.
        if (!peer.destroyed) peer.destroySoon();
        forget();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return {
    server,
    listen: (port) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server.address().port);
        });
      }),
    cutAll() {
      const n = pairs.size;
      for (const p of [...pairs]) {
        p.client.destroy();
        p.upstream.destroy();
      }
      pairs.clear();
      return n;
    },
    open: () => pairs.size,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// For the farm: which switch we are on, or null when no switcher is in use.
// Read on every join, so the file is looked at no more than once a second. A
// read that fails keeps the last answer: a hiccup must not look like a switch.
function createEpochReader({ file = process.env.SOOP_EGRESS_STATE_FILE || "", now = Date.now, read = readState } = {}) {
  let last = null;
  let at = -Infinity;
  return () => {
    if (!file) return null;
    if (now() - at < 1000 && now() >= at) return last;
    at = now();
    const s = read(file);
    if (s && Number.isInteger(s.epoch)) last = s.epoch;
    return last;
  };
}

module.exports = { adoptRoles, createPolicy, createForwarder, createEpochReader, readState, writeState, DEFAULT_RULES };
