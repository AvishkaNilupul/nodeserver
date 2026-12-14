"use strict";

const eg = require("./g2gEvergreen");
const guard = require("./g2gOfferGuard");
const { COPY_MARK } = require("./autofarmOffers");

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

// Read ALL rows for identity checks. Delivery looks up externalId without status.
async function inventory(d) {
  const rows = await d.MarketplaceListing.find({ marketplace: "g2g" }).lean();
  const ids = new Set();
  const duplicates = new Set();
  const keys = new Set();
  for (const row of rows) {
    if (ids.has(row.externalId)) duplicates.add(row.externalId);
    ids.add(row.externalId);
    if (row.set && !guard.protectedReason(row)) keys.add(String(row.set));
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
    return { home: entry };
  }
  return {};
}

function sourcePresent(d, set) {
  return d.MarketplaceListing.exists({
    marketplace: "eldorado", set, noclaimStock: true, status: "active", autoPaused: { $ne: true },
  });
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

module.exports = { copy, sales, candidate, inventory, choose, sourcePresent, flags, busy,
  previous, refusal, conversion };
