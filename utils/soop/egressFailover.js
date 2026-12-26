// Two or three egresses for the SOOP farm, one of them live at a time.
//
// The farm reaches SOOP through ONE local SOCKS port. This module sits behind
// that port and forwards to the main egress or, when that has failed for a
// while, to the best backup that works — and back up the order once a better
// one has been good for long enough. Which device is the main, the backup and
// the optional second backup is a setting. It runs as its own small process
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

// Best first. "backup2" is optional; without it there are two egresses.
const ROLES = Object.freeze(["main", "backup", "backup2"]);

const DEFAULT_RULES = Object.freeze({
  failsToSwitch: 4, // failed checks in a row on the live egress...
  minDownMs: 40 * 1000, // ...lasting at least this long, before leaving it
  holdMs: 15 * MIN, // a better egress must be good this long before going back to it
  maxHoldMs: 2 * 60 * MIN, // an unstable one has to prove itself for longer
  missesToReset: 2, // missed checks in a row that end a good spell; one alone is noise
  flapWindowMs: 6 * 60 * MIN, // failures of an egress counted for that
  staleMs: 2 * MIN, // a check older than this proves nothing about the other egress
});

const blank = () => ({ ok: null, cc: null, error: null, at: 0, fails: 0, failingSince: null, okSince: null });

// The saved state says "main" or "backup", so giving the routes other roles in
// the settings would silently change what it means: the switcher would start on
// another egress with the old epoch, and the farm would go on claiming the old
// country and earn nothing. After a change the live egress stays the live one
// under its new role, and a better one has to prove itself like any that comes
// back (holdMs), which moves the farm with a proper switch.
function adoptRoles(saved, names) {
  const was = saved && saved.names;
  if (!was || !names || ROLES.every((role) => was[role] === names[role])) return saved;
  const live = was[ROLES.includes(saved.active) ? saved.active : "main"];
  const role = live && ROLES.find((r) => names[r] === live);
  if (role) return { ...saved, active: role, leftMain: [], leftBackup: [] };
  // The route the farm was on is gone: start on the main as a switch.
  const epoch = Number.isInteger(saved.epoch) && saved.epoch > 0 ? saved.epoch : 0;
  return { ...saved, active: "main", epoch: epoch + 1, since: undefined, leftMain: [], leftBackup: [] };
}

// Pure decisions: feed it check results, it says which egress is live.
// `roles` are the egresses in use, best first.
function createPolicy({ rules = {}, saved = null, now = Date.now, roles = ["main", "backup"] } = {}) {
  const r = { ...DEFAULT_RULES, ...rules };
  const health = Object.fromEntries(roles.map((role) => [role, blank()]));
  let active = saved && roles.includes(saved.active) ? saved.active : "main";
  let epoch = saved && Number.isInteger(saved.epoch) && saved.epoch > 0 ? saved.epoch : 1;
  let since = saved && Number.isFinite(saved.since) ? saved.since : now();
  // When each egress was left because it failed. The last one has nothing below
  // it to come back from, so its failures are never looked at.
  const times = (list) => (Array.isArray(list) ? list : []).filter(Number.isFinite);
  const left = { main: times(saved && saved.leftMain), backup: times(saved && saved.leftBackup) };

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
  function holdMs(role = "main") {
    const t = now();
    left[role] = left[role].filter((at) => t - at < r.flapWindowMs);
    return Math.min(r.maxHoldMs, r.holdMs * 2 ** Math.max(0, left[role].length - 1));
  }

  function moveTo(name, why) {
    const from = active;
    if (why === "down" && left[from]) left[from].push(now());
    active = name;
    epoch += 1;
    since = now();
    return { from, to: name, why, epoch, at: since };
  }

  const steady = (role) => fresh(health[role]) && health[role].okSince != null && now() - health[role].okSince >= holdMs(role);

  // Returns the switch that has to happen now, or null.
  function decide() {
    if (isDown(health[active])) {
      const spare = roles.find((role) => role !== active && fresh(health[role]));
      if (spare) return moveTo(spare, "down");
    }
    const better = roles.slice(0, roles.indexOf(active)).find(steady);
    return better ? moveTo(better, "recovered") : null;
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
      leftMain: [...left.main],
      leftBackup: [...left.backup],
      health: Object.fromEntries(roles.map((role) => [role, { ...health[role] }])),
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

module.exports = { ROLES, adoptRoles, createPolicy, createForwarder, createEpochReader, readState, writeState, DEFAULT_RULES };
