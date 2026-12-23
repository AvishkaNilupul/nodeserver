const Ledger = require("../models/UnclaimedAccount");
const settings = require("./settings");
const { logEvent } = require("./systemLog");
const { recordPoolUsage } = require("./poolUsageLog");

function isClosed(row) {
  return row && row.cycleClosedAt != null;
}

// Exact identity only. Never resolve an old order against a different cycle.
async function assertOpenLedger(row, context, { fresh = false } = {}) {
  let closed = isClosed(row);
  if (!closed && fresh && row && row._id) {
    const current = await Ledger.findById(row._id, { cycleClosedAt: 1 }).lean();
    if (!current) throw new Error("ledger no longer exists — manual review required");
    closed = isClosed(current);
  }
  if (!closed) return;
  await logEvent({
    category: "unclaimed", action: "closed_cycle_blocked", severity: "warn",
    actor: context || "noclaim", subjectId: row._id,
    detail: "Closed ledger cycle: credentials/action refused; manual review required",
  });
  const error = new Error("ledger cycle is closed — manual review required");
  error.code = "LEDGER_CYCLE_CLOSED";
  throw error;
}

async function assertLedgerIdsOpen(ids, context) {
  const closed = await Ledger.find({ _id: { $in: ids }, cycleClosedAt: { $ne: null } }, { cycleClosedAt: 1 }).lean();
  for (const row of closed) await assertOpenLedger(row, context);
}

// A hand sale switches to sold BEFORE delivery. Until it is delivered it is
// live stock (the Spent gather blocks on it), so it must stay open.
function undeliveredHandSale(row) {
  return row && row.status === "sold" && !!row.manualListing && row.manualDeliveredAt == null;
}

function identityFilter(pool) {
  const or = [{ poolAccountId: String(pool._id) }];
  const login = String(pool.usernameLower || pool.username || "").trim().toLowerCase();
  if (login) or.push({ loginLower: login });
  return { source: "noclaim", cycleClosedAt: null, $or: or };
}

// Only called AFTER the recycler's guarded pool update succeeds. A failed or
// partial close is reported and leaves the open ledger fencing future sales.
async function closeRecycledCycles(pool, actor = "spent-accounts") {
  if (settings.getAutoFarm().noclaimRelistRecycled !== true) return { enabled: false, closed: 0 };
  const result = { enabled: true, closed: 0, blocked: [], errors: [] };
  try {
    const rows = await Ledger.find(identityFilter(pool), { status: 1, manualListing: 1, manualDeliveredAt: 1 }).lean();
    if (!rows.length) return result;
    const ids = [];
    for (const row of rows) {
      if (undeliveredHandSale(row)) result.blocked.push({ ledgerId: String(row._id), status: row.status, reason: "hand sale not delivered yet" });
      else if (["sold", "removed"].includes(row.status)) ids.push(row._id);
      else result.blocked.push({ ledgerId: String(row._id), status: row.status, reason: "open ledger is not sold/removed" });
    }
    if (ids.length) {
      const write = await closeIds(ids, actor);
      result.closed = write.modifiedCount || 0;
      if (result.closed !== ids.length) result.errors.push("some ledgers changed before closure; open rows remain blocked");
    }
  } catch {
    result.errors.push("cycle close failed; open ledgers remain blocked — manual review required");
  }
  await recordPoolUsage(pool._id, { event: "cycle_closed", actor, note: "cycle closed — " + result.closed })
    .catch(() => result.errors.push("cycle closure usage note failed"));
  return result;
}

// Deliberately disables Mongoose timestamps: every sale field, including
// updatedAt, must survive byte-for-byte. Both closure fields are written once.
async function closeIds(ids, actor, fences) {
  if (settings.getAutoFarm().noclaimRelistRecycled !== true) throw new Error("autoFarm.noclaimRelistRecycled is off");
  if (fences) {
    const at = new Date();
    return Ledger.bulkWrite(fences.map((row) => ({ updateOne: {
      filter: { _id: row._id, source: "noclaim", status: row.status, cycleClosedAt: null,
        ...(row.status === "sold" ? { soldAt: row.soldAt } : { lastCheckedAt: row.lastCheckedAt }),
        $nor: [{ status: "sold", manualListing: { $gt: "" }, manualDeliveredAt: null }] },
      update: { $set: { cycleClosedAt: at, cycleClosedBy: actor } },
      timestamps: false,
    } })), { ordered: false, timestamps: false });
  }
  return Ledger.updateMany(
    { _id: { $in: ids }, source: "noclaim", status: { $in: ["sold", "removed"] }, cycleClosedAt: null,
      $nor: [{ status: "sold", manualListing: { $gt: "" }, manualDeliveredAt: null }] },
    { $set: { cycleClosedAt: new Date(), cycleClosedBy: actor } },
    { timestamps: false },
  );
}

function backfillEligible(row, recycledAt) {
  if (isClosed(row) || row.source !== "noclaim" || !["sold", "removed"].includes(row.status)) return false;
  if (undeliveredHandSale(row)) return false;
  const fence = row.status === "sold" ? row.soldAt : row.lastCheckedAt;
  const at = fence == null ? NaN : new Date(fence).getTime();
  return Number.isFinite(at) && new Date(recycledAt).getTime() > at;
}

// Shared read-only evidence planner for the script and allowance preview.
async function backfillPlan(pools) {
  const Events = require("../models/PoolUsageEvent");
  const Pool = require("../models/AvailableAccount");
  const evidence = await Events.aggregate([
    { $match: { event: "recycled", ...(pools ? { accountId: { $in: pools.map((p) => p._id) } } : {}) } },
    { $group: { _id: "$accountId", at: { $max: "$at" } } },
  ]);
  if (!evidence.length) return [];
  const accounts = pools || await Pool.find({ _id: { $in: evidence.map((e) => e._id) } }, { username: 1, usernameLower: 1 }).lean();
  const dates = new Map(evidence.map((e) => [String(e._id), e.at]));
  const logins = accounts.map((p) => String(p.usernameLower || p.username || "").toLowerCase()).filter(Boolean);
  const rows = await Ledger.find({
    source: "noclaim", cycleClosedAt: null, status: { $in: ["sold", "removed"] },
    $or: [{ poolAccountId: { $in: accounts.map((p) => String(p._id)) } }, { loginLower: { $in: logins } }],
  }, { source: 1, status: 1, poolAccountId: 1, loginLower: 1, soldAt: 1, lastCheckedAt: 1, manualListing: 1, manualDeliveredAt: 1 }).lean();
  return rows.filter((row) => {
    const matches = accounts.filter((p) => String(p._id) === row.poolAccountId ||
      String(p.usernameLower || p.username || "").toLowerCase() === row.loginLower);
    // Conflicting aliases are not proof of which pool account was recycled.
    return matches.length === 1 && (!row.poolAccountId || row.poolAccountId === String(matches[0]._id)) &&
      backfillEligible(row, dates.get(String(matches[0]._id)));
  });
}

module.exports = { isClosed, undeliveredHandSale, assertOpenLedger, assertLedgerIdsOpen, identityFilter, closeRecycledCycles, closeIds, backfillEligible, backfillPlan };
