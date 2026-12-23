const { backfillPlan } = require("./noclaimLedgerCycle");
const { noclaimRelistEligibility } = require("./noclaimRelistEligibility");

// Read-only pool eligibility measurement, suitable for an already-connected
// Mongo process. Does not connect, read configs, fetch inventory or publish.
// This counts the SCAN GATE, not ready-to-sell stock: claimedNote supplies the
// game's label, and actual fleet membership/credentials/holdings are not read.
// games overrides only the read-only chunk C measurement, never saved settings.
async function countRecycledReuseAllowance(settings = {}, games) {
  const af = settings.autoFarm || settings;
  const result = {
    chunkA: 0,
    chunkB: 0,
    chunkC: {},
    historicalLedgersBlocked: 0,
  };
  const reuse = require("./disconnectedGameReuse");
  const enabled = reuse.enabledGames(games === undefined ? af : { reuseDisconnectedSoldGames: games });
  if (enabled.length) {
    const pools = await require("../models/AvailableAccount").find({ status: { $in: ["available", "claimed"] } }, reuse.POOL_FIELDS).lean();
    const evidence = await reuse.loadEvidence(pools, { games: enabled });
    for (const game of enabled) {
      const counts = { available: 0, claimed: 0 };
      for (const pool of pools) if (reuse.evidenceFor(evidence, pool, game)) counts[pool.status]++;
      result.chunkC[game] = counts;
    }
  }
  if (af.noclaimRelistRecycled !== true) return result; // zero Mongo reads with both switches OFF
  const Pool = require("../models/AvailableAccount");
  const Bot = require("../models/BotAccount");
  const Ledger = require("../models/UnclaimedAccount");
  const pool = await Pool.find(
    {
      status: "claimed",
      claimedNote: /^noclaim-farm:/i,
      clientSecret: { $gt: "" },
      manualSold: { $ne: true },
    },
    {
      username: 1,
      clientSecret: 1,
      claimedAt: 1,
      claimedNote: 1,
      soldGames: 1,
      manualSold: 1,
    },
  ).lean();
  if (!pool.length) return result;
  const secrets = [...new Set(pool.map((p) => p.clientSecret))];
  const logins = pool.map((p) => String(p.username || "").toLowerCase());
  const [bots, ledgers] = await Promise.all([
    Bot.find(
      { clientSecret: { $in: secrets } },
      { clientSecret: 1, soldAt: 1, resellerId: 1, soldBulkOrderId: 1 },
    ).lean(),
    Ledger.find(
      {
        cycleClosedAt: null,
        source: "noclaim",
        status: { $in: ["listed", "manual", "sold", "removed"] },
        $or: [
          { poolAccountId: { $in: pool.map((p) => String(p._id)) } },
          { loginLower: { $in: logins } },
        ],
      },
      {
        loginLower: 1,
        poolAccountId: 1,
        status: 1,
        soldAt: 1,
        lastCheckedAt: 1,
      },
    ).lean(),
  ]);
  const closable = new Set((await backfillPlan(pool)).map((row) => String(row._id)));
  const bySecret = new Map();
  const byPool = new Map();
  const byLogin = new Map();
  for (const b of bots) {
    if (!bySecret.has(b.clientSecret)) bySecret.set(b.clientSecret, []);
    bySecret.get(b.clientSecret).push(b);
  }
  for (const l of ledgers) {
    if (!byPool.has(String(l.poolAccountId)))
      byPool.set(String(l.poolAccountId), []);
    byPool.get(String(l.poolAccountId)).push(l);
    if (!byLogin.has(l.loginLower)) byLogin.set(l.loginLower, []);
    byLogin.get(l.loginLower).push(l);
  }
  for (const p of pool) {
    const login = String(p.username || "").toLowerCase();
    if (!login) continue;
    const rows = [
      ...new Set([
        ...(byPool.get(String(p._id)) || []),
        ...(byLogin.get(login) || []),
      ]),
    ];
    const sales = bySecret.get(p.clientSecret) || [];
    const game = String(p.claimedNote)
      .replace(/^noclaim-farm:/i, "")
      .trim();
    const eligible = noclaimRelistEligibility({
      pool: p,
      game,
      botSales: sales,
      ledgers: rows,
    });
    const afterBackfill = noclaimRelistEligibility({
      pool: p, game, botSales: sales,
      ledgers: rows.filter((row) => !closable.has(String(row._id))),
    });
    if (rows.some((row) => closable.has(String(row._id))) && afterBackfill.allowed && !afterBackfill.historicalLedger) {
      result.chunkB++;
    }
    if (!eligible.allowed || eligible.historicalLedger) {
      if (eligible.historicalLedger) result.historicalLedgersBlocked++;
      continue;
    }
    // Exactly the old soldMapForSecrets markers, plus its already-ledger set.
    const legacyBlocked =
      (Array.isArray(p.soldGames) && p.soldGames.length > 0) ||
      /^sold/i.test(String(p.claimedNote || "")) ||
      sales.some((b) => b.soldAt || b.resellerId || b.soldBulkOrderId) ||
      rows.length > 0;
    if (legacyBlocked) result.chunkA++;
  }
  return result;
}

module.exports = { countRecycledReuseAllowance };
