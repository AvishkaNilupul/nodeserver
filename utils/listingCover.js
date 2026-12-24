"use strict";

// Only public display fields cross into the artwork. No listing writes or
// inventory lookups. The publisher owns the returned temporary file.
const clean = (value) =>
  String(value || "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
function themeFor(game) {
  const g = clean(game).replace(/[™®]/g, "");
  if (/^escape from tarkov$/i.test(g)) return "tarkov";
  if (/^overwatch(?: 2)?$/i.test(g)) return "overwatch";
  if (/^(?:(?:tom clancy['’]s )?rainbow six(?:[: ]+siege(?: x)?)?|r6s?)$/i.test(g)) return "siege";
  if (/^rust$/i.test(g)) return "rust";
  return "universal";
}

function dropLayout(set, kind) {
  if (!["claimed", "unclaimed"].includes(kind) || !Array.isArray(set?.items) || !set.items.length)
    return null;
  const games = new Set(set.items.map((i) => clean(i?.game).toLowerCase()).filter(Boolean));
  const game = clean(set.coverGame) || clean(set.items[0]?.game) || clean(set.game);
  if (!game || game.length > 160) return null;
  const theme = themeFor(game);
  // Twitch and the marketplace can name the same game differently.
  for (const g of games) {
    if (g !== game.toLowerCase() && (theme === "universal" || themeFor(g) !== theme)) return null;
  }
  const byName = new Map();
  let total = 0;
  for (const item of set.items) {
    const label = clean(item?.name),
      ref = clean(item?.image);
    const qty = Number(item?.qty ?? 1);
    if ((!label && !ref) || label.length > 300 || !Number.isSafeInteger(qty) || qty <= 0) return null;
    total += qty;
    const key = JSON.stringify([label.toLowerCase(), ref]);
    if (byName.has(key)) byName.get(key).qty += qty;
    else byName.set(key, { label: label || "Reward", qty, ref });
  }
  if (!Number.isSafeInteger(total)) return null;
  let tiles = Array.from(byName.values());
  const cases = theme === "tarkov" && !!require("./tarkovBundle").caseTitle(set.items);
  if (cases) {
    // Use the same tier check as the offer title. Never infer dates or a ratio.
    tiles = ["Legendary", "Rare", "Common"].map((label) => ({
      label,
      tier: label.toLowerCase(),
      qty: tiles
        .filter((t) => t.label.toLowerCase() === label.toLowerCase())
        .reduce((sum, t) => sum + t.qty, 0),
    }));
  }
  const noun = cases ? "CASE" : tiles.every((t) => /\bpacks?\b/i.test(t.label)) ? "PACK" : "ITEM";
  return { theme, game, kind, total, unit: noun + (total === 1 ? "" : "S"), tiles };
}

function codeLayout(product, refs) {
  const game = clean(product?.texts?.coverTitle).replace(/\s+code bundle$/i, "");
  const slots = product?.slots;
  if (
    !game ||
    game.length > 160 ||
    !Array.isArray(slots) ||
    !slots.length ||
    slots.length !== refs?.length ||
    !refs.some(Boolean)
  )
    return null;
  const ow = String(product.gameNo) === "12" || themeFor(game) === "overwatch";
  const tiles = slots.map((s, i) => ({ label: clean(s.label), qty: 1, ref: refs[i] }));
  if (tiles.some((t) => !t.label || t.label.length > 300)) return null;
  let event;
  if (ow) {
    const { date, day, headline, sub } = require("./codeShop/owCover").layout(product);
    event = {
      date: clean(date),
      day: clean(day),
      headline: clean(headline),
      sub: clean(sub),
      warning: slots.length === 1 ? "ONE CODE PER ACCOUNT" : "ONE BUNDLE PER ACCOUNT",
      check: "CHECK PRIOR REWARDS BEFORE BUYING",
    };
    const rank = (t) => (/skin/i.test(t.label) ? 2 : /loot ?box/i.test(t.label) ? 1 : 0);
    tiles.sort((a, b) => rank(b) - rank(a));
  }
  // Each slot is one redeem code, even if its label describes many rewards.
  return {
    theme: ow ? "overwatch" : themeFor(game),
    game,
    kind: "code",
    total: slots.length,
    unit: slots.length === 1 ? "CODE" : "CODES",
    tiles,
    event,
  };
}

async function buildSetCover(set, { marketplace = "eldorado", kind, showTotal = false } = {}) {
  const setImage = require("./setImage");
  try {
    const layout = dropLayout(set, kind);
    if (layout)
      return await require("./listingArt/render").render(layout, marketplace, setImage, require("sharp"));
  } catch {
    // Image URLs can include signed parameters. Do not log the input or error.
    console.warn("[listing-cover] using original drop grid after render failure");
  }
  return setImage.buildSetGridImage(set, { showTotal });
}

async function buildCodeCover(
  product,
  images,
  { marketplace = "eldorado", setImage = require("./setImage"), sharp = require("sharp") } = {},
) {
  if (
    !["eldorado", "playerauctions", "digiseller"].includes(marketplace) ||
    !setImage?.loadImage ||
    !setImage?.writeCoverFile
  )
    return "";
  const layout = codeLayout(product, images);
  if (!layout) return "";
  // Plati has no older cover of its own to fall back to: when no item picture
  // can be loaded, its tiles carry the item names.
  if (marketplace === "digiseller") layout.namesOnly = true;
  // createCover catches errors and retains the original market-specific fallback.
  return require("./listingArt/render").render(layout, marketplace, setImage, sharp);
}
module.exports = { buildSetCover, buildCodeCover, dropLayout, codeLayout };
