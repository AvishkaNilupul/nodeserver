// Two ways out for the SOOP farm at the same time.
//
// The switcher (./egressFailover.js) moves the WHOLE farm to another device when
// one dies. That does not help when the device is alive but cannot carry every
// account. So there can be a second switcher, with its own local port and its
// own state file, that prefers another device: the "overflow" lane.
//
//   main      SOOP_PROXY_URL            + SOOP_EGRESS_STATE_FILE
//   overflow  SOOP_PROXY_OVERFLOW_URL   + SOOP_OVERFLOW_STATE_FILE
//   SOOP_MAIN_MAX   accounts the main lane takes before the rest overflow (250)
//   SOOP_LANE_MAX   accounts a lane may hold for others to move to it     (450)
//
// Without the overflow settings nothing here does anything.
//
// An account is on one lane at a time and gets that lane's transport AND country
// (SOOP counts minutes only when the claimed country is the one it sees). It is
// placed when it starts watching, and it moves to the other lane only when that
// lane is known to be better:
//   - it could not get or keep a connection twice while its own lane looks fine
//     (a lane that is really down is the switcher's business, not ours), or
//   - it joined and SOOP counts nothing, while accounts on the other lane are
//     being counted on the same campaign.
const { createTransport } = require("./http");
const { createGeoResolver } = require("./geo");
const { createEpochReader, readState } = require("./egressFailover");

const MIN = 60 * 1000;
const DEFAULT_RULES = Object.freeze({
  staleMs: MIN, // the switcher writes its state every ~10 s; older = it is not running
  linkFails: 2, // failed connections...
  linkWindowMs: 10 * MIN, // ...within this long...
  linkSpanMs: 20 * 1000, // ...and at least this far apart: a dying lane shows by then
  settleMs: 10 * MIN, // an account that moved stays put this long
  stickMs: 6 * 60 * MIN, // and starts its next sessions there for this long
});

const other = (lane) => (lane === "main" ? "overflow" : "main");
const count = (v, fallback) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : fallback);

function createLanes({
  env = process.env,
  now = Date.now,
  read = readState,
  rules = {},
  transportFactory = createTransport,
  geoFactory = createGeoResolver,
} = {}) {
  const r = { ...DEFAULT_RULES, ...rules };
  const url = String(env.SOOP_PROXY_OVERFLOW_URL || "").trim();
  const files = {
    main: String(env.SOOP_EGRESS_STATE_FILE || "").trim(),
    overflow: String(env.SOOP_OVERFLOW_STATE_FILE || "").trim(),
  };
  const enabled = !!(url && files.main && files.overflow);
  const mainMax = count(env.SOOP_MAIN_MAX, 250);
  const laneMax = count(env.SOOP_LANE_MAX, 450);
  const epochReader = createEpochReader({ file: enabled ? files.overflow : "", now, read });

  let parts = null; // the overflow lane's transport and country, built on first use
  const overflowParts = () => {
    if (!parts) parts = { transport: transportFactory({ proxyUrl: url }), geo: geoFactory({ env, epoch: epochReader }) };
    return parts;
  };

  const placed = new Map(); // id -> lane
  const moves = new Map(); // id -> { lane, at }: moved because of trouble
  const fails = new Map(); // id -> times of failed connections on its lane
  const built = new Map(); // id -> the lane its current client was built for

  const memo = { main: { at: -Infinity, value: null }, overflow: { at: -Infinity, value: null } };
  // "ok" · "switching" (its device is failing, or not checked yet, and the
  // switcher is on it) · "dead" (no switcher running, or no device left).
  function look(lane) {
    const m = memo[lane];
    if (now() - m.at < 1000 && now() >= m.at) return m.value;
    const s = read(files[lane]);
    let health = "dead";
    let device = null;
    if (s && s.health && now() - s.at <= r.staleMs) {
      const live = s.health[s.active];
      device = (s.names && s.names[s.active]) || null;
      if (live && live.ok && !live.fails) health = "ok";
      else if (Object.values(s.health).some((h) => h && h.ok !== false)) health = "switching";
    }
    memo[lane] = { at: now(), value: { health, device } };
    return memo[lane].value;
  }

  const laneOf = (id) => (enabled && placed.get(id)) || "main";

  const failingOn = (lane) =>
    [...fails].some(([id, list]) => laneOf(id) === lane && now() - list[list.length - 1] < r.linkWindowMs);

  // Which lane an account starts watching on. `use` counts the accounts that are
  // watching now: { main, overflow }. Never refuses: an account with no good
  // lane goes to the main one and waits there like it always did.
  function place(id, use) {
    if (!enabled) return "main";
    const main = look("main").health;
    const over = look("overflow").health;
    const moved = moves.get(id);
    let lane;
    if (over !== "ok") lane = "main";
    else if (main === "dead") lane = "overflow";
    else if (moved && now() - moved.at < r.stickMs) lane = moved.lane;
    else if (use.main < mainMax) lane = "main";
    else if (use.overflow < mainMax) lane = "overflow";
    else lane = use.main <= use.overflow ? "main" : "overflow"; // both full: share evenly
    if (placed.get(id) !== lane) fails.delete(id);
    placed.set(id, lane);
    return lane;
  }

  // An account that is watching has a problem. Returns the lane it now belongs
  // to when it should move, else null. `use` = { main, overflow } where each is
  // { watching, joined, counted }: accounts on that lane, how many of them hold
  // a stream, and how many SOOP is counting on the same campaign.
  function trouble(id, kind, use) {
    if (!enabled) return null;
    const from = laneOf(id);
    const to = other(from);
    const own = look(from);
    const there = look(to);
    if (own.health === "switching") return null;
    if (kind === "link") {
      const t = now();
      const list = (fails.get(id) || []).filter((at) => t - at < r.linkWindowMs);
      list.push(t);
      fails.set(id, list);
    }
    if (there.health !== "ok" || use[to].watching >= laneMax) return null;
    if (own.health === "ok") {
      // The same device at the end of both lanes: nothing would change.
      if (own.device && own.device === there.device) return null;
      const moved = moves.get(id);
      if (moved && now() - moved.at < r.settleMs) return null;
      if (kind === "link") {
        const list = fails.get(id);
        if (list.length < r.linkFails || list[list.length - 1] - list[0] < r.linkSpanMs) return null;
        // Nobody gets through there either: it is SOOP, not our lane. (Accounts
        // that are there and still joining say nothing yet.)
        if (!use[to].joined && failingOn(to)) return null;
      } else if (!use[to].counted) return null;
    }
    placed.set(id, to);
    moves.set(id, { lane: to, at: now() });
    fails.delete(id);
    return { from, to, fromDevice: own.device, toDevice: there.device };
  }

  // The move could not be carried out (its login could not be read).
  function undo(id, move) {
    placed.set(id, move.from);
    moves.delete(id);
  }

  // makeClient() options for this login; {} keeps the main lane's defaults. For
  // an account that is not watching (claims, checks) a dead lane is passed over.
  function optionsFor(id, watching = false) {
    if (!enabled || id == null) return {};
    let lane = laneOf(id);
    if (!watching && look(lane).health === "dead" && look(other(lane)).health === "ok") lane = other(lane);
    built.set(id, lane);
    return lane === "overflow" ? overflowParts() : {};
  }

  // Whether the client made for this login leaves through the wrong lane now.
  function outdated(id, watching = false) {
    if (!enabled || !built.has(id)) return false;
    const lane = built.get(id);
    if (watching) return lane !== laneOf(id);
    return look(lane).health === "dead" && look(other(lane)).health === "ok";
  }

  function forget(id) {
    for (const m of [placed, moves, fails, built]) m.delete(id);
  }

  return {
    enabled,
    mainMax,
    laneOf,
    place,
    trouble,
    undo,
    optionsFor,
    outdated,
    forget,
    epoch: epochReader,
    // For the panel: null when there is one lane.
    describe(use = { main: 0, overflow: 0 }) {
      if (!enabled) return null;
      const one = (lane) => ({ ...look(lane), watching: use[lane] || 0 });
      return { mainMax, main: one("main"), overflow: one("overflow"), moved: moves.size };
    },
  };
}

// One message to the owner about accounts that were moved, however many there
// are: it waits for the wave to settle, comes at most once an hour, and is tried
// again until Telegram has taken it. The text starts with "SOOP connection:",
// which utils/telegramFilter.js neither mutes nor collapses.
function createMoveNotice({
  now = Date.now,
  settleMs = 2 * MIN,
  everyMs = 60 * MIN,
  send = async (text) => {
    const r = await require("../telegram").sendTelegram(text);
    return !!(r && r.sent > 0);
  },
} = {}) {
  let waiting = [];
  let since = 0;
  let sentAt = -Infinity;
  let sending = false;
  return {
    add(move) {
      if (!waiting.length) since = now();
      waiting.push(move);
    },
    async pass() {
      if (sending || !waiting.length || now() - since < settleMs || now() - sentAt < everyMs) return false;
      const batch = waiting;
      const routes = new Map();
      for (const m of batch) {
        const key = `through the ${m.fromDevice || "first connection"}, so they moved to the ${m.toDevice || "second connection"}`;
        routes.set(key, (routes.get(key) || 0) + 1);
      }
      const lines = [...routes].map(([key, n]) => `${n} account${n === 1 ? "" : "s"} could not farm properly ${n === 1 ? key.replace("so they", "so it") : key}.`);
      sending = true;
      try {
        if (!(await send(`SOOP connection: ${lines.join("\n")}\nFarming continues there.`))) return false;
        sentAt = now();
        waiting = waiting.slice(batch.length);
        since = now();
        return true;
      } catch {
        return false; // tried again on the next pass
      } finally {
        sending = false;
      }
    },
  };
}

module.exports = { createLanes, createMoveNotice, DEFAULT_RULES };
