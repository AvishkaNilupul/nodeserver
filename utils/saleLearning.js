// Records REAL sales — a buyer paid — as SaleSignal rows, which are the
// auto-farmer's training data for "does this game actually sell?".
//
// This exists because the system had no such record. The only sale-shaped
// signal being written was "drop_reserved", stamped by reserveSetOnAccount
// whenever stock was CLAIMED for a listing (auto-lister publish, guardian
// restock) — that is shelf-filling, not selling, and it happens before any
// buyer exists. Demand learning counted it, so farming a game produced its own
// evidence that the game was in demand: farm -> stock across N markets -> N
// "sales" -> more demand -> farm more. A game that never sold a unit could hold
// itself at full allocation and raise its own account cap.
//
// Meanwhile the actual purchases were being thrown away. Gameflip's poller
// flipped listings to sold without recording anything, and Plati/GGSel sell
// natively out of a stock pile — the guardian saw the pile shrink, topped it
// back up, and told nobody.
//
// Every path that learns a listing was bought comes here instead.
const MarketplaceListing = require("../models/MarketplaceListing");
const SaleSignal = require("../models/SaleSignal");
const { logEvent } = require("./systemLog");

// Distinct games a drop set sells. A bundle covering three games is three
// games' worth of demand evidence when it sells, one per game — never one
// signal per drop, which is what made a 50-item bundle read as 50 sales.
function gamesForSet(set) {
  if (!set || !Array.isArray(set.items)) return [];
  return [...new Set(set.items.map((i) => i && i.game).filter(Boolean))];
}

// SaleSignal.account is an ObjectId, and ONLY a value that is exactly one ObjectId may
// be stored there. A quantity listing's `accountId` can be a comma-joined LIST of the
// several accounts attached to it ("<hex24>,<hex24>,<hex24>"): casting that threw
// inside updateOne, the catch below swallowed it, and the sale was never recorded
// while `unitsSold` had already been incremented. On production (2026-10-01) 65 of the
// 79 live GGSel offers are of this kind, so every REAL sale on them would have vanished
// without a trace.
// Anything that is not one id means "no single account", which is null: the pool of
// logins is still kept in `login`, and internalSalesForGame counts an account-less unit
// through its dedupeKey, as the comment on recordListingSale describes.
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
function singleAccountId(value) {
  const s = String(value == null ? "" : value).trim();
  return OBJECT_ID_RE.test(s) ? s : null;
}

// The catch around the write MUST stay: demand learning is best-effort and has to
// be unable to fail a sale, a restock or a delist. But a swallowed error that nobody
// can see is how every sale on a multi-account listing could vanish, so anything other than the
// benign race (a duplicate key: another pass wrote the same unit first, nothing is
// lost) is reported. At most one line a minute, because a database outage would
// otherwise print one per unit.
const DROPPED_WARN_EVERY_MS = 60 * 1000;
let lastDroppedWarnAt = 0;
function reportDropped(dedupeKey, err) {
  if (err && err.code === 11000) return;
  const now = Date.now();
  if (now - lastDroppedWarnAt < DROPPED_WARN_EVERY_MS) return;
  lastDroppedWarnAt = now;
  try {
    console.warn(
      "[saleLearning] sale signal NOT recorded for " + dedupeKey + ": " + (err && err.message ? err.message : err),
    );
  } catch {
    /* logging must never be able to fail a sale */
  }
}

// Write one signal per (game, unit) for a listing that sold `units` units.
//
// The unit index comes from an atomic $inc on the listing, so two overlapping
// guardian passes can never mint the same dedupeKey and a retried pass cannot
// double-count: whoever increments first owns that range of unit numbers.
//
// `account` is set when we know which account the buyer received (Gameflip
// auto-delivery pins one account per listing). Quantity listings hand out
// whichever unit the platform picks, so it stays null there — which is why
// internalSalesForGame falls back to the dedupeKey when grouping, or every
// anonymous unit sale would collapse into a single "sale".
async function recordListingSale({
  listing,
  set,
  units = 1,
  at = new Date(),
  priceUsd = 0,
  // Bulk packs (docs/bulk-packs/CONTRACT.md): `bulk` flags every unit so price
  // anchors skip the discounted price; `logins` names the account behind each
  // unit, so demand (deduped by login) counts N accounts, not one.
  // `accountIds` is the same per unit for the account (FIXES-1 R3-1), so a pack
  // unit the buyer later connects is ONE sale in internalSalesForGame, not two.
  bulk = false,
  logins = null,
  accountIds = null,
} = {}) {
  const n = Math.max(0, Math.floor(Number(units) || 0));
  if (!listing || !listing._id || !n) return 0;
  const games = gamesForSet(set);
  if (!games.length) return 0;

  const bumped = await MarketplaceListing.findOneAndUpdate(
    { _id: listing._id },
    { $inc: { unitsSold: n } },
    { returnDocument: "after", projection: { unitsSold: 1 } },
  ).catch(() => null);
  // No row (deleted mid-pass) means no stable sequence to number units with,
  // so there is no safe dedupeKey — skip rather than risk double counting.
  if (!bumped) return 0;
  const end = Number(bumped.unitsSold) || n;
  const start = Math.max(0, end - n);

  let written = 0;
  for (let seq = start; seq < end; seq++) {
    for (const game of games) {
      const gameKey = String(game).toLowerCase();
      const dedupeKey = "sold:" + String(listing._id) + ":" + gameKey + ":" + seq;
      try {
        const r = await SaleSignal.updateOne(
          {
            dedupeKey,
          },
          {
            $setOnInsert: {
              game,
              gameKey,
              itemKey: "",
              name: listing.title || "",
              login:
                (Array.isArray(logins) && logins[seq - start]) ||
                (Array.isArray(logins) && logins.length ? "" : listing.accountLogin || ""),
              account:
                (Array.isArray(accountIds) &&
                  /^[a-f0-9]{24}$/i.test(String(accountIds[seq - start] || "")) &&
                  String(accountIds[seq - start])) ||
                (Array.isArray(accountIds) && accountIds.length ? null : singleAccountId(listing.accountId)),
              source: "listing_sold",
              marketplace: listing.marketplace || "",
              priceUsd: Number(priceUsd) || Number(listing.price) || 0,
              bulk: !!bulk,
              at,
            },
          },
          { upsert: true },
        );
        if (r.upsertedCount) written++;
      } catch (err) {
        // Duplicate key (a racing pass got there first) or a transient write
        // error. Demand learning is best-effort by design — it must never be
        // able to fail a sale, a restock or a delist. Anything but the benign
        // duplicate is reported (throttled) so a dropped sale is no longer silent.
        reportDropped(dedupeKey, err);
      }
    }
  }
  // Central audit of a real marketplace SALE — one place that covers every
  // platform (gameflip + Plati/GGSel quantity), since both funnel through here.
  logEvent({
    category: "sales",
    action: "sold",
    actor: "fulfiller",
    subject: listing.marketplace || "",
    count: n,
    game: games[0] || "",
    detail:
      "sold " +
      n +
      " unit(s) of " +
      (listing.title || "listing") +
      " on " +
      (listing.marketplace || "?") +
      (priceUsd ? " @ $" + priceUsd : ""),
    meta: {
      marketplace: listing.marketplace || "",
      games,
      units: n,
      priceUsd: Number(priceUsd) || Number(listing.price) || 0,
      listingId: String(listing._id),
      login: listing.accountLogin || "",
    },
  });
  return written;
}

// Quantity listings (Plati / GGSel) never announce a sale; the stock pile just
// gets smaller. Given what we left on the platform last pass and what is there
// now, the difference is what buyers took.
//
// Returns the number of units inferred as sold, so the caller can log it.
function unitsSoldSince(lastStock, remaining) {
  if (lastStock == null || remaining == null) return 0;
  const gone = Number(lastStock) - Number(remaining);
  return gone > 0 ? Math.floor(gone) : 0;
}

// A sale that was recorded for a listing and then REFUNDED: its signals stop
// being sales. They are kept — the listing's unit numbering rests on its
// counter and on these keys — and re-labelled "drop_reserved", the source
// nothing reads as demand, as revenue or as a price somebody paid.
// For a listing that sells ONE unit (a Gameflip auto-delivery listing): this
// forgets every sale the row ever recorded. Returns how many were re-labelled.
async function forgetListingSale(listing) {
  if (!listing || !listing._id || !/^[a-f0-9]{24}$/i.test(String(listing._id))) return 0;
  const r = await SaleSignal.updateMany(
    { dedupeKey: new RegExp("^sold:" + String(listing._id) + ":"), source: "listing_sold" },
    { $set: { source: "drop_reserved" } },
  );
  return (r && r.modifiedCount) || 0;
}

module.exports = { recordListingSale, forgetListingSale, unitsSoldSince, gamesForSet };
