// Per-game reservation of drops.
//
// An "everything" account holds drops for many games and is sold once PER GAME.
// So a sale/reservation commits only the sold set's drops on the account, never
// the whole account — reserving its Overwatch drops leaves its Rainbow Six
// drops sellable. A drop is unavailable when it's connected (redeemed) OR
// reserved (soldAt !== null); see models/DropLog.js.
//
// The matching BotAccount.sold* fields are still written as a shadow (for the
// account-list display and a safe read-side rollback), but they no longer gate
// stock — that gate is now per drop.
//
// What a per-drop gate cannot see is the SAME game's other bundle: with one
// bundle of a game committed on an account, its drops from that game's other
// campaigns still read as free. utils/takenForGame.js closes that for every
// selector, and this module tells it about each reservation and release.
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const SaleSignal = require("../models/SaleSignal");

// Aggregation/query fragment for a drop that is available to sell: not redeemed
// and not reserved. Spread into a $match alongside the itemKey filter.
const AVAILABLE_DROP = { connected: { $ne: true }, soldAt: null };

function setKeys(set) {
  return [...new Set((set.items || []).map((i) => i.itemKey).filter(Boolean))];
}

// Atomically reserve every one of `set`'s drops on one account. Marks only the
// unconnected + unreserved rows for the set's itemKeys. If a concurrent claim
// leaves any of the set's keys unreserved-by-us, the partial reservation is
// rolled back and this returns false so the caller tries the next account —
// preserving the "no two buyers get the same drops" guarantee at drop grain.
// Returns true when the whole set is now reserved on the account.
async function reserveSetOnAccount(accountId, set, opts = {}) {
  // A no-claim set's stock is the no-claim farm (utils/noclaimStock.js), never
  // the archive: reserving its items here would freeze claimed DropLog copies
  // its buyer cannot use (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §6).
  if (set && set.stockSource === "noclaim") return false;
  const keys = setKeys(set);
  if (!keys.length) return false;
  const now = new Date();
  const stamp = {
    soldAt: now,
    soldToUsername: opts.soldToUsername || "",
    soldToAdminId: opts.soldToAdminId || "",
    soldSetId: String(opts.soldSetId || set._id || ""),
    soldBulkOrderId: opts.soldBulkOrderId || "",
  };
  await DropLog.updateMany(
    { account: accountId, itemKey: { $in: keys }, ...AVAILABLE_DROP },
    { $set: stamp },
  );
  // Did we win every key? (soldAt === now uniquely tags this batch.)
  const reserved = await DropLog.distinct("itemKey", {
    account: accountId,
    itemKey: { $in: keys },
    soldAt: now,
  });
  const won = keys.every((k) => reserved.includes(k));
  if (!won) {
    await DropLog.updateMany(
      { account: accountId, itemKey: { $in: keys }, soldAt: now },
      { $set: emptyReservation() },
    );
    return false;
  }
  // This account is now taken for the set's game: no other bundle of that game
  // may be offered on it (utils/takenForGame.js keeps a cached index, and
  // learns of this reservation here rather than at its next rebuild).
  takenForGame().noteReserved(accountId, set.items);
  // Shadow onto the account (first reservation wins) for display + rollback.
  await BotAccount.updateOne(
    { _id: accountId, soldAt: null },
    { $set: stamp },
  ).catch(() => {});
  // Sale training data for the auto-farmer: one signal per game in the sold
  // set. Deduped per (account, set, game) so refund + re-sell of the same
  // set doesn't double count. Best-effort — never blocks the sale.
  //
  // This function serves two very different callers and the signal has to say
  // which one it was. A Shop order or a bulk order is a real purchase
  // ("listing_sold"); a fulfiller or the auto-lister claiming stock to put on a
  // shelf is not ("drop_reserved"), and only the former may count as demand.
  // Callers that represent a paying buyer pass opts.realSale.
  try {
    const games = [
      ...new Set((set.items || []).map((i) => i.game).filter(Boolean)),
    ];
    for (const game of games) {
      await SaleSignal.updateOne(
        {
          dedupeKey:
            "reserved:" +
            accountId +
            ":" +
            String(set._id || "") +
            ":" +
            game.toLowerCase(),
        },
        {
          $setOnInsert: {
            game,
            gameKey: game.toLowerCase(),
            itemKey: "",
            name: set.name || "",
            login: "",
            account: accountId,
            source: opts.realSale ? "listing_sold" : "drop_reserved",
            marketplace: opts.realSale ? opts.marketplace || "shop" : "",
            priceUsd: Number(opts.priceUsd) || 0,
            at: now,
          },
        },
        { upsert: true },
      );
    }
  } catch {
    /* ignore */
  }
  return true;
}

function emptyReservation() {
  return {
    soldAt: null,
    soldToUsername: "",
    soldToAdminId: "",
    soldSetId: "",
    soldBulkOrderId: "",
  };
}

// The cached "taken for a game" index (utils/takenForGame.js), required lazily.
// Telling it about a write is bookkeeping: it must never be what makes a
// reservation or a release fail half-way, so a host that somehow lacks the
// module gets a stand-in — the index expires by itself anyway.
function takenForGame() {
  try {
    return require("./takenForGame");
  } catch {
    return { noteReserved() {}, async noteReleased() {} };
  }
}

// Clear the account shadow for any of `accountIds` that no longer hold a single
// reserved drop (so a fully-released account reads as unsold again). Every
// release ends here, so this is also where the cached "taken for a game" index
// learns of it: an account just released may be sellable for that game again.
async function clearEmptyShadows(accountIds) {
  await takenForGame().noteReleased(accountIds);
  for (const id of accountIds) {
    const still = await DropLog.countDocuments({
      account: id,
      soldAt: { $ne: null },
    });
    if (!still) {
      await BotAccount.updateOne(
        { _id: id },
        { $set: emptyReservation() },
      ).catch(() => {});
    }
  }
}

// Release drop reservations held by a marketplace/tag on the given accounts
// (e.g. delisting a GGSel listing frees its accounts' drops for that set).
async function releaseAccountsForTag(accountIds, tag) {
  const ids = (Array.isArray(accountIds) ? accountIds : [accountIds])
    .map((x) => String(x || "").trim())
    .filter(Boolean);
  if (!ids.length) return;
  const q = { account: { $in: ids } };
  if (tag) q.soldToUsername = tag;
  await DropLog.updateMany(q, { $set: emptyReservation() }).catch(() => {});
  await clearEmptyShadows(ids);
}

// Release one set's reservation from specific accounts (e.g. a Shop refund
// frees only the refunded set's drops, leaving the buyer's other games on the
// same account untouched). An optional `tag` narrows the release to rows
// reserved by that claim owner, so e.g. a guardian fix on a listing
// can't free drops a Shop buyer paid for.
async function releaseSetForAccounts(accountIds, soldSetId, tag) {
  const ids = (Array.isArray(accountIds) ? accountIds : [accountIds])
    .map((x) => String(x || "").trim())
    .filter(Boolean);
  if (!ids.length || !soldSetId) return;
  const q = { account: { $in: ids }, soldSetId: String(soldSetId) };
  if (tag) q.soldToUsername = tag;
  await DropLog.updateMany(q, { $set: emptyReservation() }).catch(() => {});
  await clearEmptyShadows(ids);
}

// Release every drop reserved for a given set + tag (used when a whole listing
// is torn down and we don't have the account ids handy).
async function releaseBySet(soldSetId, tag) {
  if (!soldSetId) return;
  const q = { soldSetId: String(soldSetId) };
  if (tag) q.soldToUsername = tag;
  const affected = await DropLog.distinct("account", q);
  await DropLog.updateMany(q, { $set: emptyReservation() }).catch(() => {});
  await clearEmptyShadows(affected.map(String));
}

// Release every drop reserved by a bulk order (order cancel / rollback).
async function releaseByBulkOrder(soldBulkOrderId) {
  if (!soldBulkOrderId) return;
  const q = { soldBulkOrderId: String(soldBulkOrderId) };
  const affected = await DropLog.distinct("account", q);
  await DropLog.updateMany(q, { $set: emptyReservation() }).catch(() => {});
  await clearEmptyShadows(affected.map(String));
}

module.exports = {
  AVAILABLE_DROP,
  setKeys,
  reserveSetOnAccount,
  releaseAccountsForTag,
  releaseSetForAccounts,
  releaseBySet,
  releaseByBulkOrder,
  emptyReservation,
};
