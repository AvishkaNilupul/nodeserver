"use strict";

const { hasWebAddress, assertNoWebAddress, prose } = require("./g2gChatText");

const TITLE_MAX = 128;
// Buyer relevance, three tiers, stable within a tier: currency/progress last
// always; small cosmetics (sprays, emojis, titles…) last unless the name is
// also a headline cosmetic; skins, costumes, armour, sails… first.
const PROGRESS = /^\+\d+\b|\b(?:renown|xp|boosts?|gold|coins?|credits?|tokens?|shards?)\b/i;
const SMALL = /\b(?:sprays?|icons?|banners?|nameplates?|titles?|player cards?|emojis?|moods?|stickers?|avatars?|frames?|signals?)\b/i;
const HEADLINE = /\b(?:skins?|costumes?|outfits?|suits?|armou?rs?|sails?|hulls?|coatings?|wraps?|weapons?|guns?|rifles?|cars?|decals?|mounts?|pets?|collections?|bundles?|packs?)\b/i;
const rank = (name) => (PROGRESS.test(name) ? 2 : HEADLINE.test(name) ? 0 : SMALL.test(name) ? 2 : 1);

// The title already says "Twitch Drops" and ends with the game: an event
// name repeating either ("Brawlhalla Q&B Drops", "Season 9.5 Twitch Drops")
// loses those words. A name that is only the game adds nothing: no event part.
function tidy(name, game) {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = String(name || "").trim();
  const g = String(game || "").trim();
  if (g) out = out.replace(new RegExp("^" + esc(g) + "\\b[\\s:–—-]*", "i"), "");
  out = out.replace(/\btwitch\s+drops\b/gi, " ").replace(/\s+/g, " ").replace(/^[\s:–—-]+|[\s:–—-]+$/g, "");
  return out;
}

function eventParts(cls, count, game) {
  if (!cls?.event?.name) return [];
  const multi = cls.events?.length > 1;
  const full = cls.full === true && (!multi || cls.events.every((e) => e.complete === true));
  if (multi && !full) return [];
  const name = (multi ? [...new Set(cls.events.map((e) => tidy(e.name, game)))] : [tidy(cls.event.name, game)])
    .filter(Boolean).join(" + ");
  if (!name) return [];
  const wave = !multi && cls.heldLabels?.filter(Boolean).join(" + ");
  // "COMPLETE 1/1" says nothing a one-item bundle does not already say.
  const suffix = full && count > 1 ? " COMPLETE " + count + "/" + count : "";
  return (wave ? [name + " " + wave, name] : [name])
    .filter((s) => !hasWebAddress(s) && (full || !/\b(?:all|complete)\b/i.test(s)))
    .map((s) => s + suffix);
}

// A named item shows its copies ("3× Artemis Skin") and they leave "+N more".
// Stable sort by tier only, so peers always retain their original order.
function titleFor(game, items, cls) {
  const names = new Map(); // name -> copies
  let count = 0;
  for (const item of items || []) {
    const qty = Math.floor(Number(item.qty));
    const copies = Number.isFinite(qty) && qty > 0 ? qty : 1;
    count += copies;
    const name = String(item.name || "").trim();
    if (name && !hasWebAddress(name)) names.set(name, (names.get(name) || 0) + copies);
  }
  if (!count || !game?.trim() || hasWebAddress(game)) throw new Error("No safe G2G game or items");
  const best = [...names.keys()].sort((a, b) => rank(a) - rank(b)).slice(0, 2)
    .map((name) => ({ copies: names.get(name), label: (names.get(name) > 1 ? names.get(name) + "× " : "") + name }));
  const size = count + (count === 1 ? " Item" : " Items");
  for (const event of [...eventParts(cls, count, game), ""]) {
    for (let n = best.length; n >= 0; n--) {
      const named = best.slice(0, n).reduce((m, b) => m + b.copies, 0);
      const more = count > named ? " +" + (count - named) + " more" : "";
      const list = n ? ": " + best.slice(0, n).map((b) => b.label).join(" + ") + more : "";
      const title = ["Twitch Drops", event, size + list, game.trim()].filter(Boolean).join(" | ");
      if (title.length <= TITLE_MAX) return assertNoWebAddress(title);
    }
  }
  // A game name by itself can exceed the budget. Never send a clipped name.
  return "Twitch Drops | " + size;
}

// `claimed`: the offer sells Drop Archive accounts, whose drops are claimed.
async function offerText(game, items, ual = require("./unclaimedAutoList"), catalog, { claimed = false } = {}) {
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
  const description = prose(ual.listingDescription(game, drops, "g2g", cls, { claimed }));
  return { title, description: assertNoWebAddress(description) };
}

module.exports = { TITLE_MAX, titleFor, offerText };
