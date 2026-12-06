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
          manualListing: String(listing._id),
          note: ncs.orderNote("g2g", orderId),
        },
        { login: 1, poolAccountId: 1 },
      )
      .lean();
    if (row && row.poolAccountId) {
      const pool = await require("../models/AvailableAccount")
        .findById(row.poolAccountId, {
          username: 1,
          clientSecret: 1,
          claimedNote: 1,
        })
        .lean();
      if (pool && !/^rented to\b/i.test(String(pool.claimedNote || "")))
        identity = {
          login: pool.username || row.login,
          clientSecret: pool.clientSecret,
        };
    }
  } else if (unit.accountId) {
    identity = await require("../models/BotAccount")
      .findById(unit.accountId, { login: 1, clientSecret: 1, resellerId: 1 })
      .lean();
    if (identity && identity.resellerId)
      throw new Error("G2G ownership: account is held by a reseller");
    const conflict = await require("../models/MarketplaceListing").exists({
      set: listing.set,
      units: {
        $elemMatch: {
          accountId: String(unit.accountId),
          orderId: { $nin: ["", orderId] },
        },
      },
    });
    if (conflict)
      throw new Error(
        "G2G ownership: account is also assigned to another order",
      );
    const set = listing.set
      ? await require("../models/DropSet")
          .findById(listing.set, { items: 1 })
          .lean()
      : null;
    const keys = [
      ...new Set((set?.items || []).map((i) => i.itemKey).filter(Boolean)),
    ];
    if (!keys.length)
      throw new Error(
        "G2G ownership: bundle reservation cannot be established",
      );
    const owned = await require("../models/DropLog").distinct("itemKey", {
      account: unit.accountId,
      itemKey: { $in: keys },
      connected: { $ne: true },
      soldAt: { $ne: null },
      soldToUsername: "g2g",
      soldSetId: String(listing.set),
    });
    if (!keys.every((key) => owned.includes(key)))
      throw new Error(
        "G2G ownership: bundle drops are no longer reserved to G2G",
      );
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

module.exports = { assertOutstandingOwnership };
