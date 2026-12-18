"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const cover = require("../utils/listingCover");
const setImage = require("../utils/setImage");
const { visibleTiles } = require("../utils/listingArt/render");
const { createCover } = require("../utils/codeShop/cover");

const sample = (game, qty = 1) => ({ items: [{ name: "Snow", game, qty }] });
const cases = (n) => ({
  items: ["Common", "Legendary", "Rare"].map((name, i) => ({
    name,
    game: "Escape from Tarkov",
    qty: [4, 2, 3][i] * n,
  })),
});
const codeProduct = () => ({
  gameNo: "12",
  texts: {
    title: "Overwatch 2 | 2 Codes | Event 6 Dec 2026 | Instant Delivery",
    coverTitle: "Overwatch 2 Code Bundle",
    coverServiceText: "2 Redeem Codes",
  },
  slots: [
    { label: "Loot Box DAY 5", slotKey: "12:private:1", image: "/box.png", nameRaw: "private" },
    {
      label: "OWCS Home Example Skin",
      slotKey: "12:private:2",
      image: "/skin.png",
      campaignTitle: "private",
    },
  ],
});
test("Exact game themes, safe aliases and unknown titles", () => {
  for (const [name, theme] of [
    ["Escape from Tarkov", "tarkov"],
    ["Escape from Tarkov: Arena", "universal"],
    ["Overwatch", "overwatch"],
    ["Overwatch 2", "overwatch"],
    ["Tom Clancy’s Rainbow Six Siege", "siege"],
    ["R6", "siege"],
    ["Rust", "rust"],
    ["Rusty Lake", "universal"],
  ]) {
    assert.equal(cover.dropLayout(sample(name), "unclaimed").theme, theme);
  }
  const set = sample("Overwatch");
  set.coverGame = "Overwatch 2";
  assert.equal(cover.dropLayout(set, "claimed").theme, "overwatch");
  set.items.push(...sample("Rust").items);
  assert.equal(cover.dropLayout(set, "claimed"), null);
  assert.equal(cover.dropLayout(sample("Rust", 2.5), "claimed"), null);
});
test("Case totals and tiers follow every bundle size, order and key", () => {
  for (let n = 1; n <= 7; n++) {
    const set = cases(n);
    const before = cases(n);
    const layout = cover.dropLayout(set, "unclaimed");
    assert.equal(layout.total, 9 * n);
    assert.equal(layout.unit, "CASES");
    assert.deepEqual(
      layout.tiles.map((t) => [t.tier, t.qty]),
      [
        ["legendary", 2 * n],
        ["rare", 3 * n],
        ["common", 4 * n],
      ],
    );
    assert.deepEqual(set, before);
  }
  const set = cases(1);
  set.items[0].itemKey = "common|escape from tarkov: arena";
  assert.equal(cover.dropLayout(set, "unclaimed").unit, "ITEMS");
  set.items[0].name = "Special";
  assert.equal(cover.dropLayout(set, "unclaimed").tiles[0].label, "Special");
});
test("Cards count copies, while overflow includes only the hidden quantity", () => {
  const items = Array.from({ length: 13 }, (_, i) => ({
    game: "Rainbow Six Siege",
    name: `Pack ${i}`,
    qty: i + 1,
  }));
  items.push({ ...items[0] });
  const model = cover.dropLayout({ items }, "unclaimed");
  assert.equal(model.unit, "PACKS");
  assert.equal(model.total, 92);
  assert.equal(model.tiles[0].qty, 2);
  const last = visibleTiles(model.tiles, 10);
  assert.equal(last.length, 10);
  assert.equal(last[9].rest, 10 + 11 + 12 + 13);
  assert.equal(
    last.reduce((sum, t) => sum + (t.qty || t.rest), 0),
    model.total,
  );
});
test("Codes use public labels, event and redemption rules, with images still paired after sorting", () => {
  const p = codeProduct();
  const layout = cover.codeLayout(p, ["first", "second"]);
  assert.equal(layout.unit, "CODES");
  assert.equal(layout.total, 2);
  assert.equal(layout.tiles[0].ref, "second");
  assert.equal(layout.event.date, "6 DEC 2026");
  assert.equal(layout.event.day, "DAY 5");
  assert.equal(layout.event.warning, "ONE BUNDLE PER ACCOUNT");
  assert.equal(layout.event.check, "CHECK PRIOR REWARDS BEFORE BUYING");
  assert.doesNotMatch(JSON.stringify(layout), /private/i);
  assert.equal(p.slots[0].label, "Loot Box DAY 5");
  p.slots.pop();
  assert.equal(cover.codeLayout(p, ["first"]).event.warning, "ONE CODE PER ACCOUNT");
  p.gameNo = "99";
  p.texts.coverTitle = "Unlisted Game (EU) Code Bundle";
  p.slots[0].label = "500 Tokens + 5 rewards";
  const other = cover.codeLayout(p, ["tile"]);
  assert.equal(other.total, 1);
  assert.equal(other.game, "Unlisted Game (EU)");
  assert.equal(other.unit, "CODE");
  assert.equal(other.event, undefined);
  assert.equal(cover.codeLayout(p, []), null);
});

async function fileCheck(file, theme, size) {
  try {
    assert.ok(path.basename(file).startsWith(`listing-${theme}-`));
    const img = await sharp(file).metadata();
    assert.equal(img.width, size);
    assert.equal(img.height, size);
    assert.ok((await fs.stat(file)).size <= 1024 * 1024);
    assert.equal(path.extname(file), img.format === "jpeg" ? ".jpg" : ".png");
  } finally {
    if (file) await fs.unlink(file);
  }
}
test("Render actual full-size covers for all themes with no network or machine-specific artwork", async (t) => {
  const loader = t.mock.method(setImage, "loadImage", async () => Buffer.from("corrupt"));
  for (const [item, theme] of [
    [cases(7), "tarkov"],
    [sample("Rust"), "rust"],
    [sample("Overwatch 2"), "overwatch"],
    [sample("Rainbow Six Siege"), "siege"],
    [sample("Distant Galaxies — 2 & <3: Winter Edition"), "universal"],
  ]) {
    item.items[0].image = "/invalid";
    await fileCheck(await cover.buildSetCover(item, { kind: "unclaimed" }), theme, 1024);
  }
  assert.equal(loader.mock.callCount(), 4);
});
test("Actual scheduled code renderer generates one file per size, caches repeated art and tolerates missing images", async (t) => {
  const png = await sharp({ create: { width: 96, height: 96, channels: 3, background: "#08c" } })
    .png()
    .toBuffer();
  const loader = t.mock.method(setImage, "loadImage", async (ref) => (ref === "/box.png" ? png : null));
  const p = codeProduct();
  p.slots.push({ ...p.slots[0], slotKey: "12:private:3" });
  const artwork = createCover({ models: {} });
  await fileCheck(await artwork.build(p, { marketplace: "eldorado" }), "overwatch", 1024);
  assert.equal(loader.mock.callCount(), 2);
  await fileCheck(await artwork.build(p, { marketplace: "playerauctions" }), "overwatch", 1200);
  assert.equal(loader.mock.callCount(), 4);
  p.gameNo = "500";
  p.texts.coverTitle = "Very long game name with & signs and <tags> Code Bundle";
  await fileCheck(await artwork.build(p, { marketplace: "eldorado" }), "universal", 1024);
  assert.equal(await cover.buildCodeCover(p, ["/gone.png", "", ""]), "");
});
test("Unsupported inputs and artwork errors preserve legacy drop flags and never log an image source", async (t) => {
  const old = t.mock.method(setImage, "buildSetGridImage", async () => "legacy.png");
  const warning = t.mock.method(console, "warn", () => {});
  const set = sample("Rust");
  assert.equal(await cover.buildSetCover(set, { showTotal: true }), "legacy.png");
  assert.deepEqual(old.mock.calls[0].arguments, [set, { showTotal: true }]);
  t.mock.method(setImage, "writeCoverFile", async () => {
    throw Error("privateURL");
  });
  assert.equal(await cover.buildSetCover(set, { kind: "claimed" }), "legacy.png");
  assert.deepEqual(old.mock.calls[1].arguments, [set, { showTotal: false }]);
  assert.equal(warning.mock.callCount(), 1);
  assert.doesNotMatch(warning.mock.calls[0].arguments.join(" "), /privateURL/);
});
