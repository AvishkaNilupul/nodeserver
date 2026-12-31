// "Is everything working?" — answered with numbers, so nobody has to check by hand.
//
// WHY THIS EXISTS
// On 2026-09-08 the rental stack sat at 10/10 for nine hours. Two paid
// "Automatic Farming" orders landed in that window: one the owner shipped by
// hand, one the buyer cancelled after 25 failed attempts. Throughout, every dial
// said fine — the pool showed 554 eligible accounts and `previewFreshAccounts`
// answered `willAdd: 1`. Nothing was lying; nothing was measuring the thing that
// had actually run out either. So every check here returns the NUMBER it
// measured and the THRESHOLD it compared against. A bare green tick is what we
// already had, and it cost two orders.
//
// THREE RULES THIS FILE IS BUILT AROUND
//
// 1. READ-ONLY. Nothing here publishes, delists, reprices, provisions or writes
//    a setting. A health check that mutates is a health check nobody dares run
//    — and the one thing worse than not knowing is a "checker" that breaks a
//    live order while looking. Persisting the run record is the caller's job
//    (routes), deliberately not this module's.
//
// 2. A CHECK THAT CANNOT RUN IS `unknown`, NEVER `ok` AND NEVER `fail`. An
//    unreachable Pi is a read failure, not a broken marketplace. Reading a Pi
//    hiccup as a marketplace fault already produced one wrong diagnosis here,
//    so the distinction is enforced in every check rather than left to whoever
//    reads the page.
//
// 3. CHEAP. This runs hourly. DB and cached state answer almost everything;
//    live calls are made only where nothing else can (rent-farm slot occupancy,
//    Gameflip listing status), always sequentially. Atlas serialises concurrent
//    queries and is bytes-bound, and a parallel fan-out at the marketplaces is
//    what we are trying to detect, not add to.
//
// THE DEPENDENCY SEAM
// Every model, marketplace call and settings read a check needs comes from
// `ctx.dep(name)`, defaulting to the real module and resolved lazily on first
// use. That is what makes the whole engine testable with no DB and no network:
// a test passes `deps` and the real module is never even required. It is also
// the second half of rule 1 — a check can only touch what the seam hands it.
const ITEM_CAP = 20; // frozen by the contract: `items` is capped at 20 rows.

// Per-check wall clock. A hung marketplace call must not take the hourly run
// down with it; the loser of the race keeps running in the background but its
// result is discarded, which is safe because nothing here mutates.
const CHECK_TIMEOUT_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// Dependency seam
// ---------------------------------------------------------------------------

// Factories, not values: a test that overrides `MarketplaceListing` must never
// pay for mongoose loading the real one. Nothing is required until a check that
// needs it actually runs.
const REAL_DEPS = {
  MarketplaceListing: () => require("../models/MarketplaceListing"),
  AvailableAccount: () => require("../models/AvailableAccount"),
  FarmServiceOrder: () => require("../models/FarmServiceOrder"),
  UnclaimedAccount: () => require("../models/UnclaimedAccount"),
  FleetSnapshot: () => require("../models/FleetSnapshot"),
  AutoFarmSnapshot: () => require("../models/AutoFarmSnapshot"),
  BotAccount: () => require("../models/BotAccount"),
  SaleSignal: () => require("../models/SaleSignal"),
  G2gOrderReceipt: () => require("../models/G2gOrderReceipt"),
  rentFarmCapacity: () => require("./rentFarmCapacity"),
  unclaimedCoverage: () => require("./unclaimedCoverage"),
  unclaimedListingAudit: () => require("./unclaimedListingAudit"),
  unclaimedAutoList: () => require("./unclaimedAutoList"),
  fleetIntegrity: () => require("./fleetIntegrity"),
  armedAudit: () => require("./armedAudit"),
  marketplaces: () => require("./marketplaces"),
  connectors: () => require("./systemHealthConnectors"),
  eldoradoFarmService: () => require("./eldoradoFarmService"),
  gameflipFarmService: () => require("./gameflipFarmService"),
  settings: () => require("./settings"),
  pricingEvidence: () => require("./pricingEvidence"),
  backup: () => require("./backup"),
  // routes/renterAdminRoutes requires half the app, so like utils/operatorFarm
  // this is pulled in only at call time — a module-level require here would be
  // a load-order cycle.
  gatherPoolEligibility: () =>
    require("../routes/renterAdminRoutes").gatherPoolEligibility,
  // The farm loops' own hooks and the RAM gate's cache (docs/LIVE-FIXES-1003.md
  // §3, §2). Their evidence lives in memory, in the module instance that runs
  // the loop, so these hand back the copy this process already holds and never
  // load a fresh one — see loadedModule().
  autoFarmer: () => loadedModule("./autoFarmer"),
  farm2Supervisor: () => loadedModule("./farm2/supervisor"),
  unclaimedAllocator: () => loadedModule("./unclaimedAllocator"),
  demandBrain: () => loadedModule("./demandBrain"),
  hostCapacity: () => loadedModule("./hostCapacity"),
  // The SOOP farm's panel state is built from what the running service holds
  // (its sessions, the last campaign scan, the egress), so like the loops above
  // this is the instance the server started and never a fresh, empty one.
  soopFarm: () => loadedModule("./soopFarm"),
  tiktokAlert: () => loadedModule("./tiktokFarmAlert"),
  TikTokFarmState: () => require("../models/TikTokFarmState"),
  // The auto-lister the server started, for its last pass (held in memory).
  // autolist.running reads it only when no ledger row is `listed`.
  unclaimedAutoListLoaded: () => loadedModule("./unclaimedAutoList"),
  // How long this process has been up. Those in-memory stamps start empty at
  // every restart, so the restart is where a loop's clock starts.
  uptimeMs: () => () => process.uptime() * 1000,
};

// The module if THIS process has already loaded it, else null — never a fresh
// load. A freshly loaded copy (a CLI run of this file, a test) holds no stamp
// at all and would read as a loop that never ran, which is a verdict invented
// by the act of looking. null says "not running in this process" and the
// checks report it as unknown. In the server every one of these is loaded at
// boot: server.js requires autoFarmer, unclaimedAllocator and utils/farm2
// (which requires its supervisor), and routes/priceTrackerRoutes.real() starts
// the brain. utils/hostCapacity is loaded by whichever farm first asks it, and
// until one has asked it holds no reading anyway.
function loadedModule(request) {
  try {
    const cached = require.cache[require.resolve(request)];
    return cached && cached.loaded ? cached.exports : null;
  } catch {
    // Not on disk at all (a sibling module not deployed yet): as absent as
    // not loaded.
    return null;
  }
}

function makeCtx({ deps = {}, now } = {}) {
  const cache = new Map();
  return {
    // `now` is injectable so a test can pin the clock: several checks compare
    // ages against budgets, and a real clock makes those assertions flaky.
    now: typeof now === "function" ? now : () => new Date(),
    dep(name) {
      if (Object.prototype.hasOwnProperty.call(deps, name)) return deps[name];
      if (!cache.has(name)) {
        const make = REAL_DEPS[name];
        if (!make) throw new Error("systemHealth: unknown dependency " + name);
        cache.set(name, make());
      }
      return cache.get(name);
    },
  };
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested; no DB, no network, no clock of their own)
// ---------------------------------------------------------------------------

const STATUSES = ["ok", "warn", "fail", "unknown"];

// Worst-of ordering for a group card. `unknown` sits ABOVE ok and BELOW warn on
// purpose: "we could not measure this" deserves to darken a green card, but it
// must never outrank a real problem sitting next to it in the same group.
const STATUS_RANK = { ok: 0, unknown: 1, warn: 2, fail: 3 };

function normStatus(status) {
  return STATUSES.includes(status) ? status : "unknown";
}

// Accepts checks or bare status strings, so the page can colour a group with
// the same function the engine uses.
function worstStatus(list) {
  let worst = "ok";
  for (const entry of list || []) {
    const s = normStatus(
      typeof entry === "string" ? entry : entry && entry.status,
    );
    if (STATUS_RANK[s] > STATUS_RANK[worst]) worst = s;
  }
  return worst;
}

// The frozen `counts` shape, and nothing else — the page and the stored run
// record both destructure it.
function rollup(checks) {
  const counts = { ok: 0, warn: 0, fail: 0, unknown: 0 };
  for (const entry of checks || []) {
    counts[
      normStatus(typeof entry === "string" ? entry : entry && entry.status)
    ] += 1;
  }
  return counts;
}

function capItems(rows, max = ITEM_CAP) {
  const arr = Array.isArray(rows) ? rows : [];
  return arr.slice(0, Math.max(0, max));
}

function ageMs(at, now) {
  const then = at instanceof Date ? at.getTime() : Date.parse(at);
  if (!Number.isFinite(then)) return null;
  const ref = now instanceof Date ? now.getTime() : Date.now();
  return ref - then;
}

// Ages are read on a phone at a glance, so seconds of precision past an hour is
// noise. `null` (nothing ever recorded) must read as "never", not as "0s" —
// that difference is the whole point of loops.alive.
function fmtAge(ms) {
  if (ms == null || !Number.isFinite(ms)) return "never";
  const clamped = Math.max(0, ms);
  const secs = Math.floor(clamped / 1000);
  if (secs < 60) return secs + "s";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return mins + "m";
  const hours = Math.floor(mins / 60);
  if (hours < 48) return hours + "h " + (mins % 60) + "m";
  return Math.floor(hours / 24) + "d " + (hours % 24) + "h";
}

function pct(n, total) {
  const t = Number(total);
  if (!Number.isFinite(t) || t <= 0) return 0;
  return Math.round(((Number(n) || 0) * 100) / t);
}

// More is worse (offending rows, percentages of dead stock).
function statusForHigh(value, { warnAt, failAt } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "unknown";
  if (failAt != null && n >= failAt) return "fail";
  if (warnAt != null && n >= warnAt) return "warn";
  return "ok";
}

// Less is worse (free slots, eligible accounts).
function statusForLow(value, { warnBelow, failBelow } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "unknown";
  if (failBelow != null && n < failBelow) return "fail";
  if (warnBelow != null && n < warnBelow) return "warn";
  return "ok";
}

// No evidence at all is `unknown`, not `fail`: a freshly deployed box has an
// empty collection, and calling that a dead loop would cry wolf on every deploy.
function statusForAge(age, budgetMs) {
  if (age == null || !Number.isFinite(age)) return "unknown";
  return age > budgetMs ? "fail" : "ok";
}

// Confirming a suspect costs a live marketplace call, so a run confirms a
// window rather than the whole list. The window MOVES each run — without that,
// the same first N suspects would be re-confirmed hourly forever and the tail
// would never be looked at once. `tick` is derived from the clock (hours since
// epoch), so the rotation is deterministic and a test can pin it.
function rotateWindow(list, size, tick) {
  const arr = Array.isArray(list) ? list.slice() : [];
  const n = Math.max(0, Math.floor(size) || 0);
  if (!arr.length || n >= arr.length) return { window: arr, notReached: 0 };
  const t = Number.isFinite(Number(tick)) ? Math.floor(Number(tick)) : 0;
  const start = (((t * n) % arr.length) + arr.length) % arr.length;
  const window = [];
  for (let i = 0; i < n; i += 1) window.push(arr[(start + i) % arr.length]);
  return { window, notReached: arr.length - n };
}

// Deliberately WIDER than utils/eldoradoFarmService's `/\bAutomatic\s+Farming\b/i`,
// which is a contract with our own publisher. This one has to catch anything a
// human ever typed into an offer title — "Auto-Farm", "auto farming", "AutoFarm"
// — because a rent-farm offer this misses is a rent-farm offer nobody checks.
// Over-collecting costs a false candidate; under-collecting cost order e69b19d3.
const RENT_FARM_TITLE = /\bauto(?:matic)?\s*-?\s*farm(?:ing)?\b/i;

function isRentFarmTitle(title) {
  return RENT_FARM_TITLE.test(String(title || ""));
}

// Can this row hand anything over TODAY, without a farm service behind it?
// Three shapes count as stock and they are not interchangeable:
//   - `units[]` entries not yet stamped `deliveredAt` — reserved accounts;
//   - a Gameflip auto-delivery row with an account attached to it;
//   - `lastStock > 0` — what the platform itself reported at the last guardian
//     pass, which is the only stock signal a GGSel quantity offer has.
function hasDeliverableStock(listing) {
  const row = listing || {};
  if ((row.units || []).some((u) => u && !u.deliveredAt)) return true;
  if (row.autoDeliver && String(row.accountLogin || "").trim()) return true;
  if (Number(row.lastStock) > 0) return true;
  return false;
}

// Why an Eldorado offer behind an ACTIVE row is not Active, in words that say
// what to do about it. Eldorado CLOSES an offer when its quantity reaches 0 —
// that is, once its last unit sells — so "Closed" splits on our own ledger:
//   - the row still holds undelivered units: a sale went out but its stamp
//     never saved. Brawlhalla offer 24596a46, 2026-09-29: the account was sent
//     and the order marked delivered during the Atlas write block, then the row
//     write failed, so for two days the row claimed 1 unit in stock. The
//     dangerous shape — pushing stock to that offer re-opens it and sells the
//     same account a second time;
//   - every unit is delivered: the row sold out and was never retired.
// "Paused" is a hand pause on Eldorado; the stock sync's own pauses carry
// `autoPaused` and never reach here.
//
// It only says what it measured. An offer missing from a list that was read
// only in part is "unverified", not gone. "Its last unit sold" is claimed only
// for a Closed offer at quantity 0 that had not simply reached its expireDate:
// an offer Eldorado closed on expiry, or one still holding stock, says so, and
// telling the reader to stamp units as delivered there would mark unsold
// accounts sold.
function whyNotActive(offer, row, { complete = true, now = new Date() } = {}) {
  const undelivered = ((row && row.units) || []).filter(
    (u) => u && !u.deliveredAt,
  ).length;
  if (!offer) {
    return complete
      ? "Eldorado no longer lists this offer at all — retire the row"
      : "not among the offers read from Eldorado (its list was read only in " +
          "part) — unverified";
  }
  const state = String(offer.offerState || "");
  if (state === "Closed") {
    const qty = Number(offer.quantity) || 0;
    const exp = Date.parse(String(offer.expireDate || ""));
    const at = now instanceof Date ? now.getTime() : Date.now();
    const expired = Number.isFinite(exp) && exp <= at;
    const expDay = String(offer.expireDate || "").slice(0, 10);
    // Quantity 0 with units still on our row is the double-sale shape, and its
    // warning outlives the expireDate: an offer that closed on expiry looks the
    // same from here, so both readings are named and the order book decides.
    if (qty === 0 && undelivered > 0) {
      return (
        "Eldorado closed it at quantity 0 but our row still holds " + undelivered +
        " undelivered unit(s) — " +
        (expired
          ? "either its last unit sold (a sale whose delivery was never recorded) " +
            "or it reached its expireDate (" + expDay + "): check Eldorado's orders " +
            "for this offer before stamping anything. "
          : "its last unit sold, so this is a sale whose delivery was never " +
            "recorded: find the order, stamp the unit and retire the row. ") +
        "Never push stock to this offer — it would sell the same account twice"
      );
    }
    if (expired) {
      return (
        "Eldorado closed it when it expired (" + expDay + ") — renew it on " +
        "Eldorado if it should sell, otherwise take the row off sale"
      );
    }
    if (qty > 0) {
      return (
        "Eldorado shows it Closed with " + qty + " still listed — check the offer " +
        "on Eldorado before changing the row"
      );
    }
    return (
      "sold out — every unit was delivered and Eldorado closed the offer, but " +
      "the row was never retired; mark it sold"
    );
  }
  if (state === "Paused") {
    return (
      "paused on Eldorado by hand, not by our stock sync — resume it there if it " +
      "should sell, otherwise take the row off sale"
    );
  }
  return "Eldorado reports the offer as " + (state || "unknown");
}

// ---------------------------------------------------------------------------
// Measured constants — every number here was observed, not guessed
// ---------------------------------------------------------------------------

// Only these three marketplaces expose an ORDER API, so only they can provision
// an account AFTER the sale (utils/eldoradoFarmService, playerauctionsFarmService,
// g2gFarmService). Gameflip and GGSel deliver content attached BEFORE the sale,
// so a rent-farm offer there has nothing to fall back on — see PART A of
// docs/SYSTEM-HEALTH-CONTRACT.md. This set is the whole reason rentfarm.coverage
// exists.
const FARM_SERVICE_MARKETS = new Set(["eldorado", "playerauctions", "g2g"]);

// How long a paid order may sit before it counts as undelivered. The farm
// services retry on a ~75s loop and re-alert every 10th attempt (~12 min), so
// anything still unshipped at 20 minutes has already failed its retries — it is
// not "just landed". Eldorado order 4b20765f failed four times inside that
// window and the owner found out by looking.
const ORDER_GRACE_MS = 20 * 60 * 1000;

// The realised ceiling as MEASURED on 2026-09-09: the highest price any of 217
// recorded sales actually fetched. It is now only the fallback. A constant went
// stale the day the shop sold anything dearer — by 2026-10-01 a $5.00 bundle
// had sold and the check still said "$4.50 is the most anything ever fetched",
// which was simply false. listings.overpriced asks realisedSales() below and
// uses this number only when that evidence is unreadable or too thin to trust.
const REALISED_CEILING_USD = 4.5;

// How far back a realised sale still counts as evidence of what a venue pays.
// The same 180 days utils/pricingEvidence uses, so the page and the pricer look
// at the same stretch of history.
const REALISED_WINDOW_MS = 180 * 24 * 60 * 60 * 1000;

// Below this many priced sales a ceiling is an anecdote, not a price level —
// the same bar listings.venuePrice already applied per venue.
const MIN_CEILING_SALES = 5;

// Marketplaces whose fulfillers write no "listing_sold" SaleSignal at all
// (utils/farmDemand.js lists the gap: "Eldorado / PlayerAuctions / G2G write no
// signal at all"). Their sales are on the books only as delivered units on the
// listing row — a unit carrying an orderId and a deliveredAt. Before this was
// read, Eldorado's whole realised history was the 5 rows ever marked "sold",
// all at $1.00, so 45 live Eldorado listings were reported as asking more than
// Eldorado had ever paid while 101 units had sold there at up to $3.56.
const UNIT_LEDGER_MARKETS = ["eldorado", "playerauctions", "g2g"];

// PlayerAuctions' platform floor. A row sitting at exactly $5.00 there is not
// overpricing, it is the lowest price the platform permits, and flagging it
// every hour would train the owner to ignore this check.
const PA_PLATFORM_FLOOR_USD = 5;

// Pool floors. 364 pristine eligible accounts today. Each rent-farm sale burns
// one for the whole window it sold (180 days, or a year), and the buffered-offer
// design pins one more per LIVE offer, so the useful question is "how many more
// orders can land before this is empty", not a percentage of the pool.
const POOL_WARN_BELOW = 100;
const POOL_FAIL_BELOW = 25;

// Token-less share of the available pool. 204 of 768 today (27%), and every one
// of them still holds a password, so all 204 are recoverable through device-auth
// rather than lost — which is why this check is `info` and not an emergency.
const TOKENLESS_WARN_PCT = 25;
const TOKENLESS_FAIL_PCT = 50;

// How many active listings the stale check resolves per run, and how deep it
// walks each one's stock. Healthy listings answer on the first candidate (the
// ledger pre-pass orders them), so this is ~2 indexed queries per listing.
// These bound LIVE Twitch reads through the Pi, not DB lookups — the switch from
// accountCoverage to liveCoverage changed their units entirely. 60 x 6 would be
// up to 360 GQL calls an hour down the same link the drop scanner uses every 20s,
// which is precisely the fan-out that is banned here. 12 x 2 is <=24 an hour, and
// the rotating window plus the `unknown`-when-incomplete reporting already make
// partial coverage honest rather than hidden.
const STALE_LISTING_CAP = 12;
const STALE_CANDIDATE_POOL = 60;
const STALE_CANDIDATE_CAP = 2;
// The markets that hold a listing's accounts in their own vault and hand a
// buyer one of exactly those (settings.UNCLAIMED_MARKETS), and how many of a
// listing's attached ledger rows are fetched to choose which to read live.
const STALE_VAULT_MARKETS = new Set(["gameflip", "ggsel", "digiseller"]);
const STALE_ATTACHED_POOL = 12;

// Gameflip suspects confirmed per run, one live GET each, sequentially.
// fleet.armed: accounts a farm counts as deployed that no bot is farming. One
// or two are a warning; a farm missing this many, or this share of what it
// counts, is not farming what the engine thinks it is.
const ARMED_FAIL_COUNT = 3;
const ARMED_FAIL_PCT = 20;

const GHOST_CONFIRM_CAP = 20;
// `gameflipListingIdsByStatus` pages in hundreds, and on 2026-09-09 it returned
// exactly 200 ids — a round number is the signature of a cap, not of a fleet.
const GHOST_PAGE_SIZE = 100;

// Loop freshness budgets. Each is a POLICY number, deliberately several times
// the loop's own interval so a slow pass is not reported as a dead one.
const LOOP_BUDGETS = {
  // utils/fleetSnapshot captures every 20 min (FLEET_SNAPSHOT_MS).
  fleetSnapshot: 90 * 60 * 1000,
  // utils/autoFarmSnapshot rebuilds every 45s, but a host pass can stall behind
  // an offline Pi for minutes at a time.
  autoFarmSnapshot: 30 * 60 * 1000,
  // utils/dropScanner ticks every 20s across a fleet of hundreds; six hours
  // without a single successful scan anywhere means the scanner, not the fleet.
  dropScanner: 6 * 60 * 60 * 1000,
  // utils/accountPoolChecker sweeps every 6h (ACCOUNT_POOL_SWEEP_MS). This is
  // the loop that silently had no scheduler at all and checked 0 accounts in
  // seven days, which is what made the "ready pool" number fiction.
  accountPoolChecker: 14 * 60 * 60 * 1000,
};

// How many ticks of the auto-lister may be missed before it counts as stopped.
// utils/unclaimedAutoList runs every 10 minutes and stamps `lastCheckedAt` on
// the ledger rows it touches, so six missed ticks is an hour of silence.
const AUTOLIST_STALE_TICKS = 6;

// Farm-loop freshness (docs/LIVE-FIXES-1003.md §A6). Unlike LOOP_BUDGETS these
// scale with each loop's own interval: ok within 2.5 intervals (a slow pass
// plus a missed tick), warn up to 6, fail beyond.
const LOOP_OK_INTERVALS = 2.5;
const LOOP_WARN_INTERVALS = 6;
// The loops' stamps are in memory and empty after every restart, and the loops
// start staggered (the allocator 3 min after boot, the brain 6 min), so for the
// first 15 minutes a loop that has not run yet is not late.
const LOOP_BOOT_GRACE_MS = 15 * 60 * 1000;
// How far a pass's last-run stamp may trail its own clean-finish stamp and
// still be the same pass (an engine may stamp lastRun in `finally`, just after
// lastOkAt). Far below the 3-min tick of the fastest loop, so a pass that
// failed after a clean one is never mistaken for it.
const LOOP_PASS_SLACK_MS = 60 * 1000;

// The four farm loops nothing proved alive (defect 7 of
// docs/FARM-DISTRIBUTION-MAP.md — the allocator's heartbeat was a console line),
// each read through the one synchronous hook its owner exports for this page
// (docs/LIVE-FIXES-1003.md §3). `fallbackMin` is the cadence production runs
// (FARM-DISTRIBUTION-MAP §3.4), used only when a hook leaves out intervalMin,
// and the row says so.
const FARM_LOOPS = [
  {
    id: "autoFarmer",
    label: "auto-farm tick (legacy engine)",
    dep: "autoFarmer",
    hook: "loopStatus",
    lastKey: "lastTickAt",
    fallbackMin: 10,
    offNote: "switched off in settings",
  },
  {
    id: "farm2",
    label: "farm2 lane supervisor",
    dep: "farm2Supervisor",
    hook: "loopStatus",
    lastKey: "lastRun",
    fallbackMin: 3,
    offNote: "switched off (autoFarm.farm2Enabled)",
    // A cycle does nothing while the master auto-farm switch is off, whatever
    // farm2's own switch says, so a quiet supervisor then is the design.
    followsMaster: true,
  },
  {
    id: "unclaimedAllocator",
    label: "no-claim fleet allocator",
    dep: "unclaimedAllocator",
    hook: "status",
    lastKey: "lastRun",
    fallbackMin: 60,
    // It MEASURES every pass and only ACTS when autoFarm.noclaimAutoSize is on,
    // so its loop has no off state: a silent allocator is always a finding.
    alwaysOn: true,
  },
  {
    id: "demandBrain",
    label: "farm brain (test log)",
    dep: "demandBrain",
    hook: "loopStatus",
    lastKey: "lastRunAt",
    fallbackMin: 60,
    offNote: "switched off (autoFarm.demandBrain.enabled)",
    // It logs nothing until it is switched on, so it is judged only then.
    onlyWhenEnabled: true,
  },
];

// The no-claim feeder builds every bot on one host, named once in
// utils/noclaimHost (.env NOCLAIM_HOST_ID; noclaimFleet, noclaimWatcher and
// unclaimedAutoList read the same value).
const { HOST_ID: NOCLAIM_HOST_ID } = require("./noclaimHost"); // .env NOCLAIM_HOST_ID
// utils/settings' shipped default for autoFarm.hostMinFreeMb (§1), used only
// when the setting is missing or not a number.
const HOST_MIN_FREE_MB_DEFAULT = 1500;
// The contract's early warning: a host under 1.5x the gate is close to the
// line where the farms stop creating containers on it.
const HOST_RAM_WARN_FACTOR = 1.5;
// A reading is only as fresh as the last time a farm asked the gate. Older than
// two hourly health runs it is history, not the host's memory now — shown,
// never judged, so an old figure can neither cry wolf nor stay green.
const HOST_RAM_STALE_MS = 2 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Shared evidence: what drop bundles have actually sold for
// ---------------------------------------------------------------------------

// A ceiling is the highest price at least CEILING_HITS realised sales reached —
// a price LEVEL. A plain maximum let one outlier set it for everything below:
// an operator-typed hand sale (free-text price, no marketplace), one premium
// whole-account sale, or a typo would turn every system-priced listing under
// it green for 180 days.
const CEILING_HITS = 3;
function ceilingOf(prices, hits = CEILING_HITS) {
  const p = (prices || [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => b - a);
  return p.length >= hits ? p[hits - 1] : 0;
}

// The top few prices, for a detail line that shows what the ceiling stands on.
function topPrices(prices, n = 5) {
  return (prices || [])
    .map(Number)
    .filter((x) => Number.isFinite(x) && x > 0)
    .sort((a, b) => b - a)
    .slice(0, n);
}

// Largest of a list without spreading it into Math.max — a 20,000-row argument
// list is how a check dies of "Maximum call stack size exceeded".
function maxOf(list) {
  let best = 0;
  for (const v of list || []) {
    const n = Number(v);
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}

// The realised price of every drop-bundle sale in the window, per venue and in
// total. Both pricing checks read it, so it is built once per run (cached on the
// run's ctx) — three indexed reads, no marketplace call.
//
// It used to be utils/pricingEvidence.snapshot(), and that was wrong in two ways
// for a question about DROP BUNDLES:
//   - its "sold rows" source has no product filter, so rent-farm WINDOWS sold
//     at $8.00 ("Fortnite Twitch Drops Automatic Farming 1 Year", three of them
//     in September) became Gameflip's bundle ceiling — while listings.venuePrice
//     itself, two lines below, refuses to judge a farm offer by bundle money;
//   - Eldorado / PlayerAuctions / G2G record no SaleSignal, so their sales were
//     invisible (see UNIT_LEDGER_MARKETS).
// The pricer keeps its own evidence; this is the page's, and it only answers
// "what have bundles really sold for".
//
// Three sources, each excluding farm windows and bulk packs (a pack is priced
// for N accounts, so its price says nothing about one bundle):
//   1. SaleSignal "listing_sold" with a price — Gameflip, GGSel, Digiseller, and
//      hand-recorded sales (those carry no marketplace, so they count toward the
//      business-wide ceiling only);
//   2. rows marked "sold", outside the unit-ledger markets (their sales are
//      counted per unit in 3, never twice);
//   3. delivered units on unit-ledger market rows, at the row's price — the only
//      record those markets keep. A row repriced since the sale is a small
//      error in a ceiling; leaving the market out was a 100% error.
async function realisedSales(ctx) {
  if (!ctx.__realisedSales) {
    ctx.__realisedSales = (async () => {
      const since = new Date(ctx.now().getTime() - REALISED_WINDOW_MS);
      const SaleSignal = ctx.dep("SaleSignal");
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const byVenue = new Map();
      const all = [];
      const add = (venue, price) => {
        const p = Number(price);
        if (!Number.isFinite(p) || p <= 0) return;
        all.push(p);
        const v = String(venue || "").toLowerCase();
        if (!v) return;
        if (!byVenue.has(v)) byVenue.set(v, []);
        byVenue.get(v).push(p);
      };

      const signals = await SaleSignal.find(
        {
          source: "listing_sold",
          priceUsd: { $gt: 0 },
          at: { $gte: since },
          bulk: { $ne: true },
        },
        { marketplace: 1, priceUsd: 1, name: 1, dedupeKey: 1 },
      )
        .sort({ at: -1 })
        .limit(20000)
        .lean();
      // ONE entry per SALE. recordListingSale writes one signal per (game,
      // unit) at the full price — dedupeKey "sold:<listingId>:<gameKey>:<seq>"
      // — so a 2-game bundle sold once is two signals, and the same sale's row
      // is marked "sold" as well. Counted per entry, a single $7.99 sale of a
      // multi-game bundle would by itself satisfy the 3-sale ceiling rule.
      const seenSale = new Set();
      const signalListings = new Set();
      signals.forEach((sg, i) => {
        if (isRentFarmTitle(sg.name) || String(sg.marketplace).toLowerCase() === "g2g") return;
        const dk = String(sg.dedupeKey || "");
        const m = /^sold:([0-9a-f]{24}):.*:(\d+)$/i.exec(dk);
        // A hand-recorded sale writes one signal per (account, game) at the
        // price typed — "manual-sold:<accountId>:<game>" — so one account
        // sold by hand is one sale, however many games it carried.
        const hand = /^manual-sold:([0-9a-f]{24}):/i.exec(dk);
        if (m) signalListings.add(m[1].toLowerCase());
        const key = m
          ? "unit:" + m[1].toLowerCase() + ":" + m[2]
          : hand
            ? "hand:" + hand[1].toLowerCase()
            : sg._id
              ? "sig:" + String(sg._id)
              : "row:" + i;
        if (seenSale.has(key)) return;
        seenSale.add(key);
        add(sg.marketplace, sg.priceUsd);
      });

      const sold = await MarketplaceListing.find(
        {
          status: "sold",
          price: { $gt: 0 },
          updatedAt: { $gte: since },
          bulkOfferId: null,
          rentFarm: { $ne: true },
          // FunPay resale rows are cost-plus resales, not what our bundles fetch.
          funpaySource: null,
          marketplace: { $nin: UNIT_LEDGER_MARKETS },
        },
        { marketplace: 1, price: 1, title: 1 },
      )
        .sort({ updatedAt: -1 })
        .limit(20000)
        .lean();
      for (const r of sold) {
        if (isRentFarmTitle(r.title)) continue;
        // Its sale is already counted from its own signals.
        if (r._id && signalListings.has(String(r._id).toLowerCase())) continue;
        add(r.marketplace, r.price);
      }

      // Current row prices qualify Eldorado/PlayerAuctions ledger sales.
      // G2G uses original paid receipts regardless of the listing's update time.
      const ledgerRows = await MarketplaceListing.find(
        {
          bulkOfferId: null,
          rentFarm: { $ne: true },
          funpaySource: null,
          $or: [
            { marketplace: "g2g" },
            {
              marketplace: { $in: UNIT_LEDGER_MARKETS.filter((m) => m !== "g2g") },
              price: { $gt: 0 },
              updatedAt: { $gte: since },
            },
          ],
        },
        { marketplace: 1, price: 1, title: 1, "units.deliveredAt": 1, "units.orderId": 1 },
      )
        .sort({ _id: -1 })
        .limit(5000)
        .lean();
      const sinceMs = since.getTime();
      for (const r of ledgerRows) {
        if (isRentFarmTitle(r.title) || r.marketplace === "g2g") continue;
        for (const u of r.units || []) {
          if (!u || !u.orderId || !u.deliveredAt) continue;
          const at = new Date(u.deliveredAt).getTime();
          if (!(at >= sinceMs)) continue;
          add(r.marketplace, r.price);
        }
      }

      const g2gSales = await require("./g2gSaleReconciliation").loadRealisedSales(
        ledgerRows.filter((r) => !isRentFarmTitle(r.title)), since,
        { Receipt: ctx.dep("G2gOrderReceipt") },
      );
      for (const sale of g2gSales)
        for (let n = 0; n < sale.qty; n++) add("g2g", sale.price);
      return { byVenue, overall: ceilingOf(all), top: topPrices(all), count: all.length };
    })();
  }
  return ctx.__realisedSales;
}

// ---------------------------------------------------------------------------
// Farm loops and host RAM: evidence held in this process
// ---------------------------------------------------------------------------

// A stamp as epoch ms. The hooks hand back Dates; an ISO string or an epoch
// number reads the same, and anything else is no stamp at all.
function stampMs(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
}

// The verdict on one in-process loop. Pure: the clock and the process age are
// arguments, so a test pins both.
//
// A loop's stamp lives in memory and is empty after every restart — the trap
// loops.alive was built around (an in-process counter said "fine" for seven
// days while the pool checker checked nothing). So a loop that has not run
// since this process started is timed FROM the start, and so is a stamp older
// than the start (it can only have been carried over): a restart can hide a
// dead loop for no longer than the loop's own budget. "pending" is that loop
// inside its budget with no pass yet — not proof of life, and not late either.
//
// `since` is when the loop itself last started or was switched on in this
// process, for a hook that says so (demandBrain.loopStatus). Its clock and its
// grace start at the later of that and the boot: a brain switched on in a
// server up seven hours has had minutes, not seven hours, to make its first
// pass (it re-reads its switch every 10 min, and a pass may take 10 more).
function judgeLoop({
  lastAt,
  intervalMin,
  enabled = true,
  now,
  uptimeMs,
  since,
  graceMs = LOOP_BOOT_GRACE_MS,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const intervalMs = Number(intervalMin) * 60 * 1000;
  const okMs = intervalMs * LOOP_OK_INTERVALS;
  const warnMs = intervalMs * LOOP_WARN_INTERVALS;
  const out = {
    status: "unknown",
    ageMs: null,
    okMs,
    warnMs,
    ranSinceStart: false,
    inGrace: false,
    startedAt: null,
    fromSince: false,
  };
  if (enabled === false) return { ...out, status: "off" };
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return out;
  const up = Number(uptimeMs);
  const bootAt =
    uptimeMs != null && Number.isFinite(up) && up >= 0 ? nowMs - up : null;
  const sinceMs = stampMs(since);
  const fromSince = sinceMs != null && (bootAt == null || sinceMs > bootAt);
  const startedAt = fromSince ? sinceMs : bootAt;
  const last = stampMs(lastAt);
  const ranSinceStart = last != null && (startedAt == null || last >= startedAt);
  const from = ranSinceStart ? last : startedAt;
  // No pass on record and no idea when the loop started: nothing to time.
  if (from == null) return out;
  const ageMs = Math.max(0, nowMs - from);
  const inGrace = startedAt != null && nowMs - startedAt < graceMs;
  let status;
  if (inGrace || ageMs <= okMs) status = ranSinceStart ? "ok" : "pending";
  else if (ageMs <= warnMs) status = "warn";
  else status = "fail";
  return { ...out, status, ageMs, ranSinceStart, inGrace, startedAt, fromSince };
}

// The auto-lister's verdict when no ledger row is `listed`. Pure: the clock
// and the process age are arguments.
//
// The DB stamp autolist.running normally reads is written only on listed rows,
// so when everything has sold it stops moving while the lister keeps running.
// That turned the check red on a healthy loop for hours (2026-10-24). With
// nothing listed, the evidence is the lister's own last pass, timed from the
// restart like judgeLoop: a stamp older than the boot can only be carried over,
// and a loop with no pass since the boot is timed from the boot. So a restart
// hides a dead lister for one budget at most. No pass yet inside that budget is
// `unknown`, not `ok`.
function judgeIdleLister({ lastAt, uptimeMs, now, budgetMs } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const up = Number(uptimeMs);
  const bootAt =
    uptimeMs != null && Number.isFinite(up) && up >= 0 ? nowMs - up : null;
  const last = stampMs(lastAt);
  const ranSinceStart = last != null && (bootAt == null || last >= bootAt);
  if (ranSinceStart) {
    const ageMs = Math.max(0, nowMs - last);
    return { status: ageMs > budgetMs ? "fail" : "ok", ageMs, ranSinceStart, bootAt };
  }
  if (bootAt == null) return { status: "unknown", ageMs: null, ranSinceStart, bootAt };
  const ageMs = Math.max(0, nowMs - bootAt);
  return { status: ageMs > budgetMs ? "fail" : "unknown", ageMs, ranSinceStart, bootAt };
}

// autolist.running when no ledger row is `listed`: reads the lister's last pass
// from the copy the server runs. Any read problem is `unknown`, never a crash.
async function idleListerVerdict(ctx, { lister, tickMs, budget, threshold }) {
  const evidence =
    "Nothing is listed, so no ledger row gets the DB stamp. The evidence is " +
    "the lister's own last pass, held in memory by the server that runs it. " +
    "Tick is " +
    fmtAge(tickMs) +
    "; " +
    AUTOLIST_STALE_TICKS +
    " missed ticks is the budget.";
  let st = null;
  try {
    st = lister && typeof lister.status === "function" ? lister.status() : null;
  } catch {
    st = null;
  }
  if (!st) {
    return {
      status: "unknown",
      measured: null,
      threshold,
      summary:
        "Nothing is listed right now, and this run cannot see the lister's " +
        "last pass (it is not inside the server that runs the lister)",
      detail: evidence,
    };
  }
  let up = null;
  try {
    const f = ctx.dep("uptimeMs");
    const n = Number(typeof f === "function" ? f() : f);
    up = Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    up = null;
  }
  const v = judgeIdleLister({
    lastAt: st.lastRun && st.lastRun.at,
    uptimeMs: up,
    now: ctx.now(),
    budgetMs: budget,
  });
  let summary;
  if (v.ranSinceStart) {
    summary =
      "Nothing is listed right now; the lister's last pass started " +
      fmtAge(v.ageMs) +
      " ago";
  } else if (v.status === "fail") {
    summary =
      "Nothing is listed, and no lister pass has finished since the restart " +
      fmtAge(v.ageMs) +
      " ago";
  } else if (v.bootAt != null) {
    summary =
      "Nothing is listed, and the server restarted " +
      fmtAge(v.ageMs) +
      " ago — the lister's first pass is not proved yet";
  } else {
    summary = "Nothing is listed, and the lister has no pass on record in this process";
  }
  if (st.running) summary += " (a pass is running now)";
  return {
    status: v.status,
    measured: fmtAge(v.ageMs),
    threshold,
    summary,
    detail: evidence,
  };
}

// An error a hook or the gate reports, as one short line: a string, or an
// Error's message.
function hookError(v) {
  const s =
    typeof v === "string"
      ? v
      : v && typeof v.message === "string"
        ? v.message
        : "";
  return s.replace(/\s+/g, " ").trim().slice(0, 160);
}

// A wall-clock time for a summary line, to the minute, UTC.
function fmtClock(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
}

// One loop's hook, read defensively. A module this process has not loaded, a
// hook its owner has not exported, one that throws or one that answers nothing
// is that loop's `unknown` — never the whole check's crash. Awaited although
// the contract makes every hook synchronous: a hook that turned async must
// still be read, not mistaken for a loop with no stamp.
async function readLoopHook(ctx, def) {
  const why = (e) => String((e && e.message) || e).slice(0, 120);
  let mod;
  try {
    mod = ctx.dep(def.dep);
  } catch (e) {
    return { error: "could not be loaded: " + why(e) };
  }
  if (!mod) {
    return {
      error:
        "not loaded in this process — this run is not inside the server that " +
        "runs the loop, so its stamp cannot be seen from here",
    };
  }
  if (typeof mod[def.hook] !== "function") {
    return { error: def.dep + "." + def.hook + "() is not exported" };
  }
  try {
    const status = await mod[def.hook]();
    if (!status || typeof status !== "object") {
      return { error: def.dep + "." + def.hook + "() returned no status" };
    }
    return { status };
  } catch (e) {
    return { error: def.dep + "." + def.hook + "() threw: " + why(e) };
  }
}

// autoFarm.hostMinFreeMb as §1 defines it: a positive number is the line, 0
// (or less) switches the gate off, and a missing or non-numeric value is the
// shipped default — so a half-written setting never makes this check laxer
// than the gate.
// ---------------------------------------------------------------------------
// SOOP farm logins (docs/SOOP-FARM-CONTRACT.md §16)
// ---------------------------------------------------------------------------

// The farm re-checks every login six-hourly and whenever a drops call is
// refused, so a newest check older than two sweeps is a memory, not a reading.
const SOOP_CHECK_STALE_MS = 13 * 60 * 60 * 1000;
// The two ways a login stops being able to farm, as the account row names them.
const SOOP_LOST = {
  not_logged_in: "logged out",
  drops_rejected: "refused by the drops site",
};

// Pure: the verdict on the SOOP panel's own state (utils/soopFarm.stateView()).
//   fail     an active bot — or every login — has no login left that can farm,
//            or the connection itself can earn nothing (proxy unusable, or SOOP
//            sees a country it does not credit)
//   warn     some logins cannot farm, but every active bot still has one that can
//   unknown  the last call to SOOP failed, or no login has been checked recently
//            enough to call it working. A tunnel blip is not a dead login, and a
//            login status only ever changes on a definite answer from SOOP.
function judgeSoopLogins(state, nowMs) {
  const s = state || {};
  const accounts = (s.accounts || []).filter((a) => a && !a.sold);
  const lost = accounts.filter((a) => SOOP_LOST[a.status]);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const bots = (s.bots || []).filter((b) => b && b.active);
  const botOf = new Map();
  const deadBots = [];
  for (const b of bots) {
    const mine = (b.accountIds || []).map((id) => byId.get(id)).filter(Boolean);
    for (const a of mine) botOf.set(a.id, b.name || b.id);
    if (mine.length && mine.every((a) => SOOP_LOST[a.status])) {
      deadBots.push(b.name || b.id);
    }
  }
  // The panel's own error alerts about the connection. Two of them are settled
  // facts — the proxy cannot be used at all, SOOP does not credit this country —
  // and with either a login being accepted is beside the point. The third, "the
  // last call failed", is what a blip on the tunnel looks like.
  const eg = s.egress || {};
  const proxyDead = Boolean(eg.proxied) && !eg.ready;
  const errors = (s.alerts || []).filter((x) => x && x.level === "error");
  const blocked = errors.filter((x) => x.kind === "country" || (x.kind === "egress" && proxyDead));
  const unreachable = errors.filter((x) => x.kind === "egress" && !proxyDead);
  const items = [
    ...[...blocked, ...unreachable].map((x) => ({
      label: "connection",
      problem: String(x.msg || "").slice(0, 160),
    })),
    ...lost.map((a) => ({
      login: a.id,
      problem: SOOP_LOST[a.status],
      bot: botOf.get(a.id) || "none",
    })),
  ];
  let newest = null;
  for (const a of accounts) {
    const t = a.lastCheckedAt ? new Date(a.lastCheckedAt).getTime() : NaN;
    if (Number.isFinite(t) && (newest == null || t > newest)) newest = t;
  }
  const checkAgeMs = newest == null ? null : Math.max(0, nowMs - newest);
  const stale =
    accounts.length > 0 && (checkAgeMs == null || checkAgeMs > SOOP_CHECK_STALE_MS);
  const allLost = accounts.length > 0 && lost.length === accounts.length;
  let status = "ok";
  if (blocked.length || allLost || deadBots.length) status = "fail";
  else if (lost.length) status = "warn";
  else if (unreachable.length || stale) status = "unknown";
  return {
    status,
    total: accounts.length,
    lost: lost.length,
    refused: lost.filter((a) => a.status === "drops_rejected").length,
    loggedOut: lost.filter((a) => a.status === "not_logged_in").length,
    deadBots,
    blocked: blocked.map((x) => String(x.msg || "")),
    unreachable: unreachable.map((x) => String(x.msg || "")),
    checkAgeMs,
    stale,
    items,
  };
}

function hostMinFreeMbOf(af) {
  const raw = af ? af.hostMinFreeMb : undefined;
  if (raw == null || raw === "") return HOST_MIN_FREE_MB_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return HOST_MIN_FREE_MB_DEFAULT;
  return Math.max(0, n);
}

// The host the auto-farm creates its containers on: autoFarm.hostId, or, when
// that is blank, whatever the engine itself picks (autoFarmer.resolveFarmHost —
// "the first ssh host"), so this watches the machine the gate is asked about
// rather than a second guess at it. Production sets hostId "contabo2" (since 2026-10-21).
function farmHostIdOf(ctx, af) {
  const set = String((af && af.hostId) || "").trim();
  if (set) return set;
  try {
    const engine = ctx.dep("autoFarmer");
    const host =
      engine && typeof engine.resolveFarmHost === "function"
        ? engine.resolveFarmHost(af)
        : null;
    return host && host.id ? String(host.id) : "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

const CHECKS = [
  {
    id: "eldorado.offers",
    title: "Eldorado offers match what we can deliver",
    group: "listings",
    severity: "critical",
    // Three questions the hourly run could not answer before, all from ONE
    // paginated read of Eldorado's own offer list (~4 calls for 158 offers) —
    // cheap enough for an hourly check, unlike one API call per listing.
    //
    // Every one of them was found by hand on 2026-09-09, which is the argument
    // for the check existing at all:
    //
    //  1. DRIFT. Three rows read `status: "active"` here while Eldorado had
    //     them Paused. Nothing reconciles Eldorado status: the only sweep that
    //     reads it back (unclaimedAutoList.reconcileRowsPass) is scoped to
    //     `origin: "unclaimed"`, and 23 of the 24 Eldorado rows are `manual`.
    //     Harmless to a buyer, but it makes every count we render a lie.
    //
    //  2. UNTRACKED SELLABLE OFFERS. Eldorado had 106 active offers against 24
    //     rows. That is not automatically wrong — 87 of them are rent-farm
    //     offers, which the fulfiller matches by TITLE and not by listing row —
    //     but an active BUNDLE offer with no row cannot be auto-delivered at
    //     all: deliverOrder returns "no listing row for offer <id>" and the
    //     buyer waits out the delivery guarantee.
    //
    //  3. UNRESOLVABLE RENT-FARM TITLES. A rent-farm order is filled by parsing
    //     its offer title into a game and a term. All 87 live offers resolve
    //     today, across 29 games — but publishing one for a game the farm does
    //     not know creates an offer that takes money and can never be filled,
    //     and nothing else would notice until a buyer paid.
    //
    // A fourth came later. BACK ON SALE: an offer whose row we took off sale
    // (delisted, sold, removed) can go Active again. On 2026-09-28 the stock
    // sync re-opened 00ec3522, delisted since 09-07, by pushing its quantity,
    // and this check called it "no listing row" — which sent the reader
    // looking for a row that was there all along. It is named for what it is.
    async run(ctx) {
      const mp = ctx.dep("marketplaces");
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const farm = ctx.dep("eldoradoFarmService");

      // Page the account's own offers. Bounded: a runaway page count would turn
      // an hourly check into a crawl of the marketplace. The list carries
      // closed and expired history too (328 offers for 251 live on 2026-10-01),
      // so the cap is 20 pages — the keep-alive's own listOwnOffers bound — and
      // the run remembers whether it read them all.
      const offers = [];
      let page = 1;
      let pages = 1;
      let totalPages = 1;
      try {
        do {
          const r = await mp.eldoradoMyListings(page, 50);
          if (!r) break;
          totalPages = Number(r.totalPages) || 1;
          pages = Math.min(totalPages, 20);
          for (const o of r.results || []) offers.push(o);
          page += 1;
        } while (page <= pages);
      } catch (e) {
        // A marketplace we could not read is `unknown`, never `fail` — the
        // contract's rule, and the one that stops a session hiccup reading as a
        // broken marketplace.
        return {
          status: "unknown",
          measured: null,
          threshold: "Eldorado's offer list is readable",
          summary: "Could not read Eldorado's offers: " + String(e.message || e).slice(0, 120),
          detail: "Not evidence of a problem — only that this check could not run.",
        };
      }
      if (!offers.length) {
        return {
          status: "unknown",
          measured: 0,
          threshold: "Eldorado's offer list is readable",
          summary: "Eldorado returned no offers at all, which is not a state we can act on",
          detail: "An empty list reads the same as a failed read, so it is reported as unknown.",
        };
      }

      const listComplete = page > totalPages;
      const live = offers.filter((o) => String(o.offerState || "") === "Active");
      const liveIds = new Set(live.map((o) => String(o.id)));
      // Every offer the list returned, whatever its state, so a mismatch can say
      // WHAT Eldorado thinks the offer is instead of only that it is not Active.
      const offerById = new Map(offers.map((o) => [String(o.id), o]));
      const rows = await MarketplaceListing.find(
        { marketplace: "eldorado", status: "active" },
        {
          externalId: 1,
          title: 1,
          price: 1,
          autoPaused: 1,
          bulkOfferId: 1,
          "units.deliveredAt": 1,
          "units.orderId": 1,
        },
      )
        .limit(2000)
        .lean();
      // Every active row — auto-paused ones too — still owns its offer, so an
      // Active offer behind one is tracked, not "no listing row".
      const rowIds = new Set(rows.map((r) => String(r.externalId)));

      // Offers on the offline hold (autoFarm.eldoradoOfflineHold) are a manual
      // line on purpose: the fulfiller sends the canned reply and the operator
      // hands the goods over, so "no listing row" is their designed state.
      // Parsed the way eldoradoFulfiller.eldoradoOfflineHold does — a hold with
      // no message is off.
      let holdOffers = new Set();
      try {
        const hold = (ctx.dep("settings").getAutoFarm() || {}).eldoradoOfflineHold;
        if (hold && String(hold.message || "").trim() && Array.isArray(hold.offers)) {
          holdOffers = new Set(hold.offers.map((o) => String(o)));
        }
      } catch {
        /* settings unreadable — judge every offer, as before */
      }
      const manualLine = [];

      const problems = [];
      let unverified = 0;

      for (const r of rows) {
        // An auto-paused row is one the stock sync paused itself ("paused: no
        // claimable stock") and resumes on its own when stock returns; it keeps
        // status "active" by design, so Eldorado not showing it Active is the
        // intended state, not drift. Counting it made the board fail on two such
        // R6 offers on 2026-09-27.
        if (r.autoPaused) continue;
        // A bulk pack row (docs/bulk-packs/FIXES-1.md R3-8) stays "active" while
        // its bulk loop pauses the offer (sold out, owner pause); the loop owns
        // that state, so it is not drift. It still counts as tracked below.
        if (r.bulkOfferId) continue;
        if (!liveIds.has(String(r.externalId))) {
          const o = offerById.get(String(r.externalId)) || null;
          // Not found in a list read only in part proves nothing: counted as
          // unverified, never as a mismatch.
          if (!o && !listComplete) {
            unverified += 1;
            continue;
          }
          problems.push({
            kind: "we say active, Eldorado does not",
            offer: r.externalId,
            title: String(r.title || "").slice(0, 70),
            eldoradoState: o
              ? String(o.offerState || "?")
              : listComplete
                ? "not in Eldorado's list"
                : "not in the part of Eldorado's list that was read",
            eldoradoQty: o && Number.isFinite(Number(o.quantity)) ? Number(o.quantity) : null,
            why: whyNotActive(o, r, { complete: listComplete, now: ctx.now() }),
          });
        }
      }

      const untracked = [];
      for (const o of live) {
        const title = String(o.offerTitle || "");
        const isFarm = /\bAutomatic\s+Farming\b/i.test(title);
        if (isFarm) {
          // Ask the REAL resolver, in the shape a real order carries.
          const parsed = await farm
            .parseFarmOrder({ orderOfferDetails: { offerTitle: title } })
            .catch(() => null);
          if (!parsed || !parsed.days || !parsed.game) {
            problems.push({
              kind: "rent-farm offer the farm cannot fill",
              offer: String(o.id),
              title: title.slice(0, 70),
              why: !parsed
                ? "title does not parse"
                : !parsed.days
                  ? "no farming term in the title"
                  : 'game "' + parsed.rawGame + '" is unknown to the farm',
            });
          }
          continue;
        }
        if (!rowIds.has(String(o.id))) {
          if (holdOffers.has(String(o.id))) {
            manualLine.push(title.slice(0, 70));
            continue;
          }
          untracked.push({ offer: String(o.id), title: title.slice(0, 70) });
        }
      }

      // A live offer with no ACTIVE row may still have a row: one we took off
      // sale. One read names the status of every such row. A failed read keeps
      // the old label, so the offer is flagged either way; an active row found
      // here (a row past the limit above) means the offer is tracked after all.
      let rowStatuses = new Map();
      if (untracked.length) {
        try {
          const others = await MarketplaceListing.find(
            { marketplace: "eldorado", externalId: { $in: untracked.map((u) => u.offer) } },
            { externalId: 1, status: 1 },
          )
            .limit(2000)
            .lean();
          for (const r of others) {
            const id = String(r.externalId);
            if (!rowStatuses.has(id)) rowStatuses.set(id, new Set());
            rowStatuses.get(id).add(String(r.status || "?"));
          }
        } catch {
          rowStatuses = new Map();
        }
      }
      for (const u of untracked) {
        const statuses = rowStatuses.get(u.offer);
        if (statuses && statuses.has("active")) continue;
        if (statuses && statuses.size) {
          problems.push({
            kind: "live on Eldorado but our row says " + [...statuses].join("/"),
            offer: u.offer,
            title: u.title,
            why:
              "a listing we took off sale is on sale again — pause it on Eldorado, " +
              "or relist its row if it should sell",
          });
          continue;
        }
        problems.push({
          kind: "sellable bundle offer with no listing row",
          offer: u.offer,
          title: u.title,
        });
      }

      const n = problems.length;
      // A list read only in part cannot clear the offers it never saw: an
      // untracked bundle offer on an unread page is a paid order nobody can
      // deliver. Problems found are still real; "all fine" is never claimed.
      const partial = listComplete
        ? ""
        : " Eldorado's offer list was read only in part (" + Math.min(page - 1, totalPages) +
          " of " + totalPages + " page(s)) — offers on the unread pages were not checked" +
          (unverified
            ? ", and " + unverified + " active row(s) whose offer was not among the " +
              "pages read are unverified, not counted"
            : "") +
          ".";
      const manualNote = manualLine.length
        ? " " + manualLine.length + " offline-hold offer(s) with no listing row " +
          "are a manual line and not counted: " + manualLine.join("; ").slice(0, 160) + "."
        : "";
      return {
        status: n ? "fail" : listComplete ? "ok" : "unknown",
        measured: n,
        threshold:
          "0 mismatches between Eldorado's " + live.length +
          " live offer(s) and what we can deliver",
        summary: n
          ? n + " Eldorado offer(s) do not line up with our stock: " +
            [...new Set(problems.map((p) => p.kind))].join("; ")
          : listComplete
            ? "All " + live.length + " live Eldorado offers are tracked and fillable"
            : "No mismatch among the " + live.length + " live offer(s) read, but " +
              "Eldorado's list was read only in part",
        detail:
          "Read from Eldorado's own offer list. A rent-farm offer is matched by " +
          "TITLE rather than by a listing row, so it is checked against the real " +
          "resolver instead of being counted as untracked. Auto-paused rows " +
          "(paused by the stock sync, resumed by it) are not drift. A live offer " +
          "whose row is delisted, sold or removed is named by that status: a " +
          "listing taken off sale that is on sale again. A row Eldorado does not " +
          "show as Active carries Eldorado's own state and quantity: Closed with " +
          "units still on our row is a delivered sale that was never recorded." +
          partial +
          manualNote,
        items: capItems(problems),
      };
    },
  },
  {
    id: "orders.undelivered",
    title: "Paid orders awaiting delivery",
    group: "orders",
    severity: "critical",
    // The rent-farm queue is where both lost orders were, and it is the only
    // order queue with a local row per PAID order (FarmServiceOrder is claimed
    // on the marketplace order id before anything is provisioned). Bundle sales
    // on the marketplaces leave no such row, so they are honestly out of scope
    // here rather than half-covered.
    async run(ctx) {
      const FarmServiceOrder = ctx.dep("FarmServiceOrder");
      const cutoff = new Date(ctx.now().getTime() - ORDER_GRACE_MS);
      const query = {
        deliveredAt: null,
        // "cancelled" is terminal like "delivered": the buyer walked away, so
        // nobody is waiting. An alert that fires forever over a closed order is
        // an alert that gets ignored on the day it matters.
        state: { $nin: ["delivered", "cancelled"] },
        // A `failed` order gets no grace at all — it has already given up.
        $or: [{ state: "failed" }, { createdAt: { $lte: cutoff } }],
      };
      const total = await FarmServiceOrder.countDocuments(query);
      const rows = total
        ? await FarmServiceOrder.find(query)
            .sort({ createdAt: 1 })
            .limit(ITEM_CAP)
            .lean()
        : [];
      const oldest = rows.length ? ageMs(rows[0].createdAt, ctx.now()) : null;
      return {
        status: total > 0 ? "fail" : "ok",
        measured: total,
        threshold: "0 undelivered after " + fmtAge(ORDER_GRACE_MS),
        summary: total
          ? total +
            " paid order(s) still undelivered — oldest waiting " +
            fmtAge(oldest)
          : "No paid rent-farm order is waiting for delivery",
        detail:
          "FarmServiceOrder rows that are not `delivered` and carry no " +
          "deliveredAt stamp. A buyer is waiting from the moment one appears.",
        items: capItems(
          rows.map((r) => ({
            orderId: r.orderId,
            market: r.market,
            game: r.game,
            state: r.state,
            attempts: r.attempts || 0,
            waiting: fmtAge(ageMs(r.createdAt, ctx.now())),
            lastError: String(r.lastError || "").slice(0, 160),
          })),
        ),
      };
    },
  },

  {
    id: "rentfarm.capacity",
    title: "Rent-farm stack slots free",
    group: "rentfarm",
    severity: "critical",
    // Reuses utils/rentFarmCapacity's own snapshot() and levelFor() rather than
    // recounting slots here. Two numbers for one question is how the 10/10 stack
    // went unnoticed while every other dial read fine; the page and the Telegram
    // alert now cannot disagree, because they are the same function.
    async run(ctx) {
      const rf = ctx.dep("rentFarmCapacity");
      const snap = await rf.snapshot();
      const threshold = "> " + rf.LOW_WATER + " free slots (0 = cannot fill)";
      if (!snap.readable) {
        return {
          status: "unknown",
          measured: null,
          threshold,
          summary: "No rental stack could be read — capacity is unknown",
          detail: snap.offlineHosts.length
            ? "host(s) offline: " + snap.offlineHosts.join(", ")
            : "",
        };
      }
      const level = rf.levelFor(snap.totalFree);
      let status = level === "empty" ? "fail" : level === "low" ? "warn" : "ok";
      let note = "";
      // An offline host is a READ failure, not missing capacity: its slots may
      // be sitting there free. Reporting "0 free" off a partial read is exactly
      // the Pi-hiccup-as-marketplace-fault mistake, so a bad verdict built on an
      // incomplete read is downgraded to `unknown`. A GOOD verdict survives —
      // hosts we could not read can only add slots, never remove them. Nor can
      // they lift the holder's account limit: when THAT is what binds, the bad
      // verdict stands whatever the unread hosts hold.
      const holderLimited = snap.limitedBy === "holder-limit" && !!snap.quota;
      if (snap.offlineHosts.length && status !== "ok" && !holderLimited) {
        status = "unknown";
        note =
          "verdict withheld: " +
          snap.offlineHosts.length +
          " host(s) offline and not counted (" +
          snap.offlineHosts.join(", ") +
          ")";
      }
      return {
        status,
        measured: snap.totalFree,
        threshold,
        summary: holderLimited
          ? snap.totalFree +
            " usable slot(s) — capped by the rent-farm holder's account limit (" +
            snap.quota.used +
            "/" +
            snap.quota.max +
            " used); the stacks have " +
            snap.stackFree +
            " free of " +
            snap.totalCapacity
          : snap.totalFree +
            " free slot(s) across " +
            snap.readable +
            " readable stack(s) of " +
            snap.totalCapacity +
            " total",
        detail:
          note ||
          (holderLimited
            ? "Raise the Account limit of the holder renter operator-selffarm " +
              "(Renters page): every rent-farm order is refused at that limit, " +
              "however many stack slots are free."
            : "One order holds one slot until its window lapses (180-day and " +
              "1-year windows are sold), so slots free far slower than they fill."),
        items: capItems(
          snap.stacks
            .slice()
            .sort((a, b) => a.remaining - b.remaining)
            .map((s) => ({
              host: s.host,
              file: s.file,
              used: s.used,
              capacity: s.capacity,
              remaining: s.remaining,
            })),
        ),
      };
    },
  },

  {
    id: "rentfarm.coverage",
    title: "Rent-farm offers that can be delivered",
    group: "rentfarm",
    severity: "critical",
    // The exposure PART A of the contract measured: 8 live "Automatic Farming"
    // offers (gameflip 5, ggsel 3) whose marketplaces have no farm service and
    // which held 0 stock. Each one would take a payment and then fail with
    // "Out of stock — no unsold account holds this whole bundle", which is
    // order e69b19d3's outcome with a different cause. They were paused on
    // 2026-09-09; this check is what proves they stay that way, and catches the
    // next one published by hand.
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const rows = await MarketplaceListing.find(
        { status: "active" },
        {
          title: 1,
          marketplace: 1,
          externalId: 1,
          url: 1,
          price: 1,
          autoDeliver: 1,
          accountLogin: 1,
          units: 1,
          lastStock: 1,
          autoPaused: 1,
        },
      ).sort({ _id: 1 })
          .lean();
      const farmOffers = rows.filter((r) => isRentFarmTitle(r.title));
      // A row the stock sync already paused is not on sale, and pausing at zero
      // stock is precisely the handling this check would otherwise demand — so
      // counting it as undeliverable would flag the fix as the fault.
      const live = farmOffers.filter((r) => !r.autoPaused);
      const paused = farmOffers.length - live.length;
      const offenders = live.filter(
        (r) =>
          !FARM_SERVICE_MARKETS.has(r.marketplace) && !hasDeliverableStock(r),
      );
      return {
        status: offenders.length ? "fail" : "ok",
        measured: offenders.length,
        threshold: "0 of " + live.length + " live rent-farm offer(s)",
        summary: offenders.length
          ? offenders.length +
            " live rent-farm offer(s) cannot be delivered at all — no farm " +
            "service on that marketplace and no stock attached"
          : live.length +
            " live rent-farm offer(s), every one either has a farm service or stock",
        detail:
          "Only " +
          [...FARM_SERVICE_MARKETS].join(", ") +
          " can provision an account after the sale. Elsewhere the content must " +
          "already be attached before the buyer pays." +
          (paused ? " " + paused + " paused offer(s) not judged." : ""),
        items: capItems(
          offenders.map((r) => ({
            marketplace: r.marketplace,
            externalId: r.externalId,
            title: String(r.title || "").slice(0, 120),
            price: r.price,
            url: r.url,
          })),
        ),
      };
    },
  },

  {
    id: "listings.stale",
    title: "Listings advertising drops nobody holds",
    group: "listings",
    severity: "critical",
    // Every event we farm dies on a schedule: when a wave ends its drops stop
    // being claimable and leave the account's inventory, while the listing text
    // does not change. Eldorado order 99d443eb sold a 10-item Overwatch bundle
    // as "Week 1 + Week 2" and delivered accounts that by then held only Week 2 —
    // the buyer counted his loot boxes and was right.
    //
    // The verdict comes from unclaimedCoverage.liveCoverage, the SAME gate
    // the fulfillers use at hand-over, so this page can never say a listing is
    // fine that delivery would refuse. Only rows whose stock is the no-claim
    // ledger are judged; an archive-backed row is a different join and is
    // counted as not-judged rather than guessed at.
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const UnclaimedAccount = ctx.dep("UnclaimedAccount");
      const coverage = ctx.dep("unclaimedCoverage");
      const audit = ctx.dep("unclaimedListingAudit");

      const listings = await MarketplaceListing.find(
        {
          status: "active",
          autoPaused: { $ne: true },
          "requiredDrops.0": { $exists: true },
        },
        {
          title: 1,
          marketplace: 1,
          externalId: 1,
          url: 1,
          requiredDrops: 1,
          unclaimedGame: 1,
          set: 1,
          origin: 1,
          accountLogin: 1,
        },
      ).sort({ _id: 1 })
          .lean();

      // `requiredDrops` is the buyer contract and the gate is opt-in per row, so
      // with none declared there is nothing to compare stock against. That is
      // "cannot answer", not "all good".
      if (!listings.length) {
        return {
          status: "unknown",
          measured: null,
          threshold: "0 listings short of their advertised items",
          summary:
            "No active listing declares requiredDrops — nothing to check stock against",
          detail:
            "A row with no advertised item list keeps its pre-gate delivery " +
            "behaviour, so this check has no contract to judge it by.",
        };
      }

      const judgeable = listings.filter(
        (l) => l.unclaimedGame || l.origin === "unclaimed",
      );
      const notJudged = listings.length - judgeable.length;
      if (!judgeable.length) {
        return {
          status: "unknown",
          measured: null,
          threshold: "0 listings short of their advertised items",
          summary:
            notJudged +
            " listing(s) declare items but all are archive-backed — not judged here",
          detail:
            "Archive-backed stock is picked by SET out of the Drop Archive, a " +
            "different join from the no-claim ledger this check reads.",
        };
      }

      const tick = Math.floor(ctx.now().getTime() / (60 * 60 * 1000));
      const { window, notReached } = rotateWindow(
        judgeable,
        STALE_LISTING_CAP,
        tick,
      );

      const offenders = [];
      let unresolved = 0;
      for (const listing of window) {
        const required = coverage.listingRequirements(listing);
        if (!required.size) {
          // `requiredDrops.0` exists but every name is blank (the schema
          // defaults `name` to ""), so there is no contract to check. Skipping
          // it silently counted it toward "judged" and made the check look more
          // thorough than it was.
          unresolved += 1;
          continue;
        }
        const query = listing.unclaimedGame
          ? {
              source: "noclaim",
              game: audit.gameFilter(listing.unclaimedGame),
              status: { $in: audit.SELLABLE_STATUSES },
              soldAt: null,
            }
          : {
              source: "noclaim",
              set: listing.set,
              status: { $in: audit.SELLABLE_STATUSES },
              soldAt: null,
            };
        const fields = {
          login: 1,
          game: 1,
          drops: 1,
          // liveCoverage -> liveHeld -> candForLedger reads the POOL row by
          // `poolAccountId` to get a token. Without it every candidate resolves
          // to null, every verdict degrades to the DB union, and this check
          // silently becomes the very thing it is meant to replace.
          poolAccountId: 1,
        };
        // A VAULT listing (Gameflip, GGSel, Digiseller) sells the accounts
        // already fed to the platform, and the platform hands each buyer one of
        // exactly those. Their ledger rows are `listed` — never one of the spare
        // SELLABLE_STATUSES the query above matches — so such a listing read "no
        // sellable ledger row for this game/set" with its own stock sitting
        // right there. First seen on 2026-09-27 (6 false fails on Gameflip
        // units, fixed then only for a row carrying accountLogin); then five
        // Rainbow Six listings failed for two days on 2026-10-07/09 — four
        // GGSel offers with 2 to 6 listed units each and a Gameflip row with no
        // accountLogin — while every one advertised exactly what its attached
        // accounts held. Judge the attached rows; no spare can stand in for
        // them. A listing with nothing attached is judged as before.
        const attachedBy = [{ listingExternalIds: String(listing.externalId) }];
        if (listing._id != null) attachedBy.push({ listingIds: String(listing._id) });
        const attached = STALE_VAULT_MARKETS.has(listing.marketplace)
          ? await UnclaimedAccount.find(
              {
                source: "noclaim",
                status: "listed",
                soldAt: null,
                $or: attachedBy,
              },
              fields,
            )
              .limit(STALE_ATTACHED_POOL)
              .lean()
          : [];
        const fromVault = attached.length > 0;
        const candidates = fromVault
          ? attached
          : await UnclaimedAccount.find(query, fields)
              .limit(STALE_CANDIDATE_POOL)
              .lean();

        // The ledger-only pass is an ordering hint, never a verdict: ledger
        // `drops[]` is whatever the last no-claim scan wrote (3-6 items on rows
        // DropLog knew 7-39 for), so judging on it alone would condemn healthy
        // listings. Try the rows it likes first, then the rest.
        const { covering, short } = coverage.partitionByCoverage(
          candidates,
          required,
        );
        // Spare stock answers "can ANY account honour this?" — one holder is
        // enough, so the likely ones are read first. A vault's units each go to
        // some buyer, so there the question is "does any unit fall short?" and
        // the unlikely ones are read first: one unit that cannot cover is a
        // stale listing whatever its neighbours hold.
        const walk = (fromVault ? short.concat(covering) : covering.concat(short)).slice(
          0,
          STALE_CANDIDATE_CAP,
        );
        let holder = null;
        let shortUnit = null;
        let degraded = false;
        for (const row of walk) {
          // liveCoverage, NOT accountCoverage. accountCoverage is the DB union
          // (ledger `drops[]` u DropLog) and both of those are HISTORICAL: they
          // still remember a wave after it has expired off the account. This
          // check exists to catch exactly that, so judging it on them makes it
          // blind by construction — and it is what delivery uses
          // (eldoradoFulfiller.js:205, playerauctionsFulfiller.js:228), so
          // anything else would also be checking a different question from the
          // one a buyer actually hits. On the CAH bundle both DB sources said
          // fine while a live read showed Week 1 gone from all 15 accounts.
          const verdict = await coverage.liveCoverage(row, required);
          // A degraded verdict fell back to those same DB sources, so it is not
          // evidence of coverage. It must not produce a holder — honouring it
          // turned a DropLog outage into a clean bill of health for the whole
          // shop.
          if (verdict.degraded) {
            degraded = true;
            continue;
          }
          if (fromVault) {
            if (!verdict.ok) {
              shortUnit = row;
              break;
            }
            holder = row;
            continue;
          }
          if (verdict.ok) {
            holder = row;
            break;
          }
        }
        if (holder && !shortUnit) continue;
        // A DropLog read that failed leaves a ledger-only verdict, which is
        // exactly the verdict known to be wrong. Count it as unmeasured rather
        // than accuse a listing on evidence we already know under-reports.
        if (degraded && !shortUnit) {
          unresolved += 1;
          continue;
        }
        offenders.push({
          marketplace: listing.marketplace,
          externalId: listing.externalId,
          title: String(listing.title || "").slice(0, 120),
          game: listing.unclaimedGame || (candidates[0] && candidates[0].game) || "",
          advertised: (listing.requiredDrops || []).length,
          candidates: candidates.length,
          missing: candidates.length
            ? coverage.shortfallSummary(shortUnit ? [shortUnit] : candidates, required)
            : "no sellable ledger row for this game/set",
          url: listing.url,
        });
      }

      const status = offenders.length
        ? "fail"
        : unresolved || notReached
          ? "unknown"
          : "ok";
      return {
        status,
        measured: offenders.length,
        threshold:
          "0 of " + window.length + " judged listing(s) short of their items",
        summary: offenders.length
          ? offenders.length +
            " active listing(s) advertise items no sellable account still holds"
          : unresolved
            ? unresolved +
              " listing(s) could not be resolved — the DropLog half of the " +
              "coverage read failed, so no verdict was reached"
            : "Every judged listing has at least one account that covers it" +
              (notReached ? " (" + notReached + " not reached this run)" : ""),
        detail:
          "Verdict is unclaimedCoverage.liveCoverage — the same gate " +
          "delivery uses. A Gameflip, GGSel or Digiseller listing is judged " +
          "on the accounts already in its vault (every one read must cover); " +
          "any other on the spare stock it would draw from." +
          (notJudged
            ? " " + notJudged + " archive-backed row(s) not judged."
            : "") +
          (unresolved
            ? " " + unresolved + " row(s) unresolved (DropLog read degraded)."
            : ""),
        items: capItems(offenders),
      };
    },
  },

  {
    id: "listings.rebundle",
    title: "Bundles smaller than the stock behind them",
    group: "listings",
    severity: "warn",
    // A no-claim account keeps farming after it goes on sale, so an event's
    // later waves land on accounts already listed under the earlier, smaller
    // bundle. The auto-lister's scan only re-groups RELEASED accounts, so a
    // LISTED one never grows into the fuller listing on its own — nothing
    // noticed until now. Read-only: the operator relists with the audit CLI.
    // DB-only — it reads the ledger drops[] expirySalePass refreshes each tick,
    // so it makes no marketplace or Pi call.
    async run(ctx) {
      const audit = ctx.dep("unclaimedListingAudit");
      let rows = [];
      try {
        rows = await audit.listingDriftReport();
      } catch (e) {
        return {
          status: "unknown",
          measured: null,
          threshold: "0 live bundles smaller than their stock",
          summary: "drift report failed: " + e.message,
        };
      }
      const grown = rows.filter((r) => r.verdict === "rebundle");
      return {
        status: grown.length ? "warn" : "ok",
        measured: grown.length,
        threshold: "0 live bundles smaller than their stock",
        summary: grown.length
          ? grown.length +
            " live bundle(s) advertise fewer items than their accounts now hold"
          : "Every live auto-lister bundle matches the stock behind it",
        detail:
          "The accounts kept farming after listing and gained items; relist to " +
          "sell the fuller bundle (scripts/unclaimed-listing-audit.js --listing " +
          "<id> --retitle --apply). Read-only.",
        items: capItems(
          grown.map((r) => ({
            marketplace: r.marketplace,
            externalId: r.externalId,
            title: String(r.title || "").slice(0, 120),
            advertised: (r.advertised || []).length,
            added: (r.added || []).map((a) => a.name).join(", "),
            url: r.url,
          })),
        ),
      };
    },
  },

  {
    id: "listings.overpriced",
    title: "Listings above the realised ceiling",
    group: "listings",
    severity: "warn",
    // Two corrections, both found on the 2026-10-01 board:
    //
    // 1. THE CEILING IS MEASURED, NOT REMEMBERED. It was the constant $4.50 from
    //    2026-09-09, and the detail line went on claiming "the highest price any
    //    of 217 recorded sales fetched" after a $5.00 bundle had sold. It is now
    //    the highest drop-bundle sale in realisedSales() (rent-farm windows and
    //    bulk packs out), falling back to the 09-09 figure only when that read
    //    fails or holds fewer than MIN_CEILING_SALES sales.
    //
    // 2. WHO SET THE PRICE DECIDES THE COLOUR. A system-priced row (auto-lister,
    //    no-claim engine) above every realised sale is the pricer getting it
    //    wrong: fail, as the contract froze. A hand-made row (`origin: "manual"`)
    //    is the owner's stock at the owner's price, which nothing in the system
    //    may reprice (feedback_manual_listings_never_repriced) — above the
    //    ceiling it is a commercial call to look at, not a fault, so it warns.
    //    On 10-01 the whole board read "Something is broken" because of three
    //    310-item whole-account bundles deliberately priced at $7.99.
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      let ceiling = REALISED_CEILING_USD;
      let basis = "";
      try {
        const realised = await realisedSales(ctx);
        if (realised.count >= MIN_CEILING_SALES && realised.overall > 0) {
          ceiling = realised.overall;
          basis =
            "$" + ceiling.toFixed(2) + " is the highest price at least " + CEILING_HITS +
            " of " + realised.count + " drop-bundle sale(s) in the last 180 days " +
            "reached (top sales: " +
            (realised.top || []).map((x) => "$" + x.toFixed(2)).join(", ") +
            "; rent-farm windows and bulk packs not counted). ";
        } else {
          basis =
            "Only " + realised.count + " priced drop-bundle sale(s) in the last 180 " +
            "days, too few to set a ceiling, so the $" + REALISED_CEILING_USD.toFixed(2) +
            " measured on 2026-09-09 stands in. ";
        }
      } catch (e) {
        basis =
          "The realised-sale evidence could not be read (" +
          String((e && e.message) || e).slice(0, 80) + "), so the $" +
          REALISED_CEILING_USD.toFixed(2) + " measured on 2026-09-09 stands in. ";
      }
      const rows = await MarketplaceListing.find(
        {
          status: "active",
          autoPaused: { $ne: true },
          price: { $gt: ceiling },
          // A bulk pack row (docs/bulk-packs/FIXES-1.md R3-8): a Gameflip pack
          // is priced for N accounts, so the one-account ceiling says nothing.
          bulkOfferId: null,
          // A FunPay resale row is priced from its FunPay cost, not our ceiling.
          funpaySource: null,
        },
        {
          title: 1,
          marketplace: 1,
          externalId: 1,
          url: 1,
          price: 1,
          origin: 1,
        },
      ).sort({ _id: 1 })
          .lean();
      const offenders = rows.filter((r) => {
        // $5.00 on PlayerAuctions is the platform's own floor — we could not
        // list lower if we wanted to, so it is not a pricing decision at all.
        if (
          r.marketplace === "playerauctions" &&
          Number(r.price) === PA_PLATFORM_FLOOR_USD
        )
          return false;
        // A rent-farm offer sells a WINDOW, not a farmed account: a different
        // product with a different market (rivals ask 4.99-6.00), so the
        // bundle ceiling says nothing about it.
        if (isRentFarmTitle(r.title)) return false;
        return true;
      });
      const highest = offenders.reduce(
        (max, r) => Math.max(max, Number(r.price) || 0),
        0,
      );
      // Anything but an explicit "manual" counts as system-priced: an unmarked
      // row is the case to be loud about, not the one to excuse.
      const systemPriced = offenders.filter(
        (r) => String(r.origin || "") !== "manual",
      ).length;
      const ownerPriced = offenders.length - systemPriced;
      return {
        status: systemPriced ? "fail" : offenders.length ? "warn" : "ok",
        measured: offenders.length,
        threshold:
          "$" + ceiling.toFixed(2) + " realised ceiling; fail on a system-priced " +
          "listing above it, warn on an owner-priced one",
        summary: offenders.length
          ? offenders.length +
            " active listing(s) priced above $" +
            ceiling.toFixed(2) +
            " (highest $" +
            highest.toFixed(2) +
            ") — " +
            (systemPriced
              ? systemPriced + " priced by the system" +
                (ownerPriced ? ", " + ownerPriced + " by hand" : "")
              : "all owner-priced by hand")
          : "No active listing is priced above what has ever sold",
        detail:
          basis +
          "PlayerAuctions rows at exactly $" +
          PA_PLATFORM_FLOOR_USD.toFixed(2) +
          " (platform floor) and rent-farm offers are excluded. A hand-made " +
          "(manual) listing above the ceiling is the owner's price and only warns; " +
          "a system-priced one fails.",
        items: capItems(
          offenders
            .slice()
            .sort((a, b) => (Number(b.price) || 0) - (Number(a.price) || 0))
            .map((r) => ({
              marketplace: r.marketplace,
              externalId: r.externalId,
              title: String(r.title || "").slice(0, 120),
              price: r.price,
              origin: r.origin,
              url: r.url,
            })),
        ),
      };
    },
  },

  {
    id: "listings.venuePrice",
    title: "Asking more than a marketplace has ever paid",
    group: "listings",
    severity: "warn",
    // `listings.overpriced` above measures every marketplace against ONE
    // business-wide ceiling ($4.50, the best price any sale ever fetched). That
    // ceiling is Gameflip's, and it is blind by construction to the venue that
    // matters: GGSel's highest realised sale is $3.00 and its median is $0.75,
    // so 204 live GGSel rows at a median of $1.55 — twice what the venue has
    // ever paid us — sat under a $4.50 bar and read as fine for months.
    //
    // A venue can only be judged against its own takings, so this check builds
    // one ceiling per marketplace out of that marketplace's realised sales and
    // measures its own rows against it. A venue with fewer than MIN_VENUE_SALES
    // priced sales has no opinion worth acting on and is skipped rather than
    // guessed at — being unmeasured must not read as being wrong.
    //
    // The sales come from realisedSales(), not utils/pricingEvidence: on
    // 2026-10-01 the pricer's snapshot gave Gameflip an $8.00 ceiling built from
    // rent-farm WINDOWS and Eldorado a $1.00 one built from its only 5 rows ever
    // marked sold, so 45 Eldorado bundles were "asking more than Eldorado has
    // ever paid" while it had paid up to $3.56 for 101 units.
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const MIN_VENUE_SALES = MIN_CEILING_SALES;

      let snap = null;
      try {
        const realised = await realisedSales(ctx);
        snap = { platform: realised.byVenue };
      } catch (e) {
        // The join failed. That is not evidence that prices are fine, and it
        // must never render as ok — the whole point of this check is that a
        // silent "no offenders" is how the GGSel drift survived.
        return {
          status: "unknown",
          threshold: "each venue's own highest realised sale",
          summary: "Could not read the realised-price evidence: " + e.message,
          detail:
            "Without the sales snapshot there is no per-venue ceiling to " +
            "compare against. This is a failure to MEASURE, not a finding " +
            "that every listing is priced correctly.",
        };
      }

      const ceilings = new Map();
      for (const [venue, prices] of snap.platform.entries()) {
        const p = (prices || []).map(Number).filter((n) => n > 0);
        if (p.length < MIN_VENUE_SALES) continue;
        ceilings.set(String(venue).toLowerCase(), ceilingOf(p));
      }
      if (!ceilings.size) {
        return {
          status: "unknown",
          measured: 0,
          threshold: "each venue's own highest realised sale",
          summary:
            "No marketplace has " + MIN_VENUE_SALES + " priced sales yet — no venue ceiling can be built",
          detail:
            "This check compares a venue's live asks against that venue's own " +
            "realised sales. Until a venue has sold enough to have a price " +
            "level, it has no ceiling and is not judged.",
        };
      }

      const rows = await MarketplaceListing.find(
        {
          status: "active",
          autoPaused: { $ne: true },
          marketplace: { $in: [...ceilings.keys()] },
          // Bulk pack rows too, as in listings.overpriced (FIXES-1 R3-8).
          bulkOfferId: null,
          funpaySource: null,
        },
        { title: 1, marketplace: 1, externalId: 1, url: 1, price: 1, origin: 1 },
      )
        .sort({ _id: 1 })
        .lean();

      const offenders = [];
      for (const r of rows) {
        // A farming window is a different product from a drop bundle, sold to a
        // different buyer at a different price level. Its ceiling is not built
        // from drop-bundle money and this check has nothing to say about it.
        if (isRentFarmTitle(r.title)) continue;
        const ceiling = ceilings.get(String(r.marketplace).toLowerCase());
        const price = Number(r.price) || 0;
        if (!(ceiling > 0) || price <= ceiling) continue;
        offenders.push({
          marketplace: r.marketplace,
          externalId: r.externalId,
          title: String(r.title || "").slice(0, 120),
          price,
          venueMax: ceiling,
          origin: r.origin,
          url: r.url,
        });
      }

      const byVenue = {};
      for (const o of offenders) byVenue[o.marketplace] = (byVenue[o.marketplace] || 0) + 1;
      const venueList = Object.entries(byVenue)
        .sort((a, b) => b[1] - a[1])
        .map(([m, n]) => m + " " + n)
        .join(", ");

      return {
        status: offenders.length ? "warn" : "ok",
        measured: offenders.length,
        threshold: "each venue's own highest realised sale",
        summary: offenders.length
          ? offenders.length +
            " active listing(s) priced above what their own marketplace has ever paid (" +
            venueList +
            ")"
          : "Every active listing sits within what its own marketplace has actually paid",
        detail:
          "Ceilings, one per venue: the highest price at least " + CEILING_HITS +
          " of that venue's realised drop-bundle sales in the last 180 days reached (" +
          [...ceilings.entries()]
            .sort()
            .map(([m, c]) => m + " $" + c.toFixed(2))
            .join(", ") +
          "). Rent-farm windows and bulk packs never set a ceiling; Eldorado, " +
          "PlayerAuctions and G2G are measured from their delivered units, the only " +
          "sale record they keep. Venues with fewer than " +
          MIN_VENUE_SALES +
          " priced sales are skipped, and rent-farm offers are excluded.",
        items: capItems(
          offenders.sort((a, b) => b.price - a.price),
        ),
      };
    },
  },

  {
    id: "listings.untracked",
    title: "Live GGSel offers the system cannot see",
    group: "listings",
    severity: "critical",
    // Every other listing check starts from OUR rows and asks the marketplace
    // about each one. That can only ever find "we say live, they say dead" —
    // the harmless direction. It is structurally incapable of finding an offer
    // selling on GGSel that we have no active row for, and on 2026-09-09 there
    // were 23 of them: 16 rows we had recorded as `delisted` that GGSel was
    // still selling (145 units, 24 of the accounts behind them ALREADY SOLD to
    // someone else), plus 7 offers with no row at all.
    //
    // GGSel is the only marketplace whose full offer list we can enumerate, so
    // it is the only one this can be honest about. It reports two populations
    // separately because they need different actions: an offer we call delisted
    // is a FAILED delist and money at risk; an offer with no row is usually one
    // the owner made by hand on the dashboard, which is fine, but it is invisible
    // to pricing, tracking and delivery until someone knows it exists.
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const mp = ctx.dep("marketplaces");

      let offers = null;
      try {
        offers = await mp.ggselAllOffers();
      } catch (e) {
        return {
          status: "unknown",
          threshold: "every offer GGSel calls active has an active row",
          summary: "Could not read GGSel's offer list: " + e.message,
          detail:
            "This check compares GGSel's OWN list of live offers against our " +
            "rows. Without the list there is nothing to compare, and that is a " +
            "failure to measure — not a finding that every live offer is tracked.",
        };
      }

      const liveActive = offers.filter((o) => String(o && o.status) === "active");
      const rows = await MarketplaceListing.find(
        { marketplace: "ggsel" },
        { externalId: 1, status: 1, title: 1 },
      ).lean();
      const byId = new Map(rows.map((r) => [String(r.externalId), r]));

      const failedDelist = [];
      const noRow = [];
      for (const o of liveActive) {
        const row = byId.get(String(o.id));
        const title = String((o && (o.title_en || o.title_ru)) || "").slice(0, 120);
        if (!row) {
          noRow.push({ marketplace: "ggsel", externalId: String(o.id), title, price: o.price });
        } else if (row.status !== "active") {
          failedDelist.push({
            marketplace: "ggsel",
            externalId: String(o.id),
            title: title || String(row.title || "").slice(0, 120),
            ourStatus: row.status,
            price: o.price,
          });
        }
      }

      const total = failedDelist.length + noRow.length;
      const parts = [];
      if (failedDelist.length)
        parts.push(failedDelist.length + " still selling after we recorded them delisted");
      if (noRow.length) parts.push(noRow.length + " with no row at all");

      return {
        // A failed delist is money at risk — the account behind it is usually one
        // we removed for a reason. An untracked hand-made offer is not.
        status: failedDelist.length ? "fail" : noRow.length ? "warn" : "ok",
        measured: total,
        threshold: "every offer GGSel calls active has an active row",
        summary: total
          ? "GGSel is selling " + total + " offer(s) the system does not track: " + parts.join(", ")
          : "All " + liveActive.length + " live GGSel offer(s) have a matching active row",
        detail:
          "Read from GGSel's own offer list (" +
          offers.length +
          " offers, " +
          liveActive.length +
          " active) and compared against our rows. An offer we call delisted but " +
          "GGSel still sells is the dangerous case: our delist failed silently, " +
          "and the stock behind it is usually accounts we withdrew as sold or " +
          "suspended. Offers with no row are typically made by hand on the GGSel " +
          "dashboard — not wrong, but invisible to pricing and tracking.",
        items: capItems(failedDelist.concat(noRow)),
      };
    },
  },

  {
    id: "listings.ghost",
    title: "Active rows the marketplace has already sold",
    group: "listings",
    severity: "warn",
    // 26 genuinely-sold-but-still-active Gameflip rows were found this way,
    // worth $51.80 of revenue nothing had recorded. Each one also pins the
    // account it carries as reserved forever and stops its relist chain.
    //
    // THE TRAP THIS CHECK IS BUILT AROUND: `gameflipListingIdsByStatus("onsale")`
    // returned EXACTLY 200 ids on 2026-09-09 — a round number is the signature
    // of a cap, not of a fleet. Absence from that list is therefore NOT proof of
    // a sale, so nothing is reported until a per-listing status read confirms
    // it, and the run says out loud how many suspects it did not reach.
    //
    // AND THE TRAP THAT KEPT IT `unknown` FOR WEEKS: an EXPIRED listing. Every
    // Gameflip listing is created with expire_in_days: 30, and Gameflip keeps
    // answering `status: "onsale"` for one long after its `expiration` has
    // passed — it simply drops out of search, so no buyer can find it. On
    // 2026-10-01, 98 of 396 active rows were exactly that (the oldest expired
    // 08-25, a chain still owing 309 units): absent from the onsale list,
    // "onsale" on a direct read, so the check counted them "confirmed still
    // live", never reached the rest, and the sale watcher polled all 98 one by
    // one every minute — the 429 storm behind connector.gameflip going unknown
    // and relists failing. A suspect whose expiration has passed is a ghost.
    timeoutMs: 3 * 60 * 1000,
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const mp = ctx.dep("marketplaces");
      // `gameflipListingState` carries the expiry verdict; a marketplaces module
      // without it (an older deploy, a test fake) still gets the status-only
      // read this check always made.
      const readState =
        typeof mp.gameflipListingState === "function"
          ? async (id) => {
              const s = (await mp.gameflipListingState(id)) || {};
              return {
                status: String(s.status || ""),
                expired: !!s.expired,
                expiration: s.expiration || null,
              };
            }
          : async (id) => ({
              status: String((await mp.gameflipListingStatus(id)) || ""),
              expired: false,
              expiration: null,
            });
      const rows = await MarketplaceListing.find(
        { marketplace: "gameflip", status: "active" },
        { externalId: 1, title: 1, price: 1, url: 1, accountLogin: 1 },
      ).sort({ _id: 1 })
          .lean();
      if (!rows.length) {
        return {
          status: "ok",
          measured: 0,
          threshold: "0 sold-but-active rows",
          summary: "No active Gameflip listing to check",
        };
      }
      // A throw here is an auth/rate-limit failure, not evidence of ghosts —
      // let it reach runAll and become `unknown`.
      const onsale = await mp.gameflipListingIdsByStatus("onsale");
      const suspects = rows.filter(
        (r) => r.externalId && !onsale.has(r.externalId),
      );
      const capped = onsale.size > 0 && onsale.size % GHOST_PAGE_SIZE === 0;

      const tick = Math.floor(ctx.now().getTime() / (60 * 60 * 1000));
      const { window, notReached } = rotateWindow(
        suspects,
        GHOST_CONFIRM_CAP,
        tick,
      );
      const ghosts = [];
      let confirmedLive = 0;
      let unreadable = 0;
      let expiredCount = 0;
      // Sequential on purpose: Gameflip rate-limits, and a 429 reads exactly
      // like "not sold yet" — the failure that let sales go unnoticed in the
      // first place.
      for (const row of window) {
        let state;
        try {
          state = await readState(row.externalId);
        } catch {
          unreadable += 1;
          continue;
        }
        if (state.status === "onsale" && !state.expired) {
          confirmedLive += 1;
          continue;
        }
        if (!state.status) {
          unreadable += 1;
          continue;
        }
        const lapsed = state.expired && state.status !== "expired";
        if (state.expired) expiredCount += 1;
        ghosts.push({
          externalId: row.externalId,
          title: String(row.title || "").slice(0, 120),
          price: row.price,
          accountLogin: row.accountLogin || "",
          // "expired since <date>" for a listing Gameflip still calls onsale:
          // the bare "onsale" would read as a contradiction on the page.
          marketplaceStatus: lapsed
            ? "expired since " + String(state.expiration || "?").slice(0, 10) +
              ' (Gameflip still says "' + state.status + '")'
            : state.status,
          url: row.url,
        });
      }

      const unchecked = notReached + unreadable;
      const status = ghosts.length ? "fail" : unchecked ? "unknown" : "ok";
      const soldOrWithdrawn = ghosts.length - expiredCount;
      return {
        status,
        measured: ghosts.length,
        threshold:
          "0 sold-but-active rows of " + suspects.length + " suspect(s)",
        summary: ghosts.length
          ? ghosts.length +
            " active row(s) Gameflip no longer sells: " +
            [
              soldOrWithdrawn ? soldOrWithdrawn + " sold/withdrawn" : "",
              expiredCount ? expiredCount + " expired (no buyer can find them)" : "",
            ]
              .filter(Boolean)
              .join(", ")
          : suspects.length
            ? "No ghost confirmed among " +
              window.length +
              " suspect(s) checked" +
              (unchecked ? "; " + unchecked + " not confirmed this run" : "")
            : "Every active Gameflip row is on sale",
        detail:
          rows.length +
          " active rows, " +
          onsale.size +
          " ids returned by the onsale query" +
          (capped
            ? " (a whole number of pages, so it may or may not be complete)"
            : "") +
          ", " +
          confirmedLive +
          " suspect(s) confirmed still live" +
          (unreadable ? ", " + unreadable + " unreadable" : "") +
          (notReached ? ", " + notReached + " left for the next run" : "") +
          ". Absence from the id list is never treated as proof. A listing past " +
          "its 30-day expiration counts as gone even while Gameflip still calls it " +
          "onsale: it is out of search, so nobody can buy it.",
        items: capItems(ghosts),
      };
    },
  },

  {
    id: "listings.byGame",
    title: "By-game no-claim offers (retired path)",
    group: "listings",
    severity: "warn",
    // Every no-claim offer sells through a no-claim SET since 2026-09-28
    // (utils/noclaimStock: the whole farm, a live read of the set, fail closed,
    // the sale stamped). A by-game (`unclaimedGame`) offer can no longer fill an
    // order: its stock counts 0 and a paid order on it is held and paged. One
    // still active is a leftover — an old script, or an offer nobody moved —
    // and must go to a no-claim set or come off the market.
    async run(ctx) {
      const MarketplaceListing = ctx.dep("MarketplaceListing");
      const rows = await MarketplaceListing.find(
        { status: "active", unclaimedGame: { $nin: ["", null] }, noclaimStock: { $ne: true } },
        { marketplace: 1, externalId: 1, title: 1, unclaimedGame: 1, autoPaused: 1 },
      )
        .sort({ _id: 1 })
        .lean();
      const n = rows.length;
      return {
        status: n ? "warn" : "ok",
        measured: n,
        threshold: "0 active by-game offers",
        summary: n
          ? n + " by-game offer(s) still active — they cannot deliver any more"
          : "No by-game offer is active — every no-claim offer sells from a no-claim set",
        detail:
          "A by-game offer is held, never filled: move it to a no-claim set " +
          "(Listings → Shop listings) or delist it on its market.",
        items: capItems(
          rows.map((r) => ({
            market: r.marketplace,
            offer: r.externalId,
            game: r.unclaimedGame,
            hidden: r.autoPaused ? "yes" : "no",
            title: String(r.title || "").slice(0, 80),
          })),
        ),
      };
    },
  },

  {
    id: "gameflip.rentfarm",
    title: "Gameflip buffered offers can be honoured",
    // "rentfarm", not "listings": the board groups by subsystem, and the two
    // existing rent-farm checks (capacity and coverage) are what an operator
    // reads this one beside. Filed under "listings" it sat among the auto-list
    // checks, which answer a different question.
    group: "rentfarm",
    severity: "critical",
    // Gameflip has no post-sale hook: the listing carries one account as an
    // auto-delivered code and Gameflip hands it over the instant the buyer pays
    // (PART A of docs/SYSTEM-HEALTH-CONTRACT.md). So the account is claimed
    // BEFORE the sale and waits inside the offer — and that moves the whole risk
    // into the days between publish and sale. On the three markets with an order
    // API a broken offer fails LOUDLY at sale time and a buyer waits; a broken
    // BUFFERED offer fails silently, because there is nothing left to run: the
    // buyer already has the credentials to an account that was banned, sold by
    // hand or handed back to the pool while the offer sat there. That is the one
    // condition here worth waking someone for, and nothing else looks for it —
    // listings.ghost asks whether the offer is still on sale, never whether what
    // it delivers is still ours.
    //
    // Read entirely through gameflipFarmService.bufferState(), which is also
    // what the tracker renders. "Unhealthy" is DEFINED there (pool row gone,
    // sold by hand, back in the pool, no RenterAccount, on no bot config, window
    // already ended, disabled on the bot, token no longer scans) and it joins
    // listing -> pool -> RenterAccount by clientSecret rather than by login,
    // because duplicate logins are a known population and a login join attaches
    // a namesake's farming state to the offer. A second implementation here
    // would be a second answer to one question, which is exactly what let the
    // 10/10 stack pass unnoticed while every other dial read fine.
    //
    // No marketplace call at all. The cost is bounded, projected DB reads plus
    // the rental-stack read rentfarm.capacity already makes; hourly and
    // sequential, so paying for it twice is affordable.
    //
    // An offline Pi costs ~63s a read and this pass makes two, so the default
    // 60s budget would report `unknown` on a slow-but-working link.
    timeoutMs: 3 * 60 * 1000,
    async run(ctx) {
      const gf = ctx.dep("gameflipFarmService");
      const state = await gf.bufferState();
      // bufferState keeps rendering for the tracker even when one of its joins
      // fails, so "not a state object" is not the only unreadable shape.
      if (!state || typeof state !== "object") {
        return {
          status: "unknown",
          measured: null,
          threshold: "the buffer state is readable",
          summary: "The Gameflip rent-farm buffer state could not be read",
          detail: "Not evidence of a problem — only that this check could not run.",
        };
      }

      // A FAILED JOIN IS NOT A MEASUREMENT.
      //
      // bufferState reports which of its joins could not be read. Drawing a
      // verdict from the empty array a failed join leaves behind is how this
      // check would have announced a critical failure over data it had never
      // seen: if the AvailableAccount read rejects — an ordinary transient on a
      // bytes-bound Atlas shared tier — every live offer gets "the pool account
      // row is gone", and the check would report "N live buffered offer(s)
      // would hand over a dead account the moment someone pays". Nothing was
      // measured. The same shape via the renter join makes every offer look
      // un-farmed, and via the sale-record join makes every sold offer look like
      // its window never started.
      //
      // The contract's rule cuts both ways: a check that could not run is
      // `unknown`, never `ok` — and never `fail` either.
      const unreadable = Array.isArray(state.unreadable) ? state.unreadable : [];
      if (unreadable.length) {
        return {
          status: "unknown",
          measured: null,
          threshold: "every join the verdict depends on is readable",
          summary:
            "Could not read " + unreadable.length + " part(s) of the buffer " +
            "state, so no verdict is possible: " + unreadable.join("; ").slice(0, 200),
          detail:
            "A join that failed leaves an empty array behind, and a verdict " +
            "drawn from it would report a critical failure over data nobody " +
            "measured. Not evidence of a problem — only that this check could " +
            "not run.",
          items: capItems(unreadable.map((u) => ({ unreadable: u }))),
        };
      }

      const live = Array.isArray(state.live) ? state.live : [];
      const sold = Array.isArray(state.sold) ? state.sold : [];
      const missing = Array.isArray(state.missing) ? state.missing : [];
      const stranded = Array.isArray(state.stranded) ? state.stranded : [];
      // Renewals cut off mid-publish: HELD until a human checks Gameflip.
      const held = Array.isArray(state.held) ? state.held : [];
      const cap = state.capacity || {};
      const target = Number(state.target) || 0;
      const reserve = Number(state.reserve) || 0;
      const freeText = cap.ok ? String(cap.totalFree) : "UNKNOWN";

      // `problem` is bufferState's own verdict on each live offer; filtering the
      // live rows rather than reading its `problems` array keeps this to ONE
      // field, so a projection or a rename can never leave this check reading a
      // list that is always empty.
      const dead = live.filter((o) => o && o.problem);
      // A sold offer whose window never started. `windowStarted` is false only
      // when the FarmServiceOrder written at sale carries no farmUntil — the
      // buyer paid for N days from purchase and is on nothing.
      const unstarted = sold.filter((s) => s && !s.windowStarted);

      // A short buffer is only a finding when we can say WHY, and only two
      // reasons are the owner's to act on. If the buffer is off, or Gameflip is
      // not configured, "below target" is the expected state of a subsystem that
      // is not running — flagging it every hour is how a board gets ignored.
      // (Whether Gameflip still authenticates is connector.gameflip's question.)
      const shouldBeFilling = !!state.enabled && !!state.configured;
      // The floor really is holding the buffer down even when hosts are offline:
      // topUpBuffer decides on this same understated free count and has already
      // stopped publishing. That is the opposite of the rentfarm.capacity
      // downgrade — there an unread host could only mean MORE slots than we
      // reported, here it is the number the service itself acted on — so the
      // verdict stands and `detail` names the hosts instead.
      const floorHit =
        shouldBeFilling && missing.length > 0 && cap.ok === true && !!cap.belowReserve;
      // Short, and free slots unreadable: topUpBuffer refuses to guess there is
      // room, so the buffer has stopped — but the floor cannot be named as the
      // reason off a read that did not happen.
      const shortUnexplained =
        shouldBeFilling && missing.length > 0 && cap.ok === false;

      // SHORT FOR A REASON THE CHECK DID NOT ASK ABOUT.
      //
      // `floorHit` and `shortUnexplained` were the only short-buffer findings,
      // so every OTHER reason a shelf stays empty was invisible here while the
      // tracker showed it in red two clicks away. With the buffer switched on
      // and Gameflip configured, this check answered
      //   ok — "0 live buffered offer(s) of 100 target … every backing account
      //         is still farming"
      // which is vacuously true and reads as reassurance.
      //
      // The reasons that were missing, all of which the service already records:
      //   * dryRun — publishes nothing, by design, and says so nowhere else;
      //   * lastPass.ran false — nothing has ever run;
      //   * lastPass.stopped — the service's own recorded stop reason;
      //   * pool.error / pool.willAdd === 0 — no pristine account to claim;
      //   * stranded — offers whose account is already gone.
      const pool = state.pool || {};
      const lastPass = state.lastPass || {};
      const idleReasons = [];
      if (shouldBeFilling && missing.length > 0) {
        if (state.dryRun) idleReasons.push("the buffer is in DRY RUN (autoFarm.gfBufferDryRun)");
        if (lastPass.ran === false) idleReasons.push("no top-up pass has run yet");
        if (lastPass.stopped) idleReasons.push("last pass stopped: " + lastPass.stopped);
        if (pool.error) idleReasons.push("pool unreadable: " + pool.error);
        else if (Number(pool.willAdd) === 0)
          idleReasons.push("no pristine pool account can be claimed right now");
      }
      const idleUnexplained =
        shouldBeFilling && missing.length > 0 && idleReasons.length > 0;

      const status = dead.length
        ? "fail"
        : unstarted.length || floorHit || idleUnexplained || stranded.length || held.length
          ? "warn"
          : shortUnexplained
            ? "unknown"
            : "ok";

      const parts = [];
      if (dead.length)
        parts.push(
          dead.length +
            " live buffered offer(s) would hand over a dead account the moment " +
            "someone pays",
        );
      if (idleReasons.length)
        parts.push(
          missing.length + " offer(s) short and nothing is filling them — " +
            idleReasons.join("; "),
        );
      if (stranded.length)
        parts.push(
          stranded.length + " stranded buffered account(s) with no live offer",
        );
      if (held.length)
        parts.push(
          held.length + " renewal(s) cut off mid-publish — account HELD until someone checks " +
            "Gameflip for a live or sold listing carrying: " +
            held.slice(0, 5).map((h) => h.login || h.poolId).join(", "),
        );
      if (unstarted.length)
        parts.push(
          unstarted.length +
            " sold offer(s) have no farming window — those buyers paid for a " +
            "term that never started",
        );
      if (floorHit)
        parts.push(
          "buffer short by " +
            missing.length +
            " offer(s): the reserve floor is holding it down (" +
            cap.totalFree +
            " free slot(s), " +
            reserve +
            " reserved for paid on-demand orders)",
        );
      if (shortUnexplained)
        parts.push(
          "buffer short by " +
            missing.length +
            " offer(s) and free slots could not be read, so the reason is unmeasured",
        );

      return {
        status,
        measured: dead.length + unstarted.length,
        threshold:
          "0 offers we cannot honour of " +
          live.length +
          " live buffered offer(s) (target " +
          target +
          "), " +
          freeText +
          " free slot(s) with " +
          reserve +
          " reserved",
        summary: parts.length
          ? parts.join("; ")
          : live.length +
            " live buffered offer(s) of " +
            target +
            " target, " +
            freeText +
            " free slot(s) — every backing account is still farming",
        detail:
          (state.summary ? state.summary + ". " : "") +
          "The farming window is stamped at SALE, never at publish, so an " +
          "unsold offer sitting on the 365-day placeholder is farming a bonus, " +
          "not running a shortfall — a SOLD one with no window is the shortfall." +
          (state.enabled
            ? ""
            : " The buffer is OFF (autoFarm.gameflipRentFarm), so a short " +
              "buffer is expected and is not judged here; anything live above " +
              "is left over and still judged.") +
          (state.configured
            ? ""
            : " Gameflip keys are not configured, which is connector.gameflip's " +
              "question rather than this one's.") +
          (cap.ok && (cap.offlineHosts || []).length
            ? " Host(s) offline and NOT counted in free slots: " +
              cap.offlineHosts.join(", ") +
              " — the real figure is higher, but it is the counted one the " +
              "buffer stopped on."
            : "") +
          (stranded.length
            ? " " +
              stranded.length +
              " account(s) still held by dead offers; the next top-up pass " +
              "returns them to the pool (or relists one that expired unsold)."
            : "") +
          (Number(state.renewing) > 0
            ? " " + Number(state.renewing) + " offer(s) expired unsold and are " +
              "waiting for their same-account renewal (normal 30-day cycle)."
            : ""),
        items: capItems([
          ...dead.map((o) => ({
            kind: "backing account cannot be delivered",
            externalId: o.externalId,
            title: String(o.title || "").slice(0, 120),
            game: o.game,
            days: o.days,
            price: o.price,
            login: o.login,
            poolId: o.poolId,
            why: o.problem,
            url: o.url,
          })),
          ...unstarted.map((s) => ({
            kind: "sold, but the buyer's window never started",
            externalId: s.externalId,
            title: String(s.title || "").slice(0, 120),
            game: s.game,
            days: s.days,
            price: s.price,
            login: s.login,
            soldAt: s.soldAt,
            // A sale with no FarmServiceOrder row at all is a different failure
            // from one whose order recorded no window, and they are fixed
            // differently: the first never reached onBufferedSale.
            recorded: s.recorded,
            lastError: String(s.lastError || "").slice(0, 160),
          })),
        ]),
      };
    },
  },

  {
    id: "autolist.running",
    title: "Unclaimed auto-lister ticking",
    group: "loops",
    severity: "warn",
    // Proven from `UnclaimedAccount.lastCheckedAt` — a stamp the check pass
    // writes to the DB on every row it touches. The module's own `lastRun` is
    // in-memory and resets on every restart, so it can only ever say "fine".
    async run(ctx) {
      // Read the server's own copy of the lister FIRST: the TICK_MS read below
      // loads the module, and a copy loaded by this check (a CLI run) has never
      // run, so it would read as a dead lister.
      let lister = null;
      try {
        lister = ctx.dep("unclaimedAutoListLoaded");
      } catch {
        lister = null;
      }
      const UnclaimedAccount = ctx.dep("UnclaimedAccount");
      const config = ctx.dep("settings").getAutoFarm();
      const tickMs =
        Number(ctx.dep("unclaimedAutoList").TICK_MS) || 10 * 60 * 1000;
      const budget = tickMs * AUTOLIST_STALE_TICKS;
      const threshold = "a tick within " + fmtAge(budget);
      if (!config.unclaimedAutoList || config.unclaimedAutoListPaused) {
        // Switched off is a KNOWN state, not a broken one — but it is still a
        // state the owner should see rather than a green tick, because a pause
        // set during an incident and never lifted looks identical to healthy.
        return {
          status: "warn",
          measured: 0,
          threshold,
          summary:
            "Auto-lister is switched off in settings (" +
            (config.unclaimedAutoListPaused ? "paused" : "disabled") +
            ") — no accounts are being listed",
          detail: "Nothing is broken; nothing is selling either.",
        };
      }
      // The stamp is only written to rows the check pass actually walks, and it
      // only walks `listed` ledgers. With none — everything sold or released —
      // a perfectly healthy pass runs its full tick and writes nothing, so the
      // newest stamp (left on a row that has since sold) just keeps ageing.
      // Judging that stamp failed a healthy lister for hours on 2026-10-24.
      // Crying wolf is how a monitor gets ignored, so with nothing listed the
      // lister's own last pass is the evidence instead.
      const listed = await UnclaimedAccount.countDocuments({ status: "listed" });
      if (!listed) return idleListerVerdict(ctx, { lister, tickMs, budget, threshold });
      const row = await UnclaimedAccount.findOne(
        { lastCheckedAt: { $ne: null } },
        { lastCheckedAt: 1 },
      )
        .sort({ lastCheckedAt: -1 })
        .lean();
      const age = row ? ageMs(row.lastCheckedAt, ctx.now()) : null;
      return {
        status: statusForAge(age, budget),
        measured: fmtAge(age),
        threshold,
        summary: row
          ? "Last ledger row checked " + fmtAge(age) + " ago"
          : "No ledger row has ever been checked — no evidence the lister ran",
        detail:
          "Evidence is UnclaimedAccount.lastCheckedAt, written to the DB by " +
          "the check pass. Tick is " +
          fmtAge(tickMs) +
          "; " +
          AUTOLIST_STALE_TICKS +
          " missed ticks is the budget.",
      };
    },
  },

  {
    id: "fleet.oneHome",
    title: "One account, one bot",
    group: "pool",
    severity: "critical",
    // Reads every bot config on every host (one batched read per host) plus
    // every no-claim bot config — the only true record of where an account
    // farms. dupeGuard keeps an account to one regular config per host and
    // never sees another host or the no-claim tree, which is how 32 accounts
    // farmed in two bots at once for 54 hours from 2026-09-25.
    timeoutMs: 150 * 1000,
    async run(ctx) {
      const integrity = ctx.dep("fleetIntegrity");
      const r = await integrity.oneAccountOneBot();
      const n = r.collisions.length;
      const blind = r.unreadable.length;
      return {
        status: n ? "fail" : blind ? "warn" : "ok",
        measured: n,
        threshold: "0 accounts enabled in two bot configs",
        summary: n
          ? n + " account(s) are enabled in two or more bots at once"
          : "every account farms in one bot (" + r.accounts + " accounts, " + r.configs + " configs)" +
            (blind ? " — " + blind + " config(s) could not be read" : ""),
        detail:
          "Read-only. Decide which bot keeps each account and remove it from the " +
          "others (a no-claim account that is sold goes to the recycler)." +
          (blind ? " Unreadable: " + r.unreadable.slice(0, 5).join("; ") : ""),
        items: capItems(
          r.collisions.map((c) => ({ login: c.login, secret: c.secretTail, bots: c.homes.join(", ") })),
        ),
      };
    },
  },

  {
    id: "fleet.armed",
    title: "Farm accounts switched on",
    group: "pool",
    severity: "critical",
    // An active farm's assignedAccounts is the database's word for "farming";
    // the bots read only their config files. This reads those files (one
    // batched read per farm host, plus the no-claim tree) and reports every
    // account a farm counts that is switched off, in no bot at all, or
    // switched on in another bot on other games, with nothing to explain it —
    // utils/armedAudit, which judges with the same guards the engine's own
    // re-arm uses. On 2026-10-09 thirteen of a probe's fifteen accounts sat
    // like that for 2.5 hours and nothing said so.
    timeoutMs: 150 * 1000,
    async run(ctx) {
      const r = await ctx.dep("armedAudit").audit({ now: ctx.now().getTime() });
      const count = (t) => t.off.length + t.missing.length + (t.elsewhere || []).length;
      const n = r.stranded.reduce((sum, t) => sum + count(t), 0);
      const bad = r.stranded.some(
        (t) => count(t) >= ARMED_FAIL_COUNT || count(t) * 100 >= t.assigned * ARMED_FAIL_PCT,
      );
      const blind = r.blind.length;
      const worst = r.stranded.slice().sort((a, b) => count(b) - count(a));
      return {
        status: n ? (bad ? "fail" : "warn") : blind ? "unknown" : "ok",
        measured: n,
        threshold: "0 accounts counted as farming that no bot farms",
        summary: n
          ? n + " account(s) are counted as farming but no bot farms them (" +
            worst.slice(0, 3).map((t) => t.game + " " + count(t) + " of " + t.assigned).join(", ") +
            (worst.length > 3 ? ", +" + (worst.length - 3) + " more" : "") + ")"
          : blind
            ? "not judged: " + blind + " farm(s) or host(s) could not be read"
            : "every account a farm counts is farming or is off for a known reason (" +
              r.tasks + " farms, " + r.accounts + " accounts, " + r.armed + " switched on)",
        detail:
          "Read-only. Accounts that are off on purpose (sold, holding unclaimed drops, moved to " +
          "the no-claim farm, dead token) are not counted. Switched-off ones can be switched back " +
          "on by the engine's own re-arm: autoFarm.rearmStranded = true lets the janitor tick do " +
          "it. An account in no bot at all, or switched on in another bot without this game, needs " +
          "placing again." +
          (blind ? " Not judged: " + r.blind.slice(0, 5).join("; ") : ""),
        items: capItems(
          worst.map((t) => ({
            game: t.game,
            campaign: t.campaignName,
            stranded: count(t) + " of " + t.assigned,
            switchedOff: t.off.length,
            inNoBot: t.missing.length,
            inAnotherBot: (t.elsewhere || []).length,
            bots: t.bots.map((b) => b.container || b.file).join(", "),
          })),
        ),
      };
    },
  },

  {
    id: "pool.health",
    title: "Pristine accounts ready to sell",
    group: "pool",
    severity: "warn",
    // Deliberately calls gatherPoolEligibility() — the exact function the
    // provisioner uses — instead of counting `status: available` here. A second
    // definition of "eligible" is how a pool showing 554 accounts fed an order
    // that could not be filled: both numbers were right about different things.
    async run(ctx) {
      const gather = ctx.dep("gatherPoolEligibility");
      const { eligible } = await gather();
      const n = (eligible || []).length;
      return {
        status: statusForLow(n, {
          warnBelow: POOL_WARN_BELOW,
          failBelow: POOL_FAIL_BELOW,
        }),
        measured: n,
        threshold:
          "warn under " + POOL_WARN_BELOW + ", fail under " + POOL_FAIL_BELOW,
        summary:
          n + " pristine pool account(s) eligible to be provisioned right now",
        detail:
          "Eligible means available, verified ok, has a password and a token, " +
          "holds no drops (claimed or farmed-but-unclaimed), never hand-sold, " +
          "not deployed, not on a listing and not assigned to a farm task — " +
          "routes/renterAdminRoutes.gatherPoolEligibility, the " +
          "same filter fulfilment uses. Each rent-farm sale holds one for the " +
          "whole window it sold.",
      };
    },
  },

  {
    id: "pool.tokens",
    title: "Pool accounts with no usable token",
    group: "pool",
    severity: "info",
    async run(ctx) {
      const AvailableAccount = ctx.dep("AvailableAccount");
      const tokenless = {
        status: "available",
        clientSecret: { $in: ["", null] },
      };
      const total = await AvailableAccount.countDocuments({
        status: "available",
      });
      const inert = await AvailableAccount.countDocuments(tokenless);
      // A token-less row that still holds a password is not lost supply: it can
      // be run back through device-auth (tools/twitch-token-fetcher.html). All
      // 204 of today's were recoverable, which is why this check is `info`.
      const recoverable = await AvailableAccount.countDocuments({
        ...tokenless,
        hasPassword: true,
      });
      const share = pct(inert, total);
      return {
        status: statusForHigh(share, {
          warnAt: TOKENLESS_WARN_PCT,
          failAt: TOKENLESS_FAIL_PCT,
        }),
        measured: inert,
        threshold:
          "warn at " +
          TOKENLESS_WARN_PCT +
          "% of available, fail at " +
          TOKENLESS_FAIL_PCT +
          "%",
        summary:
          inert +
          " of " +
          total +
          " available account(s) have no clientSecret (" +
          share +
          "%), " +
          recoverable +
          " of them recoverable",
        detail:
          "An account with no token cannot be dropped into a bot config, so it " +
          "is inert supply that every pool count still reports as stock. One " +
          "with a password can be re-authed; one without is dead weight.",
      };
    },
  },

  {
    id: "backups.offsite",
    title: "Daily backup saved and copied off-site",
    group: "loops",
    severity: "critical",
    // Reads utils/backup's status.json + the backup dir only. Before this
    // existed three of seven nightly runs died unnoticed and every copy lived
    // on this one server.
    async run(ctx) {
      const s = await ctx.dep("backup").status();
      const now = ctx.now().getTime();
      const last = s.lastSuccess || null;
      const ageH = last ? (now - Date.parse(last.at)) / 3600e3 : null;
      const items = [];
      if (ageH == null) items.push({ problem: "no successful backup recorded yet" });
      else if (ageH > 26) items.push({ problem: "newest good backup is " + Math.round(ageH) + "h old" });
      if (last && Array.isArray(last.problems) && last.problems.length) {
        items.push({ problem: "newest backup was saved without: " + last.problems.join(", ") });
      }
      for (const h of s.offsiteHosts || []) {
        const o = (s.offsite || {})[h];
        if (!o) items.push({ host: h, problem: "no off-site copy recorded" });
        else if (!o.ok) items.push({ host: h, problem: "last copy failed: " + (o.error || "?") });
        else if (last && o.id !== last.id) items.push({ host: h, problem: "newest backup " + last.id + " not copied yet" });
      }
      const stale = ageH == null || ageH > 26;
      return {
        status: stale ? "fail" : items.length ? "warn" : "ok",
        measured: ageH == null ? "none" : Math.round(ageH * 10) / 10 + "h",
        threshold: "a good backup within 26h, verified on every off-site host",
        summary: stale
          ? "No good backup in the last 26 hours"
          : items.length
            ? items.length + " backup problem(s)"
            : "Backed up " + Math.round(ageH) + "h ago, verified on " +
              ((s.offsiteHosts || []).join(" + ") || "no off-site host"),
        detail:
          "utils/backup.js writes status.json after every run and every off-site " +
          "copy (encrypted, checksum-verified). Retry a copy from /backup.html.",
        items,
      };
    },
  },

  {
    id: "soop.logins",
    title: "SOOP farm logins can farm",
    group: "soop",
    severity: "warn",
    // On 2026-10-11 SOOP's drops site refused all eight logins at once and the
    // farm earned nothing for nine hours, while its own panel counted them as
    // healthy and nothing else looked. Reads the panel's state rather than the
    // account rows, so this row and /soop.html cannot disagree about what a
    // working login is — and it asks SOOP nothing: the farm's own checks did.
    async run(ctx) {
      const threshold =
        "0 logins unable to farm; fail when an active bot, or every login, has none left";
      const farm = ctx.dep("soopFarm");
      if (!farm || !farm.started || typeof farm.stateView !== "function") {
        return {
          status: "unknown",
          measured: null,
          threshold,
          summary: "The SOOP farm service is not running in this process",
          detail:
            "Its sessions, last campaign scan and egress live in the running " +
            "server, so a run outside it — or before the farm has started — " +
            "cannot say anything about the logins.",
        };
      }
      const v = judgeSoopLogins(await farm.stateView(), ctx.now().getTime());
      const checked =
        v.checkAgeMs == null ? "never checked" : "last checked " + fmtAge(v.checkAgeMs) + " ago";
      const why = [
        v.refused ? v.refused + " refused by the drops site" : "",
        v.loggedOut ? v.loggedOut + " logged out" : "",
      ]
        .filter(Boolean)
        .join(", ");
      let summary;
      if (!v.total) {
        summary = "No SOOP logins imported — the SOOP farm is not in use";
      } else if (v.blocked.length) {
        summary = "SOOP cannot be farmed from this server: " + v.blocked[0].slice(0, 140);
      } else if (v.lost === v.total) {
        summary =
          "None of the " + v.total + " SOOP login(s) can farm (" + why + ") — " + checked;
      } else if (v.lost) {
        summary =
          v.lost + " of " + v.total + " SOOP login(s) cannot farm (" + why + ")" +
          (v.deadBots.length
            ? ", leaving " + v.deadBots.length + " bot(s) with none: " +
              v.deadBots.slice(0, 3).join(", ")
            : "") +
          " — " + checked;
      } else if (v.unreachable.length) {
        summary =
          "The last call to SOOP failed, so the " + v.total +
          " login(s) cannot be confirmed: " + v.unreachable[0].slice(0, 120);
      } else if (v.stale) {
        summary =
          "The " + v.total + " SOOP login(s) were " + checked +
          " — too long ago to call them working";
      } else {
        summary = "All " + v.total + " SOOP login(s) are accepted — " + checked;
      }
      return {
        status: v.status,
        // A stale reading with nothing wrong in it is not a count of zero.
        measured: v.status === "unknown" ? null : v.lost,
        threshold,
        summary,
        detail:
          "A login is out when SOOP says it is logged out, or when the drops " +
          "site refuses it — signed in on the main site, yet every drops call " +
          "answers \"please log in\". Either way it reads no campaigns, earns " +
          "no watch time and syncs no inventory until a fresh cookie is " +
          "imported on the SOOP page (Accounts → Import accounts). The farm " +
          "re-checks every login six-hourly and whenever a drops call is refused.",
        items: capItems(v.items),
      };
    },
  },

  {
    id: "tiktok.farm",
    title: "TikTok farm is collecting and covered",
    group: "loops",
    severity: "warn",
    // Same rules as the Telegram alerts (utils/tiktokFarmAlert.js), so this row
    // and the messages cannot disagree.
    async run(ctx) {
      const threshold = "0 problems; fail when no computer is collecting";
      const alert = ctx.dep("tiktokAlert");
      if (!alert || typeof alert.farmAlert !== "function") {
        return { status: "unknown", measured: null, threshold, summary: "The TikTok alert loop is not running in this process" };
      }
      const { problems } = await alert.farmAlert().look();
      const pass = await ctx.dep("TikTokFarmState").findOne({ key: "alert-pass" }).lean();
      const late = pass && ageMs(pass.at, ctx.now()) > 4 * alert.PASS_MS;
      const stopped = problems.some((p) => p.key === "stopped");
      const messages = alert.compose(problems).map((m) => m.text);
      return {
        status: stopped ? "fail" : problems.length || late ? "warn" : "ok",
        measured: problems.length,
        threshold,
        summary: late
          ? "The TikTok alert loop has not finished a pass for " + fmtAge(ageMs(pass.at, ctx.now()))
          : problems.length
            ? messages[0].split("\n")[0]
            : "Every TikTok account is collecting and no reward waits for a check",
        detail: "One MacBook collects and a second one stands by. The same checks are sent to Telegram every " +
          alert.PASS_MS / 60000 + " minutes, each problem once.",
        items: capItems(messages.map((text) => ({ problem: text }))),
      };
    },
  },

  {
    id: "loops.alive",
    title: "Background loops doing work",
    group: "loops",
    severity: "warn",
    // Every proof here is a timestamp another process WROTE TO THE DB. An
    // in-memory tick counter proves only that this process is young: the pool
    // checker's counter said "fine" through seven days in which it checked 0
    // accounts, because the number reset on every restart.
    //
    // utils/rentFarmCapacity is deliberately absent: it only persists a row when
    // it ALERTS, so a healthy silent loop is indistinguishable from a dead one
    // and including it would paint this card red forever.
    async run(ctx) {
      const probes = [
        {
          id: "fleetSnapshot",
          label: "fleet metric history",
          budget: LOOP_BUDGETS.fleetSnapshot,
          async at() {
            const row = await ctx
              .dep("FleetSnapshot")
              .findOne({}, { at: 1 })
              .sort({ at: -1 })
              .lean();
            return row ? row.at : null;
          },
        },
        {
          id: "autoFarmSnapshot",
          label: "auto-farm watcher",
          budget: LOOP_BUDGETS.autoFarmSnapshot,
          async at() {
            const row = await ctx
              .dep("AutoFarmSnapshot")
              .findOne({ key: "auto-farm" }, { builtAt: 1 })
              .lean();
            return row ? row.builtAt : null;
          },
        },
        {
          id: "dropScanner",
          label: "drop scanner",
          budget: LOOP_BUDGETS.dropScanner,
          async at() {
            // lastScanAt is stamped only on a completed scan, and it is indexed.
            const row = await ctx
              .dep("BotAccount")
              .findOne({ lastScanAt: { $ne: null } }, { lastScanAt: 1 })
              .sort({ lastScanAt: -1 })
              .lean();
            return row ? row.lastScanAt : null;
          },
        },
        {
          id: "accountPoolChecker",
          label: "pool token re-check sweep",
          budget: LOOP_BUDGETS.accountPoolChecker,
          async at() {
            const row = await ctx
              .dep("AvailableAccount")
              .findOne({ lastCheckAt: { $ne: null } }, { lastCheckAt: 1 })
              .sort({ lastCheckAt: -1 })
              .lean();
            return row ? row.lastCheckAt : null;
          },
        },
      ];

      const items = [];
      for (const probe of probes) {
        let at = null;
        let error = "";
        try {
          at = await probe.at();
        } catch (e) {
          error = (e && e.message) || String(e);
        }
        const age = error ? null : ageMs(at, ctx.now());
        items.push({
          loop: probe.id,
          label: probe.label,
          // A read that FAILED and a loop that never ran are both `unknown`,
          // and they must not be confused with each other in the detail text.
          status: error ? "unknown" : statusForAge(age, probe.budget),
          lastAt: at || null,
          age: fmtAge(age),
          budget: fmtAge(probe.budget),
          error: error.slice(0, 160),
        });
      }
      const fresh = items.filter((i) => i.status === "ok").length;
      const dead = items.filter((i) => i.status === "fail");
      return {
        status: worstStatus(items),
        measured: fresh,
        threshold: items.length + " loops with fresh persisted evidence",
        summary: dead.length
          ? dead.map((d) => d.label).join(", ") +
            " ha" +
            (dead.length === 1 ? "s" : "ve") +
            " done no work inside its budget"
          : fresh + " of " + items.length + " loops proved recent work",
        detail:
          "Each loop is proved by a timestamp it persisted, never by an " +
          "in-process counter — those reset on every restart.",
        items: capItems(items),
      };
    },
  },

  {
    id: "loops.farm",
    title: "Farm loops ticking",
    group: "loops",
    severity: "warn",
    // Defect 7 of docs/FARM-DISTRIBUTION-MAP.md: nothing proved the no-claim
    // allocator alive — its heartbeat was a console line — and the auto-farm
    // tick, the farm2 supervisor and the farm brain were in the same state.
    //
    // loops.alive above proves its loops from timestamps persisted to the DB.
    // This one, by its contract (docs/LIVE-FIXES-1003.md §A6), reads only the
    // one synchronous hook each owner exports — no DB read, no SSH — so its
    // evidence is each loop's in-memory stamp of its last pass. judgeLoop()
    // carries the price of that: a loop with no pass since the restart is timed
    // from the restart. And the hooks are read from the module instance the
    // server runs, never a fresh copy (loadedModule), so a run outside the
    // server says unknown instead of "never ran".
    async run(ctx) {
      const now = ctx.now();
      let uptimeMs = null;
      try {
        const up = ctx.dep("uptimeMs");
        const v = Number(typeof up === "function" ? up() : up);
        uptimeMs = Number.isFinite(v) && v >= 0 ? v : null;
      } catch {
        uptimeMs = null;
      }
      // Only `false` turns farm2 off: an unreadable setting must not excuse a
      // supervisor that has stopped.
      let masterOff = false;
      try {
        masterOff = (ctx.dep("settings").getAutoFarm() || {}).enabled === false;
      } catch {
        masterOff = false;
      }

      // Row keys are ordered for the page, which prints `label` and then the
      // first three plain, non-null fields: status, last pass and budget for a
      // judged loop — with the newest pass's error first when it failed; for an
      // off or unreadable one the empty fields drop out and `note` — the
      // reason — takes their place.
      const items = [];
      // Per row, for the summary: whether it was judged on a clean pass, and
      // where its "not run yet" clock started.
      const meta = new Map();
      for (const def of FARM_LOOPS) {
        const read = await readLoopHook(ctx, def);
        if (read.error) {
          items.push({
            label: def.label,
            status: "unknown",
            error: null,
            last: null,
            okWithin: null,
            note: read.error,
            loop: def.id,
          });
          continue;
        }
        const st = read.status;
        const hookMin = Number(st.intervalMin);
        const fromHook = Number.isFinite(hookMin) && hookMin > 0;
        const intervalMin = fromHook ? hookMin : def.fallbackMin;
        let offWhy = "";
        if (!def.alwaysOn) {
          if (def.onlyWhenEnabled ? st.enabled !== true : st.enabled === false) {
            offWhy = def.offNote;
          } else if (def.followsMaster && masterOff) {
            offWhy = "idle by design: the master auto-farm switch (autoFarm.enabled) is off";
          }
        }
        // The farm2 supervisor and the legacy tick stamp their last-run time
        // even on a pass that threw, so that stamp alone kept a loop failing
        // every pass green. When the hook also says when a pass last FINISHED
        // WITHOUT ERROR (lastOkAt), that is the stamp judged, and a hook that
        // carries it as null has not finished one cleanly yet. An older hook
        // without it is judged on its plain stamp, as before.
        const byOk = Object.prototype.hasOwnProperty.call(st, "lastOkAt");
        const runMs = stampMs(st[def.lastKey]);
        const okMs = byOk ? stampMs(st.lastOkAt) : null;
        const judgedMs = byOk ? okMs : runMs;
        // The error is shown when the newest pass is the one that failed: newer
        // than the last clean pass by more than one pass's own bookkeeping
        // (an engine may stamp lastRun a moment after lastOkAt on a good pass).
        // An error older than the last clean pass is history.
        const err = hookError(st.lastError);
        const failing =
          !!err &&
          (!byOk || okMs == null || runMs == null || runMs - okMs > LOOP_PASS_SLACK_MS);
        const v = judgeLoop({
          lastAt: judgedMs,
          intervalMin,
          enabled: !offWhy,
          now,
          uptimeMs,
          since: st.since,
        });
        const start =
          v.startedAt == null
            ? ""
            : (v.fromSince ? "it was switched on " : "the server started ") +
              fmtAge(now.getTime() - v.startedAt) + " ago";
        let last;
        if (v.ranSinceStart) last = fmtAge(v.ageMs) + " ago";
        else if (v.status === "off" || !start) {
          last = judgedMs == null ? "never" : fmtAge(now.getTime() - judgedMs) + " ago";
        } else {
          last = "none since " + start;
        }
        const row = {
          label: def.label,
          status: v.status,
          error: failing ? err : null,
          // Named for what it times, so a row reads "lastGood=2h ago" beside
          // a loop that is ticking every 3 minutes and failing each time.
          ...(byOk ? { lastGood: last } : { last }),
          okWithin: v.status === "off" ? null : fmtAge(v.okMs),
          note: [
            offWhy,
            fromHook
              ? ""
              : "the hook gave no intervalMin — judged on production's " +
                def.fallbackMin + " min",
            v.inGrace && v.status !== "off"
              ? "inside the " + fmtAge(LOOP_BOOT_GRACE_MS) + " grace after " +
                (v.fromSince ? "it was switched on" : "a restart")
              : "",
          ]
            .filter(Boolean)
            .join("; ") || null,
          loop: def.id,
          intervalMin,
          lastAt: runMs == null ? null : new Date(runMs),
          ...(byOk ? { lastOkAt: okMs == null ? null : new Date(okMs) } : {}),
        };
        items.push(row);
        meta.set(row, { byOk, start, last });
      }

      const by = (s) => items.filter((i) => i.status === s);
      const names = (list) => list.map((i) => i.label).join(", ");
      const dead = by("fail");
      const late = by("warn");
      const blind = by("unknown");
      const waiting = by("pending");
      const off = by("off");
      const fresh = by("ok");
      // "off" and "pending" are known states, not verdicts: neither may colour
      // the card. With nothing judged at all, nothing was proved — unknown,
      // the file's rule for a check with no evidence — unless every loop is
      // switched off, which is a state the owner chose.
      const judged = items.filter((i) => STATUSES.includes(i.status));
      const status = judged.length
        ? worstStatus(judged)
        : waiting.length
          ? "unknown"
          : "ok";
      const enabled = items.length - off.length;

      const info = (i) => meta.get(i) || {};
      const lastPass = (i) =>
        (info(i).byOk ? "last good pass: " : "last pass: ") + info(i).last;
      const failNote = (i) => (i.error ? "; failing: " + i.error : "");
      const parts = [];
      if (dead.length) {
        parts.push(
          dead.map((i) => i.label + " (" + lastPass(i) + failNote(i) + ")").join(", ") +
            (dead.length === 1 ? " has" : " have") +
            " done no " + (dead.every((i) => info(i).byOk) ? "good " : "") +
            "pass inside " + LOOP_WARN_INTERVALS + " intervals",
        );
      }
      if (late.length) {
        parts.push(
          late
            .map((i) => i.label + " (" + lastPass(i) + ", ok within " + i.okWithin + failNote(i) + ")")
            .join(", ") + " running late",
        );
      }
      if (!dead.length && !late.length && fresh.length) {
        parts.push(fresh.length + " of " + enabled + " enabled farm loop(s) proved a recent pass");
      }
      if (waiting.length) {
        // Grouped by where each clock started: the restart, or the moment a
        // loop was switched on.
        const byStart = new Map();
        for (const i of waiting) {
          const k = info(i).start;
          if (!byStart.has(k)) byStart.set(k, []);
          byStart.get(k).push(i.label);
        }
        parts.push(
          [...byStart]
            .map(([start, labels]) => labels.join(", ") + " not run since " + start)
            .join("; ") + " — not due yet, so not proved either",
        );
      }
      // Inside its budget, but its newest pass failed: not late yet, and the
      // reader should not have to open the row to learn it is failing now.
      const failingNow = items.filter(
        (i) => i.error && (i.status === "ok" || i.status === "pending"),
      );
      if (failingNow.length) {
        parts.push(failingNow.map((i) => i.label + "'s newest pass failed: " + i.error).join("; "));
      }
      if (blind.length) parts.push(names(blind) + " could not be read");
      if (off.length) {
        parts.push(
          off.length === items.length
            ? "every farm loop is switched off in settings"
            : names(off) + " off",
        );
      }

      const summary = parts.join("; ");
      return {
        status,
        measured: fresh.length,
        summary: summary.charAt(0).toUpperCase() + summary.slice(1),
        threshold:
          enabled + " enabled loop(s), each with a pass within " +
          LOOP_OK_INTERVALS + "× its interval (warn to " + LOOP_WARN_INTERVALS +
          "×, fail beyond; " + fmtAge(LOOP_BOOT_GRACE_MS) + " grace after a restart)",
        detail:
          "Evidence is each loop's own in-memory stamp of its last pass, read " +
          "through the hook its owner exports (autoFarmer.loopStatus, " +
          "farm2/supervisor.loopStatus, unclaimedAllocator.status, " +
          "demandBrain.loopStatus) — no DB read and no SSH. Where a loop reports " +
          "when a pass last finished without error (lastOkAt), that is the stamp " +
          "judged, so a loop that ticks but fails every pass goes amber and then " +
          "red, and the newest pass's error is shown on its row; otherwise the " +
          "plain stamp proves a pass ran, not what it did. The stamps empty at " +
          "every restart, so a loop with no pass since the server started — or " +
          "since it was switched on, where it reports that (since) — is timed " +
          "from that moment: a restart cannot hide a dead loop for longer than " +
          "its own budget. A loop switched off in settings is off, not failing — " +
          "farm2 is idle while the master auto-farm switch is off, and the brain " +
          "is judged only when it is switched on.",
        items: capItems(items),
      };
    },
  },

  {
    id: "hosts.ram",
    title: "Farm host has RAM for a new bot",
    group: "capacity",
    severity: "warn",
    // Defect 16: nothing limited bot containers by memory, and all three farms
    // share one Contabo machine. utils/hostCapacity now refuses a NEW container
    // on a host under autoFarm.hostMinFreeMb; this says how close each farm
    // host is to that line, from the gate's own cached reading
    // (hostCapacity.lastReading) — the health run never opens an SSH session of
    // its own, so a figure is only as fresh as the last time a farm asked.
    async run(ctx) {
      let af = {};
      try {
        af = ctx.dep("settings").getAutoFarm() || {};
      } catch {
        af = {};
      }
      const minFreeMb = hostMinFreeMbOf(af);
      const gateOff = !(minFreeMb > 0);
      const warnBelow = minFreeMb * HOST_RAM_WARN_FACTOR;
      const threshold = gateOff
        ? "the new-container RAM gate is off (autoFarm.hostMinFreeMb 0) — readings shown, not judged"
        : "warn under " + Math.round(warnBelow) + " MB or while the gate cannot read the " +
          "host, fail under " + minFreeMb +
          " MB available (autoFarm.hostMinFreeMb, the new-container gate)";

      // Every host a farm builds NEW containers on. On production both farms
      // resolve to contabo, so this is one row.
      const hosts = new Map();
      const addHost = (id, farm) => {
        const key = String(id || "").trim();
        if (!key) return;
        if (!hosts.has(key)) hosts.set(key, []);
        hosts.get(key).push(farm);
      };
      addHost(farmHostIdOf(ctx, af), "auto-farm");
      addHost(NOCLAIM_HOST_ID, "no-claim");

      let cap = null;
      let capError = "";
      try {
        cap = ctx.dep("hostCapacity");
        if (cap && typeof cap.lastReading !== "function") {
          capError = "hostCapacity.lastReading() is not exported";
        }
      } catch (e) {
        capError = "utils/hostCapacity could not be loaded: " + String((e && e.message) || e).slice(0, 120);
      }

      const nowMs = ctx.now().getTime();
      const items = [];
      for (const [hostId, farms] of hosts) {
        let reading = null;
        let note = capError;
        if (!note && cap) {
          try {
            reading = cap.lastReading(hostId);
          } catch (e) {
            note = "lastReading() threw: " + String((e && e.message) || e).slice(0, 120);
          }
        }
        const raw = reading ? reading.availableMb : null;
        const mb = raw != null && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null;
        const at = reading ? stampMs(reading.at) : null;
        const age = at == null ? null : Math.max(0, nowMs - at);
        // The newest attempt FAILED when its failure is newer than the last
        // success, or nothing has succeeded at all. The gate then answers "RAM
        // unknown" and fails open: every new container goes ahead unweighed,
        // which judging the last good figure would hide.
        const errAt = reading ? stampMs(reading.lastErrorAt) : null;
        const failingOpen = errAt != null && (at == null || errAt > at);
        const newest = failingOpen ? errAt : at;
        const newestAge = newest == null ? null : Math.max(0, nowMs - newest);
        let read = at != null ? fmtAge(age) + " ago" : reading ? "time unknown" : "never";
        let error = null;
        if (failingOpen) {
          error = hookError(reading.lastError) || "read failed";
          read =
            "failed " + fmtAge(nowMs - errAt) + " ago; last good " +
            (at != null ? fmtAge(age) + " ago (" + mb + " MB)" : "never");
        }
        // Every path but a fresh figure or a failing gate is `unknown`, each
        // with its reason. A module not loaded means nothing in this process
        // has asked the gate yet; either way there is no figure to judge.
        let status = "unknown";
        if (!note && !reading) {
          note =
            "no reading — no farm has asked the new-container gate about this " +
            "host since the server started";
        } else if (!note && newestAge != null && newestAge > HOST_RAM_STALE_MS) {
          note =
            (failingOpen ? "the newest read failed " : "reading is ") +
            fmtAge(newestAge) + (failingOpen ? " ago" : " old") +
            " — no farm has asked since, so it is shown, not judged";
        } else if (!note && failingOpen && gateOff) {
          note = "the newest read failed, but the gate is off, so no create waits on it";
        } else if (!note && failingOpen) {
          status = "warn";
          note =
            "RAM unknown since " + (at != null ? fmtClock(at) : "the server started") +
            " (" + error + ") — the gate is letting containers be created without a reading";
        } else if (!note && mb == null) {
          note = "the gate's last read of this host failed";
        } else if (!note) {
          status = gateOff
            ? "ok"
            : statusForLow(mb, { warnBelow, failBelow: minFreeMb });
          if (age == null) note = "the reading carries no time";
        }
        // Ordered for the page like loops.farm's rows: a failing read leads
        // with its error; with no figure, availableMb drops out and the
        // reason is shown in its place.
        items.push({
          label: hostId,
          status,
          error,
          // A failing gate has no current figure: the last good one is in `read`.
          availableMb: failingOpen ? null : mb,
          read,
          note: note || null,
          farms: farms.join(" + "),
        });
      }

      const judgedMb = items
        .filter((i) => i.status !== "unknown" && i.availableMb != null)
        .map((i) => i.availableMb);
      const lowest = judgedMb.length ? Math.min(...judgedMb) : null;
      const gateBlind = items.some((i) => i.status === "warn" && i.error);
      const line = (i) => {
        if (i.status === "warn" && i.error) return i.label + ": " + i.note;
        if (i.status === "fail") {
          return i.label + " has " + i.availableMb + " MB available — under the " +
            minFreeMb + " MB gate, so the farms start no new bot there";
        }
        if (i.status === "warn") {
          return i.label + " has " + i.availableMb + " MB available — within " +
            HOST_RAM_WARN_FACTOR + "× of the " + minFreeMb + " MB gate";
        }
        if (i.status === "ok") {
          return i.label + " has " + i.availableMb + " MB available (read " + i.read +
            (gateOff ? "; gate off" : "") + ")";
        }
        return i.label + ": " + i.note;
      };
      return {
        status: worstStatus(items),
        // The lowest current figure; with none, a failing gate is itself the
        // measurement, never a made-up number.
        measured: lowest != null ? lowest : gateBlind ? "RAM unknown" : null,
        threshold,
        summary: items
          .slice()
          .sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status])
          .map(line)
          .join("; "),
        detail:
          "Evidence is utils/hostCapacity.lastReading(): the MemAvailable figure " +
          "(/proc/meminfo) the new-container gate last read for each host a farm " +
          "builds bots on — the auto-farm's host and the no-claim farm's (" +
          NOCLAIM_HOST_ID + ") — and its newest failed attempt. This run reads that " +
          "cache only and never opens SSH, so a figure is as fresh as the last time " +
          "a farm asked: none since the server started is unknown, and one older " +
          "than " + fmtAge(HOST_RAM_STALE_MS) + " is shown but not judged. A read " +
          "that failed after the last good one warns: the gate is failing open, " +
          "letting every new container through unweighed, until a read succeeds " +
          "again. Under the gate the farms start no new container on that host; " +
          "bots already running keep their seats.",
        items: capItems(items),
      };
    },
  },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

// Losing the race does not cancel the underlying work — nothing here mutates,
// so an abandoned read is harmless.
//
// The timer is deliberately NOT unref'd, unlike the tick timers everywhere else
// in this codebase: an unref'd timeout does not fire when the health run is the
// only thing left pending, so a CLI run of a hung check would exit silently
// instead of reporting `unknown`. It is cleared on every path below, so it can
// hold the loop open only while a check is genuinely still in flight.
function withTimeout(promise, ms, label) {
  let timer = null;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            label +
              " timed out after " +
              // Sub-second budgets only appear in tests, and rounding those to
              // "0s" makes a failing assertion unreadable.
              (ms >= 1000 ? Math.round(ms / 1000) + "s" : ms + "ms"),
          ),
        ),
      ms,
    );
  });
  return Promise.race([promise, expiry]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function runOne(def, ctx, timeoutMs) {
  const startedAt = Date.now();
  let out;
  try {
    out = await withTimeout(
      // Wrapped so a check that throws SYNCHRONOUSLY is caught here too rather
      // than escaping the runner.
      Promise.resolve().then(() => def.run(ctx)),
      def.timeoutMs || timeoutMs || CHECK_TIMEOUT_MS,
      def.id,
    );
  } catch (e) {
    // The whole reason every check is wrapped: one broken check must never take
    // the hourly run — or the other nine answers — down with it. And it degrades
    // to `unknown`, never to `fail`: we did not measure a fault, we failed to
    // measure at all.
    out = {
      status: "unknown",
      summary: "Check could not run: " + ((e && e.message) || String(e)),
      measured: null,
      threshold: null,
    };
  }
  const result = out && typeof out === "object" ? out : {};
  return {
    id: def.id,
    title: def.title,
    group: def.group,
    status: normStatus(result.status),
    severity: def.severity,
    summary: String(result.summary || ""),
    measured: result.measured === undefined ? null : result.measured,
    threshold: result.threshold === undefined ? null : result.threshold,
    detail: String(result.detail || ""),
    items: capItems(result.items),
    ms: Date.now() - startedAt,
    checkedAt: new Date(),
  };
}

// Run every check (or `only`, a list of ids) against one shared ctx.
//
// SEQUENTIAL, on purpose. Atlas serialises concurrent queries anyway, and the
// live half of this run talks to a rate-limited marketplace and to hosts over a
// seconds-of-RTT link — a fan-out would turn an hourly health read into the kind
// of load this page exists to warn about.
async function runAll({ only, deps, now, timeoutMs } = {}) {
  const ctx = makeCtx({ deps, now });
  const startedAt = ctx.now();
  const wall = Date.now();
  const wanted =
    Array.isArray(only) && only.length
      ? CHECKS.filter((c) => only.includes(c.id))
      : CHECKS;
  const checks = [];
  for (const def of wanted) {
    checks.push(await runOne(def, ctx, timeoutMs));
  }

  // Connector reachability lives in its own module because it is the only group
  // whose members are discovered rather than declared — one check per configured
  // marketplace. It was written and then never registered here, which meant the
  // board could come back entirely green having never asked whether a single
  // marketplace still authenticates. That is the same failure shape as a check
  // that reports `ok` without measuring anything, one level up.
  const wantConnectors =
    !Array.isArray(only) || !only.length || only.some((id) => String(id).startsWith("connector"));
  if (wantConnectors) {
    try {
      const connectors = ctx.dep("connectors");
      const rows = await connectors.connectorChecks(ctx);
      for (const row of Array.isArray(rows) ? rows : []) {
        checks.push({ ...row, checkedAt: row.checkedAt || ctx.now() });
      }
    } catch (e) {
      // The group failing is itself a finding, and it degrades to `unknown` for
      // the same reason every other check does: we did not measure a fault, we
      // failed to measure at all.
      checks.push({
        id: "connector.all",
        title: "Marketplace connectors",
        group: "connectors",
        severity: "critical",
        status: "unknown",
        summary: "Connector checks could not run: " + String(e.message || e).slice(0, 120),
        measured: null,
        threshold: "every configured marketplace authenticates",
        checkedAt: ctx.now(),
        ms: 0,
      });
    }
  }

  return {
    startedAt,
    ms: Date.now() - wall,
    checks,
    counts: rollup(checks),
  };
}

module.exports = {
  CHECKS,
  runAll,
  rollup,
  // Pure helpers — exported so the page and the tests share one definition of
  // "worst", "old" and "over the line" instead of each growing their own.
  worstStatus,
  normStatus,
  capItems,
  ageMs,
  fmtAge,
  pct,
  statusForHigh,
  statusForLow,
  statusForAge,
  rotateWindow,
  isRentFarmTitle,
  hasDeliverableStock,
  whyNotActive,
  maxOf,
  ceilingOf,
  CEILING_HITS,
  makeCtx,
  STATUSES,
  STATUS_RANK,
  ITEM_CAP,
  FARM_SERVICE_MARKETS,
  RENT_FARM_TITLE,
  REALISED_CEILING_USD,
  REALISED_WINDOW_MS,
  MIN_CEILING_SALES,
  UNIT_LEDGER_MARKETS,
  PA_PLATFORM_FLOOR_USD,
  ORDER_GRACE_MS,
  POOL_WARN_BELOW,
  POOL_FAIL_BELOW,
  TOKENLESS_WARN_PCT,
  TOKENLESS_FAIL_PCT,
  LOOP_BUDGETS,
  AUTOLIST_STALE_TICKS,
  GHOST_CONFIRM_CAP,
  STALE_LISTING_CAP,
  CHECK_TIMEOUT_MS,
  // Farm loops + host RAM (docs/LIVE-FIXES-1003.md §A6).
  judgeLoop,
  judgeIdleLister,
  stampMs,
  hookError,
  fmtClock,
  loadedModule,
  hostMinFreeMbOf,
  judgeSoopLogins,
  SOOP_CHECK_STALE_MS,
  FARM_LOOPS,
  LOOP_OK_INTERVALS,
  LOOP_WARN_INTERVALS,
  LOOP_BOOT_GRACE_MS,
  LOOP_PASS_SLACK_MS,
  NOCLAIM_HOST_ID,
  HOST_MIN_FREE_MB_DEFAULT,
  HOST_RAM_WARN_FACTOR,
  HOST_RAM_STALE_MS,
};
