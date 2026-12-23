const { normGameName } = require("./settings");

function timestamp(value) {
  if (value == null || value === "" || typeof value === "boolean") return NaN;
  if (!(value instanceof Date) && !["string", "number"].includes(typeof value))
    return NaN;
  return new Date(value).getTime();
}

// Pure eligibility for ONE game. The caller still owns pool ownership,
// reservations, credentials, fleet fences, inventory and marketplace guards.
// Open sold/removed rows remain blockers (historicalLedger); only the recycler
// can close them. Closed cycles have no current ownership.
function noclaimRelistEligibility({
  pool,
  botSales = [],
  ledgers = [],
  game,
  reuseEvidence = null,
} = {}) {
  const blocked = (reason) => ({
    allowed: false,
    reason,
    historicalLedger: false,
  });
  if (!pool) return blocked("no pool row");
  if (pool.manualSold) return blocked("manual sold");
  const g = normGameName(game);
  if (!g) return blocked("no candidate game");
  const reused = require("./disconnectedGameReuse").matchesEvidence(reuseEvidence, pool, g);
  const claimedAt = timestamp(pool.claimedAt);
  if (!Number.isFinite(claimedAt))
    return blocked("missing or invalid claim time");
  // An undated sold note cannot prove the sale predates this claim.
  if (/^sold/i.test(String(pool.claimedNote || "").trim()))
    return blocked("sold pool note");
  if (pool.soldGames != null && !Array.isArray(pool.soldGames))
    return blocked("invalid sold games");
  for (const sold of pool.soldGames || []) {
    const s = typeof sold === "string" ? normGameName(sold) : "";
    if (!s) return blocked("invalid sold game");
    // Keywords and full labels both cover each other, as in the farm gates.
    if ((s.includes(g) || g.includes(s)) && !reused)
      return blocked("sold for candidate game");
  }
  const recycledGames = (pool.soldGames || []).length > 0;
  for (const bot of botSales) {
    if (!bot) return blocked("invalid bot sale row");
    if (!bot.soldAt && !bot.resellerId && !bot.soldBulkOrderId) continue;
    // A reseller holds the account: never auto-list it, whatever the dates.
    if (bot.resellerId) return blocked("reseller account");
    const soldAt = timestamp(bot.soldAt);
    if (!Number.isFinite(soldAt) || claimedAt <= soldAt)
      return blocked("current or undated bot sale");
    // An older shop/bulk sale is history only once a recycle stamped the sold
    // games. A row that drifted back to the pool without one (an expiry
    // release, say) has an empty soldGames and could be relisted for the very
    // game it was sold for, so keep it blocked as the legacy marker did.
    if (!recycledGames) return blocked("bot sale without a recycle");
  }
  let historicalLedger = false;
  for (const ledger of ledgers) {
    if (!ledger) return blocked("invalid ledger row");
    if (ledger.cycleClosedAt != null) continue;
    if (["listed", "manual"].includes(ledger.status))
      return blocked("committed ledger");
    if (!["sold", "removed"].includes(ledger.status)) continue;
    // Sold: exactly retireSoldFromBots.reclaimedAfterSale's strict ordering.
    // Removed: both removeManualSoldLedger and noclaimListings.removeForPoolAccount
    // stamp lastCheckedAt at the removal fence. updatedAt is not a sale time.
    // No removal timestamp means no proof, including legacy rows.
    const at = timestamp(
      ledger.status === "sold" ? ledger.soldAt : ledger.lastCheckedAt,
    );
    if (!Number.isFinite(at) || claimedAt <= at)
      return blocked("current or undated ledger sale");
    historicalLedger = true;
  }
  return { allowed: true, reason: "", historicalLedger };
}

module.exports = { noclaimRelistEligibility };
