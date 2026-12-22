"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { createCover, PUBLIC_DIR } = require("../utils/codeShop/cover");
const { createPublisher } = require("../utils/codeShop/publish");
const { DEFAULTS } = require("../utils/codeShop/config");
const { guideFor } = require("../utils/codeShop/games");
const { defaultTexts } = require("../utils/codeShop/texts");

function product() {
  const slots = [
    { slotKey: "12:event:a:1", label: "Moon Spray", image: "/moon.png" },
    { slotKey: "12:event:b:1", label: "Sun Spray", image: "/sun.png" },
  ];
  return {
    _id: "test-product",
    offer: "test-offer",
    status: "active",
    gameNo: "12",
    gameName: "Overwatch 2",
    marketGame: "Overwatch",
    texts: defaultTexts({ slots, guide: guideFor("12", DEFAULTS) }),
    slots,
    pricing: { priceUsd: 2 },
    markets: ["playerauctions", "eldorado"],
  };
}

test("Code covers pass one filtered image per slot, including missing and late rewards", async () => {
  const p = product();
  p.slots = Array.from({ length: 20 }, (_, i) => ({ slotKey: "12:event:" + i, label: "Reward " + i, image: "/art" + i + ".png" }));
  p.slots[0].image = "//example.test/invalid.png";
  p.slots[1].image = "http://example.test/invalid.png";
  p.slots[2].slotKey = "12:tiktok-1:task-2"; // Missing current image must not use saved artwork.
  const setImage = {};
  let passed;
  const cover = createCover({
    models: {},
    setImage: () => setImage,
    buildCodeCover: async (...args) => {
      passed = args;
      return "render.png";
    },
  });
  const options = { marketplace: "playerauctions" };
  assert.equal(await cover.build(p, options), "render.png");
  assert.equal(passed[0], p);
  assert.deepEqual(passed[1], p.slots.map((s, i) => (i < 3 ? "" : s.image)));
  assert.deepEqual(passed[2], { ...options, setImage, sharp });
  await assert.rejects(cover.build({ ...p, slots: p.slots.slice(0, 3) }, options), /no item images/);
  for (const key of ["coverTitle", "coverServiceText"]) {
    await assert.rejects(cover.build({ ...p, texts: { ...p.texts, [key]: " " } }, options), /is empty/);
  }
});

test("Unsupported Overwatch covers keep the existing buyer warnings", async () => {
  let svg;
  const cover = createCover({
    buildCodeCover: async () => "",
    setImage: () => ({ loadImage: async () => null, writeCoverFile: async () => "original.png" }),
    sharp: (input) => {
      svg = input.toString();
      return sharp(input);
    },
  });
  const p = product();
  const options = { marketplace: "eldorado" };
  assert.equal(await cover.build(p, options), "original.png");
  assert.match(svg, /ONE BUNDLE PER ACCOUNT/);
  assert.match(svg, /CHECK PRIOR REWARDS BEFORE BUYING/);
  p.slots.pop();
  await cover.build(p, options);
  assert.match(svg, /ONE CODE PER ACCOUNT/);
});

test("A failed render falls back to the promo cover and always removes its filler", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let filler;
  const cover = createCover({
    buildCodeCover: async () => {
      throw new Error("private-source-url");
    },
    setImage: () => ({
      buildPromoCoverImage: async (opts) => {
        assert.deepEqual(opts.itemImages.slice(0, 2), ["/moon.png", "/sun.png"]);
        filler = path.join(PUBLIC_DIR, opts.itemImages[2]);
        await fs.access(filler);
        return "promo.png";
      },
    }),
  });
  assert.equal(await cover.build({ ...product(), gameNo: "99" }, { marketplace: "eldorado" }), "promo.png");
  await assert.rejects(fs.access(filler), { code: "ENOENT" });
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(" "), /private-source-url/);
});

// Offline publisher harness. The injected renderer writes distinct marker
// files so the fake markets can verify the path while the offer is in flight.
async function harness(t) {
  const p = product();
  const directory = await fs.mkdtemp(path.join(__dirname, ".code-covers-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const built = [];
  const sent = [];
  const write = async (name) => {
    built.push(name);
    const file = path.join(directory, name + ".png");
    await fs.writeFile(file, name);
    return file;
  };
  const send = async (opts) => sent.push(await fs.readFile(opts.coverImagePath, "utf8"));
  const deps = {
    config: { get: () => ({ ...DEFAULTS, markets: { eldorado: true, playerauctions: true }, playerauctionsGames: ["12"] }) },
    autoFarm: () => ({ playerauctionsAutoDeliver: true, playerauctionsDeliverDryRun: false }),
    accountListingSettings: () => ({ enabled: true, autoDeliver: true }),
    models: {
      CodeProduct: { findById: () => ({ lean: () => p }), updateOne: async () => {} },
      MarketplaceListing: { exists: async () => false, find: () => ({ lean: () => [] }), create: async () => ({ _id: "row" }) },
    },
    stock: () => ({ shelfFor: () => 4, shareOfShelf: () => 4 }),
    setImage: () => ({ loadImage: async () => null, writeCoverFile: () => write("original") }),
    buildCodeCover: (_product, _images, { marketplace }) => write(marketplace),
    mp: () => ({
      eldoradoPublish: async (opts) => {
        await send(opts);
        return { externalId: "e" };
      },
      playerauctionsResolveGame: async () => ({ gameId: 1 }),
      playerauctionsItemCategories: async () => [{ id: 1, name: "Skins" }],
      playerauctionsPublish: async (opts) => {
        await send(opts);
        throw Object.assign(new Error("refused"), { retryable: true });
      },
    }),
    sleep: async () => {},
  };
  return { p, directory, built, sent, publish: (options) => createPublisher(deps).publishProduct(p._id, options) };
}

test("Manual publication shares a single lazy original cover across both markets", async (t) => {
  const { directory, built, sent, publish } = await harness(t);
  await publish({ actor: "admin", markets: [] });
  assert.deepEqual(built, []);
  await publish({ actor: "admin" });
  assert.deepEqual(built, ["original"]);
  assert.deepEqual(sent, ["original", "original", "original"]);
  assert.deepEqual(await fs.readdir(directory), []);
  await publish();
  assert.deepEqual(built, ["original", "original"]);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("Automatic market covers survive retries and are removed after success or failure", async (t) => {
  const { directory, built, sent, publish } = await harness(t);
  const result = await publish({ actor: "auto" });
  assert.deepEqual(result.results.map((r) => r.ok), [true, false]);
  assert.deepEqual(built, ["eldorado", "playerauctions"]);
  assert.deepEqual(sent, ["eldorado", "playerauctions", "playerauctions"]);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("Publication checks buyer labels before rendering and only renders requested markets", async (t) => {
  const { p, directory, built, sent, publish } = await harness(t);
  p.slots[0].label = "TikTok Spray";
  assert.match((await publish({ actor: "auto" })).error, /label 1 names/);
  assert.deepEqual(built, []);
  p.slots[0].label = "Moon Spray";
  await publish({ actor: "auto", markets: ["eldorado"] });
  assert.deepEqual(built, ["eldorado"]);
  assert.deepEqual(sent, ["eldorado"]);
  assert.deepEqual(await fs.readdir(directory), []);
});
