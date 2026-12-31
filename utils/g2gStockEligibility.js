// G2G archive stock and retry disclosure must answer the same question. This
// module only reads; lookup failures propagate as unknown, never zero stock.
const lower = value => String(value || "").trim().toLowerCase();
const str = value => String(value || "");
const normGame = value => lower(value).replace(/[^a-z0-9]+/g, " ").trim();
const rx = value => str(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const gameOf = row => {
  const key = str(row?.itemKey), at = key.lastIndexOf("|");
  return at < 0 ? lower(row?.game) : lower(key.slice(at + 1));
};

function archiveListing(listing) {
  return !!(listing?.set && !listing.accountOffer && !listing.noclaimStock && !listing.unclaimedGame);
}

function requiredItems(set) {
  const out = new Map();
  for (const item of set?.items || []) {
    const key = str(item.itemKey);
    if (key) out.set(key, (out.get(key) || 0) + Math.max(1, Math.floor(Number(item.qty) || 1)));
  }
  return out;
}

function cutoffAt(settings, nowMs) {
  const raw = Number(settings?.dropSellableMaxAgeDays);
  const days = Number.isFinite(raw) && raw > 0 ? Math.min(175, Math.max(30, Math.floor(raw))) : 170;
  return new Date(nowMs - days * 86400000);
}

function advertisedMatchesSet(listing, set) {
  if (!listing.requiredDrops?.length) return true;
  const names = items => {
    const out = new Map();
    for (const item of items) {
      const name = lower(item.name || str(item.itemKey).split("|")[0]);
      if (!name) return null;
      out.set(name, (out.get(name) || 0) + Math.max(1, Math.floor(Number(item.qty) || 1)));
    }
    return out;
  };
  const promised = names(listing.requiredDrops), current = names(set?.items || []);
  return !!(promised && current && promised.size === current.size && [...promised].every(([name, qty]) => current.get(name) === qty));
}

function sameIdentity(a, b) {
  return !!((lower(a.login || a.username || a.twitchLogin) && lower(a.login || a.username || a.twitchLogin) === lower(b.login || b.username || b.twitchLogin)) ||
    (a.clientSecret && a.clientSecret === b.clientSecret) || (a.twitchId && str(a.twitchId) === str(b.twitchId)));
}

// rows -> (row) => every row that is sameIdentity() with it, in list order.
function identityIndex(rows) {
  const maps = {login: new Map(), secret: new Map(), twitch: new Map()};
  const keysOf = r => ({login: lower(r.login || r.username || r.twitchLogin), secret: r.clientSecret, twitch: str(r.twitchId)});
  rows.forEach((row, at) => {
    for (const [kind, key] of Object.entries(keysOf(row))) {
      if (!key) continue;
      if (!maps[kind].has(key)) maps[kind].set(key, []);
      maps[kind].get(key).push(at);
    }
  });
  return row => {
    const found = new Set();
    for (const [kind, key] of Object.entries(keysOf(row))) if (key) for (const at of maps[kind].get(key) || []) found.add(at);
    return [...found].sort((a, b) => a - b).map(at => rows[at]);
  };
}

// rows -> (account ids) => the rows kept by `keep` for any of them, in list order.
function accountIndex(rows, idOf, keep) {
  const map = new Map();
  rows.forEach((row, at) => {
    if (!keep(row)) return;
    const key = str(idOf(row));
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(at);
  });
  return ids => [...ids].flatMap(id => map.get(id) || []).sort((a, b) => a - b).map(at => rows[at]);
}

const once = make => {
  let made = null;
  return (...args) => (made || (made = make()))(...args);
};

function evaluateArchiveRows({listing, units, set, accounts, pools, skins, drops, assignments, cutoff, rented, isRented, orderId, reservation = "reserved"}) {
  const required = requiredItems(set);
  const games = new Set((set?.items || []).map(gameOf).filter(Boolean));
  const eligible = [], rejected = [];
  const counted = new Set();
  // Looked up per unit, so each list is walked once instead of once per unit
  // (2,000 units held the whole server for 1 to 2 s, 2026-12-25).
  const accountsLike = once(() => identityIndex(accounts));
  const poolsLike = once(() => identityIndex(pools));
  const skinsLike = once(() => identityIndex(skins));
  const skinsOf = once(() => accountIndex(skins, s => s.botAccountId, () => true));
  const gameRowsOf = once(() => accountIndex(drops, d => d.account, d => required.has(str(d.itemKey)) || games.has(gameOf(d))));
  const assignedOf = once(() => accountIndex(
    assignments.flatMap(row => (row.units || []).map(u => ({row, unit: u}))),
    x => x.unit.accountId, x => x.unit.orderId || x.unit.messagedAt || x.unit.deliveredAt));
  const accountById = new Map();
  for (const a of accounts) if (!accountById.has(str(a._id))) accountById.set(str(a._id), a);
  for (const unit of units || []) {
    let why = "";
    const account = accountById.get(str(unit.accountId));
    const twins = account ? [account] : [];
    for (let n = 0; n < twins.length; n++) {
      for (const a of accountsLike(twins[n])) if (!twins.includes(a)) twins.push(a);
    }
    const twinIds = new Set(twins.map(a => str(a._id)));
    const relatedPools = [...new Set(twins.flatMap(t => poolsLike(t)))];
    const gameRows = gameRowsOf(twinIds);
    if (!set || !required.size || !games.size) why = "bundle identity is missing";
    else if (!advertisedMatchesSet(listing, set)) why = "advertised bundle no longer matches its source set";
    else if (!account || !lower(account.login) || lower(account.login) !== lower(unit.login)) why = "reserved identity is missing or changed";
    else if (twins.some(t => counted.has(str(t._id)))) why = "duplicate physical account identity";
    else if (twins.some(a => a.resellerId)) why = "reseller hold";
    else if (twins.some(a => ["token_invalid", "suspended"].includes(a.lastScanStatus))) why = "account identity is unusable";
    else if (twins.some(a => a.manualSold === true || a.manuallySold === true) || relatedPools.some(p => p.manualSold === true || p.manuallySold === true)) why = "account was manually sold";
    // Historical spent/listed pool notes do not own another game. The owner
    // permits cross-game resale; manualSold remains a global review gate.
    else if (relatedPools.some(p => (p.soldGames || []).some(g => [...games].some(game => normGame(game) === normGame(g))))) why = "this game was already sold";
    else if (skinsOf(twinIds).length || twins.some(t => skinsLike(t).length)) why = "whole-account skin hold";
    else if (twins.some(a => isRented(rented, a)) || relatedPools.some(p => isRented(rented, {...p, login: p.username}))) why = "rental hold";
    else if (gameRows.some(d => d.manualSold === true || d.manuallySold === true)) why = "game rewards were manually sold";
    else if (gameRows.some(d => d.connected === true || d.state === "connected")) why = "game rewards are connected";
    else if (gameRows.some(d => d.soldAt != null && (reservation === "available" || str(d.soldToUsername) !== "g2g" || str(d.soldSetId) !== str(listing.set) || d.soldResellerId || d.soldBulkOrderId))) why = "game is reserved to another owner";
    else {
      const attached = assignedOf(twinIds);
      if (attached.some(x => !(orderId && str(x.row._id) === str(listing._id) && str(x.unit.orderId) === str(orderId))))
        why = "account is also assigned to another order";
      else if (attached.length > 1 || attached.some(x => str(x.unit.accountId) !== str(unit.accountId)))
        why = "same order has ambiguous duplicate physical account reservations";
    }
    if (!why) {
      const counts = new Map();
      for (const d of gameRows) {
        // Count the requested BotAccount record only. A twin's duplicate copy
        // cannot manufacture a second reward or fill this record's missing key.
        if (str(d.account) !== str(unit.accountId) || !required.has(str(d.itemKey))) continue;
        if (d.connected === true || d.state === "connected") continue;
        if (reservation === "available" ? d.soldAt != null : d.soldAt == null || str(d.soldToUsername) !== "g2g" || str(d.soldSetId) !== str(listing.set)) continue;
        if (/\bexpired\b/i.test(str(d.name))) continue;
        const at = d.awardedAt == null ? NaN : new Date(d.awardedAt).getTime();
        if (Number.isFinite(at) && at < cutoff.getTime()) continue;
        const count = Number(d.count);
        if (Number.isFinite(count) && count > 0) counts.set(str(d.itemKey), (counts.get(str(d.itemKey)) || 0) + count);
      }
      if ([...required].some(([key, qty]) => (counts.get(key) || 0) < qty)) why = "advertised rewards are missing, expired or no longer reserved to G2G";
    }
    if (why) rejected.push({unit, reason: why});
    else {eligible.push(unit); for (const t of twins) counted.add(str(t._id));}
  }
  return {eligible, rejected};
}

function dependencies(overrides) {
  return {
    BotAccount: require("../models/BotAccount"), DropSet: require("../models/DropSet"),
    DropLog: require("../models/DropLog"), AvailableAccount: require("../models/AvailableAccount"),
    MarketplaceListing: require("../models/MarketplaceListing"), renters: require("./rentedAccounts"),
    settings: () => require("./settings").getAutoFarm(),
    skinRows: async query => {
      const mongoose = require("mongoose");
      const ids = query.$or[0].botAccountId.$in;
      query.$or[0].botAccountId.$in = ids.flatMap(id => /^[a-f0-9]{24}$/i.test(id) ? [id, new mongoose.Types.ObjectId(id)] : [id]);
      return mongoose.connection.collection("skinaccounts").find(query, {projection: {botAccountId: 1, twitchLogin: 1, twitchId: 1}}).toArray();
    },
    ...(overrides || {}),
  };
}

async function readIdentityAccounts(d, ids) {
  const fields = {_id: 1, login: 1, twitchId: 1, clientSecret: 1, resellerId: 1, manualSold: 1, manuallySold: 1, lastScanStatus: 1};
  const own = await d.BotAccount.find({_id: {$in: ids}}, fields).lean();
  const logins = [...new Set(own.map(a => lower(a.login)).filter(Boolean))];
  const secrets = [...new Set(own.map(a => a.clientSecret).filter(Boolean))];
  const twitchIds = [...new Set(own.map(a => a.twitchId).filter(Boolean))];
  const patterns = logins.map(login => new RegExp("^\\s*" + rx(login) + "\\s*$", "i"));
  const identity = [{clientSecret: {$in: secrets}}, {twitchId: {$in: twitchIds}}];
  let accounts = await d.BotAccount.find({$or: [{_id: {$in: ids}}, {login: {$in: patterns}}, ...identity]}, fields).lean();
  // Follow renamed/token-rotated twins to a stable identity set. Refuse a
  // pathological chain rather than truncating away a possible foreign hold.
  for (let round = 0; ; round++) {
    const logins = [...new Set(accounts.map(a => lower(a.login)).filter(Boolean))];
    const tokens = [...new Set(accounts.map(a => a.clientSecret).filter(Boolean))];
    const tids = [...new Set(accounts.map(a => a.twitchId).filter(Boolean))];
    const expanded = await d.BotAccount.find({$or: [{_id: {$in: ids}}, {login: {$in: logins.map(l => new RegExp("^\\s*" + rx(l) + "\\s*$", "i"))}}, {clientSecret: {$in: tokens}}, {twitchId: {$in: tids}}]}, fields).lean();
    const known = new Set(accounts.map(a => str(a._id)));
    if (expanded.every(a => known.has(str(a._id))) && expanded.length === accounts.length) {accounts = expanded; break;}
    if (round >= 3) throw new Error("G2G stock: account identity expansion exceeded its bound");
    accounts = expanded;
  }
  return accounts;
}

async function inspectArchiveUnits(listing, units, {orderId, reservation = "reserved", nowMs = Date.now(), deps} = {}) {
  const list = units || [];
  if (!archiveListing(listing) || !list.length) return {eligible: list, rejected: []};
  const d = dependencies(deps);
  const set = await d.DropSet.findById(listing.set).lean();
  if (!set || set.stockSource === "noclaim" || !requiredItems(set).size) return {eligible: [], rejected: list.map(unit => ({unit, reason: "bundle identity is missing"}))};
  const ids = [...new Set(list.map(u => str(u.accountId)).filter(Boolean))];
  if (!ids.length) return {eligible: [], rejected: list.map(unit => ({unit, reason: "reserved identity is missing"}))};
  const accounts = await readIdentityAccounts(d, ids);
  // A twin may have a new token/login. Its pool and whole-account holds still
  // own this Twitch identity, so expand every secondary lookup from all twins.
  const allLogins = [...new Set(accounts.map(a => lower(a.login)).filter(Boolean))];
  const allSecrets = [...new Set(accounts.map(a => a.clientSecret).filter(Boolean))];
  const allTwitchIds = [...new Set(accounts.map(a => a.twitchId).filter(Boolean))];
  const allPatterns = allLogins.map(login => new RegExp("^\\s*" + rx(login) + "\\s*$", "i"));
  const allIdentity = [{clientSecret: {$in: allSecrets}}, {twitchId: {$in: allTwitchIds}}];
  const allIds = [...new Set(accounts.map(a => str(a._id)))];
  const keys = [...requiredItems(set).keys()];
  const games = [...new Set((set.items || []).map(gameOf).filter(Boolean))];
  const [pools, skins, drops, assignments] = await Promise.all([
    d.AvailableAccount.find({$or: [{username: {$in: allPatterns}}, {usernameLower: {$in: allLogins}}, ...allIdentity]}, {username: 1, clientSecret: 1, twitchId: 1, manualSold: 1, manuallySold: 1, listed: 1, status: 1, claimedNote: 1, soldGames: 1}).lean(),
    d.skinRows({$or: [{botAccountId: {$in: allIds}}, {twitchLogin: {$in: allPatterns}}, {twitchId: {$in: allTwitchIds}}]}),
    d.DropLog.find({account: {$in: allIds}, $or: [{itemKey: {$in: keys}}, {game: {$in: games.map(g => new RegExp("^\\s*" + rx(g) + "\\s*$", "i"))}}, {itemKey: {$in: games.map(g => new RegExp("\\|" + rx(g) + "$", "i"))}}]}, {account: 1, itemKey: 1, game: 1, count: 1, awardedAt: 1, connected: 1, state: 1, name: 1, soldAt: 1, soldToUsername: 1, soldSetId: 1, soldResellerId: 1, soldBulkOrderId: 1, manualSold: 1, manuallySold: 1}).lean(),
    d.MarketplaceListing.find({set: listing.set, units: {$elemMatch: {accountId: {$in: allIds}, $or: [{orderId: {$nin: ["", null]}}, {messagedAt: {$ne: null}}, {deliveredAt: {$ne: null}}]}}}, {_id: 1, units: 1}).lean(),
  ]);
  const cutoff = cutoffAt(await d.settings(), nowMs);
  const rented = await d.renters.rentedIndex({fresh: true});
  return evaluateArchiveRows({listing, units: list, set, accounts, pools, skins, drops, assignments, cutoff, rented, isRented: d.renters.isRented, orderId, reservation});
}

async function eligibleArchiveUnits(listing, units, options) {
  return (await inspectArchiveUnits(listing, units, options)).eligible;
}

function proofIdentityError(reason) {
  const e = new Error("G2G proof identity: " + reason);
  e.__g2gProofIdentity = true;
  return e;
}

// Historical proof needs identity provenance, not current sellable stock. Old
// rewards, completed sales, rental changes and scan health do not erase an
// original handover. Missing identity or two aliases of one account cannot
// establish delivery of two distinct accounts.
async function assertDistinctArchiveIdentities(listing, units, {deps} = {}) {
  // Archive receipts survive a home conversion. Only new ledger orders
  // carry contentId instead of archive accountId. Preserve alias checks for
  // the earlier orders, including a malformed receipt missing an identity.
  const archiveHistory = listing?.g2gCopyHistory?.length && units.some(u => u.accountId || !u.contentId);
  if (listing?.accountOffer || (listing?.noclaimStock && !archiveHistory) || listing?.unclaimedGame) return true;
  const ids = (units || []).map(u => str(u.accountId));
  if (ids.some(id => !id)) throw proofIdentityError("an archived handover has no account identity; original manual evidence is required");
  const accounts = await readIdentityAccounts(dependencies(deps), [...new Set(ids)]);
  const seen = new Set();
  for (const id of ids) {
    const account = accounts.find(a => str(a._id) === id);
    if (!account || (!lower(account.login) && !account.twitchId))
      throw proofIdentityError("an archived account cannot be established; original manual evidence is required");
    const related = [account];
    for (let n = 0; n < related.length; n++)
      for (const a of accounts) if (!related.includes(a) && sameIdentity(a, related[n])) related.push(a);
    if (related.some(a => seen.has(str(a._id))))
      throw proofIdentityError("handover aliases identify the same physical account; distinct-account evidence is required");
    for (const a of related) seen.add(str(a._id));
  }
  return true;
}

module.exports = {archiveListing, requiredItems, cutoffAt, inspectArchiveUnits, eligibleArchiveUnits, evaluateArchiveRows, assertDistinctArchiveIdentities};
