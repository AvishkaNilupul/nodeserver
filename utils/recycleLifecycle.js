const settings = require("./settings");
const reuse = require("./disconnectedGameReuse");
const { key, time, newest, DAY } = require("./autoRecycleEvidence");
const { classifyStuck, countsOnly } = require("./recycleStuck");
const { MARKET_CLAIM_TAGS } = require("./marketClaimTags");
const BATCH = 200;
const TTL = 60000;
let cached = null, pending = null;
function farmGame(pool) {
  const note = String(pool.claimedNote || "");
  const match = /^(?:noclaim-farm|auto-farm):\s*(.+?)(?:\s+\([^)]*\))?$/.exec(note);
  return match ? settings.normGameName(match[1]) : "";
}
function waitingReason(row) {
  if (row.reason && row.reason.includes("drop(s) left to sell")) return "drops left to sell";
  if (row.reason && row.reason.includes("sold drop(s) awaiting delivery")) return "awaiting delivery";
  if (row.reason && row.reason.startsWith("within the ")) return "cooldown";
  if (row.inBotConfig) return "in bot config";
  if (row.deployed) return "deployed";
  if (row.rented) return "rented";
  if (row.listed) return "listed";
  if (row.needsBotRescan) return "no BotAccount to rescan";
  if (["token_invalid", "suspended"].includes(row.lastCheckStatus)) return "dead token";
  return row.reason || "other";
}
function initialCounts(rows, games) {
  const counts = { waiting: {}, recyclable: 0, recycledAvailable: 0, recycledFarming: 0,
    recycledListed: 0, resoldAfterRecycle: 0, deadToken: 0,
    reuseReady: Object.fromEntries(games.map((g) => [g, 0])),
    awaitingDisconnect: Object.fromEntries(games.map((g) => [g, 0])), stuck: {} };
  for (const row of rows) {
    if (row.recyclable) counts.recyclable++;
    else if (row.status !== "available" && !String(row.reason).startsWith("already recycled")) {
      const reason = waitingReason(row);
      counts.waiting[reason] = (counts.waiting[reason] || 0) + 1;
    }
    if (["token_invalid", "suspended"].includes(row.lastCheckStatus)) counts.deadToken++;
  }
  return counts;
}

async function build(snapshot, af, at) {
  const Pool = require("../models/AvailableAccount");
  const Bot = require("../models/BotAccount");
  const Drop = require("../models/DropLog");
  const Ledger = require("../models/UnclaimedAccount");
  const Usage = require("../models/PoolUsageEvent");
  const State = require("../models/AutoRecyclerState");
  const Listing = require("../models/MarketplaceListing");
  const SetModel = require("../models/DropSet");

  const games = reuse.enabledGames(af);
  const counts = initialCounts(snapshot.rows, games);
  const byId = new Map(snapshot.rows.filter((r) => r._pool).map((r) => [String(r._pool._id), r]));
  const state = await State.findById("sweep", { lastTick: 1, unverified: 1 }).lean();
  const failures = new Map((state?.unverified || []).map((f) => [f.login, f]));
  const facts = [];
  const snapshotIds = [...byId.keys()];
  let after = null;
  // Only sold/recycled candidates can affect these counts. Keyset pages cap
  // pool transfer; per-page identity joins use indexed exact values exclusively.
  for (;;) {
    const pools = await Pool.find({
      ...(after ? { _id: { $gt: after } } : {}),
      $or: [{ "soldGames.0": { $exists: true } }, { recycleCount: { $gt: 0 } },
        { _id: { $in: snapshotIds } }],
    }, { ...reuse.POOL_FIELDS, claimedAt: 1, claimedNote: 1, lastRecycledAt: 1,
      recycleCount: 1, listed: 1, lastCheckStatus: 1 }).sort({ _id: 1 }).limit(BATCH).lean();
    if (!pools.length) break;
    after = pools.at(-1)._id;
    const names = [...new Set(pools.flatMap((p) => [p.username, p.usernameLower]).filter(Boolean))];
    const logins = pools.map((p) => key(p.usernameLower || p.username));
    const bots = await Bot.find({ $or: [
      { login: { $in: names } }, { clientSecret: { $in: pools.map((p) => p.clientSecret).filter(Boolean) } },
    ] }, { login: 1, clientSecret: 1, soldAt: 1, lastScanStatus: 1 }).lean();
    const aliases = [...new Set([...names, ...bots.flatMap((b) => [b.login, key(b.login)])])];
    const accountIds = [...pools, ...bots].map((p) => p._id);
    const blocked = pools.filter((p) => byId.get(String(p._id))?.reason?.includes("drop(s) left to sell"));
    const [usage, ledgers, sales, expired, proofs, listings] = await Promise.all([
      Usage.aggregate([
        { $match: { accountId: { $in: pools.map((p) => p._id) }, event: { $in: ["recycled", "sold", "spent"] } } },
        { $group: { _id: "$accountId", recycledAt: { $max: { $cond: [{ $eq: ["$event", "recycled"] }, "$at", null] } },
          soldAt: { $max: { $cond: [{ $eq: ["$event", "sold"] }, "$at", null] } } } },
      ]),
      Ledger.find({ $or: [{ loginLower: { $in: logins } }, { poolAccountId: { $in: pools.map((p) => String(p._id)) } }] },
        { loginLower: 1, poolAccountId: 1, game: 1, status: 1, cycleClosedAt: 1, listedAt: 1, soldAt: 1, manualDeliveredAt: 1 }).lean(),
      Drop.aggregate([
        { $match: { soldAt: { $ne: null }, soldToUsername: { $nin: MARKET_CLAIM_TAGS }, $or: [{ account: { $in: accountIds } }, { login: { $in: aliases } }] } },
        { $group: { _id: { account: "$account", login: "$login", game: "$game" }, at: { $max: "$soldAt" } } },
      ]),
      blocked.length ? Drop.aggregate([
        { $match: { login: { $in: [...new Set(blocked.flatMap((p) => [p.username, p.usernameLower]).filter(Boolean))] }, connected: { $ne: true }, soldAt: null } },
        { $group: { _id: { $toLower: "$login" }, total: { $sum: 1 },
          expired: { $sum: { $cond: [{ $and: [{ $eq: [{ $type: "$awardedAt" }, "date"] }, { $lt: ["$awardedAt", new Date(at - 170 * DAY)] }] }, 1, 0] } } } },
      ]) : [],
      games.length ? reuse.loadEvidence(pools, { games, exactBotLogins: true }) : null,
      Listing.find({ status: "active", $or: [
        { accountId: { $in: accountIds.map(String) } }, { "units.accountId": { $in: accountIds.map(String) } },
        { accountLogin: { $in: aliases } }, { "units.login": { $in: aliases } },
      ] }, { set: 1, unclaimedGame: 1, accountId: 1, accountLogin: 1, createdAt: 1,
        "units.accountId": 1, "units.login": 1, "units.addedAt": 1, "units.deliveredAt": 1 }).lean(),
    ]);
    const setIds = [...new Set(listings.map((l) => l.set).filter(Boolean).map(String))];
    const sets = setIds.length ? await SetModel.find({ _id: { $in: setIds } }, { coverGame: 1, "items.game": 1 }).lean() : [];
    const setGames = new Map(sets.map((s) => [String(s._id), [...new Set([s.coverGame, ...(s.items || []).map((i) => i.game)].map(settings.normGameName).filter(Boolean))]]));
    for (const pool of pools) {
      const login = key(pool.usernameLower || pool.username), id = String(pool._id);
      const row = byId.get(id);
      const twins = bots.filter((b) => key(b.login) === login || (pool.clientSecret && b.clientSecret === pool.clientSecret));
      const ids = new Set([pool, ...twins].map((p) => String(p._id)));
      const names = new Set([login, ...twins.map((b) => key(b.login))]);
      const liveGames = [];
      let marketListed = false;
      for (const listing of listings) {
        const unit = (listing.units || []).find((u) => !u.deliveredAt && (ids.has(String(u.accountId)) || names.has(key(u.login))));
        const header = ids.has(String(listing.accountId)) || String(listing.accountLogin || "").split(/[\s,]+/).some((n) => names.has(key(n)));
        if (!unit && !header) continue;
        marketListed = true;
        const labels = [settings.normGameName(listing.unclaimedGame), ...(setGames.get(String(listing.set)) || [])].filter(Boolean);
        for (const label of labels) liveGames.push({ game: label, at: unit?.addedAt || listing.createdAt });
      }
      const history = usage.find((u) => String(u._id) === id);
      const recycledAt = newest([pool.lastRecycledAt, history?.recycledAt]);
      const recycled = recycledAt !== null;
      const failure = failures.get(login);
      const retryCount = Number.isFinite(time(failure?.at)) && recycledAt > time(failure.at) ? 0 : failure?.count || 0;
      const ownLedgers = ledgers.filter((l) => l.poolAccountId === id || names.has(key(l.loginLower)));
      const soldAt = newest([history?.soldAt, ...twins.map((b) => b.soldAt),
        ...ownLedgers.flatMap((l) => [l.soldAt, l.manualDeliveredAt]),
        ...sales.filter((s) => ids.has(String(s._id.account)) || names.has(key(s._id.login))).map((s) => s.at)]);
      const resold = recycled && soldAt !== null && soldAt > recycledAt;
      const game = farmGame(pool);
      const farming = recycled && pool.status === "claimed" && !!game && time(pool.claimedAt) > recycledAt && !resold;
      const listed = marketListed || pool.listed === true || row?.listed === true || ownLedgers.some((l) => l.cycleClosedAt == null && ["listed", "manual"].includes(l.status));
      if (recycled && pool.status === "available" && !resold && !listed) counts.recycledAvailable++;
      if (farming && !listed) counts.recycledFarming++;
      if (recycled && listed && !resold) counts.recycledListed++;
      if (resold) counts.resoldAfterRecycle++;
      const disconnects = [];
      for (const g of games) {
        const proof = reuse.evidenceFor(proofs, pool, g);
        if (proof) {
          counts.reuseReady[g]++;
          disconnects.push({ at: proof.finishedAt,
            reused: (game === g && time(pool.claimedAt) > time(proof.finishedAt)) ||
              ownLedgers.some((l) => settings.normGameName(l.game) === g && time(l.listedAt) > time(proof.finishedAt)) ||
              liveGames.some((l) => l.game === g && time(l.at) > time(proof.finishedAt)) });
        } else if (reuse.covers(pool.soldGames, g) ||
          ownLedgers.some((l) => settings.normGameName(l.game) === g && (l.soldAt || l.manualDeliveredAt)) ||
          sales.some((s) => settings.normGameName(s._id.game) === g && (ids.has(String(s._id.account)) || names.has(key(s._id.login))))) counts.awaitingDisconnect[g]++;
      }
      const drops = expired.find((e) => e._id === login);
      facts.push({ login, recycled, farming, farmingAt: pool.claimedAt, farmGame: game, resold,
        // Auto-farm accounts usually sell through drop-set reservations this view
        // does not see; only no-claim farms list the account itself.
        noclaimFarm: /^noclaim-farm:/i.test(String(pool.claimedNote || "")),
        farmListed: liveGames.some((l) => l.game === game) || ownLedgers.some((l) => l.cycleClosedAt == null && ["listed", "manual"].includes(l.status) && settings.normGameName(l.game) === game && time(l.listedAt) >= time(pool.claimedAt)),
        recyclable: row?.recyclable === true, unverified: retryCount,
        needsBotRescan: row?.reason === "no BotAccount available for a fresh rescan", hasToken: !!pool.clientSecret,
        deadToken: [pool.lastCheckStatus, row?.lastCheckStatus, ...twins.map((b) => b.lastScanStatus)].some((s) => ["token_invalid", "suspended"].includes(s)),
        dropsBlocked: !!drops, spentAt: row?._facts?.newestDeliveredAt,
        unsoldDrops: drops?.total || 0, expiredDrops: drops?.expired || 0, disconnects });
    }
    if (pools.length < BATCH) break;
  }
  const stuck = classifyStuck(facts, at);
  counts.stuck = countsOnly(stuck);
  return { at, counts, stuck, lastTick: state?.lastTick || null };
}
function invalidate() { cached = null; }
async function load() {
  const af = settings.getAutoFarm();
  // No added Mongo reads when both D/G switches are off, including this route.
  if (af.autoRecycle !== true && af.recycleDigest !== true) return null;
  const snapshot = await require("../routes/spentAccountsRoutes").listSnapshot(false);
  const signature = JSON.stringify(reuse.enabledGames(af));
  if (cached && cached.snapshotAt === snapshot.at && cached.signature === signature && Date.now() - cached.value.at < TTL) return cached.value;
  if (!pending) pending = build(snapshot, af, Date.now()).then((value) => {
    cached = { value, snapshotAt: snapshot.at, signature }; return value;
  }).finally(() => { pending = null; });
  return pending;
}
async function publicView() {
  const value = await load();
  const status = require("./autoRecycler").status();
  return { enabled: value !== null, counts: value?.counts || null, gatheredAt: value ? new Date(value.at).toISOString() : null,
    autoRecycler: { ...status, lastTick: status.lastTick || value?.lastTick || null } };
}
module.exports = { load, publicView, build, initialCounts, farmGame, waitingReason, invalidate, BATCH };
