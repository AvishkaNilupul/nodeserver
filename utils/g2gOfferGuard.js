"use strict";

const { titlePackSize } = require("./bulkPacks/packMath");

function homeMark(error) {
  return /^evergreen: rewriting .*\| home \||^evergreen: STOPPED — home /.test(error);
}

function protectedReason(row) {
  if (row.marketplace !== "g2g") return "other marketplace";
  if (row.rentFarm || /\bAutomatic\s+Farming\b/i.test(row.title)) return "rent-farm";
  if (row.bulkOfferId || row.bulkPackSize > 1 || titlePackSize(row.title)) return "bulk pack";
  if (row.accountOffer) return "account listing";
  if (row.origin !== "auto") return "manual or unknown origin";
  if (!["active", "delisted"].includes(row.status)) return "status " + row.status;
  if (row.unclaimedGame || row.funpaySource) return "other stock mode";
  if (!row.set) return "no set";
  if (!row.externalId || !row.title?.trim()) return "missing offer id or title";
  if (/STOPPED/i.test(row.lastError)) return "STOPPED";
  if (/^(?:evergreen|(?:g2g[ -])?copy):/i.test(row.lastError) || /— HOLD: \w+ copy /.test(row.note)) return "marked";
  return "";
}

// Use the same identity + snapshot at the mark and at the title-only CAS.
// Match missing legacy fields as missing. Never coerce missing origin to auto.
function snapshot(row, { marked = false } = {}) {
  const query = {};
  for (const key of ["_id", "marketplace", "externalId", "origin", "status", "set", "title",
    "note", "autoPaused", "lastError", "updatedAt", "rentFarm", "bulkOfferId", "bulkPackSize",
    "accountOffer", "unclaimedGame", "funpaySource", "autoClaimSet", "noclaimStock"]) {
    query[key] = row[key] ?? null;
  }
  // The mark itself updates the timestamp.
  if (marked) delete query.updatedAt;
  return query;
}

// Unlike an inventory comparison, a text change depends on item order,
// exact spelling and game as well as keys and quantities.
function textSignature(set) {
  return JSON.stringify([set.coverGame, set.stockSource,
    (set.items || []).map((it) => [it.game, it.itemKey, it.name, Number(it.qty) || 1])]);
}

// Durable evergreen marks protect a row across restarts. In the server also
// close the gap between a stock worker's last read and its network write.
// Readers (delivery and stock) may overlap each other, never a writer.
const writers = new Set();
const readers = new Map();

function enterReader(id) {
  id = String(id);
  if (writers.has(id)) return null;
  readers.set(id, (readers.get(id) || 0) + 1);
  return () => {
    const n = readers.get(id) - 1;
    if (n) readers.set(id, n);
    else readers.delete(id);
  };
}

async function write(id, fn) {
  id = String(id);
  if (writers.has(id) || readers.has(id)) return { skipped: "offer busy" };
  writers.add(id);
  try {
    return await fn();
  } finally {
    writers.delete(id);
  }
}

module.exports = { protectedReason, homeMark, snapshot, textSignature, enterReader, write,
  writing: (id) => writers.has(String(id)) };
