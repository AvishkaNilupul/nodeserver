"use strict";
// The Plati store's rules, without any I/O so each one can be tested.

const DEFAULTS = Object.freeze({
  enabled: false, // the owner's switch for the whole store
  accounts: true,
  codes: true,
  unitsPerProduct: 3, // accounts parked on Plati per product; the rest stays free
  setsPerGame: 2,
  maxProducts: 40, // products with stock at the same time
  maxNewPerDay: 10,
  // An account is listed only while its drops have this many sellable days
  // left; it is pulled when they run out (utils/dropReservation.js, 170 days).
  // An account with clearly more of the game than the bundle promises is left
  // for a bigger bundle: this many times the bundle's different rewards.
  richFactor: 1.3,
  minDaysLeft: 3,
  minDaysNew: 7, // and a NEW product needs a bundle that lives this long (median)
  // Eldorado first: per game this many accounts, plus what the other markets
  // are on course to sell before the drops run out, never go to Plati.
  keepMin: 5,
  keepFactor: 1.5,
  keepHorizonDays: 60,
  codeUnits: 3,
  codeKeep: 10, // code bundles left on the shared shelf for Eldorado
  codeMinDays: 7,
  emptyDays: 3, // a sold-out product waits this long for new stock, then goes off
  codePullHours: 72, // before the code shop's own 36 h warning
  tickMinutes: 15,
});

const LIMITS = {
  unitsPerProduct: [1, 10], setsPerGame: [1, 5], maxProducts: [1, 200], maxNewPerDay: [0, 30],
  minDaysLeft: [1, 120], minDaysNew: [1, 120], keepMin: [0, 500], keepFactor: [1, 10], keepHorizonDays: [1, 170],
  emptyDays: [0, 30], richFactor: [1, 10], codeUnits: [1, 10], codeKeep: [0, 500], codeMinDays: [3, 60], codePullHours: [48, 240], tickMinutes: [10, 240],
};

function config(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULTS };
  for (const k of ["enabled", "accounts", "codes"]) if (typeof src[k] === "boolean") out[k] = src[k];
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    const v = Number(src[k]);
    if (src[k] != null && src[k] !== "" && Number.isFinite(v)) out[k] = Math.min(hi, Math.max(lo, v));
  }
  return out;
}

// Accounts of one game that stay for the other markets. `sold30`: accounts of
// the game that went to other markets in 30 days. `daysLeft`: median sellable
// days of the free accounts.
function keepFor({ sold30 = 0, daysLeft = 0 }, cfg) {
  const days = Math.max(0, Math.min(cfg.keepHorizonDays, daysLeft));
  return cfg.keepMin + Math.ceil(((Math.max(0, sold30) / 30) * days) * cfg.keepFactor);
}

// How many rewards a rival's title promises ("133+ REWARDS", "22 items"), or 0.
function rewardCount(title) {
  const m = /(\d[\d ,.]*)\s*\+?\s*(?:twitch\s+)?(?:rewards?|items?|skins?|наград|предмет)/i.exec(String(title || ""));
  return m ? Number(m[1].replace(/[^\d]/g, "")) || 0 : 0;
}

const MIN_USD = 1.28; // same as the connector's floor (utils/marketplaces.js)
const cents = (v) => Math.round(Number(v) * 100) / 100;

// Lowest price for the same item set (owner's rule): the cheapest rival that
// offers at least as many rewards is the ceiling. When it offers more than we
// do, ours sits between it and the next smaller rival, by reward count. Never
// under Plati's floor. Nobody offers as much: the higher of the same set's price
// elsewhere and what the biggest smaller rival asks.
// `beaten`: a rival gives three times as much for no more money, so ours can
// only sell to someone who misses that offer. It is listed last.
function priceFor({ count, rivals = [], elsewhere = 0 }) {
  const same = rivals.filter((r) => r.count >= count && r.price > 0).sort((a, b) => a.price - b.price || a.count - b.count);
  const smaller = rivals.filter((r) => r.count > 0 && r.count < count && r.price > 0).sort((a, b) => b.count - a.count || a.price - b.price);
  let want = Math.max(elsewhere, smaller.length ? smaller[0].price : 0) || MIN_USD;
  if (same.length) {
    const top = same[0];
    const low = smaller.find((r) => r.price <= top.price) || { count: 0, price: Math.min(MIN_USD, top.price) };
    want = low.price + ((count - low.count) / (top.count - low.count)) * (top.price - low.price);
  }
  const price = Math.max(MIN_USD, cents(want));
  const beaten = rivals.some((r) => r.count >= count * 3 && r.price > 0 && r.price <= price);
  return { price, beaten, rival: same.length ? { price: same[0].price, count: same[0].count, sold: same[0].sold } : null };
}

// Up to `cfg.setsPerGame` bundles of one game: the fullest first, then clearly
// smaller ones (a second product with nearly the same content competes with the
// first). `sets`: [{ count, free }], free = accounts left after the reserve.
function pickSets(sets, cfg) {
  const out = [];
  for (const s of [...sets].sort((a, b) => b.count - a.count || b.free - a.free)) {
    if (out.length >= cfg.setsPerGame) break;
    if (s.free < 1) continue;
    if (out.some((o) => s.count > o.count * 0.7)) continue;
    out.push(s);
  }
  return out;
}

module.exports = { DEFAULTS, LIMITS, MIN_USD, config, keepFor, rewardCount, priceFor, pickSets };
