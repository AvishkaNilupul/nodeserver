"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { caseArt } = require("./cases");
const { type, lines } = require("./type");
const colors = {
  tarkov: ["#ffe291", "#ffbc3e", "#ff9214"],
  overwatch: ["#ffedb3", "#ffad42", "#ff6b23"],
  siege: ["#d2f4ff", "#69caff", "#2487ff"],
  rust: ["#ffcd94", "#ff804e", "#fa4126"],
  universal: ["#d7fffa", "#61f1dc", "#24b5eb"],
};
const tiers = { legendary: "#ffb844", rare: "#6ac2ff", common: "#ced8cf" };
const cream = "#faf9f3";
const ink = "#0a1016";
const centered = { center: true };

function backdrop(theme, bg, y) {
  const [light, accent, dark] = colors[theme];
  return `<defs>
 <linearGradient id="count" x1="0" y1="0" x2=".25" y2="1">
 <stop stop-color="${light}"/><stop offset=".42" stop-color="${accent}"/><stop offset="1" stop-color="${dark}"/>
 </linearGradient>
 <linearGradient id="shade"><stop stop-color="${ink}" stop-opacity=".67"/><stop offset=".33" stop-color="${ink}" stop-opacity=".37"/><stop offset=".57" stop-color="${ink}" stop-opacity="0"/></linearGradient>
 <linearGradient id="cap" x2="0" y2="1"><stop offset=".23" stop-color="${ink}"/><stop offset="1" stop-color="${ink}" stop-opacity="0"/></linearGradient>
 <linearGradient id="foot" x2="0" y2="1"><stop stop-color="${ink}" stop-opacity="0"/><stop offset="1" stop-color="${ink}"/></linearGradient>
 </defs>
 <rect width="1024" height="1024" fill="${ink}"/>
 <image x="0" y="${y - 689}" width="1024" height="683" preserveAspectRatio="none" xlink:href="data:image/jpeg;base64,${bg}"/>
 <rect width="1024" height="${y}" fill="url(#shade)"/>
 <rect width="1024" height="190" fill="url(#cap)"/>
 <rect y="${y - 155}" width="1024" height="152" fill="url(#foot)"/>`;
}
function brand({ game, theme }, accent) {
  const split =
    theme === "tarkov"
      ? ["ESCAPE FROM", "TARKOV"]
      : theme === "siege" && /siege/i.test(game)
        ? ["RAINBOW SIX", /siege x$/i.test(game) ? "SIEGE X" : "SIEGE"]
        : null;
  const slash = `<path d="M49 81L61 49h14L63 81Zm21 0 12-32h14L84 81Z" fill="${accent}"/>`;
  if (split)
    return (
      slash +
      type(split[0], 108, 49, 380, 32, { face: "badge", track: 25, color: cream }) +
      type(split[1], 45, 96, 467, 119, { face: "display", track: 1, color: cream, stretch: 1.08 })
    );
  const options = { face: "display", track: 1, color: cream };
  const name =
    game.length <= 15 ? type(game, 45, 45, 565, 111, options) : lines(game, 45, 34, 565, 125, 101, options);
  return (
    name +
    `<g transform="translate(14 147) scale(.72)">${slash}</g><path d="M96 194H440" stroke="${accent}" stroke-width="4"/>`
  );
}
function badge(code, accent) {
  const color = code ? accent : "#ae86ff";
  const icon = code
    ? `<g transform="translate(672 53)" fill="none" stroke="${accent}" stroke-width="5"><circle cx="29" cy="14" r="11"/><path d="M21 22 2 41m4-4 7 7m-1-13 6 6"/></g>`
    : `<g transform="translate(670 55) scale(2.03)">
 <path fill="${color}" fill-rule="evenodd" d="M2 0H20V13L15 18H11L8 21H5V18H0V4ZM5 2V14H9V17L12 14H15L18 11V2Z"/>
 <path fill="#fff" d="M9 5H11V11H9ZM14 5H16V11H14Z"/></g>`;
  return (
    `<path fill="${code ? "#101b24" : "#140f25"}" fill-opacity=".95" d="M647 35H984V102L970 116H647Z"/>
 <path fill="${color}" d="M647 35H655V116H647Z"/>${icon}` +
    type(code ? "DIGITAL DELIVERY" : "TWITCH DROPS", 724, 59, 241, 33, { center: true, track: 1 })
  );
}
function ribbon(str, x, y, w, accent) {
  return (
    `<path d="M${x + 14} ${y}h${w - 14}l-14 52H${x}Z" fill="${accent}"/>` +
    type(str, x + 21, y + 14, w - 42, 24, { face: "badge", center: true, track: 8, color: ink })
  );
}
function hero(layout, accent) {
  const { total, unit, event, kind } = layout;
  const h = event ? 203 : 268;
  const y = event ? 217 : 251;
  const number = type(String(total), 42, y, 329, h, {
    face: "display",
    color: "url(#count)",
    center: true,
    track: 1,
    stretch: 1.1,
  });
  const unitText = type(unit, 49, y + h + 23, 309, event ? 57 : 76, {
    face: "display",
    track: 4,
    color: cream,
    center: true,
    stretch: 1.2,
  });
  if (event) {
    const date = [event.day, event.date].filter(Boolean).join("  /  ");
    return (
      number +
      unitText +
      ribbon(date || "REDEEMABLE", 43, 526, 406, accent) +
      type(event.headline, 49, 598, 910, 35, { track: 4 }) +
      type(event.sub, 49, 648, 916, 23, { track: 5, color: accent }) +
      type(event.warning, 40, 896, 944, 48, { ...centered, track: 3 }) +
      type(event.check, 40, 963, 944, 30, { ...centered, track: 4, color: accent })
    );
  }
  const status =
    kind === "unclaimed"
      ? "UNCLAIMED"
      : kind === "code"
        ? "REDEEMABLE"
        : total === 1
          ? "TWITCH DROP"
          : "DROP BUNDLE";
  return number + unitText + ribbon(status, 43, 641, 327, accent);
}

function card(x, y, w, h, accent, contents) {
  return `<g transform="translate(${x} ${y})">
 <path d="M0 0H${w}V${h - 13}l-13 13H0Z" fill="${accent}" opacity=".094"/>
 <path d="M0 2H${w}" stroke="${accent}" stroke-width="4"/>
 <path d="M1 3v18m${w - 2} -18v18" stroke="${accent}" opacity=".6" stroke-width="2"/>${contents}</g>`;
}

function tierCard(tile, i) {
  const color = tiers[tile.tier];
  return card(
    28 + 326 * i,
    742,
    316,
    239,
    color,
    type(String(tile.qty), 10, 49, 108, 82, { face: "display", center: true }) +
      `<g transform="translate(122 28) scale(.785)">${caseArt(tile.tier)}</g>` +
      type(tile.label, 15, 170, 286, 42, { center: true, color, track: 4 }),
  );
}

// Bound both remote reads and the number of artwork cells. The last cell
// counts every remaining copy. Never duplicate an image to pad a row.
function visibleTiles(tiles, limit) {
  if (tiles.length <= limit) return tiles;
  const rest = tiles.slice(limit - 1).reduce((sum, t) => sum + t.qty, 0);
  return [...tiles.slice(0, limit - 1), { rest }];
}
function rewardCard(tile, picture, x, y, w, h, accent, compact) {
  if (tile.rest)
    return card(
      x,
      y,
      w,
      h,
      accent,
      type("+" + tile.rest, 6, h * 0.19, w - 12, h * 0.36, { center: true, face: "display", color: accent }) +
        type("MORE", 5, h * 0.65, w - 10, h * 0.17, { center: true, track: 7 }),
    );
  const labelHeight = picture ? (compact ? 0 : Math.min(68, h * 0.36)) : h - 20;
  const imgHeight = h - labelHeight - (compact ? 18 : 30);
  const badge = tile.qty > 1;
  const chipWidth = Math.min(78, w * 0.38);
  const inset = badge ? chipWidth : 7;
  const content = picture
    ? `<image x="${inset}" y="10" width="${w - inset - 7}" height="${imgHeight}" preserveAspectRatio="xMidYMid meet" xlink:href="data:image/png;base64,${picture}"/>`
    : "";
  const label = labelHeight
    ? lines(
        (badge && !picture ? tile.qty + "X " : "") + tile.label,
        9,
        h - labelHeight - 10,
        w - 18,
        labelHeight,
        Math.min(34, h * 0.19),
        { center: true, track: 1 },
      )
    : "";
  const qty =
    badge && picture
      ? `<path d="M0 4h${chipWidth}l-9 32H0Z" fill="${accent}"/>` +
        type(tile.qty + "X", 3, 10, chipWidth - 16, 19, { center: true, color: ink })
      : "";
  return card(x, y, w, h, accent, content + label + qty);
}
async function thumbnail(ref, loadImage, sharp) {
  if (!ref) return "";
  try {
    const data = await loadImage(ref);
    if (!data) return "";
    const png = await sharp(data, { limitInputPixels: 25000000 })
      .resize(430, 280, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
    return png.toString("base64");
  } catch {
    return "";
  }
}
async function strip({ tiles, event, kind, namesOnly }, accent, loadImage, sharp) {
  if (tiles.every((t) => t.tier)) return tiles.map(tierCard).join("");
  const visible = visibleTiles(tiles, event ? 18 : 10);
  const cache = new Map();
  // Limit simultaneous downloads and decodes, even on large code bundles.
  for (let i = 0; i < visible.length; i += 4) {
    const batch = visible.slice(i, i + 4);
    for (const { ref } of batch) if (ref && !cache.has(ref)) cache.set(ref, thumbnail(ref, loadImage, sharp));
    await Promise.all(batch.map((t) => cache.get(t.ref)));
  }
  const pictures = await Promise.all(visible.map((t) => cache.get(t.ref)));
  if (kind === "code" && !namesOnly && !pictures.some(Boolean)) return "";
  const rows = visible.length > (event ? 6 : 5) ? 2 : 1;
  const cols = Math.ceil(visible.length / rows),
    gap = 10;
  const w = (968 - gap * (cols - 1)) / cols;
  const top = event ? 698 : 742;
  const h = ((event ? 174 : 239) - gap * (rows - 1)) / rows;
  return visible
    .map((tile, i) => {
      const row = Math.floor(i / cols);
      const count = Math.min(cols, visible.length - row * cols);
      const x = 28 + ((cols - count) / 2 + (i % cols)) * (w + gap);
      return rewardCard(tile, pictures[i], x, top + row * (h + gap), w, h, accent, event && rows === 2);
    })
    .join("");
}

async function render(layout, marketplace, { loadImage, writeCoverFile }, sharp) {
  const { theme, event, kind } = layout;
  if (!Object.hasOwn(colors, theme)) throw Error("Unknown cover theme");
  const accent = colors[theme][1];
  const bg = await fs.readFile(path.join(__dirname, theme + ".jpg"), "base64");
  const rewards = await strip(layout, accent, loadImage, sharp);
  if (!rewards) return "";
  const size = marketplace === "playerauctions" ? 1200 : 1024;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1024 1024" width="${size}" height="${size}">
 ${backdrop(theme, bg, event ? 692 : 731)}
 ${brand(layout, accent)}
 ${badge(kind === "code", accent)}
 ${hero(layout, accent)}
 ${rewards}
 </svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return writeCoverFile(png, "listing-" + theme + "-");
}
module.exports = { render, visibleTiles };
