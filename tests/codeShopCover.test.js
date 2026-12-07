// Code shop cover (docs/code-shop/03-MARKETS.md, cover.js).
//
// The promo generator is faked: what matters here is the grid, the tile list it
// is handed, and that the filler tile written under public/ (the only place the
// generator reads a local tile from) never outlives a build — not even one
// whose render throws. The filler itself is rendered for real with sharp.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");

const { createCover, gridFor, PUBLIC_DIR } = require("../utils/codeShop/cover");

const tileFiles = () => fs.readdirSync(PUBLIC_DIR).filter((f) => /^_tile_[0-9a-f]+\.png$/.test(f));

// A fake setImage whose buildPromoCoverImage records its options, checks every
// filler tile it is handed really exists under public/ at render time, and
// answers a made-up cover path (or throws when told to).
function fakeSetImage({ fail = null } = {}) {
  const calls = [];
  const api = {
    async buildPromoCoverImage(opts) {
      const fillers = [...new Set(opts.itemImages.filter((r) => /^\/_tile_/.test(r)))];
      const seen = [];
      for (const ref of fillers) {
        const file = path.join(PUBLIC_DIR, ref.slice(1));
        assert.ok(fs.existsSync(file), "filler tile must exist while rendering: " + ref);
        seen.push(await sharp(file).metadata());
      }
      calls.push({ opts, fillers, meta: seen });
      if (fail) throw fail;
      return "/tmp/made-up-cover.png";
    },
  };
  return { calls, setImage: () => api };
}

function product(images, texts = {}) {
  return {
    slots: images.map((image, i) => ({ slotKey: "g:s" + i + ":1", label: "Reward " + (i + 1), image })),
    texts: {
      coverTitle: "Game Code Bundle",
      coverServiceText: images.length + " Redeem Codes",
      coverBullets: ["Instant Automatic Delivery", "Redeem on Your Own Account"],
      ...texts,
    },
  };
}

let before;
test.beforeEach(() => {
  before = tileFiles();
});
test.afterEach(() => {
  assert.deepEqual(tileFiles(), before, "no filler tile may be left under public/");
});

test("gridFor: 2x2 up to 4, two rows up to 12, then three rows of at most 6", () => {
  const table = [
    [0, 2, 2],
    [1, 2, 2],
    [3, 2, 2],
    [4, 2, 2],
    [5, 3, 2],
    [6, 3, 2],
    [7, 4, 2],
    [11, 6, 2],
    [12, 6, 2],
    [13, 5, 3],
    [15, 5, 3],
    [16, 6, 3],
    [18, 6, 3],
    [19, 6, 3],
    [40, 6, 3],
  ];
  for (const [n, cols, rows] of table) {
    assert.deepEqual(gridFor(n), { cols, rows }, "gridFor(" + n + ")");
    if (n <= 18) assert.ok(cols * rows >= n, "every slot gets a tile at n=" + n);
  }
});

test("slots without an image and spare tiles get the filler; it is deleted after", async () => {
  const fake = fakeSetImage();
  const cover = createCover({ setImage: fake.setImage });
  const out = await cover.build(product(["https://cdn.example.test/a.png", "", "/img/b.png"]));
  assert.equal(out, "/tmp/made-up-cover.png");
  assert.equal(fake.calls.length, 1);
  const { opts, fillers, meta } = fake.calls[0];
  assert.equal(fillers.length, 1, "one filler file serves every filler tile");
  const f = fillers[0];
  assert.deepEqual(opts.itemImages, ["https://cdn.example.test/a.png", f, "/img/b.png", f]);
  assert.equal(opts.cols, 2);
  assert.equal(opts.rows, 2);
  assert.equal(opts.twitchTiles, false);
  assert.equal(opts.title, "Game Code Bundle");
  assert.equal(opts.serviceText, "3 Redeem Codes");
  assert.deepEqual(opts.bullets, ["Instant Automatic Delivery", "Redeem on Your Own Account"]);
  assert.equal(meta[0].width, 512);
  assert.equal(meta[0].height, 512);
  assert.equal(meta[0].format, "png");
  assert.ok(!fs.existsSync(path.join(PUBLIC_DIR, f.slice(1))), "filler deleted after the render");
});

test("images the generator cannot read count as missing", async () => {
  const fake = fakeSetImage();
  const cover = createCover({ setImage: fake.setImage });
  await cover.build(product(["http://plain.example.test/a.png", "//cdn.example.test/b.png", "relative/c.png", "/ok.png"]));
  const { opts, fillers } = fake.calls[0];
  assert.equal(fillers.length, 1);
  assert.deepEqual(opts.itemImages, [fillers[0], fillers[0], fillers[0], "/ok.png"]);
});

test("a full grid needs no filler; rewards past 18 are cut", async () => {
  const fake = fakeSetImage();
  const cover = createCover({ setImage: fake.setImage });
  const four = ["/a.png", "/b.png", "/c.png", "/d.png"];
  await cover.build(product(four));
  assert.deepEqual(fake.calls[0].opts.itemImages, four);
  assert.equal(fake.calls[0].fillers.length, 0);

  const many = Array.from({ length: 20 }, (_, i) => "https://cdn.example.test/" + i + ".png");
  await cover.build(product(many));
  const big = fake.calls[1].opts;
  assert.equal(big.cols, 6);
  assert.equal(big.rows, 3);
  assert.deepEqual(big.itemImages, many.slice(0, 18));
  assert.equal(fake.calls[1].fillers.length, 0);
});

test("spare tiles of a wider grid are fillers too", async () => {
  const fake = fakeSetImage();
  const cover = createCover({ setImage: fake.setImage });
  const five = ["/1.png", "/2.png", "/3.png", "/4.png", "/5.png"];
  await cover.build(product(five));
  const { opts, fillers } = fake.calls[0];
  assert.equal(opts.cols, 3);
  assert.equal(opts.rows, 2);
  assert.deepEqual(opts.itemImages, [...five, fillers[0]]);
});

test("no item images at all: throws and renders nothing", async () => {
  const fake = fakeSetImage();
  const cover = createCover({ setImage: fake.setImage });
  await assert.rejects(cover.build(product(["", "", ""])), /no item images for the cover/);
  await assert.rejects(cover.build(product([])), /no item images for the cover/);
  assert.equal(fake.calls.length, 0);
});

test("an empty cover title or service text throws before anything is written or rendered", async () => {
  const fake = fakeSetImage();
  const cover = createCover({ setImage: fake.setImage });
  // A missing image would need a filler tile: none may be written either.
  const images = ["/a.png", ""];
  for (const v of ["", "   ", undefined, null]) {
    await assert.rejects(
      cover.build(product(images, { coverTitle: v })),
      /^Error: the cover title is empty: the cover would fall back to the farming-service text$/,
      JSON.stringify(v),
    );
    await assert.rejects(
      cover.build(product(images, { coverServiceText: v })),
      /^Error: the cover service text is empty: the cover would fall back to the farming-service text$/,
      JSON.stringify(v),
    );
  }
  await assert.rejects(cover.build({}), /the cover title is empty/);
  await assert.rejects(cover.build(null), /the cover title is empty/);
  assert.equal(fake.calls.length, 0, "the generator never ran");
  // afterEach checks no filler tile was left behind.
});

test("the filler is deleted even when the render throws", async () => {
  const fake = fakeSetImage({ fail: new Error("render blew up") });
  const cover = createCover({ setImage: fake.setImage });
  await assert.rejects(cover.build(product(["/a.png", ""])), /render blew up/);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].fillers.length, 1, "a filler was on disk during the failed render");
  // afterEach checks it is gone.
});

const longTitle = "Champions of the Embers of the Uncrowned Kingdom Code Bundle";
const fourBullets = ["Instant Automatic Delivery", "Redeem on Your Own Account", "Includes Every Reward", "One Bundle Per Account"];

test("squareGridFor chooses the largest cards for the actual text, then the least padding", () => {
  const { squareGridFor } = require("../utils/codeShop/cover");
  const short = product([], { coverTitle: "Code Bundle", coverBullets: [] }).texts;
  const long = product([], { coverTitle: longTitle, coverBullets: fourBullets }).texts;
  for (const [n, shortGrid, longGrid] of [
    [1, [2, 2], [2, 2]], [4, [2, 2], [2, 2]], [5, [3, 2], [3, 2]],
    [7, [3, 3], [4, 2]], [12, [4, 3], [6, 2]], [13, [4, 4], [5, 3]],
    [18, [5, 4], [6, 3]], [40, [5, 4], [6, 3]],
  ]) {
    for (const [texts, [cols, rows]] of [[short, shortGrid], [long, longGrid]]) {
      assert.deepEqual(squareGridFor(n, texts), { cols, rows }, n + " slots / " + texts.coverTitle);
    }
  }
});

test("the square grid fills spare cells and cuts rewards after 18", async () => {
  const fake = fakeSetImage();
  const images = Array.from({ length: 21 }, (_, i) => "/reward-" + i + ".png");
  images[4] = "";
  await createCover({ setImage: fake.setImage }).build(product(images, { coverTitle: "Code Bundle", coverBullets: [] }), { square: true });
  const { opts, fillers: [filler] } = fake.calls[0];
  assert.equal(opts.square, true);
  assert.deepEqual([opts.cols, opts.rows], [5, 4]);
  assert.deepEqual(opts.itemImages, [...images.slice(0, 18).map((ref) => ref || filler), filler, filler]);
});

for (const n of [1, 4, 12, 18]) {
  test("renders a 1024px square with three title lines and four bullets for " + n + " slots", async (t) => {
    const dir = fs.mkdtempSync(path.join(PUBLIC_DIR, "square-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await sharp({ create: { width: 32, height: 24, channels: 4, background: "#3068be" } }).png().toFile(path.join(dir, "tile.png"));
    const inputs = product(Array(n).fill("/" + path.basename(dir) + "/tile.png"), { coverTitle: longTitle, coverBullets: fourBullets });
    const file = await createCover().build(inputs, { square: true });
    t.after(() => fs.unlinkSync(file));
    const { width, height } = await sharp(file).metadata();
    assert.deepEqual([width, height], [1024, 1024]);
  });
}
