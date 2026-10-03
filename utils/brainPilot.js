// The farm brain's LIVE PILOT (docs/BRAIN-PILOT.md): for a short list of games the owner picks, the
// brain's hourly verdict (utils/demandBrain, logged as DemandBrainRow) decides how many accounts the
// auto-farm holds, instead of autoFarmer.demandAllocation. Everything else in the farm is unchanged.
//
// What this module owns, and nothing more:
//   * the switch            autoFarm.brainPilot { enabled, games, maxAgeMin, since }, read on every use;
//   * the verdict           the newest brain row for the game, valid only while fresh and decided;
//   * the stock             what the old system already built for the game ("carry the old sets"):
//                           unsold holders of its drops + accounts farming it that hold none yet;
//   * the gap               max(0, brain target − stock) — the only accounts a pilot game is given;
//   * the words and the record every pilot decision carries.
//
// Fail-safe direction: anything unreadable or stale makes that one use FALL BACK to the old rule,
// which is exactly what the farm did before the pilot existed. Nothing here writes to a farm table;
// the only write is an audit event when a pilot game starts falling back.

const settings = require("./settings");
const { normGame } = require("./priceTracker/setIdentity");

const DEFAULTS = Object.freeze({ enabled: false, games: [], maxAgeMin: 150, since: null, started: {} });
const MAX_GAMES = 20;
const MIN_AGE_MIN = 30;
const MAX_AGE_MIN = 24 * 60;
const VERDICT_CLASSES = new Set(["farm", "probe", "skip"]);
// One fallback event per game per this long, so a stale brain does not write an event per decision.
const FALLBACK_EVENT_EVERY_MS = 6 * 3600 * 1000;
const READ_MS = 5000;

// Test seams: the models and the event writer. Never replaced in production.
const hooks = {
  Row: () => require("../models/DemandBrainRow"),
  Run: () => require("../models/DemandBrainRun"),
  DropLog: () => require("../models/DropLog"),
  AutoFarmTask: () => require("../models/AutoFarmTask"),
  FarmJob: () => require("../models/FarmJob"),
  BotAccount: () => require("../models/BotAccount"),
  marketClaimTags: () => require("./marketClaimTags").MARKET_CLAIM_TAGS,
  isUnusableScanStatus: (s) => require("./twitchAccountState").isUnusableScanStatus(s),
  rentedIndex: () => require("./rentedAccounts").rentedIndex(),
  isRented: (idx, acc) => require("./rentedAccounts").isRented(idx, acc),
  logEvent: (fields) => require("./systemLog").logEvent(fields),
  now: () => Date.now(),
};
function _setHooks(h) {
  Object.assign(hooks, h || {});
}
const fallbackSeen = new Map(); // key -> last event time
const runDegradedCache = new Map(); // run id -> "" | why the run's own-sales evidence was incomplete
function _reset() {
  fallbackSeen.clear();
  runDegradedCache.clear();
}

// Was the run that made a verdict degraded — its own-sales evidence incomplete (utils/demandBrain/
// inputs.js `degradedClaim`: no sale ledger, a capped read, no shelf floor)? Such a run under-reads
// demand, and a farm game it flips to "skip" would be skipped for good. One small read per run,
// remembered; an unreadable run document does not block the verdict.
async function runDegraded(runId) {
  const k = String(runId || "");
  if (!k) return "";
  if (runDegradedCache.has(k)) return runDegradedCache.get(k);
  let why = "";
  try {
    const run = await hooks.Run().findOne({ _id: runId }, { counts: 1 }).maxTimeMS(READ_MS).lean();
    const list = run && run.counts && Array.isArray(run.counts.degradedClaim) ? run.counts.degradedClaim : [];
    why = list.length ? String(list[0]).slice(0, 100) : "";
  } catch {
    return "";
  }
  if (runDegradedCache.size > 50) runDegradedCache.clear();
  runDegradedCache.set(k, why);
  return why;
}

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const lower = (s) => String(s || "").toLowerCase();

/**
 * The pilot's settings, validated. `af` is the auto-farm block the caller already read (one decision,
 * one snapshot); omitted, it is read now.
 * @returns {{ enabled: boolean, games: string[], keys: Set<string>, maxAgeMin: number, since: Date|null }}
 */
function config(af) {
  let a = null;
  try {
    a = af || settings.getAutoFarm();
  } catch {
    a = null;
  }
  const block = a && a.brainPilot && typeof a.brainPilot === "object" ? a.brainPilot : null;
  const raw = block || {};
  // No-claim games belong to the standalone no-claim system; the claim farm never decides them.
  // Matched exactly as settings.isNoClaimGame matches (a normalised keyword as a substring), but
  // against the SAME settings snapshot: isNoClaimGame re-reads settings.json on every call, and
  // this runs on every decision of every game.
  const noClaimKeys = (a && Array.isArray(a.noClaimGames) ? a.noClaimGames : [])
    .map((x) => settings.normGameName(x))
    .filter(Boolean);
  const isNoClaim = (label) => {
    const g = settings.normGameName(label);
    return !!g && noClaimKeys.some((k) => g.includes(k));
  };
  const games = [];
  const keys = new Set();
  for (const g of Array.isArray(raw.games) ? raw.games : []) {
    const label = String(g || "").trim();
    const key = normGame(label);
    if (!key || keys.has(key)) continue;
    if (isNoClaim(label)) continue;
    keys.add(key);
    games.push(label);
    if (games.length >= MAX_GAMES) break;
  }
  const age = Math.floor(num(raw.maxAgeMin, DEFAULTS.maxAgeMin));
  const since = raw.since ? new Date(raw.since) : null;
  // When each listed game joined the pilot (ISO strings, by game key).
  const started = {};
  if (raw.started && typeof raw.started === "object") {
    for (const [k, v] of Object.entries(raw.started)) {
      const d = new Date(v);
      if (keys.has(k) && Number.isFinite(d.getTime())) started[k] = d.toISOString();
    }
  }
  return {
    enabled: raw.enabled === true,
    games,
    keys,
    maxAgeMin: Math.min(MAX_AGE_MIN, Math.max(MIN_AGE_MIN, age || DEFAULTS.maxAgeMin)),
    since: since && Number.isFinite(since.getTime()) ? since : null,
    started,
  };
}

/** Is this game on the pilot list while the pilot is on? (Says nothing about the verdict.) */
function listed(game, af) {
  const c = config(af);
  return c.enabled && c.keys.has(normGame(game));
}

/**
 * The brain's verdict for one game, as the pilot will use it.
 * @returns {Promise<{ listed: boolean, active: boolean, key: string, fallback: string|null,
 *   verdict: null|{ c: string, t: number, b: string, held: string|null, dud: string|null, w: number,
 *   own: number, mp: number, td: number, at: Date, ageMin: number } }>}
 *   listed  — on the pilot list while the pilot is on;
 *   active  — listed AND the verdict is usable: the brain decides this use;
 *   fallback — why a listed game uses the old rule this time (null when active or not listed).
 */
async function verdictFor(game, { af = null, quiet = false } = {}) {
  const cfg = config(af);
  const key = normGame(game);
  if (!cfg.enabled || !cfg.keys.has(key)) return { listed: false, active: false, key, fallback: null, verdict: null };
  const out = (fallback, verdict = null) => {
    if (!quiet) noteFallback(key, game, fallback);
    return { listed: true, active: false, key, fallback, verdict };
  };
  let row = null;
  try {
    row = await hooks
      .Row()
      .findOne({ k: key, f: "claim" }, { k: 1, at: 1, br: 1, live: 1, run: 1, g: 1 })
      .sort({ at: -1 })
      .maxTimeMS(READ_MS)
      .lean();
  } catch (e) {
    return out("the brain's log could not be read (" + String((e && e.message) || e).slice(0, 80) + ")");
  }
  if (!row || !row.br) return out("the brain has no verdict for this game yet");
  const at = new Date(row.at);
  const ageMin = (hooks.now() - at.getTime()) / 60000;
  const br = row.br;
  const verdict = {
    c: String(br.c || ""),
    t: Math.max(0, Math.floor(num(br.t))),
    b: String(br.b || ""),
    held: br.held || null,
    dud: br.dud || null,
    w: num(br.w),
    own: num(br.own),
    mp: num(br.mp),
    td: num(br.td),
    at,
    ageMin: Math.round(ageMin),
    // Whether the run that made it saw a live campaign of the game: a skip or a probe depends on it
    // (a returning or cold probe needs one), a farm does not (campaignGate).
    live: row.live === true,
    label: row.g || "",
  };
  if (!Number.isFinite(ageMin)) return out("the brain's verdict has no time", verdict);
  if (ageMin > cfg.maxAgeMin) {
    return out("the brain's verdict is " + (ageMin / 60).toFixed(1) + " h old (limit " + cfg.maxAgeMin + " min)", verdict);
  }
  if (!VERDICT_CLASSES.has(verdict.c)) return out("the brain abstained (" + (verdict.c || "no class") + ")", verdict);
  if ((verdict.c === "farm" || verdict.c === "probe") && verdict.t < 1) return out("the brain's target is 0 for a " + verdict.c, verdict);
  const degraded = await runDegraded(row.run);
  if (degraded) return out("the brain's run had incomplete sales evidence (" + degraded + ")", verdict);
  return { listed: true, active: true, key, fallback: null, verdict };
}

// One audit event per game per 6 h while a pilot game falls back, so the owner can see the pilot is not
// deciding — never one per decision. The window is NOT reset by a usable verdict in between: a game
// whose verdict is fine and whose stock read keeps failing would otherwise write one every pass.
function noteFallback(key, game, reason) {
  const now = hooks.now();
  const last = fallbackSeen.get(key) || 0;
  if (now - last < FALLBACK_EVENT_EVERY_MS) return;
  fallbackSeen.set(key, now);
  try {
    Promise.resolve(
      hooks.logEvent({
        category: "farm",
        action: "brain_pilot_fallback",
        actor: "brainPilot",
        severity: "warn",
        subject: String(game || key),
        game: String(game || ""),
        detail: "Farm brain pilot: " + game + " uses the old rule — " + reason,
      }),
    ).catch(() => {});
  } catch {
    /* an audit failure never changes a decision */
  }
}

/**
 * May the brain decide THIS campaign now? A farm verdict holds whatever is live. Any other class
 * (skip, probe, an abstention) depends on whether a campaign is live — a game quiet between campaigns
 * reads "skip" where, once a campaign is live, the brain would say "returning probe" — so it must come
 * from a run that saw one. The brain runs hourly, so a campaign younger than `maxAgeMin` WAITS for that
 * run (a retryable skip_brain_pending, re-decided every cycle) rather than take a verdict made before
 * it existed; an older one falls back to the old rule.
 * @returns {{ use: boolean, wait?: string, fallback?: string }}
 */
function campaignGate(p, campaign, { af = null, now = hooks.now() } = {}) {
  if (!p || !p.listed) return { use: false };
  const cfg = config(af);
  const start = campaign && campaign.startAt ? new Date(campaign.startAt).getTime() : NaN;
  const young = Number.isFinite(start) && now - start >= 0 && now - start < cfg.maxAgeMin * 60000;
  const v = p.verdict;
  if (p.active && (v.c === "farm" || v.live)) return { use: true };
  // The newest verdict was made before this campaign started, or with no campaign live at all.
  const before = v && v.at && Number.isFinite(start) ? v.at.getTime() < start : true;
  if (young && (!v || !v.live || before)) {
    return {
      use: false,
      wait: p.active
        ? "the brain's newest verdict (" + v.c + ", " + v.ageMin + " min old) was made with no campaign of the game live"
        : p.fallback || "no usable verdict yet",
    };
  }
  return {
    use: false,
    fallback: p.active ? "the brain's verdict was made with no campaign of the game live" : p.fallback || "no usable verdict",
  };
}

/** The reason a waiting campaign records. */
function waitReason(why, cfg) {
  return (
    "Farm brain (pilot): waiting for the brain's verdict with this campaign live — " +
    why +
    ". The brain runs hourly; this retries every cycle, and the old rule decides it if the brain has not by " +
    cfg.maxAgeMin +
    " min after the campaign started."
  );
}

/**
 * The game's stock: what the old system already built and the brain's target is measured against —
 * accounts that can still be SOLD for this game, as the auto-lister would sell them.
 *   holders   per login (lowercased), across every drop row of the game: something still for sale
 *             (an unsold row, or one reserved by a live LISTING — a marketplace claim tag, which is
 *             shelf stock, not a sale) and nothing gone (no row redeemed by a buyer, none reserved for
 *             a real buyer: the account went to someone for this game). Then only what the lister
 *             can deliver: owned by the auto-farm (ever on an auto task), not on a manual bot, with a
 *             password, a live token and not suspended (twitchAccountState), not leased to a renter;
 *   inFlight  accounts on the game's active/planned tasks with no drop row of the game at all yet
 *             (case-insensitive), not suspended and not dead (when their account record says so);
 *   pending   accounts already granted to the game but not landed on a task yet — a lane execute job
 *             still queued or running (its plan, or its reuse top-up), or a planned row's
 *             plannedAccounts beyond what it holds. The gap is a RESERVATION, not just a read: a plan
 *             that has not landed is counted, so a second campaign, the next lane cycle or the
 *             backfill pass cannot hand the same gap out again.
 * `owned` (Set of lowercased logins | null = unknown: every holder counts) and `stash` (Set | null =
 * unknown) are the caller's, read once per cycle or tick. `suspended` (Set) is excluded from
 * inFlight. Also returns `logins` (the lowercased holders and in-flight logins it counted), so a
 * reuse can tell which of its warm accounts are not stock yet. Throws on a read failure — the
 * caller falls back to the old rule.
 */
async function stockFor(game, { owned = null, stash = null, suspended = null } = {}) {
  const DropLog = hooks.DropLog();
  const AutoFarmTask = hooks.AutoFarmTask();
  const BotAccount = hooks.BotAccount();
  const tags = hooks.marketClaimTags();
  // One row per login: is any of its rows gone to a buyer, does any still sit for sale, and which
  // account records hold them. Grouped in the database: a few hundred small rows, never the drops.
  const tag = { $toLower: { $trim: { input: { $ifNull: ["$soldToUsername", ""] } } } };
  const sold = { $ne: [{ $ifNull: ["$soldAt", null] }, null] };
  const perLogin = await DropLog.aggregate([
    { $match: { game } },
    {
      $group: {
        _id: { $toLower: { $ifNull: ["$login", ""] } },
        accounts: { $addToSet: "$account" },
        gone: { $max: { $cond: [{ $or: [{ $eq: ["$connected", true] }, { $and: [sold, { $not: [{ $in: [tag, tags] }] }] }] }, 1, 0] } },
        forSale: { $max: { $cond: [{ $and: [{ $ne: ["$connected", true] }, { $or: [{ $not: [sold] }, { $in: [tag, tags] }] }] }, 1, 0] } },
      },
    },
  ]).option({ maxTimeMS: 15000 });
  const withRow = new Set();
  const candidates = [];
  let stashed = 0;
  let other = 0;
  let gone = 0;
  for (const r of perLogin || []) {
    const l = r && r._id;
    if (!l) continue;
    withRow.add(l);
    if (r.gone || !r.forSale) {
      gone++;
      continue;
    }
    if (stash && stash.has(l)) stashed++;
    else if (owned && !owned.has(l)) other++;
    else candidates.push(r);
  }
  // Deliverable, as the lister requires: a password, a usable token, not leased to a renter.
  const accIds = [];
  for (const r of candidates) for (const id of r.accounts || []) if (id) accIds.push(id);
  const records = accIds.length
    ? await BotAccount.find({ _id: { $in: accIds } }, { login: 1, credPassword: 1, lastScanStatus: 1, clientSecret: 1 })
        .maxTimeMS(READ_MS)
        .lean()
    : [];
  const rented = records.length ? await hooks.rentedIndex() : null;
  const usable = new Set();
  for (const a of records || []) {
    if (!a.credPassword) continue;
    if (hooks.isUnusableScanStatus(a.lastScanStatus)) continue;
    if (rented && hooks.isRented(rented, a)) continue;
    usable.add(String(a._id));
  }
  const holders = new Set();
  let unusable = 0;
  for (const r of candidates) {
    if ((r.accounts || []).some((id) => usable.has(String(id)))) holders.add(r._id);
    else unusable++;
  }

  const tasks = await AutoFarmTask.find(
    { game, status: { $in: ["active", "planned"] } },
    { assignedAccounts: 1, status: 1, campaignId: 1, plannedAccounts: 1 },
  )
    .maxTimeMS(READ_MS)
    .lean();
  const assigned = new Map(); // lower -> original spellings
  for (const t of tasks || []) {
    for (const u of t.assignedAccounts || []) {
      const l = lower(u);
      if (!l || (suspended && suspended.has(l))) continue;
      if (!assigned.has(l)) assigned.set(l, new Set());
      assigned.get(l).add(String(u));
    }
  }
  // Farming now: on a live task, no drop row of the game at all (a sold or listed one has rows).
  const fresh = [...assigned.keys()].filter((l) => !withRow.has(l));
  const counted = new Set(holders);
  let inFlight = 0;
  if (fresh.length) {
    const spellings = new Set();
    for (const l of fresh) {
      spellings.add(l);
      for (const sp of assigned.get(l)) spellings.add(sp);
    }
    // A record that says the token is dead or the account suspended will never farm; no record yet
    // (a just-deployed account) counts.
    const dead = new Set();
    const recs = await BotAccount.find({ login: { $in: [...spellings] } }, { login: 1, lastScanStatus: 1 })
      .maxTimeMS(READ_MS)
      .lean();
    const byLogin = new Map();
    for (const a of recs || []) {
      const l = lower(a.login);
      if (!byLogin.has(l)) byLogin.set(l, []);
      byLogin.get(l).push(a);
    }
    for (const [l, list] of byLogin) if (list.every((a) => hooks.isUnusableScanStatus(a.lastScanStatus))) dead.add(l);
    for (const l of fresh) {
      if (dead.has(l)) continue;
      inFlight++;
      counted.add(l);
    }
  }
  // Granted, not landed: per campaign the larger of its queued/running execute job's spend and its
  // planned row's unclaimed remainder (the job writes that row as it runs, so the two overlap).
  const pendingBy = new Map();
  const bump = (cid, n) => {
    const k = String(cid || "");
    if (!(n > 0)) return;
    pendingBy.set(k, Math.max(pendingBy.get(k) || 0, Math.floor(n)));
  };
  for (const t of tasks || []) {
    if (t.status !== "planned") continue;
    bump(t.campaignId, num(t.plannedAccounts) - (t.assignedAccounts || []).length);
  }
  const jobs = await hooks
    .FarmJob()
    .find(
      { laneKey: settings.normGameName(game), kind: "execute", status: { $in: ["queued", "running"] } },
      { campaignId: 1, "payload.granted": 1, "payload.verdict.decision": 1, "payload.verdict.plannedAccounts": 1 },
    )
    .maxTimeMS(READ_MS)
    .lean();
  for (const j of jobs || []) {
    const p = j.payload || {};
    const v = p.verdict || {};
    bump(j.campaignId, v.decision === "reuse_existing" ? num(p.granted) : num(v.plannedAccounts));
  }
  let pending = 0;
  for (const n of pendingBy.values()) pending += n;
  return {
    holders: holders.size,
    inFlight,
    pending,
    stock: holders.size + inFlight + pending,
    stashed,
    other,
    gone,
    unusable,
    logins: counted,
  };
}

const gapOf = (target, stock) => Math.max(0, Math.floor(num(target)) - Math.max(0, Math.floor(num(stock))));

// --- the words -------------------------------------------------------------------------------------

function demandText(v) {
  if (!v) return "";
  if (v.b === "cold") return "a new drop — small test batch";
  if (v.b === "returning") return "sold before, quiet now — small batch";
  if (v.b === "market") return "market-led, about " + v.w + " a week";
  return "sells about " + v.w + " a week";
}

function stockText(st) {
  return (
    st.stock +
    " in stock (" +
    st.holders +
    " unsold + " +
    st.inFlight +
    " farming now" +
    (num(st.pending) > 0 ? " + " + st.pending + " on the way" : "") +
    (num(st.warm) > 0 ? " + " + st.warm + " warm to restart" : "") +
    ")"
  );
}

/** Why a pilot game was skipped, from the brain's verdict. */
function skipReason(v) {
  let why;
  if (v.held === "budget") why = "a probe would fit, but the probe budget is full — queued";
  else if (v.dud === "probe") why = "a past probe of this game sold nothing";
  else if (v.dud === "listed") why = "listed for weeks before and never sold";
  else if (v.held === "tested") why = "rivals list it but it does not sell";
  else why = "forecast " + v.w + " a week is under the brain's threshold";
  return "Farm brain (pilot): " + why + " — no accounts spent.";
}

/** A fresh farm/probe plan, or the "already covered" skip, in the brain's numbers. */
function planReason(v, st, add) {
  return (
    "Farm brain (pilot): " +
    demandText(v) +
    " → keep " +
    v.t +
    " in stock; " +
    stockText(st) +
    (add > 0 ? " → farm " + add + " more." : " — nothing to add.")
  );
}

/** The sentence a reuse decision gets appended. */
function reuseNote(v, st, gap) {
  return (
    " Farm brain (pilot): " +
    demandText(v) +
    " → keep " +
    v.t +
    "; " +
    stockText(st) +
    (gap > 0 ? " → top up " + gap + "." : " → no fresh top-up.")
  );
}

/**
 * The record a pilot decision carries in decisionInputs.brain (utils/decisionInputs.withBrainInputs).
 * A fallback records only why, so a row says which rule decided it.
 */
function record(p, st = null, gap = null) {
  if (!p || !p.listed) return null;
  if (p.waiting) return { pilot: true, waiting: p.waiting };
  if (!p.active) return { pilot: true, fallback: p.fallback || "fallback" };
  const v = p.verdict;
  return {
    pilot: true,
    c: v.c,
    t: v.t,
    b: v.b,
    held: v.held,
    w: v.w,
    at: v.at,
    ...(st
      ? {
          holders: st.holders,
          inFlight: st.inFlight,
          pending: num(st.pending),
          ...(num(st.warm) > 0 ? { warm: st.warm } : {}),
          stock: st.stock,
        }
      : {}),
    ...(gap !== null && gap !== undefined ? { gap } : {}),
  };
}

/**
 * A reuse restarts warm accounts that may not be stock yet (on a finished task, no drop of the game
 * claimed): they are about to farm it, so they count before any fresh top-up is asked for.
 * Returns the stock with them added (`warm` says how many) — never counting one twice.
 */
function withWarm(st, warmLogins) {
  const extra = (warmLogins || []).filter((u) => {
    const l = lower(u);
    return l && !(st.logins && st.logins.has(l));
  });
  const warm = new Set(extra.map(lower)).size;
  return { ...st, warm, stock: st.stock + warm };
}

/**
 * The backfill sweep's plan for one game: whether the brain decides its top-ups this pass and how many
 * accounts it may still add. `owned`/`stash`/`suspended` as stockFor. Never throws: a failure is a
 * fallback (the old per-task top-up).
 */
async function backfillPlan(game, { af = null, owned = null, stash = null, suspended = null } = {}) {
  const p = await verdictFor(game, { af });
  if (!p.active) return { active: false, listed: p.listed, fallback: p.fallback };
  const v = p.verdict;
  if (v.c === "skip") return { active: true, listed: true, verdict: v, target: 0, stock: null, gapLeft: 0 };
  try {
    const st = await stockFor(game, { owned, stash, suspended });
    return { active: true, listed: true, verdict: v, target: v.t, stock: st, gapLeft: gapOf(v.t, st.stock) };
  } catch (e) {
    const fallback = "stock could not be read (" + String((e && e.message) || e).slice(0, 80) + ")";
    noteFallback(p.key, game, fallback);
    return { active: false, listed: true, fallback };
  }
}

/**
 * Does the brain hold this game's target (so the +3 refill ratchet must not raise it)? True only
 * while the brain decides the game; a fallback lets the old ratchet run, as the old rule would.
 */
async function holdsTarget(game, { af = null } = {}) {
  if (!listed(game, af)) return false;
  const p = await verdictFor(game, { af });
  return !!p.active;
}

/**
 * The pilot as the page sees it: the switch, and per game the verdict, its age, the stock counted the
 * way the engines count it, and whether the brain or the old rule is deciding. `gap` — what the brain
 * would add now — is given only while the brain really decides the game (the pilot on, the verdict
 * usable); `wouldAdd` is the same number while the pilot is off. A stale or abstained verdict shows
 * neither. Read-only, and never writes a fallback event.
 */
async function status({ af = null, owned = null, suspended = null } = {}) {
  const cfg = config(af);
  const out = {
    enabled: cfg.enabled,
    games: cfg.games,
    maxAgeMin: cfg.maxAgeMin,
    since: cfg.since,
    rows: [],
  };
  if (!cfg.games.length) return out;
  // Without the pilot on, still show what the brain would do for the listed games.
  const base = af || settings.getAutoFarm();
  const probeAf = cfg.enabled ? base : { ...base, brainPilot: { ...(base.brainPilot || {}), enabled: true } };
  for (const game of cfg.games) {
    const p = await verdictFor(game, { af: probeAf, quiet: true }).catch((e) => ({ listed: true, active: false, fallback: String(e.message || e), verdict: null }));
    const usable = !!p.active;
    const row = {
      game,
      key: normGame(game),
      active: cfg.enabled && usable,
      fallback: p.fallback || null,
      verdict: p.verdict,
      stock: null,
      gap: null,
      wouldAdd: null,
    };
    const give = (n) => {
      if (!usable) return;
      if (cfg.enabled) row.gap = n;
      else row.wouldAdd = n;
    };
    if (p.verdict && usable && p.verdict.c === "skip") {
      give(0);
    } else {
      try {
        // the numbers only: the login set stockFor also returns is for a reuse's warm-account count
        const st = await stockFor(game, { owned, suspended });
        delete st.logins;
        row.stock = st;
        if (p.verdict) give(gapOf(p.verdict.t, st.stock));
      } catch (e) {
        row.stockError = String((e && e.message) || e).slice(0, 120);
      }
    }
    out.rows.push(row);
  }
  return out;
}

module.exports = {
  DEFAULTS,
  MAX_GAMES,
  config,
  listed,
  verdictFor,
  stockFor,
  gapOf,
  skipReason,
  planReason,
  reuseNote,
  record,
  withWarm,
  reportFallback: (game, reason) => noteFallback(normGame(game), game, reason),
  campaignGate,
  waitReason,
  backfillPlan,
  holdsTarget,
  status,
  _setHooks,
  _reset,
};
