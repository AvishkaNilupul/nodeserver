const express = require("express");

const { requireSuperadmin } = require("../middleware/auth");
const AutoFarmTask = require("../models/AutoFarmTask");
const AvailableAccount = require("../models/AvailableAccount");
const autoFarmer = require("../utils/autoFarmer");
const settings = require("../utils/settings");
const hosts = require("../utils/botHosts");
const botFactory = require("../utils/botFactory");
const suspendedAccounts = require("../utils/suspendedAccounts");
const deadTokenRetire = require("../utils/deadTokenRetire");
const AutoFarmSnapshot = require("../models/AutoFarmSnapshot");
const AutoFarmEvent = require("../models/AutoFarmEvent");
const BotAccount = require("../models/BotAccount");
const autoFarmSnapshot = require("../utils/autoFarmSnapshot");
const allocationForecast = require("../utils/allocationForecast");
const { recordAutoFarmEvent } = require("../utils/autoFarmEventLog");
const autoFarmBundles = require("../utils/autoFarmBundles");
const autoLister = require("../utils/autoLister");
const MarketResearch = require("../models/MarketResearch");

const router = express.Router();

function watcherEtag(builtAt) {
  const time = builtAt ? new Date(builtAt).getTime() : 0;
  return 'W/"auto-farm-' + (Number.isFinite(time) ? time : 0) + '"';
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// One persisted-document read. No aggregation, task join or host access is
// allowed on this request path; the background snapshot builder owns all of it.
router.get("/auto-farm/watcher", requireSuperadmin, async (req, res) => {
  try {
    const snapshot = await AutoFarmSnapshot.findOne({ key: "auto-farm" }).lean();
    if (!snapshot || !snapshot.builtAt) {
      autoFarmSnapshot.refreshFast().catch(() => {});
      return res.status(503).json({
        success: false,
        message: "Auto-farm watcher is warming up",
      });
    }
    const etag = watcherEtag(snapshot.builtAt);
    const since = req.query.since ? new Date(req.query.since).getTime() : null;
    const builtMs = new Date(snapshot.builtAt).getTime();
    res.set("ETag", etag);
    res.set("Cache-Control", "private, no-cache");
    if (
      req.get("If-None-Match") === etag ||
      (Number.isFinite(since) && since >= builtMs)
    ) {
      return res.status(304).end();
    }
    res.json({
      success: true,
      builtAt: snapshot.builtAt,
      stale: Date.now() - builtMs > autoFarmSnapshot.FAST_INTERVAL_MS * 3,
      snapshot,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Enqueue a deduplicated DB-only rebuild. The request never waits for SSH.
router.post(
  "/auto-farm/watcher/refresh",
  requireSuperadmin,
  async (req, res) => {
    const current = await AutoFarmSnapshot.findOne(
      { key: "auto-farm" },
      { builtAt: 1 },
    )
      .lean()
      .catch(() => null);
    autoFarmSnapshot.refreshFast().catch((err) =>
      console.error("auto-farm watcher refresh failed:", err.message),
    );
    res.status(202).json({
      success: true,
      queued: true,
      builtAt: current && current.builtAt,
    });
  },
);

router.get(
  "/auto-farm/watcher/bots/:host/:container/accounts",
  requireSuperadmin,
  async (req, res) => {
    try {
      const host = String(req.params.host || "");
      const container = String(req.params.container || "");
      const file = String(req.query.file || "");
      const rows = await BotAccount.find(
        {
          host,
          $or: [
            { container },
            ...(file ? [{ configFile: file }] : []),
          ],
        },
        {
          login: 1,
          enabled: 1,
          host: 1,
          container: 1,
          configFile: 1,
          lastScanAt: 1,
          lastScanStatus: 1,
          lastScanError: 1,
          inProgressCount: 1,
          inProgressGames: 1,
          farmingProgress: 1,
          farmingCompleteAt: 1,
          suspendedAt: 1,
          dropCount: 1,
        },
      )
        .sort({ login: 1 })
        .lean();
      res.json({
        success: true,
        accounts: rows.map((row) => ({
          ...row,
          state:
            row.lastScanStatus === "suspended"
              ? "suspended"
              : row.lastScanStatus === "token_invalid"
                ? "dead_token"
                : row.lastScanStatus === "error"
                  ? "scan_error"
                  : row.inProgressCount > 0
                    ? "progressing"
                    : row.lastScanStatus === "ok"
                      ? "idle_or_done"
                      : "unknown",
        })),
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

router.get(
  "/auto-farm/watcher/decisions",
  requireSuperadmin,
  async (req, res) => {
    try {
      const match = {};
      if (req.query.decision === "failed") match.status = "failed";
      else if (req.query.decision)
        match.decision = String(req.query.decision);
      if (req.query.q) {
        const re = new RegExp(escapeRegex(req.query.q), "i");
        match.$or = [
          { game: re },
          { campaignName: re },
          { campaignId: re },
          { reason: re },
        ];
      }
      const limit = Math.max(
        1,
        Math.min(200, Math.floor(Number(req.query.limit) || 100)),
      );
      const tasks = await AutoFarmTask.find(match, taskProjectionForWatcher())
        .sort({ decidedAt: -1, createdAt: -1 })
        .limit(limit)
        .lean();
      res.json({ success: true, tasks });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

router.get(
  "/auto-farm/watcher/events",
  requireSuperadmin,
  async (req, res) => {
    try {
      const match = {};
      if (req.query.type) match.type = String(req.query.type);
      if (req.query.game) {
        match.game = new RegExp(escapeRegex(req.query.game), "i");
      }
      const limit = Math.max(
        1,
        Math.min(300, Math.floor(Number(req.query.limit) || 100)),
      );
      const events = await AutoFarmEvent.find(match)
        .sort({ at: -1 })
        .limit(limit)
        .lean();
      res.json({ success: true, events });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// READ-ONLY allocation forecast for the Auto farm tab: per live/upcoming event,
// how many pool accounts the engine will pool + farm, with demand/coverage/
// revenue context. Heavier than the other sub-endpoints (per-game aggregations
// + a handful of live Twitch reads), so the whole payload is memoised for
// ~60s here; the module holds a separate 6h cache for the static drop details,
// so Twitch is hit at most once per campaign per 6h no matter the load.
let forecastCache = { at: 0, windowDays: 0, payload: null };
const FORECAST_TTL_MS = 60 * 1000;
router.get(
  "/auto-farm/watcher/forecast",
  requireSuperadmin,
  async (req, res) => {
    try {
      const windowDays = Math.max(
        1,
        Math.min(60, Math.floor(Number(req.query.windowDays) || 14)),
      );
      const fresh =
        forecastCache.payload &&
        forecastCache.windowDays === windowDays &&
        Date.now() - forecastCache.at < FORECAST_TTL_MS;
      const forecast = fresh
        ? forecastCache.payload
        : await allocationForecast.getAllocationForecast({ windowDays });
      if (!fresh) {
        forecastCache = { at: Date.now(), windowDays, payload: forecast };
      }
      res.set("Cache-Control", "private, no-cache");
      res.json({ success: true, cached: fresh, forecast });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

function taskProjectionForWatcher() {
  return {
    game: 1,
    campaignId: 1,
    campaignName: 1,
    campaignEndAt: 1,
    decision: 1,
    reason: 1,
    status: 1,
    dryRun: 1,
    error: 1,
    plannedAccounts: 1,
    targetAccounts: 1,
    decidedAt: 1,
    createdAt: 1,
    executedAt: 1,
    completedAt: 1,
    "listing.externalId": 1,
    "listing.url": 1,
    "listing.title": 1,
    "listing.price": 1,
    "listing.qty": 1,
    "listing.heldBack": 1,
    "listing.postEvent": 1,
    "listing.error": 1,
    "listing.plati": 1,
    "listing.ggsel": 1,
    "listing.zeusx": 1,
    wouldList: 1,
  };
}

// ENGINE STATE + settings + pool budget, one call for the whole tab header.
router.get("/auto-farm/status", requireSuperadmin, async (req, res) => {
  try {
    const af = settings.getAutoFarm();
    const ready = await AvailableAccount.countDocuments({
      status: "available",
      clientSecret: { $gt: "" },
      lastCheckStatus: { $in: ["", "ok"] },
      // Mirrors autoFarmer.readyPoolQuery(): a hand-sold account is not supply,
      // so counting it here would advertise budget the engine cannot spend.
      manualSold: { $ne: true },
    });
    const farmHost = autoFarmer.resolveFarmHost(af);
    res.json({
      success: true,
      settings: af,
      engine: autoFarmer.status(),
      pool: {
        ready,
        reserve: af.poolReserve,
        spendable: Math.max(0, ready - af.poolReserve),
      },
      host: farmHost ? { id: farmHost.id, label: farmHost.label } : null,
      hosts: hosts.listHosts(),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DECISION LOG + active/planned tasks (newest first).
//
// Every non-terminal task is returned unconditionally, and only the historical
// log is capped. A flat .limit(200) sorted newest-first dropped the OLDEST rows
// once the log passed 200 — which is precisely the long-running active tasks
// and the oldest plans awaiting approval. They kept running on the Pi but
// vanished from the UI, losing their Stop / Delist / Approve / Delete controls
// with nothing to indicate it. There are 134 rows today, so this was days away.
const HISTORY_LIMIT = 200;
router.get("/auto-farm/tasks", requireSuperadmin, async (req, res) => {
  try {
    const [liveTasks, history] = await Promise.all([
      AutoFarmTask.find({ status: { $in: ["planned", "active"] } })
        .sort({ createdAt: -1 })
        .lean(),
      AutoFarmTask.find({ status: { $nin: ["planned", "active"] } })
        .sort({ createdAt: -1 })
        .limit(HISTORY_LIMIT)
        .lean(),
    ]);
    const tasks = liveTasks
      .concat(history)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ success: true, tasks });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// READ-ONLY: which of a game's farmed events could be sold as ONE bundle, what
// each would be titled and priced at, and whether stock actually backs it.
// Publishes nothing — the stacked-bundle sweep does that
// (docs/AUTOFARM-BUNDLES-CONTRACT.md).
//
// ?game= narrows to one game. ?stock=1 adds the verified-holder count, which
// costs a DropLog aggregation per bundle and so is opt-in. ?fresh=1 bypasses
// the cache below.
//
// The whole answer is cached briefly, because it is a fleet sweep behind a UI
// panel: without it every page open re-reads every stock-bearing task. Plans
// only change when a wave finishes farming or a bundle publishes, so a few
// minutes stale is invisible — and the operator has a Refresh button.
const BUNDLES_TTL_MS = 5 * 60 * 1000;
let bundlesCache = { at: 0, key: "", payload: null };

async function buildBundlesPayload({ only, withStock }) {
  // One game is answered by the single-game path: it reuses the cached fleet
  // catalog and reads only that game's tasks. Going through the fleet sweep
  // just to filter it down cost a full 82-game load — 21s measured on prod —
  // every time the panel's per-card "Check stock" button was pressed.
  let byGame;
  if (only) {
    const exact = await autoFarmBundles.plansForGame(only);
    byGame = exact.length ? new Map([[only, exact]]) : new Map();
    // A partial name (or a different casing) still works, at the fleet cost.
    if (!byGame.size) {
      const all = await autoFarmBundles.plansForAllGames();
      byGame = new Map(
        [...all].filter(([g]) => g.toLowerCase().includes(only.toLowerCase())),
      );
    }
  } else {
    byGame = await autoFarmBundles.plansForAllGames();
  }
  const games = [...byGame.keys()].sort();

  const allPlans = games.flatMap((g) => byGame.get(g) || []);
  const keys = allPlans.map((p) => p.key);
  // Two reads for every bundle's live row and sold floor, not two per bundle.
  const [live, soldFloors] = await Promise.all([
    autoFarmBundles.liveBundlesForEvents(keys),
    autoFarmBundles.soldFloorsForEvents(keys),
  ]);

  // One research read for every game, not one per game.
  const researchRows = games.length
    ? await MarketResearch.find({ game: { $in: games } }).lean()
    : [];
  const researchByGame = new Map(researchRows.map((r) => [r.game, r]));

  const out = [];
  let ready = 0;
  let liveCount = 0;
  for (const game of games) {
    const research = researchByGame.get(game) || null;
    const rows = [];
    for (const plan of byGame.get(game) || []) {
      const soldFloorUsd = soldFloors.get(plan.key) || 0;
      const liveRow = live.get(plan.key) || null;
      const priced = await autoFarmBundles.priceBundle({
        plan,
        game,
        marketplace: "gameflip",
        research,
        soldFloorUsd,
      });
      let readyCount = null;
      if (withStock) {
        try {
          readyCount = (
            await autoLister.pickDeliveryAccounts(
              { assignedAccounts: plan.logins },
              plan.logins.length,
              plan.items,
            )
          ).length;
        } catch {
          readyCount = null;
        }
      }
      if (liveRow) liveCount += 1;
      else if (readyCount > 0) ready += 1;
      rows.push({
        key: plan.key,
        event: plan.eventName,
        full: plan.full,
        wavesHeld: plan.wavesHeld,
        wavesTotal: plan.wavesTotal,
        wavesUnresolved: plan.wavesUnresolved,
        waves: plan.labels,
        campaignIds: plan.campaignIds,
        items: plan.items.length,
        totalQty: plan.totalQty,
        assigned: plan.logins.length,
        title: autoFarmBundles.bundleTitleFor(plan),
        price: priced ? priced.price : null,
        priceBasis: priced ? priced.basis : "",
        priceClamped: priced ? priced.clamped : "",
        soldFloorUsd,
        ready: readyCount,
        live: liveRow
          ? {
              marketplace: liveRow.marketplace,
              externalId: liveRow.externalId,
              price: liveRow.price,
              title: liveRow.title,
            }
          : null,
      });
    }
    if (rows.length) out.push({ game, bundles: rows });
  }
  return {
    enabled: settings.getAutoFarm().autoFarmEventBundles !== false,
    withStock,
    builtAt: new Date(),
    totals: {
      bundles: allPlans.length,
      games: out.length,
      ready: withStock ? ready : null,
      live: liveCount,
    },
    games: out,
  };
}

router.get("/auto-farm/bundles", requireSuperadmin, async (req, res) => {
  try {
    const only = String(req.query.game || "").trim();
    const withStock = req.query.stock === "1" || req.query.stock === "true";
    const fresh = req.query.fresh === "1" || req.query.fresh === "true";
    const key = only.toLowerCase() + "|" + (withStock ? "stock" : "plan");
    if (
      !fresh &&
      bundlesCache.payload &&
      bundlesCache.key === key &&
      Date.now() - bundlesCache.at < BUNDLES_TTL_MS
    ) {
      return res.json({ success: true, cached: true, ...bundlesCache.payload });
    }
    const payload = await buildBundlesPayload({ only, withStock });
    bundlesCache = { at: Date.now(), key, payload };
    res.json({ success: true, cached: false, ...payload });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// UPDATE settings. maxPerGame is clamped to 30 — the hard business cap.
router.post("/auto-farm/settings", requireSuperadmin, async (req, res) => {
  try {
    const b = req.body || {};
    const patch = {};
    // Declared first: recycleCooldownDays below uses it, and a `const` read
    // before its line throws (every POST carrying that key answered 500).
    const clamp = (v, lo, hi) =>
      Math.max(lo, Math.min(hi, Math.floor(Number(v))));
    if ("enabled" in b) patch.enabled = !!b.enabled;
    if ("dryRun" in b) patch.dryRun = !!b.dryRun;
    if ("consolidate" in b) patch.consolidate = !!b.consolidate;
    if ("deleteFinishedBots" in b)
      patch.deleteFinishedBots = !!b.deleteFinishedBots;
    if ("stopFinishedBots" in b)
      patch.stopFinishedBots = !!b.stopFinishedBots;
    if ("recycleSoldAccounts" in b)
      patch.recycleSoldAccounts = !!b.recycleSoldAccounts;
    if ("recycleCooldownDays" in b)
      patch.recycleCooldownDays = clamp(b.recycleCooldownDays, 1, 90);
    if ("hostId" in b) {
      const id = String(b.hostId || "");
      if (id && !hosts.resolveHost(id)) {
        return res
          .status(400)
          .json({ success: false, message: "Unknown host" });
      }
      patch.hostId = id;
    }
    if ("maxPerGame" in b) patch.maxPerGame = clamp(b.maxPerGame, 1, 30);
    // Accounts per container. The ceiling is high on purpose: a container costs
    // a fixed ~130 MB of .NET baseline and only ~1.2 MB per account, so packing
    // MORE accounts into each one is the RAM fix, not a risk. The old ceiling of
    // 30 was a trap — prod runs 70 (set directly in settings.json), and any save
    // from the settings page would silently clamp it back to 30 and let the
    // container sprawl grow straight back.
    if ("accountsPerBot" in b)
      patch.accountsPerBot = clamp(b.accountsPerBot, 1, 200);
    if ("poolReserve" in b) patch.poolReserve = clamp(b.poolReserve, 0, 500);
    if ("probeSize" in b) patch.probeSize = clamp(b.probeSize, 1, 30);
    // Cold-start probing (probe games research scores low ONLY because their
    // market is untested — ≈0 rival sellers) + its 30-day stop-loss. Ships OFF.
    if ("probeColdStart" in b) patch.probeColdStart = !!b.probeColdStart;
    if ("probeMaxSellers" in b)
      patch.probeMaxSellers = clamp(b.probeMaxSellers, 0, 20);
    if ("probeMaxGames" in b) patch.probeMaxGames = clamp(b.probeMaxGames, 0, 50);
    if ("probeMaxDays" in b) patch.probeMaxDays = clamp(b.probeMaxDays, 1, 365);
    if ("probeCooldownDays" in b)
      patch.probeCooldownDays = clamp(b.probeCooldownDays, 0, 365);
    if ("perMarketStock" in b)
      patch.perMarketStock = clamp(b.perMarketStock, 1, 10);
    // Event bundles (docs/AUTOFARM-BUNDLES-CONTRACT.md). Off = the older
    // cross-event stack, exactly as before.
    if ("autoFarmEventBundles" in b)
      patch.autoFarmEventBundles = !!b.autoFarmEventBundles;
    if ("maxAutoBots" in b) patch.maxAutoBots = clamp(b.maxAutoBots, 1, 50);
    if ("minHoursLeft" in b) patch.minHoursLeft = clamp(b.minHoursLeft, 0, 168);
    // Permanently delete accounts Twitch has deleted. Irreversible, so it is an
    // explicit opt-in; the classify/release half of the sweep always runs.
    if ("purgeSuspended" in b) patch.purgeSuspended = !!b.purgeSuspended;
    if ("suspendCheckLimit" in b)
      patch.suspendCheckLimit = clamp(b.suspendCheckLimit, 0, 100000);
    // Retire sold accounts whose token died (utils/deadTokenRetire.js). Opt-in.
    if ("retireSoldDeadTokens" in b)
      patch.retireSoldDeadTokens = !!b.retireSoldDeadTokens;
    if ("deadTokenRetireHours" in b)
      patch.deadTokenRetireHours = clamp(b.deadTokenRetireHours, 24, 720);
    // Multi-market category ids: numeric strings, empty = unset/auto.
    if ("platiCategoryId" in b)
      patch.platiCategoryId = String(b.platiCategoryId || "").replace(
        /[^0-9]/g,
        "",
      );
    // Plati / GGSel on/off for every automatic lister (utils/settings.js
    // platiEnabled, ggselEnabled).
    if ("platiEnabled" in b) patch.platiEnabled = !!b.platiEnabled;
    if ("ggselEnabled" in b) patch.ggselEnabled = !!b.ggselEnabled;
    if ("ggselCategoryId" in b)
      patch.ggselCategoryId = String(b.ggselCategoryId || "").replace(
        /[^0-9]/g,
        "",
      );
    if ("zeusxAuto" in b) patch.zeusxAuto = !!b.zeusxAuto;
    // Per-game ZeusX placement, pasted as JSON:
    //   { "overwatch": { "serviceCategoryId": "1",
    //                    "serviceCategoryBaseId": "269" } }
    if ("zeusxGames" in b) {
      const raw = b.zeusxGames;
      let map = raw;
      if (typeof raw === "string") {
        const text = raw.trim();
        if (!text) map = {};
        else {
          try {
            map = JSON.parse(text);
          } catch {
            return res.status(400).json({
              success: false,
              message: "ZeusX game map must be valid JSON",
            });
          }
        }
      }
      if (!map || typeof map !== "object" || Array.isArray(map)) {
        return res
          .status(400)
          .json({ success: false, message: "ZeusX game map must be an object" });
      }
      const clean = {};
      for (const [game, cfg] of Object.entries(map)) {
        if (!cfg || typeof cfg !== "object") continue;
        const baseId = String(
          cfg.serviceCategoryBaseId || cfg.baseId || "",
        ).replace(/[^0-9]/g, "");
        if (!baseId) continue;
        clean[String(game).trim().toLowerCase()] = {
          serviceCategoryId: String(cfg.serviceCategoryId || "1").replace(
            /[^0-9]/g,
            "",
          ),
          serviceCategoryBaseId: baseId,
          attributes: Array.isArray(cfg.attributes) ? cfg.attributes : [],
        };
      }
      patch.zeusxGames = clean;
    }
    for (const k of Object.keys(patch)) {
      if (typeof patch[k] === "number" && isNaN(patch[k])) delete patch[k];
    }
    const saved = await settings.setAutoFarm(patch);
    res.json({ success: true, settings: saved });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ---------------------------------------------------------------------------
// The farm brain's LIVE PILOT (docs/BRAIN-PILOT.md, utils/brainPilot.js): for
// the listed games the brain's verdict decides how many accounts the claim
// farm holds. GET is the page's read-out; POST is the switch and the list.
// ---------------------------------------------------------------------------
const DAY_MS = 24 * 3600 * 1000;
const PILOT_BEFORE_DAYS = 30;

// What the farm did for one game in [from, to): accounts claimed from the pool
// for it, and the top-ups among them.
async function pilotActivity(game, from, to) {
  const PoolUsageEvent = require("../models/PoolUsageEvent");
  const range = { $gte: from, $lt: to };
  const [claimed, topups] = await Promise.all([
    PoolUsageEvent.countDocuments({ game, event: "claimed", at: range }).maxTimeMS(10000),
    AutoFarmEvent.aggregate([
      { $match: { game, type: "topped_up", at: range } },
      { $group: { _id: null, n: { $sum: 1 }, accounts: { $sum: "$count" } } },
    ]).option({ maxTimeMS: 10000 }),
  ]);
  return {
    claimed,
    topups: topups[0] ? topups[0].n : 0,
    toppedUpAccounts: topups[0] ? topups[0].accounts : 0,
  };
}

// The read-out. The switch state and the game list ALWAYS come back (they are settings, read
// synchronously): a failing stock or history read marks its own row, never the whole answer —
// the page's OFF button must not depend on a database query working.
router.get("/auto-farm/brain-pilot", requireSuperadmin, async (req, res) => {
  const brainPilot = require("../utils/brainPilot");
  let af;
  let cfg;
  try {
    af = settings.getAutoFarm();
    cfg = brainPilot.config(af);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
  const out = {
    success: true,
    enabled: cfg.enabled,
    games: cfg.games,
    maxAgeMin: cfg.maxAgeMin,
    since: cfg.enabled && cfg.since ? cfg.since : null,
    started: cfg.started,
    rows: [],
    error: null,
  };
  try {
    const DemandBrainRow = require("../models/DemandBrainRow");
    // The same inputs the engines count stock with (the manual-bot stash is a
    // host sweep this page never runs: unknown, as in the backfill pass).
    const owned = await autoFarmer.ownedAccounts();
    const suspended = await suspendedAccounts.suspendedLoginSet().catch(() => null);
    const st = await brainPilot.status({ af, owned, suspended });
    const now = Date.now();
    for (const row of st.rows) {
      try {
        const start = cfg.started[row.key] ? new Date(cfg.started[row.key]) : null;
        row.started = cfg.enabled ? start : null;
        const last = await AutoFarmTask.findOne({ game: row.game })
          .sort({ decidedAt: -1 })
          .select("campaignName decision status reason decidedAt assignedAccounts decisionInputs.brain")
          .lean();
        const lb = last && last.decisionInputs ? last.decisionInputs.brain : null;
        row.lastDecision = last
          ? {
              campaign: last.campaignName || "",
              decision: last.decision,
              status: last.status,
              at: last.decidedAt,
              reason: String(last.reason || "").slice(0, 300),
              accounts: (last.assignedAccounts || []).length,
              byBrain: !!(lb && lb.pilot && !lb.fallback),
              // What the ENGINE counted when it decided (the row above is a fresh count for the page).
              brain: lb
                ? { c: lb.c, t: lb.t, stock: lb.stock, gap: lb.gap, fallback: lb.fallback || null, waiting: lb.waiting || null }
                : null,
            }
          : null;
        // Before / since: what the farm added for the game since it joined the
        // pilot, against the 30 days before (shown per week), and the brain's
        // forecast then and now — did sales hold up?
        if (cfg.enabled && start) {
          const days = Math.max(1 / 24, (now - start.getTime()) / DAY_MS);
          const since = await pilotActivity(row.game, start, new Date(now));
          const before = await pilotActivity(row.game, new Date(start.getTime() - PILOT_BEFORE_DAYS * DAY_MS), start);
          const atStart = await DemandBrainRow.findOne({ k: row.key, f: "claim", at: { $gte: new Date(start.getTime() - 2 * 3600 * 1000) } })
            .sort({ at: 1 })
            .select("at br.w")
            .lean();
          row.activity = {
            days: Math.round(days * 10) / 10,
            since,
            before: { ...before, days: PILOT_BEFORE_DAYS },
            claimedPerWeekSince: Math.round(((since.claimed * 7) / days) * 10) / 10,
            claimedPerWeekBefore: Math.round(((before.claimed * 7) / PILOT_BEFORE_DAYS) * 10) / 10,
            forecastAtStart: atStart && atStart.br ? atStart.br.w : null,
          };
        }
      } catch (e) {
        row.error = String((e && e.message) || e).slice(0, 160);
      }
      out.rows.push(row);
    }
  } catch (err) {
    out.error = String((err && err.message) || err).slice(0, 200);
  }
  res.json(out);
});

router.post("/auto-farm/brain-pilot", requireSuperadmin, async (req, res) => {
  try {
    const brainPilot = require("../utils/brainPilot");
    const { normGame } = require("../utils/priceTracker/setIdentity");
    const DemandBrainRow = require("../models/DemandBrainRow");
    const b = req.body || {};
    // 1. Validate, and resolve each game to the brain's own label (a database read, so before the
    //    save). The label is what the engines and this page read stock by, so "albion online" typed
    //    by hand is stored as the "Albion Online" the brain, the campaigns and the drop log use.
    let games = null;
    if ("games" in b) {
      // One game per line. Never split on commas: a name may hold one ("Warhammer 40,000").
      const raw = Array.isArray(b.games) ? b.games : String(b.games || "").split(/\r?\n/);
      const curKeys = brainPilot.config(settings.getAutoFarm());
      const kept = new Map(curKeys.games.map((g) => [normGame(g), g]));
      games = [];
      const seen = new Set();
      const unknown = [];
      const recent = new Date(Date.now() - DAY_MS);
      for (const g of raw) {
        const typed = String(g || "").trim();
        const key = normGame(typed);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const row = await DemandBrainRow.findOne({ k: key, f: "claim", at: { $gte: recent } }, { g: 1 })
          .sort({ at: -1 })
          .lean();
        if (row && row.g) games.push(String(row.g));
        // A game already on the list stays editable around: only a NEW name must be one the brain knows.
        else if (kept.has(key)) games.push(kept.get(key));
        else unknown.push(typed);
      }
      if (games.length + unknown.length > brainPilot.MAX_GAMES) {
        return res.status(400).json({ success: false, message: "At most " + brainPilot.MAX_GAMES + " pilot games." });
      }
      const noClaim = games.concat(unknown).filter((g) => settings.isNoClaimGame(g));
      if (noClaim.length) {
        return res.status(400).json({
          success: false,
          message: "No-claim games are farmed by the no-claim system, not the claim farm: " + noClaim.join(", "),
        });
      }
      if (unknown.length) {
        return res.status(400).json({
          success: false,
          message: "The farm brain has no verdict in the last 24 h for: " + unknown.join(", ") + " (check the spelling against the brain's Games tab).",
        });
      }
    }
    let maxAgeMin = null;
    if ("maxAgeMin" in b) {
      maxAgeMin = Math.floor(Number(b.maxAgeMin));
      if (!Number.isFinite(maxAgeMin) || maxAgeMin < 30 || maxAgeMin > 1440) {
        return res.status(400).json({ success: false, message: "maxAgeMin must be 30–1440 minutes." });
      }
    }
    // 2. Apply to the CURRENT block under the settings lock (settings.setBrainPilot): only the fields
    //    this request sent change, so a switch and a list save landing together both hold.
    const saved = await settings.setBrainPilot(
      (cur) => {
        const wasOn = cur.enabled === true;
        const next = {
          enabled: "enabled" in b ? b.enabled === true : wasOn,
          games: games || (Array.isArray(cur.games) ? cur.games : []),
          maxAgeMin: maxAgeMin || Number(cur.maxAgeMin) || brainPilot.DEFAULTS.maxAgeMin,
          since: cur.since || null,
          started: {},
        };
        // When each game joined the pilot (the page's before / since): kept for a game that stays,
        // stamped now for one that joins while the pilot is on, dropped for one that leaves — and
        // restamped for every game when the pilot is switched (back) on, so an off period never
        // counts as pilot time.
        const nowIso = new Date().toISOString();
        const switchedOn = next.enabled && !wasOn;
        const prev = cur.started && typeof cur.started === "object" ? cur.started : {};
        for (const g of next.games) {
          const key = normGame(g);
          const at = switchedOn ? nowIso : prev[key] || (next.enabled ? nowIso : null);
          if (at) next.started[key] = at;
        }
        if (switchedOn) next.since = nowIso;
        return next;
      },
      { actor: require("../utils/systemLog").actorFromReq(req) },
    );
    res.json({ success: true, brainPilot: saved });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// APPROVE a dry-run plan: execute it for real, right now.
router.post(
  "/auto-farm/tasks/:id/approve",
  requireSuperadmin,
  async (req, res) => {
    try {
      const task = await AutoFarmTask.findById(req.params.id);
      if (!task)
        return res
          .status(404)
          .json({ success: false, message: "Task not found" });
      if (task.status !== "planned") {
        return res.status(400).json({
          success: false,
          message: "Only planned tasks can be approved",
        });
      }
      if (task.decision === "reuse_existing") {
        // Approving a reuse plan = restart the existing containers.
        const started = [];
        const failed = [];
        for (const b of task.bots || []) {
          try {
            const h = hosts.resolveHost(b.host);
            if (!h) throw new Error("unknown host " + b.host);
            await botFactory.startContainer(h, b.container);
            started.push(b.container);
          } catch (e) {
            failed.push(b.container + ": " + e.message);
          }
        }
        task.status = started.length ? "active" : "failed";
        task.dryRun = false;
        task.error = failed.join("; ");
        task.executedAt = new Date();
        await task.save();
        return res.json({ success: true, started, failed });
      }
      const result = await autoFarmer.executeTask(task);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// STOP a task's bots now (accounts stay deployed as inventory).
router.post(
  "/auto-farm/tasks/:id/stop",
  requireSuperadmin,
  async (req, res) => {
    try {
      const task = await AutoFarmTask.findById(req.params.id);
      if (!task)
        return res
          .status(404)
          .json({ success: false, message: "Task not found" });
      const stopped = [];
      const failed = [];
      for (const b of task.bots || []) {
        try {
          const h = hosts.resolveHost(b.host);
          if (!h) throw new Error("unknown host " + b.host);
          await botFactory.stopContainer(h, b.container);
          stopped.push(b.container);
        } catch (e) {
          failed.push(b.container + ": " + e.message);
        }
      }
      task.status = "stopped";
      task.completedAt = new Date();
      if (failed.length) task.error = failed.join("; ");
      await task.save();
      res.json({ success: true, stopped, failed });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// DISMISS a planned/skipped task from the log (it may be re-decided next tick
// only if its skip reason is retryable; final skips stay dismissed because
// the campaignId check still finds the tombstone... so we really delete it).
router.delete("/auto-farm/tasks/:id", requireSuperadmin, async (req, res) => {
  try {
    const task = await AutoFarmTask.findById(req.params.id);
    if (!task)
      return res
        .status(404)
        .json({ success: false, message: "Task not found" });
    if (task.status === "active") {
      return res
        .status(400)
        .json({ success: false, message: "Stop the task before deleting it" });
    }
    await task.deleteOne();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// DELIST a task's Gameflip listing: remove it from Gameflip (ignoring
// already-gone errors), retire the DB listing row, and clear the task's
// listing record so the next scan can publish a fresh one if wanted.
router.post(
  "/auto-farm/tasks/:id/delist",
  requireSuperadmin,
  async (req, res) => {
    try {
      const task = await AutoFarmTask.findById(req.params.id);
      if (!task)
        return res
          .status(404)
          .json({ success: false, message: "Task not found" });
      if (!task.listing || !task.listing.externalId) {
        return res
          .status(400)
          .json({ success: false, message: "Task has no listing" });
      }
      const mp = require("../utils/marketplaces");
      const MarketplaceListing = require("../models/MarketplaceListing");
      // The relist chain mints a new external id on every sale and the task's
      // stored task.listing.externalId is never updated — so delisting that id
      // would take down an already-sold row and leave the LIVE successor
      // selling. Resolve every live gameflip row for this set (same set-based
      // lookup the reprice uses) and delist each; fall back to the stored id if
      // none is live.
      const liveRows = task.listing.setId
        ? await MarketplaceListing.find({
            set: task.listing.setId,
            marketplace: "gameflip",
            status: "active",
            origin: "auto",
          })
            .select("externalId")
            .lean()
        : [];
      const gfIds = liveRows.map((r) => r.externalId).filter(Boolean);
      if (!gfIds.length && task.listing.externalId) {
        gfIds.push(task.listing.externalId);
      }
      let remote = "removed";
      for (const id of gfIds) {
        try {
          await mp.gameflipDelist(id);
        } catch (e) {
          // Already deleted on Gameflip (or never existed) is fine — the goal
          // is a clean local record either way.
          if (/404|not.?found/i.test(String(e.message || ""))) {
            remote = "was already gone";
          } else {
            throw e;
          }
        }
      }
      await MarketplaceListing.updateMany(
        {
          set: task.listing.setId,
          marketplace: "gameflip",
          status: "active",
          origin: "auto",
        },
        { $set: { status: "removed" } },
      );
      // Secondary markets ride along: best-effort removal on Plati + GGSel,
      // their DB rows retired the same way.
      const plId =
        task.listing.plati && task.listing.plati.externalId
          ? task.listing.plati.externalId
          : "";
      if (plId) {
        await mp.digisellerDelist(plId).catch(() => {});
        await MarketplaceListing.updateOne(
          {
            set: task.listing.setId,
            marketplace: "digiseller",
            externalId: plId,
          },
          { $set: { status: "removed" } },
        );
      }
      const ggId =
        task.listing.ggsel && task.listing.ggsel.externalId
          ? task.listing.ggsel.externalId
          : "";
      if (ggId) {
        await mp.ggselDelist(ggId).catch(() => {});
        await MarketplaceListing.updateOne(
          { set: task.listing.setId, marketplace: "ggsel", externalId: ggId },
          { $set: { status: "removed" } },
        );
      }
      task.listing = undefined;
      task.wouldList = undefined;
      await task.save();
      await recordAutoFarmEvent({
        type: "delisted",
        game: task.game,
        campaignId: task.campaignId,
        taskId: task._id,
        count: 1,
        reason: "manually delisted from the Auto Farm watcher",
        actor: "autoFarmRoutes.delist",
      });
      res.json({ success: true, remote });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// RUN the brain once on demand (the "Scan now" button).
router.post("/auto-farm/tick", requireSuperadmin, async (req, res) => {
  // Fire-and-forget: the scan can take a while (research + SSH), so return
  // immediately and let the UI follow along via the progress log in /status.
  const st = autoFarmer.status();
  if (st.running) {
    return res.status(202).json({ ok: true, alreadyRunning: true });
  }
  autoFarmer.runOnce().catch((err) => {
    console.error("auto-farm tick error:", err.message);
  });
  res.status(202).json({ ok: true, started: true });
});

// Fresh full rescan: clear terminal decisions for every live campaign, then
// re-run the scan so everything is decided from scratch with fresh research.
router.post("/auto-farm/rescan", requireSuperadmin, async (req, res) => {
  try {
    const st = autoFarmer.status();
    if (st.running) {
      return res.status(202).json({ ok: true, alreadyRunning: true });
    }
    const cleared = await autoFarmer.rescanAll();
    autoFarmer.runOnce().catch((err) => {
      console.error("auto-farm rescan error:", err.message);
    });
    res.status(202).json({ ok: true, started: true, ...cleared });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// READ-ONLY: which sold dead-token accounts a retirement pass would take out of
// their bots right now, which unsold ones it leaves for re-auth, and why the
// rest are skipped (utils/deadTokenRetire.js). Changes nothing, switch or not.
router.get(
  "/auto-farm/dead-token-retire/plan",
  requireSuperadmin,
  async (req, res) => {
    try {
      const af = settings.getAutoFarm();
      const report = await deadTokenRetire.plan({
        hours: Number(req.query.hours) || af.deadTokenRetireHours,
      });
      res.json({ ok: true, enabled: af.retireSoldDeadTokens === true, ...report });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// Run the suspended-account sweep on demand, without waiting for a tick.
// `dryRun` reports what a purge WOULD delete and touches nothing; `purge` is the
// irreversible one and must be asked for explicitly even when the setting is on.
router.post(
  "/auto-farm/suspended-sweep",
  requireSuperadmin,
  async (req, res) => {
    try {
      const b = req.body || {};
      const report = await suspendedAccounts.sweep({
        purge: !!b.purge,
        dryRun: !!b.dryRun,
        limit: Math.max(0, Math.floor(Number(b.limit) || 0)),
      });
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

module.exports = router;
