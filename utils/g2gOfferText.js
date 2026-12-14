"use strict";

const { hasWebAddress, assertNoWebAddress, prose } = require("./g2gChatText");

const TITLE_MAX = 128;
const minor = (name) =>
  /^\+1\b|\b(?:renown|xp|boosts?|gold|coins?|credits?|tokens?|shards?|sprays?|icons?|banners?|nameplates?|titles?|player cards?)\b/i.test(name);

function eventParts(cls, count) {
  if (!cls?.event?.name) return [];
  const multi = cls.events?.length > 1;
  const full = cls.full === true && (!multi || cls.events.every((e) => e.complete === true));
  if (multi && !full) return [];
  const name = multi ? cls.events.map((e) => e.name).join(" + ") : cls.event.name;
  const wave = !multi && cls.heldLabels?.filter(Boolean).join(" + ");
  const suffix = full ? " COMPLETE " + count + "/" + count : "";
  return (wave ? [name + " " + wave, name] : [name])
    .filter((s) => !hasWebAddress(s) && (full || !/\b(?:all|complete)\b/i.test(s)))
    .map((s) => s + suffix);
}

// Each named item accounts for one copy. Extra copies count towards "+N more".
// Stable partition only, so peers always retain their original order.
function titleFor(game, items, cls) {
  const names = new Set();
  let count = 0;
  for (const item of items || []) {
    const qty = Math.floor(Number(item.qty));
    count += Number.isFinite(qty) && qty > 0 ? qty : 1;
    const name = String(item.name || "").trim();
    if (name && !hasWebAddress(name)) names.add(name);
  }
  if (!count || !game?.trim() || hasWebAddress(game)) throw new Error("No safe G2G game or items");
  const best = [...names].sort((a, b) => Number(minor(a)) - Number(minor(b))).slice(0, 2);
  const size = count + (count === 1 ? " Item" : " Items");
  for (const event of [...eventParts(cls, count), ""]) {
    for (let n = best.length; n >= 0; n--) {
      const more = count > n ? " +" + (count - n) + " more" : "";
      const list = n ? ": " + best.slice(0, n).join(" + ") + more : "";
      const title = ["Twitch Drops", event, size + list, game.trim()].filter(Boolean).join(" | ");
      if (title.length <= TITLE_MAX) return assertNoWebAddress(title);
    }
  }
  // A game name by itself can exceed the budget. Never send a clipped name.
  return "Twitch Drops | " + size;
}

async function offerText(game, items, ual = require("./unclaimedAutoList"), catalog) {
  // As in unclaimedAutoList, one drop per copy, matched against the full
  // catalog. A stored primary bundle key would hide secondary partial events.
  const drops = [];
  for (const it of items) {
    const qty = Math.floor(Number(it.qty));
    for (let i = 0; i < (Number.isFinite(qty) && qty > 0 ? qty : 1); i++) {
      drops.push({ name: it.name, game: it.game || game, itemKey: it.itemKey, imageURL: it.image });
    }
  }
  let cls = null;
  try {
    cls = require("./unclaimedBundles").classifyHoldings(game, drops, catalog || await ual.catalogForGames([game]));
  } catch (e) {
    console.error("G2G event classification unavailable:", e.message);
  }
  const title = titleFor(game, items, cls);
  // listingDescription inserts bundleDescriptionLines before Includes and
  // calls the house builder without re-prefixing a game-prefixed set.name.
  const description = prose(ual.listingDescription(game, drops, "g2g", cls));
  return { title, description: assertNoWebAddress(description) };
}

module.exports = { TITLE_MAX, titleFor, offerText };
