"use strict";

// Cap height 100. The outlined Anton (display), Barlow Condensed ExtraBold
// (heading) and Barlow ExtraBold (badge) subsets ship with their OFL notices.
// No font installation or runtime requests for the Latin lettering.
const fonts = require("./letters.json");
const round = (n) => +n.toFixed(4);
function escapeXml(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function type(
  str,
  x,
  y,
  width,
  height,
  { face = "heading", color = "#fff", center = false, track = 3, stretch = 1 } = {},
) {
  const font = fonts[face];
  const letters = Array.from(
    str.toUpperCase().replace(/[−–—]/g, "-").replace(/[“”]/g, '"').replace(/×/g, "X"),
  );
  if (!letters.length) return "";
  if (!letters.every((c) => font[c])) {
    const size = Math.min(height * 1.3, width / (letters.length * 1.08));
    return `<text x="${center ? x + width / 2 : x}" y="${y + height / 2 + size * 0.35}" font-size="${size}" font-family="DejaVu Sans, sans-serif" font-weight="bold" text-anchor="${center ? "middle" : "start"}" fill="${color}">${escapeXml(letters.join(""))}</text>`;
  }
  let advance = 0;
  const paths = letters.map((c) => {
    const [step, d] = font[c];
    const path = d ? `<path transform="translate(${round(advance)} 0)" d="${d}"/>` : "";
    advance += step + track;
    return path;
  });
  const natural = advance - track;
  const sx = Math.min(width / natural, (height / 100) * stretch),
    sy = Math.min(height / 100, sx * 1.4);
  const tx = x + (center ? (width - natural * sx) / 2 : 0),
    ty = y + (height - sy * 100) / 2;
  return `<g transform="translate(${round(tx)} ${round(ty)}) scale(${round(sx)} ${round(sy)})" fill="${color}">${paths.join("")}</g>`;
}

// Keep long game names and reward captions intact. Split at the most
// balanced word boundary before shrinking the lettering to fit the box.
function lines(str, x, y, w, h, maxHeight, options) {
  const words = str.split(" ");
  const two = words.length > 1 && str.length * maxHeight * 0.7 > w * 1.08;
  if (!two) {
    const size = Math.min(h, maxHeight);
    return type(str, x, y + (h - size) / 2, w, size, options);
  }
  const middle = str.length / 2;
  let index = 1;
  for (let i = 2; i < words.length; i++) {
    if (
      Math.abs(words.slice(0, i).join(" ").length - middle) <
      Math.abs(words.slice(0, index).join(" ").length - middle)
    )
      index = i;
  }
  const size = Math.min(maxHeight, h * 0.425);
  return (
    type(words.slice(0, index).join(" "), x, y + h / 2 - size - h * 0.045, w, size, options) +
    type(words.slice(index).join(" "), x, y + h / 2 + h * 0.045, w, size, options)
  );
}
module.exports = { type, lines };
