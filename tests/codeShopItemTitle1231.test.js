const test = require("node:test");
const assert = require("node:assert/strict");
const { defaultTexts } = require("../utils/codeShop/texts");
const { guideFor } = require("../utils/codeShop/games");

const guide = guideFor("930011") || require("../utils/codeShop/games").GAMES?.["930011"];
const at = [new Date("2026-12-09T12:00:00Z")];
const texts = (labels, eventStarts = at) => defaultTexts({ slots: labels.map((label) => ({ label })), guide, eventStarts, useBy: new Date("2027-01-10T00:00:00Z"), now: +new Date("2026-12-10") });
const TWO = "Bundle 2 - TW Ninja Wheels + TW Dune Racer Decal + Lime Ballistic GE", THREE = "Bundle 3 - Black Scn-Ln Decal + Crimson Big Splash GE + TW Ballistic GE";

test("a Rocket League bundle names all its items in the title, the event date only if it fits", () => {
  const t = texts([TWO, THREE]);
  assert.equal(t.title, "Rocket League | 2 Redeem Codes | TW Ninja Wheels + TW Dune Racer Decal + Lime Ballistic GE + Black Scn-Ln Decal + Crimson Big Splash GE + TW Ballistic GE");
  assert.ok(t.title.length <= 160);
  for (const line of [TWO, THREE]) assert.ok(t.description.includes("- " + line), "the description keeps each code's line");
  assert.match(t.description, /EVENT: 9 December 2026/);
  assert.equal(texts(["Bundle 2 - A Wheels + B Decal", "Bundle 3 - C Decal"]).title,
    "Rocket League | 2 Redeem Codes | A Wheels + B Decal + C Decal | Event 9 Dec 2026 | Instant Auto Delivery");
});

test("items too long for a title fall back to the short form; one code keeps its old title", () => {
  const long = (n) => `Bundle ${n} - Long Item ${n} + Second Quite Long Item Name ${n} + Third Quite Long Item Name ${n} + Fourth Item ${n}`;
  const t = texts([long(2), long(3)]);
  assert.ok(t.title.length <= 160);
  assert.match(t.title, /^Rocket League \| 2 Codes Bundle \| Event 9 Dec 2026 \| Bundle 2 - .*more/);
  assert.match(texts([TWO]).title, /^Rocket League \| Event 9 Dec 2026 \| Bundle 2 - TW Ninja Wheels/);
});
