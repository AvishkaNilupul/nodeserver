const test = require("node:test");
const assert = require("node:assert/strict");
const { defaultTexts } = require("../utils/codeShop/texts");

const texts = (display, day, labels, group = "429:16479", extra = {}) => defaultTexts({
  slots: labels.map((label, i) => ({ label, slotKey: `${group}:hash${i}:1` })),
  guide: { displayName: display, accountWord: display, howTo: ["1. Redeem."], goodToKnow: [], deliveryHelp: "Redeem.", ...extra },
  eventStarts: [new Date(day + "T12:00:00Z")], useBy: new Date("2027-02-20T00:00:00Z"), now: Date.parse("2027-01-01"),
});
const POUCHES = ["Blessing Pouch x1 (30 min)", "Blessing Pouch x1 (60 min)", "Blessing Pouch x3 (120 min)"];
const AZUR = (x) => ["3,000 Uni", x, "3 Sophisticated Starlink Cards", "3 Rare Starlink Cards"];

// The six offers retitled on 2027-01-01.
const SIX = [
  ["Dokkaebi World", "2026-12-30", POUCHES, "Dokkaebi World | 3 Redeem Codes | Blessing Pouch x1 (30 min) + Blessing Pouch x1 (60 min) + Blessing Pouch x3 (120 min) | Event 30 Dec 2026"],
  ["Azur Promilia", "2026-11-26", AZUR("10 Pure Veinstones"), "Azur Promilia | 4 Redeem Codes | 3,000 Uni + 10 Pure Veinstones + 3 Sophisticated Starlink Cards + 3 Rare Starlink Cards | Event 26 Nov 2026"],
  ["Azur Promilia", "2026-12-02", AZUR("10 Common Dendrites"), "Azur Promilia | 4 Redeem Codes | 3,000 Uni + 10 Common Dendrites + 3 Sophisticated Starlink Cards + 3 Rare Starlink Cards | Event 2 Dec 2026"],
  ["Azur Promilia", "2026-12-17", AZUR("10 Common Veinstones"), "Azur Promilia | 4 Redeem Codes | 3,000 Uni + 10 Common Veinstones + 3 Sophisticated Starlink Cards + 3 Rare Starlink Cards | Event 17 Dec 2026"],
  ["Overwatch 2", "2026-10-11", ["Prost Spray", "Purrfect Afternoon Spray", "Skal Spray", "Banana Cat Spray", "Autumn Vibes Name Card"],
    "Overwatch 2 | 5 Redeem Codes | Prost Spray + Purrfect Afternoon Spray + Skal Spray + Banana Cat Spray + Autumn Vibes Name Card | Event 11 Oct 2026"],
  ["Overwatch 2", "2026-12-04", ["200 Cheer Event Currency Icon_DAY 3", "World Finals Guangzhou 2026 Day Icon", "100 Competitive Points", "OWCS home Junker Queen Skin", "OWCS Away Junker Queen Skin", "World Finals Guangzhou 2026 Name Card", "Esports Loot Box (Event 4 Dec 2026)"],
    "Overwatch 2 | 7 Redeem Codes | OWCS Home + Away Junker Queen Skin + Esports Loot Box + 200 Cheer + Day Icon + 100 Competitive Points + Name Card | Event 4 Dec"],
];

test("an event bundle names every item instead of + more", () => {
  for (const [display, day, labels, title] of SIX) {
    const t = texts(display, day, labels);
    assert.equal(t.title, title);
    assert.ok(t.title.length <= 160);
    for (const l of labels) assert.ok(t.description.includes("- " + l), "the description keeps the full name");
  }
});

test("both farms name the same rewards the same way", () => {
  assert.equal(texts("Dokkaebi World", "2026-12-30", POUCHES, "429:chzzk-2300").title, SIX[0][3]);
});

test("Overwatch's own text path uses the rule too", () => {
  const [d, day, labels, title] = SIX[5];
  assert.equal(texts(d, day, labels, "12:15375", { owCodes: true }).title, title);
});

test("a title that already names everything is unchanged, and other sources keep theirs", () => {
  assert.equal(texts("Azur Promilia", "2026-12-17", ["3,000 Uni", "10 Common Crystal Veins"]).title,
    "Azur Promilia | 2 Codes Bundle | Event 17 Dec 2026 | 3,000 Uni + 10 Common Crystal Veins | Redeem Codes | Instant Auto Delivery");
  assert.match(texts("Dokkaebi World", "2026-12-30", POUCHES, "429:arena-5").title, /\+ more/);
});

test("the event date stays, and a very large bundle still fits", () => {
  const a = texts("Dokkaebi World", "2026-12-16", POUCHES).title, b = texts("Dokkaebi World", "2026-12-22", POUCHES).title;
  assert.notEqual(a, b);
  const big = texts("Overwatch 2", "2026-12-06", ["Junker Queen", "Shion", "D.Mon"].flatMap((h) => [`OWCS Home ${h} Skin`, `OWCS Away ${h} Skin`])
    .concat(Array.from({ length: 8 }, (_, i) => `A Long Spray Name Number ${i}`))).title;
  assert.ok(big.length <= 160 && / \+ more/.test(big) && big.includes("Event 6 Dec 2026") && big.includes("Home + Away Junker Queen Skin"), big);
  const oneSide = texts("Overwatch 2", "2026-12-06", ["OWCS Home Shion Skin", ...Array.from({ length: 7 }, (_, i) => `A Long Spray Name Number ${i}`)]).title;
  assert.ok(!oneSide.includes("Away"));
});

test("plain watch rewards read as one short line", () => {
  const five = [15, 30, 60, 90, 120].map((m) => `Reward for watching a total of ${m} min`);
  assert.equal(texts("Petit Planet", "2026-12-22", five, "9274125:chzzk-2260").title,
    "Petit Planet | 5 Redeem Codes | Watch Rewards 15 + 30 + 60 + 90 + 120 min | Event 22 Dec 2026 | Instant Auto Delivery");
});
