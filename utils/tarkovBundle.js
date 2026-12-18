// The Tarkov set promises quantities, never dates. Its stock key is name|game.
// A stored set has no durable campaign IDs, so neither dates nor an event
// completion claim can safely be reconstructed from the set.
const { normGameName } = require("./settings");

const GAME = "Escape from Tarkov";
const GAME_KEY = normGameName(GAME);
const CASES = [
  { name: "Legendary", copies: 2 },
  { name: "Rare", copies: 3 },
  { name: "Common", copies: 4 },
].map((c) => ({ ...c, key: c.name.toLowerCase() + "|" + GAME_KEY }));

function isTarkov(game) {
  return normGameName(game) === GAME_KEY;
}

function isBadge(item) {
  const name = String((item && item.name) || "").trim();
  return /^extraction_in$/i.test(name) || /\bbadges?\b/i.test(name);
}

// A malformed daily case is never a named reward of a different event.
function isOtherReward(item) {
  if (!item || !isTarkov(item.game) || isBadge(item) || !qty(item)) return false;
  const key = String(item.itemKey || "").trim().toLowerCase();
  if (key && !key.endsWith("|" + GAME_KEY)) return false;
  const name = String(item.name || "").trim().toLowerCase();
  return !!name && !CASES.some((c) => c.name.toLowerCase() === name);
}

function qty(item) {
  if (!item) return 0;
  const n = Number(item.qty == null ? 1 : item.qty);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function caseOf(item) {
  if (!item || !isTarkov(item.game)) return null;
  const name = String(item.name || "").trim().toLowerCase();
  const c = CASES.find((x) => x.name.toLowerCase() === name);
  if (!c) return null;
  // Never map an Arena or differently keyed reward onto a base-game promise.
  const key = String(item.itemKey || name + "|" + item.game.trim()).trim().toLowerCase();
  return key === c.key ? c : null;
}

function countsOf(items) {
  const counts = new Map();
  for (const item of items || []) {
    const c = caseOf(item);
    const n = qty(item);
    if (!c || !n) return null;
    counts.set(c.key, (counts.get(c.key) || 0) + n);
  }
  return counts;
}

function caseTitle(items) {
  const counts = countsOf(items);
  if (!counts || counts.size !== CASES.length) return "";
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const parts = CASES.map((c) => counts.get(c.key) + " " + c.name);
  return GAME + " | " + total + " Cases | " + parts.join(" + ") + " | Twitch Drops";
}

function increments(counts) {
  return Math.min(...CASES.map((c) => Math.floor((counts.get(c.key) || 0) / c.copies)));
}

// A partial campaign cannot top up another partial campaign. For unlabelled
// holdings only quantities are known. Never infer a number of completed days.
function accountCases(h, meta, waveIsDurable) {
  const waves = new Map();
  const total = new Map();
  for (const item of h.items || []) {
    const c = caseOf(item);
    const n = qty(item);
    if (!c || !n) continue;
    if (!meta.has(c.key) || item.image) meta.set(c.key, item);
    total.set(c.key, (total.get(c.key) || 0) + n);
    // durableHoldings reduces qty but retains the original waves array.
    // Filter it using the same horizon, and cap by the durable qty.
    let left = n;
    const parts = item.waves && item.waves.length ? item.waves : [item];
    for (const part of parts) {
      if (!left || !part || !waveIsDurable(h, item, part)) continue;
      const q = Math.min(left, qty(part));
      const label = String(part.campaign || "").trim().toLowerCase();
      if (!waves.has(label)) waves.set(label, new Map());
      const counts = waves.get(label);
      counts.set(c.key, (counts.get(c.key) || 0) + q);
      left -= q;
    }
  }
  let whole = 0;
  for (const counts of waves.values()) whole += increments(counts);
  return { total, whole };
}

// null means a different event format, handled by the regular picker.
// {items:null} means the case format was seen but no safe change is possible.
function selectCases({ holdings, isFree, isFresh, current, minimum, share, waveIsDurable = () => true }) {
  const required = current && countsOf(current);
  const meta = new Map();
  const holders = [];
  for (const h of holdings || []) {
    if (!h || h.inConfig === false || !isFree(h) || !isFresh(h)) continue;
    const { total, whole } = accountCases(h, meta, waveIsDurable);
    if (required) {
      // Every current holder votes, including those with partial new drops.
      if ([...required].some(([k, q]) => (total.get(k) || 0) < q)) continue;
    } else if (!whole) {
      // Rotation bases its share on completed case sets, never badge holders.
      continue;
    }
    holders.push(whole);
  }
  if (!meta.size && !required) return null;
  const pool = holders.length;
  const minCover = Math.max(minimum, Math.ceil(pool * share));
  const copies = holders.sort((a, b) => b - a)[minCover - 1] || 0;
  const fail = (reason) => ({ items: null, reason, pool, minCover });
  if (current && (!required || !required.size)) return fail("the current set contains other rewards");
  if (!copies) return fail("too few complete Tarkov case bundles");

  const items = [];
  const added = [];
  for (const c of CASES) {
    const item = meta.get(c.key);
    const from = required ? required.get(c.key) || 0 : 0;
    const to = c.copies * copies;
    if (to < from) return fail("the larger set would remove a promised reward");
    items.push({ itemKey: c.key, name: c.name, game: GAME, image: item.image || "", qty: to });
    if (to > from) added.push({ itemKey: c.key, name: c.name, from, to });
  }
  if (!added.length) return fail("the accounts hold nothing more than the offer sells");
  return { items, added, covering: holders.filter((n) => n >= copies).length, current: pool, pool, minCover };
}

module.exports = { isTarkov, isOtherReward, caseTitle, selectCases };
