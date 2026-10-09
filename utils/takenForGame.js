// ---------------------------------------------------------------------------
// An account is sold once per game.
//
// Reservation is per DROP (utils/dropReservation.js): a sale commits the sold
// set's own items on the account and leaves the rest sellable. That is right
// for the account's OTHER games — an "everything" account is sold game by game
// — and wrong for the same game. Two bundles of one game with no item in
// common (two campaigns the same accounts farmed) do not protect each other:
// with one bundle of an account delivered, its drops from the game's other
// campaign still read as free stock. The second buyer gets a login whose game
// link the first buyer already holds — one of them cannot redeem, and the
// other can take what the first paid for.
//
// Measured on production, 2026-10-09:
//   - 136 such accounts were still claimable by the marketplace claimers. The
//     leanest-account rule ranks them last, so they go out only when clean
//     stock is gone — and five live claim-at-sale offers had nothing else
//     behind them.
//   - The Shop, which does not skip an account that sits on a live listing,
//     offered 3,902 such units of 38,076; 20 of its sets were nothing but.
//   - The auto-lister's own picker had no ranking at all: WARDOGS "Beta &
//     Launch" would have delivered 5 accounts, 2 of them already sold on GGSel
//     with the game's other bundle.
//   - 68 account×game pairs had already been committed under two bundles of
//     the game; for 55 of them neither commitment was a live listing any more.
//
// So every seller path filters its candidates here: an account is offered for
// a set only when NONE of its drops for the set's game(s) is reserved, sold or
// connected — on any record of its login (see utils/accountTwins.js). A drop
// reserved for a live listing counts: that account is that listing's. The
// storefront's profile planner (utils/catalogProfiles.js) asks the same
// question, so what is left on such an account is no longer made into a
// bundle of its own (nine storefront cards were nothing else).
//
// The answer comes from one fleet-wide index, cached briefly. Reading it per
// call instead added about a third to the selector's cost (a full stock pass
// over the 457 live sets is 47 s of queries; the index builds in about 1 s).
// The reservation layer keeps the cached copy current: every reservation made
// in this process is noted at once, and every release re-reads the accounts it
// freed. What it can lag by (CACHE_MS at most) is a scan marking a drop
// connected, or a write from another process.
//
// A failed read THROWS, like every other stock read: never "sell anyway".
// Off switch, read live (no restart):
//   require("./utils/settings").setAutoFarm({ sameGameSaleGuard: false })
// ---------------------------------------------------------------------------

const CACHE_MS = 30 * 1000;

let cache = { at: 0, idx: null };
// The fleet read under way, and the write count it started at.
let pending = null;
// Bumped by every reservation and release this process makes. A read that was
// already under way when one landed may have missed it: its result goes to
// whoever was already waiting, is not kept, and is not shared with anyone who
// asks afterwards.
let writes = 0;

// The game half of an itemKey ("name|game", both lowercased when the key was
// written). Read from the KEY, not from a drop's `game` field, so both sides of
// every comparison were lowercased by the same code.
function gameOfItemKey(itemKey) {
  const s = String(itemKey || "");
  const cut = s.lastIndexOf("|");
  return cut < 0 ? "" : s.slice(cut + 1).trim().toLowerCase();
}

// Set<game> a bundle's items belong to.
function gamesOfItems(items) {
  const out = new Set();
  for (const i of items || []) {
    const g = gameOfItemKey(i && i.itemKey);
    if (g) out.add(g);
  }
  return out;
}

function guardOn() {
  try {
    return require("./settings").getAutoFarm().sameGameSaleGuard !== false;
  } catch {
    // Settings unreadable: keep guarding. Off is a deliberate choice.
    return true;
  }
}

function hitsGame(takenGames, games) {
  if (!takenGames || !takenGames.size) return false;
  for (const g of games || []) if (takenGames.has(g)) return true;
  return false;
}

// A drop that is no longer the seller's to give: reserved or sold (soldAt), or
// already redeemed by whoever holds the account (connected).
const TAKEN_DROP = { $or: [{ soldAt: { $ne: null } }, { connected: true }] };

// The game half of a stored key, as gameOfItemKey reads it: what follows the
// last "|", and nothing for a key that has none. A key that is not a string at
// all reads as empty — one such row must not make every stock read throw.
const STORED_KEY = { $cond: [{ $eq: [{ $type: "$itemKey" }, "string"] }, "$itemKey", ""] };
const STORED_GAME = {
  $cond: [
    { $gte: [{ $indexOfCP: [STORED_KEY, "|"] }, 0] },
    { $arrayElemAt: [{ $split: [STORED_KEY, "|"] }, -1] },
    "",
  ],
};

// Map<account id, Set<game>> read from the archive: the whole fleet, or only
// `accountIds` (ObjectIds) when given.
async function readTaken(accountIds = null) {
  const DropLog = require("../models/DropLog");
  const rows = await DropLog.aggregate([
    { $match: accountIds ? { account: { $in: accountIds }, ...TAKEN_DROP } : TAKEN_DROP },
    { $group: { _id: { a: "$account", g: STORED_GAME } } },
  ]);
  const idx = new Map();
  for (const r of rows || []) {
    // Lowercased HERE, by the code gameOfItemKey uses: the archive's own
    // $toLower only knows ASCII, and a key is not always stored lowercase.
    const g = String((r._id && r._id.g) || "").trim().toLowerCase();
    if (!g || !String(r._id.a || "")) continue;
    const a = String(r._id.a);
    if (!idx.has(a)) idx.set(a, new Set());
    idx.get(a).add(g);
  }
  return idx;
}

// Map<account id, Set<game>>: for every account, the games it has a taken drop
// for. Fleet-wide, cached for CACHE_MS, shared by concurrent callers.
async function takenIndex({ fresh = false } = {}) {
  if (!fresh && cache.idx && Date.now() - cache.at < CACHE_MS) return cache.idx;
  // A read under way is shared — unless something was written after it began.
  // It may have missed that write, and whoever asks NOW must not.
  if (pending && pending.writes === writes) return pending.promise;
  const writesAtStart = writes;
  const promise = readTaken()
    .then((idx) => {
      if (writes === writesAtStart) cache = { at: Date.now(), idx };
      return idx;
    })
    .finally(() => {
      if (pending && pending.promise === promise) pending = null;
    });
  pending = { promise, writes: writesAtStart };
  return promise;
}

// The games taken on an account, over every record of its login.
function takenGamesOf(idx, twinIdx, twins, accountId, login) {
  let games = idx.get(String(accountId)) || null;
  for (const twinId of twinIdx.get(twins.loginKey(login)) || []) {
    const more = idx.get(String(twinId));
    if (!more || more === games) continue;
    games = games ? new Set([...games, ...more]) : more;
  }
  return games;
}

/**
 * Of `candidates` ([{ accountId, login }]), the ones already taken for any of
 * `games`. For the paths that hand an account out.
 * @returns {Promise<Set<string>>} candidate account ids (as strings)
 */
async function takenFor(candidates, games) {
  const out = new Set();
  const want = new Set(
    [...(games || [])].map((g) => String(g || "").trim().toLowerCase()).filter(Boolean),
  );
  const list = (candidates || []).filter((c) => c && c.accountId);
  if (!want.size || !list.length || !guardOn()) return out;
  const twins = require("./accountTwins");
  const [idx, twinIdx] = await Promise.all([takenIndex(), twins.twinIndex()]);
  if (!idx.size) return out;
  for (const c of list) {
    if (hitsGame(takenGamesOf(idx, twinIdx, twins, c.accountId, c.login), want)) {
      out.add(String(c.accountId));
    }
  }
  return out;
}

/**
 * Stamp `takenGames` (Set<game>) on each holdings row ({ accountId, login })
 * whose account has a taken drop. Rows with none are left as they are.
 * shopRoutes.stockForSetFromHoldings reads the field. For the paths that count.
 */
async function attachTakenGames(holdings) {
  const list = holdings || [];
  if (!list.length || !guardOn()) return list;
  const twins = require("./accountTwins");
  const [idx, twinIdx] = await Promise.all([takenIndex(), twins.twinIndex()]);
  if (!idx.size) return list;
  for (const h of list) {
    if (!h) continue;
    const games = takenGamesOf(idx, twinIdx, twins, h.accountId, h.login);
    if (games && games.size) h.takenGames = games;
  }
  return list;
}

/**
 * The answer a reservation stands on. True when the account — any record of
 * its login — has a taken drop for one of `items`' games OTHER than the rows
 * the caller has just stamped (`own`: { soldAt, keys }).
 *
 * Read from the archive, never from the cached index, and asked AFTER the
 * stamp: two claims for two bundles of one game each list their candidates
 * first and reserve later, and their item keys are disjoint, so nothing else
 * makes the second one lose. Stamp first and look second, and whichever of the
 * two looks last sees the other.
 */
async function takenElsewhere(accountId, items, own = {}) {
  if (!guardOn()) return false;
  const games = gamesOfItems(items);
  const id = String(accountId || "");
  if (!games.size || !id) return false;
  const mongoose = require("mongoose");
  const twins = require("./accountTwins");
  let ids = [id];
  for (const group of (await twins.twinIndex()).values()) {
    if (group.includes(id)) {
      ids = group;
      break;
    }
  }
  const DropLog = require("../models/DropLog");
  const rows = await DropLog.find(
    { account: { $in: ids.filter((x) => mongoose.isValidObjectId(x)) }, ...TAKEN_DROP },
    { account: 1, itemKey: 1, soldAt: 1 },
  ).lean();
  const ownAt = own.soldAt ? new Date(own.soldAt).getTime() : NaN;
  const ownKeys = new Set(own.keys || []);
  for (const r of rows) {
    const mine =
      String(r.account) === id &&
      r.soldAt &&
      new Date(r.soldAt).getTime() === ownAt &&
      ownKeys.has(r.itemKey);
    if (!mine && games.has(gameOfItemKey(r.itemKey))) return true;
  }
  return false;
}

// Called by the reservation layer when it has just reserved `items` on an
// account: the cached copy learns it at once instead of half a minute later.
// Sync, and never throws — a reservation must not fail on its bookkeeping.
function noteReserved(accountId, items) {
  writes += 1;
  try {
    const idx = cache.idx;
    const id = String(accountId || "");
    if (!idx || !id) return;
    const games = gamesOfItems(items);
    if (!games.size) return;
    // A fresh Set, never the stored one: rows handed out by attachTakenGames
    // may still be holding it.
    idx.set(id, new Set([...(idx.get(id) || []), ...games]));
  } catch {
    // The copy can no longer be trusted to hold this reservation.
    cache = { at: 0, idx: null };
  }
}

// Called by the reservation layer when it has just released drops on
// `accountIds`: whether each is still taken for a game can only be known by
// reading it again — those accounts, not the fleet. A delist that frees a
// listing's accounts one by one would otherwise rebuild the whole index after
// every one of them. Never throws: a release must not fail on its bookkeeping.
async function noteReleased(accountIds) {
  writes += 1;
  const idx = cache.idx;
  // Nothing kept, or a copy too old to be served: the next question is
  // answered by the archive itself.
  if (!idx || Date.now() - cache.at >= CACHE_MS) return;
  const mongoose = require("mongoose");
  const ids = [...new Set((accountIds || []).map((id) => String(id || "")))].filter((id) =>
    mongoose.isValidObjectId(id),
  );
  if (!ids.length) return invalidate();
  const mark = writes;
  try {
    const fresh = await readTaken(ids.map((id) => new mongoose.Types.ObjectId(id)));
    // Anything written while this was being read (a reservation on one of
    // these very accounts, say) may be missing from it: keep nothing.
    if (writes !== mark || cache.idx !== idx) return invalidate();
    for (const id of ids) {
      if (fresh.has(id)) idx.set(id, fresh.get(id));
      else idx.delete(id);
    }
  } catch {
    invalidate();
  }
}

// Drop the cached copy: the next question is answered by the archive.
function invalidate() {
  writes += 1;
  cache = { at: 0, idx: null };
}

function __resetCache() {
  invalidate();
  pending = null;
}

module.exports = {
  gameOfItemKey,
  gamesOfItems,
  hitsGame,
  takenFor,
  takenIndex,
  attachTakenGames,
  takenElsewhere,
  noteReserved,
  noteReleased,
  invalidate,
  guardOn,
  CACHE_MS,
  __resetCache,
};
