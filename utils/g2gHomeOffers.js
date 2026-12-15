"use strict";

const eg = require("./g2gEvergreen");
const guard = require("./g2gOfferGuard");
const { COPY_MARK, SWEPT_MARK } = require("./autofarmOffers");

function copy(row) {
  return row.noclaimStock === true && !row.autoClaimSet && String(row.note).includes(COPY_MARK);
}

function sales(row) {
  const sold = (row.units || []).filter((u) => String(u?.orderId || "").trim());
  let latest = 0;
  for (const u of sold) {
    latest = Math.max(latest, new Date(u.deliveredAt || u.messagedAt || u.addedAt).getTime() || 0);
  }
  return { sales: sold.length, latest };
}

function candidate(row) {
  return !guard.protectedReason(row) && (copy(row) || (row.autoClaimSet === true && !row.noclaimStock));
}

function sweepable(row) {
  return row.status === "active" && copy(row) && !guard.protectedReason(row);
}

async function sweep(d, row, now) {
  return guard.write(row.externalId, async () => {
    if (!sweepable(row)) return false;
    const seen = await eg.offerOnG2g(d, row.externalId);
    if (!["live", "delisted"].includes(seen.status) || !eg.sameTitle(seen.title, row.title)) return false;
    const match = guard.snapshot(row);
    if (await d.MarketplaceListing.exists({ marketplace: "g2g", _id: { $ne: row._id }, externalId: row.externalId }) ||
        await d.MarketplaceListing.exists({ marketplace: "eldorado", set: row.set, status: "active", noclaimStock: true }) ||
        !await d.MarketplaceListing.exists(match)) return false;
    if (seen.status === "live") await d.delistCopy("g2g", String(row.externalId));
    const suffix = " — taken down " + new Date(now).toISOString().slice(0, 16).replace("T", " ") + "Z" + SWEPT_MARK;
    const note = String(row.note).slice(0, 600 - suffix.length) + suffix;
    const fields = { status: "delisted", autoPaused: false, lastError: "", note };
    // A sold copy can lose its source before its first rewrite.
    if (!row.g2gCopyHistory?.length && sales(row).sales) {
      fields.g2gCopyHistory = [{ set: row.set, at: row.createdAt }];
    }
    const result = await d.MarketplaceListing.updateOne(match, { $set: fields });
    return result?.modifiedCount === 1;
  });
}

// Read ALL rows for identity checks. Delivery looks up externalId without status.
async function inventory(d) {
  const rows = await d.MarketplaceListing.find({ marketplace: "g2g" }).lean();
  const ids = new Set();
  const duplicates = new Set();
  const keys = new Set();
  for (const row of rows) {
    if (ids.has(row.externalId)) duplicates.add(row.externalId);
    ids.add(row.externalId);
    if (row.set) keys.add(String(row.set));
  }
  const sets = keys.size ? await d.DropSet.find({ _id: { $in: [...keys] } },
    { items: 1, coverGame: 1, stockSource: 1, name: 1, note: 1 }).lean() : [];
  return { rows, duplicates, sets: new Map(sets.map((s) => [String(s._id), s])) };
}

// Use the same verified brand aliases as evergreen. A known hand edit drops
// out of contention. Failure to read the winner must never cause a new offer.
async function choose(d, shelf, brandId) {
  const ranked = [];
  for (const row of shelf.rows) {
    if (!candidate(row)) continue;
    const set = shelf.sets.get(String(row.set));
    if (d.brandForGame(eg.setGame(set))?.brandId !== brandId) continue;
    const stats = sales(row);
    if (stats.sales) ranked.push({ row, ...stats });
  }
  ranked.sort((a, b) => b.sales - a.sales || b.latest - a.latest ||
    String(a.row._id).localeCompare(String(b.row._id)));
  for (const entry of ranked) {
    const { row } = entry;
    if (shelf.duplicates.has(row.externalId)) return { blocked: "duplicate G2G offer id" };
    const seen = await eg.offerOnG2g(d, row.externalId);
    if (!["live", "delisted"].includes(seen.status) || !seen.title) return { blocked: "home unreadable on G2G" };
    if (!eg.sameTitle(seen.title, row.title)) continue;
    if (wrongMarket(d, seen, brandId)) return { blocked: "G2G category or currency differs" };
    return { home: entry };
  }
  return {};
}

function wrongMarket(d, seen, brandId) {
  return (seen.brandId && String(seen.brandId) !== String(brandId)) ||
    (seen.serviceId && d.mp.G2G_ITEMS_SERVICE && seen.serviceId !== d.mp.G2G_ITEMS_SERVICE) ||
    (seen.currency && String(seen.currency).toUpperCase() !== "USD");
}

function sourcePresent(d, set) {
  return d.MarketplaceListing.exists({
    marketplace: "eldorado", set, noclaimStock: true, status: "active", autoPaused: { $ne: true },
  });
}

// Quantity can be unavailable at cutover, or a restart can leave the
// verified row off sale. Finish that move with the same live read as the
// original writer. Called only under the stock worker's offer guard.
async function resume(d, row, stock) {
  const id = row.externalId;
  // A hydrated stock row can include defaults absent from the original
  // document. Build the conditional write from a fresh lean read.
  const fresh = await d.MarketplaceListing.findById(row._id).lean();
  if (!fresh || !sweepable(fresh) || !fresh.autoPaused || fresh.externalId !== id ||
      String(fresh.set) !== String(row.set) || fresh.title !== row.title ||
      fresh.price !== row.price || fresh.description !== row.description) throw Error("paused home changed");
  const seen = await eg.offerOnG2g(d, id);
  const matches = (x) => eg.sameTitle(x.title, row.title) && eg.samePrice(x.price, row.price);
  if (seen.status !== "delisted" || !matches(seen)) throw Error("paused home differs on G2G — check by hand");
  await d.mp.g2gSetQuantity(id, stock);
  const match = guard.snapshot(fresh);
  if (!eg.g2gIsLive(d) || !d.ncs.deliveryEnabled() || !await sourcePresent(d, row.set) ||
      !await d.MarketplaceListing.exists(match)) throw Error("home or source changed before relist");
  try {
    await d.mp.g2gRelist(id);
  } catch {
    // The response may have been lost. Only a live read proves success.
  }
  const live = await eg.waitFor(d, id, (x) => x.status === "live");
  if (live.ok && matches(live.seen) && eg.sameDescription(live.seen.description, row.description)) {
    const saved = await d.MarketplaceListing.updateOne(match, { $set: { autoPaused: false, qtyTarget: stock } }).catch(() => null);
    if (saved?.modifiedCount === 1) return;
  }
  const down = await d.mp.g2gDelist(id).then(() => true, () => false);
  const error = eg.STOP_MARK + "home relist could not be verified" + (down ? " — taken down" : " — delist by hand");
  await d.MarketplaceListing.updateOne(match, { $set: { lastError: error } });
  throw Error(error);
}

function flags(d) {
  return d.settings.getAutoFarm()?.g2gOneOfferPerGame === true && eg.g2gIsLive(d) && d.ncs.deliveryEnabled();
}

function busy(shelf) {
  return shelf.rows.some((r) => /^(?:evergreen|(?:g2g[ -])?copy):|STOPPED/i.test(r.lastError));
}

function previous(shelf, setId) {
  return shelf.rows.some((r) => r.g2gCopyHistory?.some((h) => String(h.set) === String(setId)));
}

// Paid orders and handovers are checked again under the evergreen mark.
function refusal(home, setId) {
  const row = home.row;
  if (String(row.set) === String(setId)) return "already on this set";
  if ((row.units || []).some((u) => eg.unitState(u) === "mid")) return "order mid hand-over";
  if ((row.units || []).some((u) => eg.unitState(u) === "free")) return "unassigned reserved units";
  return "";
}

// Any unresolved copy HOLD can be a live offer without a row. Do not
// depend on the ordinary six-hour backoff or the 200-row reporting limit.
function held(d) {
  return d.DropSet.exists({ stockSource: "noclaim", note: /— HOLD: \w+ copy / });
}

// The stock layer splits only identical sets. Never add this share if a
// candidate could also fill another active shelf (even in another game).
async function overlaps(d, target, row) {
  const others = await d.MarketplaceListing.find({
    marketplace: { $in: d.ncs.CLAIM_AT_SALE_MARKETS }, status: "active", noclaimStock: true,
  }, { set: 1 }).lean();
  const ids = new Set(others.filter((r) => String(r._id) !== String(row._id) &&
    String(r.set) !== String(target._id)).map((r) => String(r.set)));
  if (!ids.size) return false;
  const sets = await d.DropSet.find({ _id: { $in: [...ids] } }, { items: 1 }).lean();
  if (sets.length !== ids.size) return true;
  const needs = sets.map((set) => d.ncs.requiredFromSet(set));
  const candidates = await d.ncs.freeCandidates(target);
  return candidates.some((a) => {
    const counts = d.ncs.heldCounts(a.items);
    return needs.some((required) => d.ncs.covers(counts, required));
  });
}

async function stillEligible(d, target) {
  if (!flags(d) || await held(d) || !await sourcePresent(d, target._id)) return false;
  const fresh = await d.DropSet.findById(target._id).lean();
  return !!fresh && guard.textSignature(target) === guard.textSignature(fresh);
}

async function ready(d, row, target, action, { preview = false } = {}) {
  if (!preview && !flags(d)) return "home rewrites or delivery switched off";
  if (!candidate(row) || !sales(row).sales || String(row._id) !== action.rowId ||
      row.title !== action.fromTitle || row.status !== action.fromStatus) return "home changed";
  const why = refusal({ row }, target._id);
  if (why) return why;
  const old = await d.DropSet.findById(row.set).lean();
  if (!old || !action.brandId || target.stockSource !== "noclaim" ||
      d.brandForGame(eg.setGame(old))?.brandId !== action.brandId ||
      d.brandForGame(eg.setGame(target))?.brandId !== action.brandId) return "game or stock source changed";
  if (await held(d)) return "unfinished copy HOLD";
  if (!await sourcePresent(d, target._id)) return "source offer moved";
  if (await d.MarketplaceListing.exists({
    marketplace: "g2g", _id: { $ne: row._id },
    $or: [{ externalId: row.externalId }, { set: target._id }],
  })) return "duplicate offer id or target already listed";
  if (await overlaps(d, target, row)) return "stock overlaps another shelf";
  const share = await d.ncs.stockForListing({ _id: row._id, marketplace: "g2g", noclaimStock: true, set: target._id });
  return share > 0 ? "" : "no share of the target shelf";
}

// A durable receipt for every set the copier put on this offer. Remember a
// pre-conversion COPY_MARK create too. Never replace units or order progress.
function conversion(row, set, now, ncs) {
  const history = [...(row.g2gCopyHistory || [])];
  if (!history.length && copy(row)) history.push({ set: row.set, at: row.createdAt });
  history.push({ set: set._id, at: now });
  return {
    status: "active", noclaimStock: true, autoClaimSet: false,
    requiredDrops: ncs.requiredDropsForSet(set), rebundledAt: now, g2gCopyHistory: history,
    note: "no-claim auto-delivery" + COPY_MARK + " — home, from set " + row.set,
  };
}

// The ordinary create count already includes rows created today. Replace
// that contribution for converted rows by their actual copy timestamps.
function copyAdjustment(shelf, start) {
  let extra = 0;
  for (const r of shelf.rows) {
    if (!r.g2gCopyHistory?.length) continue;
    if (new Date(r.createdAt) >= start && copy(r)) extra--;
    extra += r.g2gCopyHistory.filter((h) => new Date(h.at) >= start).length;
  }
  return extra;
}

function move(row, e) {
  return {
    kind: "home", offerId: row.externalId, rowId: String(row._id), fromSet: row.set,
    fromTitle: row.title, fromStatus: row.status, brandId: e.category.brandId,
  };
}

async function rewrite(d, home, e, summary, description) {
  const { row } = home;
  const action = {
    ...move(row, e),
    title: summary.title, description, price: summary.price, quantity: summary.quantity,
  };
  const result = await eg.rewriteOffer(d, action, e.set);
  const detail = result.error || result.skipped || result.note || "verified live";
  const subject = "G2G home " + row.externalId + " → " + e.setId;
  if (result.error || result.rewritten) {
    const message = subject + " — " + detail;
    console.log(message);
    await Promise.allSettled([
      Promise.resolve().then(() => d.logEvent({
        category: "marketplace", action: "g2g_home_rewrite", actor: "autofarmOffers",
        severity: result.error ? "error" : "info", subject, detail, game: e.game,
      })),
      Promise.resolve().then(() => d.sendTelegram(message)),
    ]);
  }
  if (!result.rewritten) throw new Error(detail);
  return { ...summary, ...result, listingId: action.rowId, externalId: action.offerId, quantity: result.stock };
}

// Read-only previews look at many offers. A delisted offer is not readable
// directly, so each such read pages through the account's delisted list (up to
// 10 pages). Within ONE preview read that list once, so a preview never fans
// out hundreds of G2G calls over the single seller login. Never for writers:
// a rewrite must see G2G as it is now.
function memoReads(d) {
  const mp = d && d.mp;
  if (!mp || typeof mp.g2gListOffers !== "function") return d;
  const cache = new Map();
  const g2gListOffers = (opts) => {
    const key = JSON.stringify(opts || {});
    if (!cache.has(key)) {
      cache.set(key, Promise.resolve().then(() => mp.g2gListOffers(opts)).catch((e) => {
        cache.delete(key);
        throw e;
      }));
    }
    return cache.get(key);
  };
  return { ...d, mp: { ...mp, g2gListOffers } };
}

module.exports = { copy, sales, candidate, sweepable, sweep, inventory, choose, sourcePresent, resume, flags, busy,
  previous, refusal, conversion, held, ready, rewrite, copyAdjustment, move, stillEligible, wrongMarket, memoReads };
