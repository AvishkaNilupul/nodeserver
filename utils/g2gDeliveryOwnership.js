// A reservation is not a lasting right to disclose credentials. Re-read the
// identity and its owner immediately before each G2G/Telegram disclosure.
function lower(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

async function assertOutstandingOwnership(listing, unit, orderId) {
  if (!unit || String(unit.orderId) !== String(orderId) || unit.messagedAt)
    throw new Error("G2G ownership: account is not outstanding on this order");
  const anchor = { orderId, messagedAt: null };
  if (unit.accountId) anchor.accountId = String(unit.accountId);
  else if (unit.contentId) anchor.contentId = String(unit.contentId);
  else throw new Error("G2G ownership: reserved account has no identity");
  const reserved = await require("../models/MarketplaceListing").exists({
    _id: listing._id,
    marketplace: "g2g",
    units: { $elemMatch: anchor },
  });
  if (!reserved)
    throw new Error(
      "G2G ownership: reservation no longer belongs to this order",
    );
  const renters = require("./rentedAccounts");
  let identity;
  if (listing.accountOffer) {
    identity = await require("../models/SuppliedAccount")
      .findOne(
        {
          _id: unit.contentId,
          offer: listing.accountOffer,
          orderId,
          market: "g2g",
          status: { $in: ["sold", "fed"] },
        },
        { login: 1, clientSecret: 1 },
      )
      .lean();
    if (identity)
      identity.clientSecret = require("./secretBox").decrypt(
        identity.clientSecret || "",
      );
  } else if (listing.noclaimStock || listing.unclaimedGame) {
    const ncs = require("./noclaimStock");
    const row = await require("../models/UnclaimedAccount")
      .findOne(
        {
          _id: unit.contentId,
          source: "noclaim",
          status: "sold",
          market: "g2g",
          manualListing: String(listing._id),
          note: ncs.orderNote("g2g", orderId),
        },
        { login: 1, poolAccountId: 1, farm: 1, manualDeliveredAt: 1, manualSpentAt: 1, cycleClosedAt: 1 },
      )
      .lean();
    if (row) await require("./noclaimLedgerCycle").assertOpenLedger(row, "g2gDeliveryOwnership");
    if (row && row.poolAccountId) {
      const pool = await require("../models/AvailableAccount")
        .findById(row.poolAccountId, {
          username: 1,
          clientSecret: 1,
          claimedNote: 1,
          status: 1, manualSold: 1, manuallySold: 1, listed: 1,
        })
        .lean();
      const poolWhy = noClaimPoolBlockReason(pool, row, orderId);
      if (poolWhy) throw new Error("G2G ownership: " + poolWhy);
      if (pool)
        identity = {
          login: pool.username || row.login,
          clientSecret: pool.clientSecret,
        };
    }
  } else if (unit.accountId) {
    if (!listing.set)
      throw new Error("G2G ownership: bundle reservation cannot be established");
    const result = await require("./g2gStockEligibility").inspectArchiveUnits(
      listing, [unit], { orderId },
    );
    if (!result.eligible.length)
      throw new Error("G2G ownership: " + (result.rejected[0]?.reason || "archive stock cannot be established"));
    // The shared stock predicate already re-read the identity, exact rewards,
    // current leases and reservation owner at this disclosure boundary.
    return;

  }
  if (
    !identity ||
    !lower(identity.login) ||
    lower(identity.login) !== lower(unit.login)
  )
    throw new Error(
      "G2G ownership: reserved identity is missing or changed; operator review required",
    );
  // Fresh happens after the identity reads so an intervening rental is included.
  const index = await renters.rentedIndex({ fresh: true });
  if (renters.isRented(index, identity))
    throw new Error(
      "G2G ownership: account has a rental hold; nothing disclosed",
    );
}

// A pending sale owns its exact ledger, not every future state of its pool
// account. Spent cleanup belonging to THIS already-recorded handover is legal;
// a manual-sale flag or another claimant always overrides that resume anchor.
function noClaimPoolBlockReason(pool, ledger, orderId) {
  if (!pool) return "pool identity is missing";
  if (pool.manualSold === true || pool.manuallySold === true) return "pool account was manually sold";
  if (pool.listed === true) return "pool account is held by a manual listing";
  if (/^rented to\b/i.test(String(pool.claimedNote || ""))) return "pool account has a rental hold";
  if (!["claimed", "spent"].includes(pool.status)) return "pool claim ownership changed";
  const note = String(pool.claimedNote || "").trim();
  const own = "g2g order " + String(orderId);
  const ownPending = note === "unclaimed sale pending — " + own;
  const ownSpent = /^spent\s*[—-]/i.test(note) && note.includes("(" + own + ")") && !!ledger?.manualDeliveredAt;
  if (pool.status === "spent" || /^spent\b/i.test(note)) return ownSpent ? "" : "pool account is spent by another handover";
  if (ledger?.farm === "autofarm") return ownPending ? "" : "auto-farm pool claim ownership changed";
  return /^noclaim-farm:/i.test(note) || ownPending || ownSpent ? "" : "no-claim pool claim ownership changed";
}

module.exports = { assertOutstandingOwnership, noClaimPoolBlockReason };
