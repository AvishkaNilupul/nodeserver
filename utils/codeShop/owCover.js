"use strict";
const { createHash } = require("node:crypto");
const palette = ["#65e4cb", "#ffb54c", "#86b5ff", "#ff8a98", "#d6a9ff", "#d5ec61", "#ff955c", "#7fe2fa"];
const ink = "#0a162b";
const esc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Labels and dates are the same public strings the offer uses. Never render
// raw event titles, image URLs or the names of inventory sources.
function layout(product) {
  const labels = product.slots.map((s) => s.label);
  const date =
    String(product.texts.title)
      .match(/\bEvents? ([^|]+)\|/)?.[1]
      .trim() ||
    String(product.texts.description).match(/^EVENTS?: ([^\n]+)/m)?.[1] ||
    "";
  const days = [...new Set(labels.map((s) => s.match(/(?:^|[ _])DAY\s*(\d+(?:&\d+)?)/i)?.[1]).filter(Boolean))];
  const day = days.length === 1 ? "DAY " + days[0] : "";
  const heroes = [
    ...new Set(labels.map((s) => s.match(/^(?:OWCS )?(?:Home|Away) (.+?) Skin$/i)?.[1]).filter(Boolean)),
  ];
  const skins = labels.filter((s) => /\bskin\b/i.test(s)).length;
  const boxes = labels.filter((s) => /loot box/i.test(s)).length;
  const sprays = labels.filter((s) => /\bspray\b/i.test(s)).length;
  const highlights = [
    skins && skins + " SKIN" + (skins > 1 ? "S" : ""),
    boxes && boxes + " LOOT BOX" + (boxes > 1 ? "ES" : ""),
    !skins && sprays && sprays + " SPRAY" + (sprays > 1 ? "S" : ""),
    !skins && labels.some((s) => /name ?card/i.test(s)) && "NAME CARD",
  ].filter(Boolean);
  const headline = (
    heroes.length === 1
      ? heroes[0]
      : heroes.length > 1
        ? highlights.join(" + ")
        : highlights.slice(0, 2).join(" + ") || labels[0]
  ).toUpperCase();
  const sub = (
    heroes.length > 1
      ? heroes.join(" / ")
      : heroes.length
        ? highlights.join("  /  ")
        : labels.some((s) => /competitive points/i.test(s))
          ? "COMPETITIVE POINTS + MORE"
          : "BATTLE.NET REDEMPTION"
  ).toUpperCase();
  const color = day ? palette[Number(days[0][0]) - 1] : null;
  const accent =
    color ||
    palette[
      createHash("sha256")
        .update(date + labels.length)
        .digest()[0] % palette.length
    ];
  return { day, date: date.toUpperCase(), headline, sub, accent };
}

async function build(product, images, { loadImage, writeCoverFile }, sharp) {
  const { day, date, headline, sub, accent } = layout(product);
  const n = product.slots.length;
  function type(x, y, text, max, size, color = "#fff", anchor = "start") {
    const str = text.length > 38 ? text.slice(0, 35) + "..." : text;
    const px = Math.min(size, Math.floor(max / (str.length * 0.756)));
    return (
      '<text x="' +
      x +
      '" y="' +
      y +
      '" font-family="DejaVu Sans, sans-serif" font-size="' +
      px +
      '" font-weight="bold" text-anchor="' +
      anchor +
      '" fill="' +
      color +
      '">' +
      esc(str) +
      "</text>"
    );
  }
  const chosen = images
    .map((url, i) => ({ url, label: product.slots[i].label }))
    .sort((a, b) => rank(b.label) - rank(a.label));
  function rank(label) {
    return /skin/i.test(label) ? 2 : /loot box/i.test(label) ? 1 : 0;
  }
  const rows = chosen.length > 12 ? 4 : chosen.length > 6 ? 3 : chosen.length > 3 ? 2 : 1;
  const cols = Math.ceil(chosen.length / rows),
    gap = 10,
    w = Math.floor((936 - (cols - 1) * gap) / cols),
    h = Math.floor((486 - (rows - 1) * gap) / rows);
  let tiles = "";
  const overlays = [];
  const cache = new Map();
  for (let i = 0; i < chosen.length; i++) {
    const { url } = chosen[i];
    const count = Math.min(cols, chosen.length - Math.floor(i / cols) * cols);
    const x = Math.floor((1024 - count * w - (count - 1) * gap) / 2) + (i % cols) * (w + gap),
      y = 351 + Math.floor(i / cols) * (h + gap);
    tiles +=
      '<rect x="' +
      x +
      '" y="' +
      y +
      '" width="' +
      w +
      '" height="' +
      h +
      '" rx="12" fill="#20344e" stroke="#405571" stroke-width="2"/>';
    if (url && !cache.has(url)) {
      const raw = await loadImage(url);
      const input =
        raw &&
        (await sharp(raw, { limitInputPixels: 20000000 })
          .resize(w - 12, h - 10, { fit: "contain", background: "#00000000" })
          .png()
          .toBuffer()
          .catch(() => null));
      cache.set(url, input);
    }
    if (cache.get(url)) overlays.push({ input: cache.get(url), left: x + 6, top: y + 5 });
    else {
      const words = String(chosen[i].label)
        .replace(/ *\(Event .+?\)$/i, "")
        .toUpperCase()
        .split(" ");
      const split = words.length > 1 ? Math.ceil(words.length / 2) : 1;
      const a = words.slice(0, split).join(" "),
        b = words.slice(split).join(" ");
      tiles +=
        type(x + 18, y + h * 0.26, String(i + 1).padStart(2, "0"), w - 36, Math.min(33, h / 5), accent) +
        type(x + 18, y + h * 0.57, a, w - 36, Math.min(48, h / 4)) +
        type(x + 18, y + h * 0.83, b, w - 36, Math.min(41, h / 5), accent);
    }
  }

  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">' +
    '<rect width="1024" height="1024" fill="' +
    ink +
    '"/><path d="M0 0H1024V109H0Z" fill="' +
    accent +
    '"/>' +
    '<path d="M642 0H1024V109H604Z" fill="#132641"/>' +
    type(40, 76, "OVERWATCH 2", 538, 62, ink) +
    type(982, 73, n + (n === 1 ? " CODE" : " CODES"), 332, 54, "#fff", "end") +
    type(42, 187, date || "REDEEM CODES", day ? 633 : 932, 78, accent) +
    type(982, 184, day, 286, 66, "#fff", "end") +
    type(42, 267, headline, 940, 82) +
    type(46, 320, sub, 924, 41, "#bcd1ea") +
    tiles +
    '<rect x="42" y="867" width="940" height="5" fill="' +
    accent +
    '"/>' +
    type(512, 931, n === 1 ? "ONE CODE PER ACCOUNT" : "ONE BUNDLE PER ACCOUNT", 938, 52, "#fff", "middle") +
    type(512, 986, "CHECK PRIOR REWARDS BEFORE BUYING", 938, 36, accent, "middle") +
    "</svg>";
  const base = sharp(Buffer.from(svg));
  return writeCoverFile(await (overlays.length ? base.composite(overlays) : base).png().toBuffer(), "reward-set-");
}
module.exports = { layout, build };
