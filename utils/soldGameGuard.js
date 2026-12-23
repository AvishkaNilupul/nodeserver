// ---------------------------------------------------------------------------
// One sale per game per account (docs/SOLD-GAME-GUARD.md).
//
// Reservation is per drop: a sale stamps `soldAt` on the sold set's drops
// only. That leaves the same account's drops for ANOTHER set of the SAME game
// reading as free stock, and a second buyer can be sold the game the first
// buyer already owns. The first buyer's game link takes every drop of that
// game on the account. On 2026-09-29 the auto-lister put an account on ZeusX
// for one MCOC set six minutes after Gameflip delivered it for another MCOC
// set, and the Gameflip buyer connected MCOC the next day.
//
// The rule: once ANY drop of game G on an account is committed (soldAt set,
// whatever the tag or set), the account is not committed to anything else of
// game G. Other games are untouched: one buyer's Overwatch and another
// buyer's Rainbow Six on one account is the owner's accepted model.
//
// The ONE implementation. dropReservation.reserveSetOnAccount (the commit
// point), shopRoutes.availableAccountsForSet (stock and picks) and
// autoLister.pickDeliveryAccounts all ask this module. A failed read THROWS,
// like every other stock read: an unreadable account is never sold.
// ---------------------------------------------------------------------------

// The game part of an itemKey ("name|game", lowercased by
// twitchInventory.itemKeyFor). The name may itself contain "|", so take the
// last one.
function gameKeyOfItemKey(itemKey) {
  const s = String(itemKey || "");
  const i = s.lastIndexOf("|");
  return i >= 0 ? s.slice(i + 1).trim().toLowerCase() : "";
}

function normGame(game) {
  return String(game || "").trim().toLowerCase();
}

// The game of one DropLog row: its itemKey, else its `game` field.
function gameKeyOfRow(row) {
  return gameKeyOfItemKey(row && row.itemKey) || normGame(row && row.game);
}

// The games a set (or any { items: [{ itemKey, game }] }) sells.
function setGameKeys(set) {
  const out = new Set();
  for (const it of (set && set.items) || []) {
    const g = gameKeyOfItemKey(it && it.itemKey) || normGame(it && it.game);
    if (g) out.add(g);
  }
  return out;
}

function msOf(v) {
  if (v == null) return NaN;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(t) ? t : NaN;
}

// Pure, the decision itself. `rows` are committed DropLog rows (soldAt set) of
// the accounts in question. Returns the Set of account id strings the rule
// refuses.
//   games          Set of game keys being committed now
//   ownerOf        Map<rowAccountId, [requested account ids]>: a twin
//                  record's rows count against the record that was asked
//                  about. Absent → a row counts against its own account.
//   ignoreSoldAt   Date: rows stamped at exactly this moment are the caller's
//                  own just-written reservation, not a foreign one.
function takenFromRows(rows, games, { ownerOf = null, ignoreSoldAt = null, reuseContext = null } = {}) {
  const out = new Set();
  if (!games || !games.size) return out;
  const own = msOf(ignoreSoldAt);
  for (const r of rows || []) {
    if (!r || r.soldAt == null) continue;
    if (!games.has(gameKeyOfRow(r))) continue;
    if (Number.isFinite(own) && msOf(r.soldAt) === own) continue;
    const a = String(r.account);
    const owners = (ownerOf && ownerOf.get(a)) || [a];
    for (const o of owners) {
      const proof = reuseContext?.byAccount.get(String(o))?.evidence.get(require("./disconnectedGameReuse").norm(gameKeyOfRow(r)));
      if (proof && require("./disconnectedGameReuse").time(r.soldAt) < msOf(proof.finishedAt)) continue;
      out.add(String(o));
    }
  }
  return out;
}

// Pure, for PRE-RESERVED units (an auto-lister share's units[], handed over
// later without a new claim, so reserveSetOnAccount never sees them again).
// A unit's own reservation is its rows for `setId`; their tags are its market.
// The unit is foreign-held when a row of the same game carries any OTHER tag:
// another market sold or holds that game on the account. When none of the
// account's rows are for `setId` (a row rewritten to a new set keeps its old
// reservation), its own tag is unknown and the unit is NOT judged: refusing a
// unit on a guess would stop deliveries this check knows nothing about.
function foreignHeldFromRows(rows, games, setId, { ownerOf = null, reuseContext = null } = {}) {
  const out = new Set();
  if (!games || !games.size) return out;
  const sid = String(setId || "");
  const ownTags = new Map(); // requested id -> Set(tag)
  const byOwner = new Map(); // requested id -> [rows of the game]
  for (const r of rows || []) {
    if (!r || r.soldAt == null || !games.has(gameKeyOfRow(r))) continue;
    const a = String(r.account);
    for (const o of (ownerOf && ownerOf.get(a)) || [a]) {
      const proof = reuseContext?.byAccount.get(String(o))?.evidence.get(require("./disconnectedGameReuse").norm(gameKeyOfRow(r)));
      if (proof && require("./disconnectedGameReuse").time(r.soldAt) < msOf(proof.finishedAt)) continue;
      if (!byOwner.has(o)) byOwner.set(o, []);
      byOwner.get(o).push(r);
      if (o === a && sid && String(r.soldSetId || "") === sid) {
        if (!ownTags.has(o)) ownTags.set(o, new Set());
        ownTags.get(o).add(String(r.soldToUsername || ""));
      }
    }
  }
  for (const [o, list] of byOwner) {
    const tags = ownTags.get(o);
    if (!tags || !tags.size) continue;
    if (list.some((r) => !tags.has(String(r.soldToUsername || "")))) out.add(o);
  }
  return out;
}

function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The committed rows (soldAt set) of `accountIds` and their twin records, for
// the set's games. { ids, games, ownerOf, rows }; rows is empty when there is
// nothing to ask.
async function committedGameRows(accountIds, set) {
  const games = setGameKeys(set);
  const mongoose = require("mongoose");
  const ids = [
    ...new Set(
      (accountIds || [])
        .map((x) => String(x || ""))
        .filter((x) => mongoose.Types.ObjectId.isValid(x) && /^[a-f0-9]{24}$/i.test(x)),
    ),
  ];
  const ownerOf = new Map(ids.map((id) => [id, [id]]));
  if (!games.size || !ids.length) return { ids, games, ownerOf, rows: [] };

  // Twins: one Twitch login, two BotAccount records (utils/accountTwins.js).
  // A sale through either record is a sale of the account.
  const queryIds = new Set(ids);
  const twins = require("./accountTwins");
  const idx = await twins.twinIndex();
  if (idx.size) {
    const BotAccount = require("../models/BotAccount");
    const accs = await BotAccount.find({ _id: { $in: ids } }, { login: 1 }).lean();
    for (const a of accs) {
      const me = String(a._id);
      for (const sib of idx.get(twins.loginKey(a.login)) || []) {
        if (sib === me || !/^[a-f0-9]{24}$/i.test(sib)) continue;
        queryIds.add(sib);
        if (!ownerOf.has(sib)) ownerOf.set(sib, [sib]);
        if (!ownerOf.get(sib).includes(me)) ownerOf.get(sib).push(me);
      }
    }
  }

  const DropLog = require("../models/DropLog");
  const list = [...games];
  const rows = await DropLog.find(
    {
      account: { $in: [...queryIds].map((x) => new mongoose.Types.ObjectId(x)) },
      soldAt: { $ne: null },
      $or: [
        // itemKey is stored lowercased, so an anchored suffix is exact.
        { itemKey: { $in: list.map((g) => new RegExp("\\|" + escapeRx(g) + "$")) } },
        {
          itemKey: { $in: ["", null] },
          game: { $in: list.map((g) => new RegExp("^\\s*" + escapeRx(g) + "\\s*$", "i")) },
        },
      ],
    },
    { account: 1, itemKey: 1, game: 1, soldAt: 1, soldSetId: 1, soldToUsername: 1 },
  ).lean();
  return { ids, games, ownerOf, rows };
}

// Only answer about the accounts that were asked about.
function onlyAsked(found, ids) {
  const asked = new Set(ids);
  return new Set([...found].filter((id) => asked.has(id)));
}

// Account ids (of `accountIds`) that may NOT be committed to `set`, because
// some drop of one of the set's games on the account (or on its twin record)
// is already committed. Set<String(accountId)>.
//
// opts.ignoreSoldAt: see takenFromRows (the post-stamp check in
// reserveSetOnAccount passes its own stamp).
async function sameGameTakenAccounts(accountIds, set, opts = {}) {
  const reuseContext = opts.reuseContext === undefined ? await prepareReuseContext(accountIds, set, opts) : opts.reuseContext;
  const { ids, games, ownerOf, rows } = await committedGameRows(accountIds, set);
  const taken = takenFromRows(rows, games, { ownerOf, ignoreSoldAt: opts.ignoreSoldAt, reuseContext });
  // A pool's recorded sale still blocks when DropLog has no committed rows.
  // Valid proof waives only that game's past sale, never other guards.
  if (reuseContext) {
    const reuse = require("./disconnectedGameReuse");
    for (const a of ids) {
      const entry = reuseContext.byAccount.get(a);
      if (!entry) {
        if (reuseContext.byAccount.has(a) && [...games].some((g) => reuseContext.games.includes(reuse.norm(g)))) taken.add(a);
        continue;
      }
      for (const g of games) if (reuse.covers(entry.pool.soldGames, g) && !entry.evidence.has(reuse.norm(g))) taken.add(a);
    }
  }
  return onlyAsked(taken, ids);
}

// Account ids of pre-reserved units for `set` that another market's tag also
// holds the game on (see foreignHeldFromRows). Set<String(accountId)>.
async function foreignHeldUnitAccounts(accountIds, set) {
  const reuseContext = await prepareReuseContext(accountIds, set, { ignoreSetId: set && set._id });
  const { ids, games, ownerOf, rows } = await committedGameRows(accountIds, set);
  const held = foreignHeldFromRows(rows, games, set && set._id, { ownerOf, reuseContext });
  // Pre-reserved units bypass the reservation path at delivery. Check their
  // own promised copies against the same award fence before handing them out.
  if (reuseContext) {
    const reuse = require("./disconnectedGameReuse");
    const targets = ids.filter((a) => {
      const entry = reuseContext.byAccount.get(a);
      return entry && [...games].some((g) => entry.evidence.has(reuse.norm(g)) || reuse.covers(entry.pool.soldGames, g));
    });
    if (targets.length) {
      const fresh = await require("../models/DropLog").find({
        account: { $in: targets }, soldSetId: String(set._id),
        itemKey: { $in: (set.items || []).map((i) => i.itemKey).filter(Boolean) },
        connected: { $ne: true }, ...reuseStockMatch(reuseContext),
      }, { account: 1, itemKey: 1, count: 1 }).lean();
      const counts = new Map();
      for (const row of fresh) {
        const key = String(row.account) + ":" + row.itemKey;
        counts.set(key, (counts.get(key) || 0) + (Number(row.count) || 1));
      }
      for (const a of targets) for (const item of set.items || []) {
        const entry = reuseContext.byAccount.get(a), g = reuse.norm(gameKeyOfRow(item));
        if (!entry.evidence.has(g) && !reuse.covers(entry.pool.soldGames, g)) continue;
        if ((counts.get(a + ":" + item.itemKey) || 0) < Math.max(1, Number(item.qty) || 1)) held.add(a);
      }
    }
  }
  return onlyAsked(held, ids);
}

// OFF returns before any model access. Identity joins include token and Twitch
// id aliases, so a twin/renamed bot cannot hide its sale or relink observation.
async function prepareReuseContext(accountIds, set, opts = {}) {
  const reuse = require("./disconnectedGameReuse");
  const games = reuse.enabledGames().filter((g) => [...setGameKeys(set)].some((s) => reuse.norm(s) === g));
  if (!games.length || !accountIds.length) return null;
  const Bot = require("../models/BotAccount");
  const Pool = require("../models/AvailableAccount");
  const bots = await Bot.find({ _id: { $in: accountIds } }, { login: 1, twitchId: 1, clientSecret: 1 }).lean();
  const pools = await Pool.find({ $or: [
    { _id: { $in: accountIds } },
    { usernameLower: { $in: bots.map((b) => String(b.login || "").trim().toLowerCase()).filter(Boolean) } },
    { clientSecret: { $in: bots.map((b) => b.clientSecret).filter(Boolean) } },
    { twitchId: { $in: bots.map((b) => b.twitchId).filter(Boolean) } },
  ] }, reuse.POOL_FIELDS).lean();
  return reuse.loadEvidence(pools, { games, ...opts });
}

// Query fence for DROP stock, applied before summing copies or stamping a
// reservation. Null/missing award dates cannot satisfy $gt. Other games and
// accounts retain the exact existing AVAILABLE_DROP rules.
function reuseStockMatch(ctx) {
  if (!ctx) return {};
  const clauses = [];
  const mongoose = require("mongoose"), reuse = require("./disconnectedGameReuse");
  for (const [a, entry] of ctx.byAccount) {
    for (const g of ctx.games) {
      const proof = entry?.evidence.get(g);
      if (entry && !proof && !reuse.covers(entry.pool.soldGames, g)) continue;
      const game = { $or: [
        { itemKey: { $regex: new RegExp("\\|[^a-z0-9]*" + escapeRx(g).replace(/ +/g, "[^a-z0-9]+") + "[^a-z0-9]*$", "i") } },
        { itemKey: { $in: ["", null] }, game: { $regex: new RegExp("^[^a-z0-9]*" + escapeRx(g).replace(/ +/g, "[^a-z0-9]+") + "[^a-z0-9]*$", "i") } },
      ] };
      clauses.push({ $or: [
        { account: { $ne: new mongoose.Types.ObjectId(a) } }, { $nor: [game] },
        ...(proof ? [{ awardedAt: { $type: "date", $gt: proof.finishedAt } }] : []),
      ] });
    }
  }
  return clauses.length ? { $and: clauses } : {};
}
async function stockReuseContext(match, set) {
  const reuse = require("./disconnectedGameReuse");
  if (!reuse.enabledGames().some((g) => [...setGameKeys(set)].some((s) => reuse.norm(s) === g))) return null;
  const ids = await require("../models/DropLog").distinct("account", match);
  return prepareReuseContext(ids, set);
}

module.exports = {
  gameKeyOfItemKey,
  gameKeyOfRow,
  setGameKeys,
  takenFromRows,
  foreignHeldFromRows,
  sameGameTakenAccounts,
  foreignHeldUnitAccounts,
  prepareReuseContext,
  reuseStockMatch,
  stockReuseContext,
};
