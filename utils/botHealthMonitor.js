// Detects TwitchDropsBot containers that have gone silent while Docker still
// reports them "running" — the signature of a silent stall rather than a
// crash. This is exactly how the 1.2.4 dropCurrentSession breakage showed up:
// Twitch changed what a GraphQL field returned, the bot never threw, it just
// never made progress again. Nothing here waits for Alorf to publish a fix —
// this only shortens "how long until we notice," via Telegram, so a patch
// (built + rolled out through utils/botUpdater.js, upstream or from a fork)
// can start immediately instead of whenever someone happens to check.
//
// Detection has three independent triggers:
//  - Silence: a healthy bot logs at least once a minute (its watch loop's
//    "Waiting 60 seconds..." line), so ANY stretch with zero new log output
//    while the container is running is abnormal — no need to parse *what*
//    the bot is doing, just whether it's still talking. This avoids false
//    positives from a single drop campaign legitimately watching the same
//    streamer for hours: the per-minute line still changes even then.
//  - Known-bad patterns (unhandled exception, fatal error) appearing in
//    recent logs, alerted on immediately rather than waiting out the
//    silence window.
//  - Thread decay: the container keeps logging, but for a shrinking pool of
//    accounts — per-account watch threads die (401 waves) and never respawn.
//    Neither trigger above catches this; see the dedicated section below.
//  - Stale build: the container logs every minute, never crashes and keeps
//    every account "active" — yet runs an image too old to be credited. None
//    of the three triggers above can see it; see "Stale-build + disk" below.
//  - Full disk on a bot host, which silently stops every container on it.
//  - Watching but not credited: every bot healthy by all of the above while
//    Twitch counts almost none of the minutes they watch; see "Watch credit".
//
// State is in-memory only and resets on server restart (same tradeoff
// dropScanner.js makes for its session counters) — acceptable here since a
// restart just means the silence window starts counting over, not that a
// real stall goes undetected forever.
const crypto = require("crypto");

const hosts = require("./botHosts");
const { sendTelegram } = require("./telegram");
const { logEvent } = require("./systemLog");

const CHECK_INTERVAL_MS =
  Number(process.env.BOT_HEALTH_INTERVAL_MS) || 15 * 60 * 1000; // 15m
const STALE_MS = Number(process.env.BOT_HEALTH_STALE_MS) || 45 * 60 * 1000; // 45m of total silence
const REMINDER_MS =
  Number(process.env.BOT_HEALTH_REMINDER_MS) || 6 * 60 * 60 * 1000; // re-ping every 6h while still stuck
const LOG_TAIL = 80;

// ---------------------------------------------------------------------------
// Thread-decay detection
// ---------------------------------------------------------------------------
// A third, independent failure mode the two checks above CANNOT see: silent
// per-account thread decay. TwitchDropsBot runs one watch thread per enabled
// account; waves of unhandled 401s kill individual threads and they don't
// respawn. The container keeps logging fine for its shrinking pool of
// survivors — nothing goes silent, nothing crashes — so it just quietly farms
// fewer and fewer accounts over days (observed: a 94-account bot decayed to 18
// active after ~2 days of uptime). The fix is a plain `docker restart`, which
// re-spins every thread with no lost progress (Twitch tracks drop watch-time
// server-side).
//
// Detection compares, per running container, the number of ENABLED accounts in
// its config against the number of DISTINCT accounts that actually logged
// activity in a recent window. Healthy: active ≈ enabled. Decayed: active ≪
// enabled.
//
// False-positive guards (a freshly-started large config, or a small config,
// legitimately reads low for a while):
//   - DECAY_MIN_ENABLED: ratio math on tiny pools is noise, so skip them.
//   - both a proportional drop (DECAY_RATIO) AND an absolute gap
//     (DECAY_MIN_GAP) must be present.
//   - DECAY_MIN_UPTIME_MS: containers up for less than this are skipped so a
//     bot still spinning up its threads isn't misread — and, crucially, this
//     makes auto-restart self-limiting: a restart resets uptime, so a bot we
//     just restarted can't be restarted again until it's had time to recover
//     (no restart loops).
const DECAY_ENABLED = process.env.BOT_DECAY_DISABLED !== "1";
const DECAY_INTERVAL_MS =
  Number(process.env.BOT_DECAY_INTERVAL_MS) || 60 * 60 * 1000; // scan hourly
const DECAY_WINDOW = process.env.BOT_DECAY_WINDOW || "6h"; // docker logs --since
const DECAY_RATIO = Number(process.env.BOT_DECAY_RATIO) || 0.6; // active/enabled floor
const DECAY_MIN_ENABLED = Number(process.env.BOT_DECAY_MIN_ENABLED) || 20; // ignore small configs
const DECAY_MIN_GAP = Number(process.env.BOT_DECAY_MIN_GAP) || 10; // ignore tiny absolute gaps
const DECAY_MIN_UPTIME_MS =
  Number(process.env.BOT_DECAY_MIN_UPTIME_MS) || 60 * 60 * 1000; // settle before judging
const DECAY_ACTION = (process.env.BOT_DECAY_ACTION || "alert").toLowerCase(); // "alert" | "restart"
const HOUR_MS = 60 * 60 * 1000;
const PAID_SILENT_ENABLED = process.env.BOT_PAID_SILENT_DISABLED !== "1";
const PAID_SILENT_ACTION = process.env.BOT_PAID_SILENT_ACTION || "alert";
const PAID_SILENT_MIN_UPTIME_MS = Number(process.env.BOT_PAID_SILENT_MIN_UPTIME_MS) || 6 * HOUR_MS;
const PAID_SILENT_MIN_COVERAGE_MS = Number(process.env.BOT_PAID_SILENT_MIN_COVERAGE_MS) || 5 * HOUR_MS;
const PAID_SILENT_COOLDOWN_MS = Number(process.env.BOT_PAID_SILENT_COOLDOWN_MS) || 6 * HOUR_MS;
// Only the native (botctl) path still pulls a capped tail; docker hosts count
// distinct accounts ON the host over the whole window (see LOG_SCAN_AWK).
const DECAY_LOG_CAP = 2000;
// A decay verdict also needs the log to reach back this far: rotation under a
// log flood can leave only minutes of history, too little to see every
// account's 5-minute cycle.
const DECAY_MIN_COVERAGE_MS =
  Number(process.env.BOT_DECAY_MIN_COVERAGE_MS) || 30 * 60 * 1000;
// Twitch GQL parse errors a bot may log since it (re)started before we say
// Twitch changed something it cannot read.
const PARSE_ERR_MIN = Number(process.env.BOT_PARSE_ERR_MIN) || 20;
const LOG_SCAN_TIMEOUT_MS = 180 * 1000;

// No bare exception-type patterns here (e.g. /System\.Exception/): the bot
// logs its own caught-and-retried GraphQL failures as "[ERR] ... (attempt
// 1/5)" followed by that exact type name, which isn't a crash — it recovers
// on its own within a few seconds. A real unhandled exception is already
// covered by the first pattern below (the literal string .NET's runtime
// prints when a thread's exception escapes every catch and the process
// actually goes down), so nothing broader is needed.
const CRASH_PATTERNS = [
  /unhandled exception/i,
  /fatal error/i,
  /out of memory/i,
];

// ---------------------------------------------------------------------------
// Stale-build + disk detection
// ---------------------------------------------------------------------------
// 2026-09-23: every rent-farm and auto-farm bot on contabo had been running a
// June 2026 image — pulled from Docker Hub as "avishkarex/twitchbot:latest" —
// that predates Twitch dropping `completedRewardCampaigns`. The bots logged
// every minute, never crashed and kept every account's thread alive, so the
// silence, crash and decay checks all read healthy while not one account was
// credited a minute for days. Buyers noticed first.
//
// Two tells, either one is enough:
//  - the container's image is not the host's current FARM_IMAGE (the
//    local-only tag utils/botUpdater.js builds). Parked bots count: they are
//    woken with a plain `docker start`, which reuses the image they were
//    created with, so a stale parked bot wakes broken.
//  - its logs carry the old build's progress line "Progress: X/Y minutes";
//    current sources print "Waiting N seconds... X/Y minutes watched." instead.
// No-claim bots (noclaim-bot-*) run their own image and are not compared.
//
// Same day, an emptied no-claim bot spun on its login prompt and wrote a 186GB
// log; at 100% disk every container on the host stopped being able to write.
// Nothing alerted, so the disk is checked too.
// ---------------------------------------------------------------------------
// Watch credit
// ---------------------------------------------------------------------------
// 2026-10-07 ~21:30Z: Twitch stopped counting Drops watch time unless the
// viewer requests the stream's media segments. Every bot kept running, kept
// every account's thread alive and logged its "N/M minutes watched" line each
// minute with no error — and N stopped moving. ~98% of watched minutes had
// been credited; ~1% were, on every bot on every host, for 18 hours. No check
// above can see that: nothing is silent, crashed, decayed or stale.
//
// The tell is in the line itself. While an account watches one drop (M stays
// the same) N should rise by about one per minute. The hourly log scan adds
// up, per bot, the time accounts spent watching in the last CREDIT_WINDOW_MIN
// minutes and the minutes N rose over that time.
//
// Judged per HOST and per farm (regular bots / no-claim bots), never per bot:
// one bot can sit flat for honest reasons (an event channel between
// broadcasts, a drop waiting on an unclaimed one before it), a whole farm on a
// host cannot. Too small a sample gives no verdict either way.
const CREDIT_ENABLED = process.env.BOT_CREDIT_CHECK_DISABLED !== "1";
const CREDIT_WINDOW_MIN = Number(process.env.BOT_CREDIT_WINDOW_MIN) || 60;
const CREDIT_RATIO = Number(process.env.BOT_CREDIT_RATIO) || 0.3; // credited/watched floor
const CREDIT_MIN_MINUTES = Number(process.env.BOT_CREDIT_MIN_MINUTES) || 200; // watched minutes needed to judge
const CREDIT_MIN_WATCHERS = Number(process.env.BOT_CREDIT_MIN_WATCHERS) || 10; // accounts needed to judge

const BUILD_ENABLED = process.env.BOT_BUILD_CHECK_DISABLED !== "1";
const BUILD_INTERVAL_MS =
  Number(process.env.BOT_BUILD_INTERVAL_MS) || 60 * 60 * 1000; // hourly
const FARM_IMAGE = process.env.BOT_FARM_IMAGE || "twitchbot-farm:latest";
const DISK_ALERT_PCT = Number(process.env.BOT_DISK_ALERT_PCT) || 85;
const OLD_BUILD_PATTERN = /\bProgress: \d+\/\d+ minutes\b/;

const state = {
  enabled: process.env.BOT_HEALTH_DISABLED !== "1",
  lastTickAt: null,
  lastError: "",
  lastDecayAt: 0, // epoch ms of the last decay scan (0 => run on first tick)
  lastBuildScanAt: 0, // epoch ms of the last stale-build/disk scan
};

// `${hostId}:${container}` -> tracking entry
const tracked = new Map();
// `${hostId}:${container}` -> decay tracking entry (last counts + cooldown)
const decayTracked = new Map();
const paidSilentTracked = new Map();
// `${hostId}:${container}` -> GQL parse-error tracking entry
const parseTracked = new Map();
// `${hostId}:${farm}` -> watch-credit tracking entry (farm = "farm" | "noclaim")
const creditTracked = new Map();
// hostId -> Set of "response shape changed" texts already reported
const shapeSeen = new Map();
// hostId -> { signature, lastAlertAt, stale, missingImage, expectedId }
const buildTracked = new Map();
// hostId -> { pct, alerting, lastAlertAt }
const diskTracked = new Map();
let timer = null;
let started = false;

function key(hostId, container) {
  return hostId + ":" + container;
}

function tailHash(text) {
  return crypto
    .createHash("sha1")
    .update(text || "")
    .digest("hex");
}

function humanMs(ms) {
  const h = ms / 3600000;
  return h >= 1
    ? h.toFixed(1) + "h"
    : Math.max(1, Math.round(ms / 60000)) + "m";
}

async function checkContainer(host, container, now) {
  const k = key(host.id, container);
  let logs;
  try {
    logs = await hosts.dockerLogs(host, container, { tail: LOG_TAIL });
  } catch {
    return; // transient fetch failure — not a bot-health signal, skip this tick
  }

  const hash = tailHash(logs);
  const isCrashing = CRASH_PATTERNS.some((re) => re.test(logs));
  const oldBuild = isOldBuildLog(logs);
  let entry = tracked.get(k);
  const firstSighting = !entry;
  if (!entry) {
    entry = {
      hash,
      sameSince: now,
      stuckSince: null,
      crashing: isCrashing,
      oldBuild,
      lastCheckedAt: now,
      lastStuckAlertAt: 0,
      lastCrashAlertAt: 0,
      lastOldBuildAlertAt: 0,
    };
    tracked.set(k, entry);
  }
  // Visible from the very first tail, unlike silence — so no baseline needed.
  entry.oldBuild = oldBuild;
  if (oldBuild && now - (entry.lastOldBuildAlertAt || 0) > REMINDER_MS) {
    entry.lastOldBuildAlertAt = now;
    logEvent({
      category: "bots",
      action: "stale_build",
      actor: "healthMonitor",
      severity: "error",
      host: host.id,
      container,
      detail: "logs show the pre-July build's 'Progress: X/Y minutes' line",
    });
    await sendTelegram(
      "🧱 " +
        host.label +
        "/" +
        container +
        " is running an OLD bot build: its logs show \"Progress: X/Y minutes\" " +
        "(current builds print \"... minutes watched\"). That build watches " +
        "streams without ever being credited. Recreate it on " +
        FARM_IMAGE +
        " (Bots page rollout, or docker compose up -d --force-recreate " +
        container +
        ").",
    ).catch(() => {});
  }
  if (firstSighting) return; // nothing to compare against yet for silence

  entry.crashing = isCrashing;
  entry.lastCheckedAt = now;
  if (isCrashing && now - entry.lastCrashAlertAt > REMINDER_MS) {
    entry.lastCrashAlertAt = now;
    await sendTelegram(
      "🔴 " +
        host.label +
        "/" +
        container +
        " has an error in its logs (unhandled exception / fatal error). " +
        "Last " +
        LOG_TAIL +
        " lines tail:\n" +
        logs.slice(-500),
    ).catch(() => {});
  }

  if (hash !== entry.hash) {
    if (entry.stuckSince) {
      await sendTelegram(
        "✅ " +
          host.label +
          "/" +
          container +
          " is logging again (was silent for " +
          humanMs(now - entry.stuckSince) +
          ").",
      ).catch(() => {});
    }
    entry.hash = hash;
    entry.sameSince = now;
    entry.stuckSince = null;
    entry.lastStuckAlertAt = 0;
    return;
  }

  const silentFor = now - entry.sameSince;
  if (silentFor < STALE_MS) return;
  if (!entry.stuckSince) entry.stuckSince = entry.sameSince;
  if (now - entry.lastStuckAlertAt < REMINDER_MS) return;
  entry.lastStuckAlertAt = now;
  await sendTelegram(
    "⚠️ " +
      host.label +
      "/" +
      container +
      " has produced no new logs for " +
      humanMs(silentFor) +
      " while still running — looks stuck, possibly Twitch changed " +
      "something the bot can't handle (same pattern as the 1.2.4 " +
      "dropCurrentSession breakage). Last log line: " +
      (logs.trim().split("\n").pop() || "(empty)"),
  ).catch(() => {});
}

async function checkHost(host, now) {
  let states;
  try {
    states = await hosts.dockerPs(host);
  } catch (e) {
    return; // host unreachable — separate concern from bot health
  }
  const running = Object.keys(states).filter(
    (name) =>
      (name === "twitchbot" || /^twitchbotx\d+$/.test(name)) &&
      states[name].state === "running",
  );

  for (const container of running) {
    await checkContainer(host, container, now);
  }

  const seen = new Set(running.map((c) => key(host.id, c)));
  for (const k of Array.from(tracked.keys())) {
    if (k.startsWith(host.id + ":") && !seen.has(k)) tracked.delete(k);
  }
}

// --- thread-decay helpers (pure; exported for unit tests) -----------------

// Reverse of routes/botConfigRoutes.js containerForFile: map a container name
// back to the config file backing it. "twitchbot" -> config.json;
// "twitchbotx<N>" -> config_<NN>.json, zero-padded to two digits for N < 10
// (config_02.json), left as-is for N >= 10 (config_22.json).
function fileForContainer(container) {
  if (container === "twitchbot") return "config.json";
  const m = /^twitchbotx(\d+)$/.exec(container);
  if (!m) return null;
  return "config_" + String(parseInt(m[1], 10)).padStart(2, "0") + ".json";
}

// Count enabled watch-seats in a config's TwitchUsers. "Enabled !== false"
// mirrors botFactory.usedSeats: an account occupies a thread unless explicitly
// switched off (a disabled account has Enabled:false; anything else counts).
function enabledSeats(configText) {
  const data = JSON.parse(configText);
  const users =
    data &&
    data.TwitchSettings &&
    Array.isArray(data.TwitchSettings.TwitchUsers)
      ? data.TwitchSettings.TwitchUsers
      : [];
  return users.filter((u) => u && u.Enabled !== false);
}

function countEnabled(configText) {
  return enabledSeats(configText).length;
}

// Distinct account usernames that appear in a log blob. TwitchDropsBot prefixes
// every per-account line with "[TwitchUser - <login>]", so the set of logins
// seen in a recent window is the set of accounts whose threads are still alive.
const _userRe = /TwitchUser - ([A-Za-z0-9_]+)/g;
function countActiveUsernames(logText) {
  const seen = new Set();
  _userRe.lastIndex = 0;
  let m;
  while ((m = _userRe.exec(logText || "")) !== null) seen.add(m[1]);
  return seen.size;
}

// A container is "decayed" only when ALL hold: enough seats to reason about
// (>= DECAY_MIN_ENABLED), a big proportional drop (active/enabled below
// DECAY_RATIO), AND a big absolute gap (enabled - active >= DECAY_MIN_GAP).
// Requiring all three keeps small pools and near-full bots quiet.
function isDecayed({ enabled, active }) {
  if (!Number.isFinite(enabled) || !Number.isFinite(active)) return false;
  if (enabled < DECAY_MIN_ENABLED) return false;
  if (active / enabled >= DECAY_RATIO) return false;
  if (enabled - active < DECAY_MIN_GAP) return false;
  return true;
}

// Parse docker ps "Status" for a running container into an approximate uptime
// in ms. Examples: "Up 8 minutes", "Up About an hour", "Up 2 hours",
// "Up 3 days", "Up 45 seconds", optionally trailed by "(healthy)". Returns null
// when it can't be parsed (caller treats null as "unknown" and does NOT skip).
function parseUptimeMs(status) {
  if (!status) return null;
  const m = /^Up\s+(.+?)(?:\s+\((?:un)?healthy\))?$/i.exec(
    String(status).trim(),
  );
  if (!m) return null;
  const s = m[1].toLowerCase();
  if (/less than a second|a few seconds/.test(s)) return 1000;
  if (/about a minute/.test(s)) return 60 * 1000;
  if (/about an hour/.test(s)) return 60 * 60 * 1000;
  const num = /(\d+)\s*(second|minute|hour|day|week|month)/.exec(s);
  if (!num) return null;
  const mult = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000,
  }[num[2]];
  return mult ? parseInt(num[1], 10) * mult : null;
}

// --- per-bot log scan (one host round trip) --------------------------------
//
// The decay check used to pull `docker logs --since 6h --tail 2000` and count
// the distinct accounts in that. On 2026-09-29 contabo/twitchbotx44 wrote
// ~45,000 lines an hour (a GQL parse error's stack trace, ~1,100 times an
// hour), so 2,000 lines were the last 21 SECONDS: 23 of 132 accounts happened
// to print in them, the bot read as "decayed" and was restarted — while all
// 132 had logged in every one of the previous six hours. The count now runs ON
// the host over the whole window (one short summary per bot crosses the link),
// and a verdict needs the log to reach back DECAY_MIN_COVERAGE_MS.
//
// The same pass reports what such a flood is: TwitchDropsBot's GQL parse
// failures ("JsonException ... Path: $.data...") since the bot started — the
// Plants on Fire campaign went unfarmed for hours behind exactly that — and
// the "Twitch response shape changed" warnings a tolerant build logs when it
// absorbs a new shape.
//
// And it measures watch credit (see "Watch credit" above): for each account,
// between two consecutive "N/M minutes watched" lines of the same drop (same
// M, at most 3 minutes apart, the later one at or after `cs`), the seconds
// that passed count as watched and any rise of N as credited.
//
// Input: `docker logs -t` (docker's RFC3339 time on every line). `st` = the
// container's StartedAt (19 chars): parse errors from before a restart are
// history, not a current fault. `cs` = where the watch-credit window starts
// (19 chars; empty = the whole scanned window). POSIX awk only (mawk / gawk /
// BWK).
const LOG_SCAN_AWK = [
  "NR == 1 { first = substr($1, 1, 19) }",
  "{",
  '  who = ""',
  "  if (match($0, /TwitchUser - [A-Za-z0-9_]+/)) { who = substr($0, RSTART + 13, RLENGTH - 13); u[who] = 1 }",
  '  if (who != "" && match($0, /[0-9]+\\/[0-9]+ minutes watched/)) {',
  '    split(substr($0, RSTART, RLENGTH), mw, "/"); cur = mw[1] + 0; tot = mw[2] + 0',
  "    ts = substr($1, 1, 19); day = substr(ts, 1, 10)",
  "    sec = substr(ts, 12, 2) * 3600 + substr(ts, 15, 2) * 60 + substr(ts, 18, 2)",
  "    if ((who in lc) && lt[who] == tot && ts >= cs) {",
  "      gap = sec - ls[who]; if (ld[who] != day) gap += 86400",
  "      if (gap > 0 && gap <= 180) { ws += gap; wu[who] = 1; if (cur > lc[who]) wg += cur - lc[who] }",
  "    }",
  "    lc[who] = cur; lt[who] = tot; ls[who] = sec; ld[who] = day",
  "  }",
  "  if (substr($1, 1, 19) >= st) {",
  '    if (index($0, "JsonException")) {',
  "      j++",
  '      if (match($0, /Path: [^ |]+/)) { p = substr($0, RSTART + 6, RLENGTH - 6); gsub(/\\[[0-9]+\\]/, "[N]", p); jp[p]++ }',
  "    }",
  '    if (index($0, "Twitch response shape changed")) {',
  '      t = $0; sub(/^.*Twitch response shape changed/, "", t); gsub(/\\|/, "/", t)',
  "      if (!(t in sc) && ns < 10) { sc[t] = 1; ns++ }",
  "    }",
  "  }",
  "}",
  "END {",
  "  n = 0; for (k in u) n++",
  '  print "FIRST|" first; print "USERS|" n; print "JSON|" (j + 0)',
  "  nw = 0; for (k in wu) nw++",
  '  print "CREDIT|" (ws + 0) "|" (wg + 0) "|" nw',
  '  for (k in jp) print "JPATH|" jp[k] "|" k',
  '  for (k in sc) print "SHAPE|" k',
  '  for (k in u) print "USER|" k',
  "}",
].join("\n");

function logScanScript(containers, window = DECAY_WINDOW, creditWindowMin = CREDIT_WINDOW_MIN) {
  const shq = hosts.shq;
  const scans = containers
    .filter((c) => /^[A-Za-z0-9_.-]+$/.test(c))
    .map(
      (c) =>
        "c=" + shq(c) + "; " +
        "st=$(docker inspect -f '{{.State.StartedAt}}' \"$c\" 2>/dev/null | cut -c1-19); " +
        "echo \"SCAN|$c|$st\"; " +
        "docker logs -t --since " + shq(window) + " \"$c\" 2>&1 | awk -v st=\"$st\" -v cs=\"$cs\" " + shq(LOG_SCAN_AWK) + "; " +
        "echo \"END|$c\"",
    );
  if (!scans.length) return "";
  // A host whose `date` cannot do this leaves cs empty: credit is then
  // measured over the whole scanned window instead of failing the scan.
  const minutes = Math.max(1, Math.round(Number(creditWindowMin) || CREDIT_WINDOW_MIN));
  const cs = "cs=$(date -u -d '-" + minutes + " minutes' +%Y-%m-%dT%H:%M:%S 2>/dev/null)";
  return [cs, ...scans].join("; ");
}

// Pure parser for logScanScript's output (unit-tested).
function parseLogScan(stdout) {
  const out = {};
  let cur = null;
  for (const raw of String(stdout || "").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SCAN|")) {
      const [, c, st] = line.split("|");
      cur = out[c] = {
        startedAt: st || "",
        first: "",
        active: 0,
        users: [],
        jsonErrors: 0,
        jsonPaths: [],
        shapes: [],
        watchedSec: 0,
        creditedMin: 0,
        watchers: 0,
      };
      continue;
    }
    if (line.startsWith("END|")) {
      cur = null;
      continue;
    }
    if (!cur) continue;
    const [kind, a, ...rest] = line.split("|");
    if (kind === "FIRST") cur.first = a || "";
    else if (kind === "USERS") cur.active = Number(a) || 0;
    else if (kind === "USER" && a) cur.users.push(a.toLowerCase());
    else if (kind === "JSON") cur.jsonErrors = Number(a) || 0;
    else if (kind === "CREDIT") {
      cur.watchedSec = Number(a) || 0;
      cur.creditedMin = Number(rest[0]) || 0;
      cur.watchers = Number(rest[1]) || 0;
    }
    else if (kind === "JPATH") cur.jsonPaths.push({ count: Number(a) || 0, path: rest.join("|") });
    else if (kind === "SHAPE") cur.shapes.push([a, ...rest].join("|").trim());
  }
  for (const c of Object.values(out)) c.jsonPaths.sort((x, y) => y.count - x.count);
  return out;
}

// How far back the scanned log reaches, or null when it had no lines.
function logCoverageMs(scan, now) {
  const t = scan && scan.first ? Date.parse(scan.first + "Z") : NaN;
  return Number.isFinite(t) ? now - t : null;
}

// --- GQL parse errors + absorbed shape changes -----------------------------

async function checkParseErrors(host, container, scan, now) {
  const k = key(host.id, container);
  let entry = parseTracked.get(k);
  if (!entry) {
    entry = { lastAlertAt: 0, alerting: false };
    parseTracked.set(k, entry);
  }
  entry.jsonErrors = scan.jsonErrors;
  entry.topPath = (scan.jsonPaths[0] || {}).path || "";
  const head = host.label + "/" + container;
  if (scan.jsonErrors < PARSE_ERR_MIN) {
    if (entry.alerting) {
      entry.alerting = false;
      await sendTelegram("✅ " + head + " no longer logs Twitch GQL parse errors.").catch(() => {});
    }
    return;
  }
  entry.alerting = true;
  if (now - entry.lastAlertAt < REMINDER_MS) return;
  entry.lastAlertAt = now;
  const paths = scan.jsonPaths
    .slice(0, 2)
    .map((p) => p.path + " ×" + p.count)
    .join("; ");
  logEvent({
    category: "bots",
    action: "gql_parse_errors",
    actor: "healthMonitor",
    severity: "error",
    host: host.id,
    container,
    count: scan.jsonErrors,
    detail: (paths || "no path in the error").slice(0, 300),
  });
  await sendTelegram(
    "🧩 " + head + ": " + scan.jsonErrors + " Twitch GQL parse errors since it started" +
      (paths ? " (" + paths + ")" : "") +
      ". The bot cannot read part of Twitch's response, so whatever sits behind it — a campaign, " +
      "an inventory — is skipped, not farmed (how Plants on Fire went unfarmed on 2026-09-29). " +
      "Fix: roll out a bot build that tolerates the new shape (Bots page).",
  ).catch(() => {});
}

async function alertNewShapes(host, items) {
  let seen = shapeSeen.get(host.id);
  if (!seen) {
    seen = new Set();
    shapeSeen.set(host.id, seen);
  }
  const fresh = [];
  for (const it of items) {
    if (!it.text || seen.has(it.text)) continue;
    seen.add(it.text);
    fresh.push(it);
  }
  if (!fresh.length) return;
  for (const it of fresh) {
    logEvent({
      category: "bots",
      action: "gql_shape_changed",
      actor: "healthMonitor",
      severity: "warn",
      host: host.id,
      container: it.container,
      detail: it.text.slice(0, 300),
    });
  }
  await sendTelegram(
    "🧩 " + host.label + ": Twitch changed a GQL response shape and the bot absorbed it — nothing is " +
      "broken yet: " +
      fresh
        .slice(0, 5)
        .map((it) => it.text + " [" + it.container + "]")
        .join("; ") +
      ". Worth a look before a change like this lands on a field the bot needs.",
  ).catch(() => {});
}

// --- watch credit -----------------------------------------------------------

// No-claim bots (utils/noclaimFleet.js) run their own containers next to the
// farm bots; they watch the same way and are measured as their own farm.
function isNoClaimBot(name) {
  return /^noclaim-bot-[A-Za-z0-9_-]+$/.test(name);
}

// Add up the per-bot watch-credit figures of one farm on one host.
function sumCredit(scans) {
  const total = { watchedSec: 0, creditedMin: 0, watchers: 0, bots: 0 };
  for (const scan of scans) {
    if (!scan) continue;
    total.watchedSec += scan.watchedSec || 0;
    total.creditedMin += scan.creditedMin || 0;
    total.watchers += scan.watchers || 0;
    if (scan.watchers) total.bots++;
  }
  return total;
}

// Pure: "ok" | "not_credited" | "inconclusive" (too little watching to say).
function creditVerdict({ watchedSec, creditedMin, watchers }) {
  const watchedMin = Math.round((watchedSec || 0) / 60);
  const ratio = watchedMin > 0 ? (creditedMin || 0) / watchedMin : null;
  let verdict = "ok";
  if (watchedMin < CREDIT_MIN_MINUTES || (watchers || 0) < CREDIT_MIN_WATCHERS) verdict = "inconclusive";
  else if (ratio < CREDIT_RATIO) verdict = "not_credited";
  return { verdict, watchedMin, ratio };
}

const CREDIT_FARMS = { farm: "farm bots", noclaim: "no-claim bots" };

async function checkCredit(host, farm, total, now) {
  const k = key(host.id, farm);
  let entry = creditTracked.get(k);
  if (!entry) {
    entry = { lastAlertAt: 0, alerting: false };
    creditTracked.set(k, entry);
  }
  const { verdict, watchedMin, ratio } = creditVerdict(total);
  Object.assign(entry, {
    verdict,
    watchedMin,
    creditedMin: total.creditedMin,
    watchers: total.watchers,
    bots: total.bots,
    ratio,
    at: now,
  });
  // Too little watching to judge: an open alarm stays open, nothing is cleared.
  if (verdict === "inconclusive") return;

  const head = host.label + " " + CREDIT_FARMS[farm];
  const stat =
    total.creditedMin + " of " + watchedMin + " watched minutes credited (" + Math.round(ratio * 100) + "%) across " +
    total.watchers + " accounts on " + total.bots + " bots in the last " + CREDIT_WINDOW_MIN + " min";

  if (verdict === "ok") {
    if (!entry.alerting) return;
    entry.alerting = false;
    logEvent({
      category: "bots",
      action: "watch_credited_again",
      actor: "healthMonitor",
      severity: "info",
      host: host.id,
      detail: (CREDIT_FARMS[farm] + ": " + stat).slice(0, 300),
    });
    await sendTelegram("✅ " + head + ": Twitch is crediting watch time again — " + stat + ".").catch(() => {});
    return;
  }

  entry.alerting = true;
  if (now - entry.lastAlertAt < REMINDER_MS) return;
  entry.lastAlertAt = now;
  logEvent({
    category: "bots",
    action: "watch_not_credited",
    actor: "healthMonitor",
    severity: "error",
    host: host.id,
    detail: (CREDIT_FARMS[farm] + ": " + stat).slice(0, 300),
  });
  await sendTelegram(
    "🕳️ " + head + " are watching but Twitch credits almost nothing: " + stat + ". The bots look healthy " +
      "(running, logging, no errors) — restarting them will not help. Last time (2026-10-07) Twitch had " +
      "changed what counts as watching and every bot earned nothing for 18 hours. Check whether the other " +
      "hosts say the same, then the bot's watch code (WatchRequest.cs in the fork) against what other drop " +
      "miners changed.",
  ).catch(() => {});
}

// No-claim bots get their own short scan: only the watch-credit figures are
// used, so the log does not need to reach back the decay window.
async function creditScanNoClaim(host, states, now) {
  const running = Object.keys(states).filter(
    (name) => isNoClaimBot(name) && states[name].state === "running",
  );
  if (!running.length) {
    creditTracked.delete(key(host.id, "noclaim"));
    return;
  }
  let scans;
  try {
    const { stdout } = await hosts.runShell(
      host,
      logScanScript(running, CREDIT_WINDOW_MIN + 10 + "m"),
      { timeout: LOG_SCAN_TIMEOUT_MS },
    );
    scans = parseLogScan(stdout);
  } catch {
    return; // scan failed — no verdict
  }
  await checkCredit(host, "noclaim", sumCredit(running.map((c) => scans[c])), now);
}

// --- thread-decay scan ----------------------------------------------------

// farmHandover stamps the buyer's end date on each individual order account.
// The operator holder also parks unsold stock, so only a delivered, unexpired
// order seat qualifies there. For direct renters both windows must be live:
// accessStart/accessEnd (renters.js) and farmUntil/farmEndedAt (renterExpiry).
// Null bounds are open. The config is authoritative for the enabled threads.
async function livePaidLogins(hostId, now) {
  const FarmServiceOrder = require("../models/FarmServiceOrder");
  const Renter = require("../models/Renter");
  const RenterAccount = require("../models/RenterAccount");
  const { OPERATOR_HOLDER_USERNAME } = require("./renters");
  const at = new Date(now);
  const liveOrderSeat = { "accounts.farmUntil": { $gt: at } };
  // One aggregate per Docker host. Only projected plain objects cross the wire.
  const rows = await FarmServiceOrder.aggregate([
    { $match: { state: "delivered", ...liveOrderSeat } },
    { $unwind: "$accounts" },
    { $match: liveOrderSeat },
    { $project: { _id: 0, login: "$accounts.login", market: 1, orderId: 1 } },
    { $unionWith: {
      coll: Renter.collection.name,
      pipeline: [
        { $match: {
          usernameLower: { $ne: OPERATOR_HOLDER_USERNAME },
          status: "active", botStoppedAt: null,
          $and: [
            { $or: [{ accessStart: null }, { accessStart: { $lte: at } }] },
            { $or: [{ accessEnd: null }, { accessEnd: { $gt: at } }] },
          ],
        } },
        { $lookup: {
          from: RenterAccount.collection.name, localField: "_id", foreignField: "renter",
          pipeline: [
            { $match: {
              host: hostId, farmEndedAt: null,
              $or: [{ farmUntil: null }, { farmUntil: { $gt: at } }],
            } },
            { $project: { _id: 0, login: 1 } },
          ],
          as: "seats",
        } },
        { $unwind: "$seats" },
        { $project: { _id: 0, login: "$seats.login", leaseId: "$_id" } },
      ],
    } },
  ]);
  const paid = new Map();
  for (const row of rows) {
    const login = String(row.login || "").trim().toLowerCase();
    if (!login || (row.leaseId && paid.has(login))) continue;
    paid.set(login, {
      source: row.leaseId ? "Direct lease" : (row.market || "eldorado") + " order",
      id: String(row.leaseId || row.orderId).slice(0, 8),
    });
  }
  return paid;
}

function lowerLogins(logins) {
  return new Set(Array.from(logins, (s) => String(s || "").trim().toLowerCase()).filter(Boolean));
}

function paidSilentVerdict({
  enabledLogins, activeUsers, paidLogins, uptimeMs, coverageMs, state = {}, now,
  mode = PAID_SILENT_ACTION,
}) {
  const none = (reason) => ({ action: "none", silent: [], reason });
  if (!Number.isFinite(uptimeMs) || uptimeMs < PAID_SILENT_MIN_UPTIME_MS) return none("uptime");
  if (!Number.isFinite(coverageMs) || coverageMs < PAID_SILENT_MIN_COVERAGE_MS) return none("coverage");
  // StartedAt covers restarts by other tools as well as either monitor path.
  if (uptimeMs < PAID_SILENT_COOLDOWN_MS ||
      (state.lastRestartAt != null && now - state.lastRestartAt < PAID_SILENT_COOLDOWN_MS)) {
    return none("cooldown");
  }
  const active = lowerLogins(activeUsers);
  const paid = lowerLogins(paidLogins);
  const silent = [...lowerLogins(enabledLogins)].filter((s) => paid.has(s) && !active.has(s)).sort();
  if (!silent.length) return none("healthy");

  const restarted = new Set(state.restartedLogins);
  if (silent.some((s) => restarted.has(s))) {
    const reminded = state.lastPersistentAlertAt != null && now - state.lastPersistentAlertAt < 24 * HOUR_MS;
    return { action: reminded ? "none" : "alert", silent, reason: "still silent after restart" };
  }
  if (mode === "restart") return { action: "restart", silent, reason: "paid threads silent" };
  const action = state.lastAlertAt != null && now - state.lastAlertAt < REMINDER_MS ? "none" : "alert";
  return { action, silent, reason: "alert-only mode" };
}

function paidSilentMessage(host, container, silent, paid, outcome) {
  const count = silent.length;
  const head = host.label + "/" + container + " — " + count + " paid account" + (count === 1 ? "" : "s") +
    " silent in " + DECAY_WINDOW + ". " + outcome + ". Drop progress is kept by Twitch.";
  const sources = new Map();
  for (const login of silent) {
    const { source, id } = paid.get(login);
    if (!sources.has(source)) sources.set(source, []);
    sources.get(source).push({ login: /^[a-z0-9_]+$/.test(login) ? login : "[invalid login]", id });
  }
  function format(includeLogins) {
    const lines = [head];
    for (const [source, accounts] of sources) {
      const refs = accounts.map(({ login, id }) => includeLogins ? login + " (" + id + ")" : id);
      lines.push(source + " — " + refs.join(", "));
    }
    return lines.join("\n");
  }
  const detail = format(true);
  // For a full farm keep every account's order reference in one Telegram.
  return detail.length <= 4096 ? detail : format(false);
}

async function checkPaidSilent(host, container, seats, scan, paid, now) {
  const k = key(host.id, container);
  const entry = paidSilentTracked.get(k) || {};
  const verdict = paidSilentVerdict({
    enabledLogins: seats.filter((u) => u.Enabled === true).map((u) => u.Login),
    activeUsers: scan.users, paidLogins: paid.keys(),
    uptimeMs: now - Date.parse(scan.startedAt + "Z"), coverageMs: logCoverageMs(scan, now),
    state: entry, now,
  });
  const { silent, reason } = verdict;
  if (reason === "healthy") {
    delete entry.restartedLogins;
    delete entry.lastAlertAt;
  }
  // Retire individual restart latches only on a conclusive judgment. A
  // recovered login can then warrant a fresh restart if it dies again later.
  if (silent.length && entry.restartedLogins) {
    entry.restartedLogins = entry.restartedLogins.filter((s) => silent.includes(s));
  }
  if (verdict.action === "none") return;
  paidSilentTracked.set(k, entry);
  let action = verdict.action;
  let outcome = "Alert only";
  if (action === "restart") {
    try {
      await hosts.dockerContainer(host, "restart", container);
      entry.lastRestartAt = now;
      entry.restartedLogins = silent;
      outcome = "Container restarted";
    } catch {
      action = "alert";
      outcome = "Container restart failed";
    }
  } else if (reason === "still silent after restart") {
    entry.lastPersistentAlertAt = now;
    outcome = "Still silent after a restart, probably a dead token or a config problem";
  } else {
    entry.lastAlertAt = now;
  }
  const detail = paidSilentMessage(host, container, silent, paid, outcome);
  logEvent({
    category: "bots", action: "paid_silent_" + action, actor: "healthMonitor",
    severity: action === "restart" ? "warn" : "error", host: host.id, container, detail,
  });
  await sendTelegram(detail).catch(() => {});
}

async function checkDecay(host, container, psState, now, { scan, seats } = {}) {
  const k = key(host.id, container);

  // Settle guard: skip freshly (re)started containers. Their logs don't yet
  // span a full account cycle, and a just-restarted bot deserves time before
  // being judged again — this is what prevents restart loops.
  const uptimeMs = parseUptimeMs(psState && psState.status);
  if (uptimeMs != null && uptimeMs < DECAY_MIN_UPTIME_MS) return;

  // Enabled seats from the config backing this container.
  let enabled;
  try {
    const file = fileForContainer(container);
    if (!file) return;
    enabled = seats ? seats.length : countEnabled(await hosts.readFile(host, file));
  } catch {
    return; // missing / unreadable / unparseable config — no decay signal
  }
  if (enabled < DECAY_MIN_ENABLED) return; // cheap guard before the log pull

  // Distinct accounts active in the recent window.
  let active;
  let coverageMs = null;
  if (scan) {
    active = scan.active;
    coverageMs = logCoverageMs(scan, now);
    if (coverageMs == null || coverageMs < DECAY_MIN_COVERAGE_MS) {
      // Too little history to judge either way — never a restart.
      const e = decayTracked.get(k) || { lastAlertAt: 0, lastActionAt: 0 };
      Object.assign(e, { enabled, active, coverageMs, inconclusive: true });
      decayTracked.set(k, e);
      return;
    }
  } else {
    // Native hosts (botctl) have no time filter: capped tail only.
    try {
      const logs = await hosts.dockerLogs(host, container, {
        tail: DECAY_LOG_CAP,
        since: DECAY_WINDOW,
      });
      active = countActiveUsernames(logs);
    } catch {
      return; // log pull failed — skip this scan, not a decay signal
    }
  }

  let entry = decayTracked.get(k);
  if (!entry) {
    entry = { lastAlertAt: 0, lastActionAt: 0 };
    decayTracked.set(k, entry);
  }
  entry.enabled = enabled;
  entry.active = active;
  entry.coverageMs = coverageMs;
  entry.inconclusive = false;

  if (!isDecayed({ enabled, active })) return;
  if (now - entry.lastAlertAt < REMINDER_MS) return; // cooldown
  entry.lastAlertAt = now;

  const pct = Math.round((active / enabled) * 100);
  const head = host.label + "/" + container;
  const stat =
    "only " +
    active +
    "/" +
    enabled +
    " accounts (" +
    pct +
    "%) logged activity in the last " +
    DECAY_WINDOW;

  if (DECAY_ACTION === "restart") {
    let restarted = false;
    try {
      await hosts.dockerContainer(host, "restart", container);
      restarted = true;
      entry.lastActionAt = now;
    } catch {
      // fall through and alert about the failed auto-heal
    }
    logEvent({
      category: "bots",
      action: "stall_restart",
      actor: "healthMonitor",
      severity: restarted ? "warn" : "error",
      host: host.id,
      container,
      detail: stat + (restarted ? " — auto-restarted" : " — auto-restart FAILED"),
    });
    await sendTelegram(
      (restarted ? "🔄 " : "🔴 ") +
        head +
        " thread decay: " +
        stat +
        ". " +
        (restarted
          ? "Auto-restarted to re-spin the dead watch threads — drop progress is tracked server-side, so nothing is lost."
          : "Auto-restart FAILED; restart it manually: docker restart " +
            container +
            "."),
    ).catch(() => {});
    return restarted;
  } else {
    logEvent({
      category: "bots",
      action: "stall_detected",
      actor: "healthMonitor",
      severity: "warn",
      host: host.id,
      container,
      detail: stat,
    });
    await sendTelegram(
      "⚠️ " +
        head +
        " thread decay: " +
        stat +
        " while the container is still running — its per-account watch threads " +
        "are dying off without respawning. Fix: docker restart " +
        container +
        " (re-spins every thread; Twitch tracks drop progress server-side, so " +
        "nothing is lost). Set BOT_DECAY_ACTION=restart to auto-heal.",
    ).catch(() => {});
  }
}

async function decayScanHost(host, now) {
  let states;
  try {
    states = await hosts.dockerPs(host);
  } catch {
    return; // host unreachable — not a decay signal
  }
  const running = Object.keys(states).filter(
    (name) => isFarmBot(name) && states[name].state === "running",
  );
  // Forget containers that are no longer running so their cooldowns reset.
  const seen = new Set(running.map((c) => key(host.id, c)));
  for (const m of [decayTracked, parseTracked]) {
    for (const k of Array.from(m.keys())) {
      if (k.startsWith(host.id + ":") && !seen.has(k)) m.delete(k);
    }
  }
  const prefix = host.id + ":";
  for (const k of paidSilentTracked.keys()) {
    if (k.startsWith(prefix) && !Object.hasOwn(states, k.slice(prefix.length))) paidSilentTracked.delete(k);
  }
  if (DECAY_ENABLED && CREDIT_ENABLED && host.runtime !== "native") {
    await creditScanNoClaim(host, states, now).catch(() => {});
  }
  if (!running.length) {
    creditTracked.delete(key(host.id, "farm"));
    return;
  }
  if (host.runtime === "native") {
    if (!DECAY_ENABLED) return;
    for (const container of running) {
      await checkDecay(host, container, states[container], now).catch(() => {});
    }
    return;
  }
  // One round trip for every config, one for every bot's log summary.
  let configs = {};
  try {
    configs = await hosts.readFiles(host, running.map(fileForContainer).filter(Boolean));
  } catch {
    configs = {};
  }
  let scans;
  try {
    const { stdout } = await hosts.runShell(host, logScanScript(running, DECAY_WINDOW), {
      timeout: LOG_SCAN_TIMEOUT_MS,
    });
    scans = parseLogScan(stdout);
  } catch {
    return; // log scan failed — not a decay or parse signal
  }
  let paid;
  if (PAID_SILENT_ENABLED) {
    try {
      paid = await livePaidLogins(host.id, now);
    } catch {
      console.error("[botHealthMonitor] paid window lookup failed for " + host.id);
    }
  }
  const shapes = [];
  for (const container of running) {
    const scan = scans[container];
    if (!scan) continue;
    if (DECAY_ENABLED) {
      await checkParseErrors(host, container, scan, now).catch(() => {});
      for (const text of scan.shapes) shapes.push({ container, text });
    }
    const file = fileForContainer(container);
    const f = configs[file];
    let seats;
    try {
      seats = enabledSeats(f && f.ok ? f.text : await hosts.readFile(host, file));
    } catch {
      continue;
    }
    if (DECAY_ENABLED) {
      const restarted = await checkDecay(host, container, states[container], now, { scan, seats }).catch(() => false);
      if (restarted) continue;
    }
    if (paid && scan.users.length === scan.active) {
      await checkPaidSilent(host, container, seats, scan, paid, now);
    }
  }
  if (shapes.length) await alertNewShapes(host, shapes).catch(() => {});
  if (DECAY_ENABLED && CREDIT_ENABLED) {
    await checkCredit(host, "farm", sumCredit(running.map((c) => scans[c])), now).catch(() => {});
  }
}

// --- stale-build + disk helpers (pure; exported for unit tests) -----------

function isOldBuildLog(logText) {
  return OLD_BUILD_PATTERN.test(logText || "");
}

// Farm bots are the compose-managed "twitchbot" / "twitchbotx<N>" containers.
// No-claim bots and one-off containers (the updater's testrun) are not.
function isFarmBot(name) {
  return name === "twitchbot" || /^twitchbotx\d+$/.test(name);
}

// Parse `docker inspect -f '{{.Name}}|{{.Image}}|{{.State.Status}}'` output.
function parseBotImages(stdout) {
  const rows = [];
  for (const line of String(stdout || "").split("\n")) {
    const parts = line.trim().split("|");
    if (parts.length < 3 || !parts[0]) continue;
    rows.push({
      name: parts[0].replace(/^\//, ""),
      imageId: parts[1],
      status: parts[2],
    });
  }
  return rows;
}

// Farm bots whose image is not the host's current farm image (by id, so a
// retag or rollout is compared on content, not on the name it was created
// with). Returns [] when the expected id is unknown — that case is reported
// separately as a missing image, never as "every bot is stale".
function staleBuilds(rows, expectedId) {
  if (!expectedId) return [];
  return rows
    .filter((r) => isFarmBot(r.name) && r.imageId && r.imageId !== expectedId)
    .map((r) => ({ name: r.name, running: r.status === "running" }))
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
}

// The one image id every farm bot on the host runs, or "" when they differ or
// there are none. When the farm tag goes missing, this is the build the bots
// are still on — and the id to put the tag back on, if it is a farm build.
function sharedImageId(rows) {
  const ids = new Set(
    rows.filter((r) => isFarmBot(r.name) && r.imageId).map((r) => r.imageId),
  );
  return ids.size === 1 ? Array.from(ids)[0] : "";
}

// Docker's 12-character short form of "sha256:<hex>", accepted by docker tag.
function shortImageId(id) {
  return String(id || "").replace(/^sha256:/, "").slice(0, 12);
}

function diskPct(stats) {
  if (!stats || !stats.diskTotal || stats.diskUsed == null) return null;
  return Math.round((stats.diskUsed / stats.diskTotal) * 1000) / 10;
}

// One read per host (never a per-container SSH loop): the expected image id
// plus every farm-bot container's image id and state.
// Why this image id may carry the farm tag: the id the tag pointed at on this
// host before it vanished, or another host's live farm tag. "" = no proof — a
// stale Docker Hub pull looks exactly like a farm build from the outside.
function farmBuildProof(hostId, id, prev) {
  if (!id) return "";
  if (prev && prev.lastFarmId === id) {
    return "the build " + FARM_IMAGE + " pointed at before it disappeared";
  }
  for (const [otherId, e] of buildTracked) {
    if (otherId !== hostId && e.expectedId === id) {
      return "the same build as " + FARM_IMAGE + " on " + e.label;
    }
  }
  return "";
}

const FULL_IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
// One Telegram per host per day about automatic restores; every restore is
// still logged as a SystemEvent.
const RESTORE_TELL_MS = 24 * 60 * 60 * 1000;
const restoreToldAt = new Map();

// `docker tag <id> twitchbot-farm:latest`, then read the tag back. True only
// when it now resolves to exactly `id`.
async function restoreFarmTag(host, id) {
  if (!FULL_IMAGE_ID.test(String(id || ""))) return false;
  try {
    const r = await hosts.runShell(
      host,
      "docker tag " + hosts.shq(id) + " " + hosts.shq(FARM_IMAGE) +
        " && docker image inspect -f '{{.Id}}' " + hosts.shq(FARM_IMAGE),
      { timeout: 30000 },
    );
    return String((r && r.stdout) || "").trim() === id;
  } catch {
    return false;
  }
}

async function buildScanHost(host, now) {
  if (host.runtime === "native") return; // no docker images to compare
  const script =
    "echo \"EXPECTED $(docker image inspect -f '{{.Id}}' " +
    hosts.shq(FARM_IMAGE) +
    ' 2>/dev/null)"; ' +
    "ids=$(docker ps -aq --filter name=twitchbot); " +
    '[ -n "$ids" ] && docker inspect -f ' +
    "'{{.Name}}|{{.Image}}|{{.State.Status}}' $ids; true";
  let out;
  try {
    out = (await hosts.runShell(host, script, { timeout: 60000 })).stdout || "";
  } catch {
    return; // host unreachable — not a build signal
  }
  const lines = out.split("\n");
  const expLine = lines.find((l) => l.startsWith("EXPECTED")) || "";
  let expectedId = expLine.replace(/^EXPECTED\s*/, "").trim();
  const rows = parseBotImages(
    lines.filter((l) => !l.startsWith("EXPECTED")).join("\n"),
  );
  const prev = buildTracked.get(host.id) || { signature: "", lastAlertAt: 0 };
  let missingImage = !expectedId && rows.some((r) => isFarmBot(r.name));
  // Put a vanished tag back when it is PROVEN to be the farm build. On the
  // main server the tag keeps disappearing on its own: 2026-09-27 05:28:56
  // UTC docker logged `untag twitchbot-farm:latest` two seconds after the
  // hosting provider's agent.service restarted (it restarts ~daily), and the
  // 09-23 loss sits next to another agent restart. Nothing of ours removes it.
  // The re-tag is the exact one-liner the alert below would ask a human for,
  // under the same proof, and it restarts nothing.
  let restoredFrom = "";
  if (missingImage && process.env.BOT_FARM_TAG_AUTORESTORE !== "0") {
    const id = sharedImageId(rows);
    const proof = farmBuildProof(host.id, id, prev);
    if (proof && (await restoreFarmTag(host, id))) {
      expectedId = id;
      missingImage = false;
      restoredFrom = proof;
    }
  }
  const stale = staleBuilds(rows, expectedId);
  const signature =
    (missingImage ? "MISSING;" : "") +
    stale.map((s) => s.name + (s.running ? "*" : "")).join(",");

  const entry = {
    signature,
    lastAlertAt: prev.lastAlertAt,
    stale,
    missingImage,
    expectedId,
    // Last id the farm tag was seen on here; outlives the tag being removed.
    lastFarmId: expectedId || prev.lastFarmId || "",
    label: host.label,
    checkedAt: now,
  };
  buildTracked.set(host.id, entry);

  if (restoredFrom) {
    logEvent({
      category: "bots",
      action: "farm_tag_restored",
      actor: "healthMonitor",
      severity: "warn",
      host: host.id,
      detail:
        FARM_IMAGE + " was missing; put back on " + shortImageId(expectedId) +
        " (" + restoredFrom + "). Nothing was restarted.",
    });
    const told = restoreToldAt.get(host.id) || 0;
    if (now - told >= RESTORE_TELL_MS) {
      restoreToldAt.set(host.id, now);
      await sendTelegram(
        "🧱 " + host.label + ": the " + FARM_IMAGE + " tag had gone from the host " +
          "again (it vanishes right after the hosting agent restarts) — put it back " +
          "automatically on " + shortImageId(expectedId) + ", the build every farm " +
          "bot here already runs. Nothing was restarted.",
      ).catch(() => {});
    }
  }

  if (!signature) {
    if (prev.signature) {
      await sendTelegram(
        "✅ " + host.label + ": every farm bot is on the current " + FARM_IMAGE + " build again.",
      ).catch(() => {});
    }
    return;
  }
  // Re-alert when the set of stale bots changes, else only as a reminder.
  if (signature === prev.signature && now - prev.lastAlertAt < REMINDER_MS) return;
  entry.lastAlertAt = now;

  const running = stale.filter((s) => s.running).map((s) => s.name);
  const parked = stale.filter((s) => !s.running).map((s) => s.name);
  const parts = [];
  let fix =
    "Fix: the Bots page rollout recreates running AND parked bots; for one " +
    "bot, docker compose up -d --force-recreate <bot>.";
  if (missingImage) {
    // 2026-09-23: a hand-run `docker rmi` took the tag off the server while
    // its 16 bots kept running the image under another name. Recreating a bot
    // cannot fix that (compose would try to pull the tag from Docker Hub), and
    // a rollout is a rebuild; putting the tag back is one command. Advise it
    // only with proof the bots' image IS a farm build — the tag's own id here
    // before it vanished, or another host's farm tag — never a stale pull.
    const id = sharedImageId(rows);
    const proof = farmBuildProof(host.id, id, prev);
    if (proof) {
      const n = rows.filter((r) => isFarmBot(r.name)).length;
      parts.push(
        "the " +
          FARM_IMAGE +
          " tag is gone, but all " +
          n +
          " farm bots here still run " +
          shortImageId(id) +
          " (" +
          proof +
          "), so nothing is down — only a farm bot created or recreated here " +
          "would fail to start",
      );
      fix = "Fix, no restart needed: docker tag " + shortImageId(id) + " " + FARM_IMAGE;
    } else {
      parts.push(
        "no local " +
          FARM_IMAGE +
          " image — any farm bot created or recreated here will fail to start",
      );
      fix = "Fix: build it with the Bots page rollout, which recreates running AND parked bots.";
    }
  }
  if (running.length) {
    parts.push(running.length + " RUNNING on an older build: " + running.join(", "));
  }
  if (parked.length) {
    parts.push(
      parked.length + " parked on an older build (they wake broken): " + parked.join(", "),
    );
  }
  logEvent({
    category: "bots",
    action: "stale_build",
    actor: "healthMonitor",
    severity: running.length || missingImage ? "error" : "warn",
    host: host.id,
    detail: parts.join("; "),
  });
  await sendTelegram("🧱 " + host.label + ": " + parts.join(". ") + ". " + fix).catch(() => {});
}

async function diskCheckHost(host, now) {
  let stats;
  try {
    stats = await hosts.hostStats(host);
  } catch {
    return; // host unreachable — not a disk signal
  }
  const pct = diskPct(stats);
  if (pct == null) return;
  const prev = diskTracked.get(host.id) || { alerting: false, lastAlertAt: 0 };
  const entry = {
    pct,
    alerting: pct >= DISK_ALERT_PCT,
    lastAlertAt: prev.lastAlertAt,
    checkedAt: now,
  };
  diskTracked.set(host.id, entry);
  if (!entry.alerting) {
    if (prev.alerting) {
      await sendTelegram("✅ " + host.label + " disk is back to " + pct + "% used.").catch(() => {});
    }
    return;
  }
  if (prev.alerting && now - prev.lastAlertAt < REMINDER_MS) return;
  entry.lastAlertAt = now;
  logEvent({
    category: "bots",
    action: "disk_full",
    actor: "healthMonitor",
    severity: pct >= 95 ? "error" : "warn",
    host: host.id,
    detail: pct + "% used (" + host.dir + ")",
  });
  await sendTelegram(
    "💾 " +
      host.label +
      " disk is " +
      pct +
      "% full (" +
      host.dir +
      "). At 100% every bot on this host loses the ability to write and " +
      "farming stops. Usual cause is a runaway container log; find it with: " +
      "sudo du -ah /var/lib/docker/containers | sort -rh | head",
  ).catch(() => {});
}

async function tick() {
  state.lastTickAt = new Date();
  if (state.enabled) {
    const now = Date.now();
    try {
      for (const h of hosts.listHosts()) {
        await checkHost(hosts.resolveHost(h.id), now);
      }
      state.lastError = "";
    } catch (e) {
      state.lastError = e.message || String(e);
    }
    // Thread-decay pass runs on its own slower cadence (a 6h-window log pull
    // per container is heavier than the silence tail, and decay is a
    // slow-moving signal), independent of the per-tick silence/crash checks.
    if ((DECAY_ENABLED || PAID_SILENT_ENABLED) && now - state.lastDecayAt >= DECAY_INTERVAL_MS) {
      state.lastDecayAt = now;
      try {
        for (const h of hosts.listHosts()) {
          await decayScanHost(hosts.resolveHost(h.id), now);
        }
      } catch (e) {
        state.lastError = e.message || String(e);
      }
    }
    // Stale-build + disk pass: hourly, one cheap read per host. These catch
    // the two silent failures that stopped rent/auto farming for days in
    // 2026-09 (an old image that no longer accrues progress, and a host disk
    // at 100%) — both look like "bot is up, just not farming" otherwise.
    if (BUILD_ENABLED && now - state.lastBuildScanAt >= BUILD_INTERVAL_MS) {
      state.lastBuildScanAt = now;
      for (const h of hosts.listHosts()) {
        const host = hosts.resolveHost(h.id);
        try {
          await buildScanHost(host, now);
          await diskCheckHost(host, now);
        } catch (e) {
          state.lastError = e.message || String(e);
        }
      }
    }
  }
  schedule(CHECK_INTERVAL_MS);
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(tick, ms);
}

function start() {
  if (started) return;
  started = true;
  schedule(30000); // let boot settle first
}

function status() {
  return {
    enabled: state.enabled,
    lastTickAt: state.lastTickAt,
    lastError: state.lastError,
    checkIntervalMs: CHECK_INTERVAL_MS,
    staleMs: STALE_MS,
    containers: Array.from(tracked.entries()).map(([k, v]) => ({
      key: k,
      stuck: !!v.stuckSince,
      crashing: !!v.crashing,
      silentSince: new Date(v.sameSince).toISOString(),
      lastCheckedAt: v.lastCheckedAt
        ? new Date(v.lastCheckedAt).toISOString()
        : null,
    })),
    decay: {
      enabled: DECAY_ENABLED,
      action: DECAY_ACTION,
      intervalMs: DECAY_INTERVAL_MS,
      window: DECAY_WINDOW,
      ratio: DECAY_RATIO,
      minEnabled: DECAY_MIN_ENABLED,
      minGap: DECAY_MIN_GAP,
      lastScanAt: state.lastDecayAt
        ? new Date(state.lastDecayAt).toISOString()
        : null,
      containers: Array.from(decayTracked.entries()).map(([k, v]) => ({
        key: k,
        enabled: v.enabled,
        active: v.active,
        decayed: isDecayed({ enabled: v.enabled, active: v.active }),
        lastAlertAt: v.lastAlertAt
          ? new Date(v.lastAlertAt).toISOString()
          : null,
        lastActionAt: v.lastActionAt
          ? new Date(v.lastActionAt).toISOString()
          : null,
        coverageMin: v.coverageMs == null ? null : Math.round(v.coverageMs / 60000),
        inconclusive: !!v.inconclusive,
      })),
      minCoverageMs: DECAY_MIN_COVERAGE_MS,
    },
    parse: {
      minErrors: PARSE_ERR_MIN,
      containers: Array.from(parseTracked.entries()).map(([k, v]) => ({
        key: k,
        jsonErrors: v.jsonErrors || 0,
        topPath: v.topPath || "",
        alerting: !!v.alerting,
      })),
    },
    credit: {
      enabled: CREDIT_ENABLED,
      basis:
        "per host and farm: minutes N rose in the bots' own 'N/M minutes watched' lines over the minutes " +
        "accounts spent watching, last " + CREDIT_WINDOW_MIN + " min of the hourly log scan",
      windowMin: CREDIT_WINDOW_MIN,
      ratio: CREDIT_RATIO,
      minMinutes: CREDIT_MIN_MINUTES,
      minWatchers: CREDIT_MIN_WATCHERS,
      farms: Array.from(creditTracked.entries()).map(([k, v]) => ({
        key: k,
        verdict: v.verdict || "",
        watchedMin: v.watchedMin || 0,
        creditedMin: v.creditedMin || 0,
        creditedPct: v.ratio == null ? null : Math.round(v.ratio * 100),
        watchers: v.watchers || 0,
        bots: v.bots || 0,
        alerting: !!v.alerting,
        measuredAt: v.at ? new Date(v.at).toISOString() : null,
        lastAlertAt: v.lastAlertAt ? new Date(v.lastAlertAt).toISOString() : null,
      })),
    },
    build: {
      enabled: BUILD_ENABLED,
      image: FARM_IMAGE,
      intervalMs: BUILD_INTERVAL_MS,
      lastScanAt: state.lastBuildScanAt
        ? new Date(state.lastBuildScanAt).toISOString()
        : null,
      hosts: Array.from(buildTracked.entries()).map(([id, v]) => ({
        host: id,
        missingImage: !!v.missingImage,
        stale: v.stale || [],
      })),
    },
    disk: {
      alertPct: DISK_ALERT_PCT,
      hosts: Array.from(diskTracked.entries()).map(([id, v]) => ({
        host: id,
        pct: v.pct,
        alerting: !!v.alerting,
      })),
    },
  };
}

module.exports = {
  start,
  status,
  // Pure helpers exported for unit tests.
  fileForContainer,
  countEnabled,
  countActiveUsernames,
  isDecayed,
  paidSilentVerdict,
  parseUptimeMs,
  isOldBuildLog,
  isFarmBot,
  parseBotImages,
  staleBuilds,
  sharedImageId,
  shortImageId,
  diskPct,
  LOG_SCAN_AWK,
  logScanScript,
  parseLogScan,
  logCoverageMs,
  isNoClaimBot,
  sumCredit,
  creditVerdict,
  // Orchestration entrypoints exposed for integration tests (each drives one
  // scan of a host against an injectable `hosts` layer).
  decayScanHost,
  buildScanHost,
  diskCheckHost,
};
