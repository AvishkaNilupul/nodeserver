"use strict";
const path = require("node:path");
const { type } = require("../listingArt/type");

// Only reviewed, static copy and art filenames enter the cover. Keep all
// typography inside the square marketplace thumbnail's safe area.
async function render(p) {
  const sharp = require("sharp");
  const accent = p.art === "warships" ? "#ffd083" : "#dcff7a";
  const dates = require("./giveaways").dates(p);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">
    <defs><linearGradient id="shade" x2="0" y2="1">
      <stop stop-color="#030e1d" stop-opacity=".84"/>
      <stop offset=".32" stop-color="#030e1d" stop-opacity="0"/>
      <stop offset=".55" stop-color="#030e1d" stop-opacity="0"/>
      <stop offset=".8" stop-color="#030e1d" stop-opacity=".92"/>
      <stop offset="1" stop-color="#030e1d"/>
    </linearGradient></defs>
    <rect width="1024" height="1024" fill="url(#shade)"/>
    ${type(p.game, 55, 58, 914, 110, { center: true, face: "display" })}
    <rect x="307" y="644" rx="8" width="410" height="65" fill="${accent}"/>
    ${type(p.badge, 321, 662, 382, 29, { face: "badge", center: true, color: "#071828" })}
    ${type(p.banner, 53, 746, 918, 116, { center: true, face: "display" })}
    ${type(p.caption, 60, dates ? 888 : 905, 904, 40, { center: true, color: accent, track: 5 })}
    ${dates ? type("REDEEM BY " + dates.redeemBy, 60, 949, 904, 31, { center: true, track: 6 }) : ""}
  </svg>`;
  const file = p.art === "universal" ? path.join(__dirname, "../listingArt/universal.jpg") :
    path.join(__dirname, "../../public/img/packs", p.art + ".jpg");
  return sharp(file)
    .resize(1024, 1024).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
}
module.exports = { render };
