// Code shop — cover image of a product (docs/code-shop/03-MARKETS.md, cover.js).
//
// Reuses the promo cover generator (utils/setImage.buildPromoCoverImage) with
// the product's reward images as tiles, in slot order. That generator reads a
// tile only from an https URL or a path under public/, and it CYCLES through
// whatever it loaded, so every tile position gets an explicit image here: a
// slot without an image, and every spare tile of the grid, gets one filler
// tile (the slot count big, "CODES" small) instead of a repeat of the rewards.
//
// The filler is written under public/ only for the render and deleted in
// `finally`, whatever the render does. The cover file the generator returns is
// the CALLER's to delete (publish.js does it in its own `finally`).

const crypto = require("crypto");
const fsp = require("fs/promises");
const path = require("path");
const { COVER_FALLBACK } = require("./textGuard");

const PUBLIC_DIR = path.join(__dirname, "..", "..", "public");
// Rewards past the first 18 are cut for either shape.
const MAX_TILES = 18;
const FILLER_PX = 512;
const PURPLE = "#7c3aed";

// Pure. How many columns and rows of tiles a product of n slots gets.
//   n <= 4  -> 2 x 2
//   n <= 12 -> 2 rows, ceil(n / 2) columns
//   else    -> 3 rows, min(6, ceil(n / 3)) columns (18 tiles at most)
function gridFor(n) {
  const k = Math.max(0, Math.floor(Number(n) || 0));
  if (k <= 4) return { cols: 2, rows: 2 };
  if (k <= 12) return { cols: Math.ceil(k / 2), rows: 2 };
  return { cols: Math.min(6, Math.ceil(k / 3)), rows: 3 };
}

// Score the same text bands and cards the square generator will render.
function squareGridFor(n, texts = {}) {
  const { promoCoverText, promoSquareLayout } = require("../setImage");
  const { titleLines, serviceText, bullets } = promoCoverText({
    title: texts.coverTitle, serviceText: texts.coverServiceText, bullets: texts.coverBullets,
  });
  const count = Math.min(MAX_TILES, Math.max(0, Math.floor(Number(n) || 0)));
  const candidates = [];
  for (let cols = 2; cols <= 6; cols++) {
    for (let rows = 2; rows <= 6; rows++) {
      const spare = cols * rows - count;
      if (spare < 0) continue;
      const { cardW } = promoSquareLayout({
        cols, rows, titleLineCount: titleLines.length, hasService: !!serviceText, bulletCount: bullets.length,
      });
      candidates.push({ cols, rows, cardW, spare });
    }
  }
  candidates.sort((a, b) => b.cardW - a.cardW || a.spare - b.spare || a.rows - b.rows);
  const { cols, rows } = candidates[0];
  return { cols, rows };
}

// A tile the generator can actually read: an https URL, or an absolute path
// under public/ ("/img/x.png" — never "//host/x", which is a URL).
function tileRef(image) {
  const s = typeof image === "string" ? image.trim() : "";
  if (/^https:\/\//i.test(s)) return s;
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  return "";
}

const isBlank = (v) => typeof v !== "string" || !v.trim();

function fillerSvg(n) {
  const big = String(n);
  // Shrink the number as it grows so "18" fits as well as "3".
  const bigPx = big.length > 1 ? 230 : 280;
  const word = n === 1 ? "CODE" : "CODES";
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    FILLER_PX +
    '" height="' +
    FILLER_PX +
    '">' +
    '<rect width="100%" height="100%" rx="64" fill="' +
    PURPLE +
    '"/>' +
    '<text x="50%" y="300" font-family="Arial, sans-serif" font-weight="800" font-size="' +
    bigPx +
    '" fill="#ffffff" text-anchor="middle">' +
    big +
    "</text>" +
    '<text x="50%" y="400" font-family="Arial, sans-serif" font-weight="700" font-size="72" ' +
    'letter-spacing="8" fill="#ede9fe" text-anchor="middle">' +
    word +
    "</text>" +
    "</svg>"
  );
}

function createCover(deps = {}) {
  const setImage = () => (typeof deps.setImage === "function" ? deps.setImage() : require("../setImage"));
  const sharp = () => deps.sharp || require("sharp");

  function fillerName() {
    const name = "_tile_" + crypto.randomBytes(8).toString("hex") + ".png";
    return { file: path.join(PUBLIC_DIR, name), ref: "/" + name };
  }

  // -> path of the cover file (caller deletes it). Throws when no slot has an
  // image (a cover of nothing but fillers says nothing about the product), and
  // when the cover title or service text is empty: the generator would put its
  // farming-service default on a code bundle's picture.
  async function build(product, opts = {}) {
    const p = product || {};
    const slots = Array.isArray(p.slots) ? p.slots : [];
    const texts = p.texts || {};
    if (isBlank(texts.coverTitle)) throw new Error("the cover title is empty: " + COVER_FALLBACK);
    if (isBlank(texts.coverServiceText)) throw new Error("the cover service text is empty: " + COVER_FALLBACK);
    const n = slots.length;
    const square = opts?.square === true;
    const { cols, rows } = square ? squareGridFor(n, texts) : gridFor(n);
    const total = cols * rows;
    const current = await require("./tiktok").images(deps, slots);
    const images = slots.slice(0, MAX_TILES).map((s) => tileRef(current.get(s.slotKey) || (/:tiktok-/.test(s.slotKey) ? "" : s.image)));
    if (!images.some(Boolean)) throw new Error("no item images for the cover");

    let filler = null;
    try {
      if (images.length < total || images.some((x) => !x)) {
        // Named before it is written, so `finally` also removes a half-written file.
        filler = fillerName();
        const png = await sharp()(Buffer.from(fillerSvg(n), "utf8")).png().toBuffer();
        await fsp.writeFile(filler.file, png);
      }
      const itemImages = [];
      for (let i = 0; i < total; i++) itemImages.push(images[i] || filler.ref);
      return await setImage().buildPromoCoverImage({
        title: texts.coverTitle,
        serviceText: texts.coverServiceText,
        bullets: Array.isArray(texts.coverBullets) ? texts.coverBullets : [],
        itemImages,
        twitchTiles: false,
        square,
        cols,
        rows,
      });
    } finally {
      if (filler) await fsp.unlink(filler.file).catch(() => {});
    }
  }

  return { build };
}

module.exports = { createCover, gridFor, squareGridFor, MAX_TILES, PUBLIC_DIR };
