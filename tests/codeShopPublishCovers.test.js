// Exercise the public publish entry point with local files and in-process
// models. The market fakes read the file while it is still in use.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createPublisher } = require("../utils/codeShop/publish");

async function harness(t, { failShape, retryPortrait, rejectMarket } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shop-publish-covers-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const product = {
    _id: "product", offer: "offer", status: "active", markets: ["eldorado", "playerauctions"],
    name: "Game Code Bundle", marketGame: "Game", gameNo: "12", pricing: { priceUsd: 5 },
    slots: [{ slotKey: "test:1", label: "Reward" }],
    texts: { title: "Game Code Bundle", deliveryTemplate: "{password}", coverTitle: "Game", coverServiceText: "1 Redeem Code" },
  };
  const builds = [];
  const uploads = [];
  async function readCover(market, args) {
    uploads.push([market, await fs.readFile(args.coverImagePath, "utf8")]);
    if (market === rejectMarket) throw new Error("market refused");
  }
  const publisher = createPublisher({
    models: {
      CodeProduct: { findById: () => ({ lean: () => product }), updateOne: async () => ({}) },
      MarketplaceListing: { exists: () => false, find: () => ({ lean: () => [] }), create: () => ({ _id: "listing" }) },
    },
    config: { get: () => ({ markets: { eldorado: true, playerauctions: true }, playerauctionsGames: ["12"] }) },
    accountListingSettings: () => ({ enabled: true, autoDeliver: true }),
    autoFarm: () => ({ playerauctionsAutoDeliver: true, playerauctionsDeliverDryRun: false }),
    stock: () => ({ shelfFor: () => 4, shareOfShelf: () => 2 }),
    guideFor: () => ({}),
    sleep: async () => {},
    cover: {
      async build(product, opts = {}) {
        const shape = opts.square === true ? "square" : "portrait";
        builds.push(shape);
        if (shape === failShape) throw new Error(shape + " build failed");
        const file = path.join(dir, shape + "-" + builds.length);
        await fs.writeFile(file, shape);
        return file;
      },
    },
    mp: () => ({
      async eldoradoPublish(args) {
        await readCover("eldorado", args);
        return { externalId: "eld" };
      },
      playerauctionsResolveGame: () => ({ gameId: 1 }),
      playerauctionsItemCategories: () => [{ id: 1, name: "Skins" }],
      async playerauctionsPublish(args) {
        await readCover("playerauctions", args);
        if (retryPortrait) {
          retryPortrait = false;
          throw Object.assign(new Error("write throttle"), { retryable: true });
        }
        return { offerId: "pa" };
      },
    }),
  });
  return {
    builds, uploads,
    async publish(markets) {
      const { results } = await publisher.publishProduct(product._id, { markets });
      assert.deepEqual(await fs.readdir(dir), [], "all built covers deleted when publish returns");
      return results;
    },
  };
}

test("publish builds each shape once and retries PlayerAuctions with its portrait cover", async (t) => {
  const h = await harness(t, { retryPortrait: true });
  assert.deepEqual((await h.publish()).map((r) => r.ok), [true, true]);
  assert.deepEqual(h.builds, ["square", "portrait"]);
  assert.deepEqual(h.uploads, [["eldorado", "square"], ["playerauctions", "portrait"], ["playerauctions", "portrait"]]);
});

for (const [market, shape] of [["eldorado", "square"], ["playerauctions", "portrait"]]) {
  test("publish builds only the requested " + market + " cover", async (t) => {
    const h = await harness(t);
    assert.deepEqual((await h.publish([market])).map((r) => r.ok), [true]);
    assert.deepEqual(h.builds, [shape]);
    assert.deepEqual(h.uploads, [[market, shape]]);
  });

  test("publish cleans up the other cover when the " + shape + " build throws", async (t) => {
    const h = await harness(t, { failShape: shape });
    const results = await h.publish();
    assert.equal(results.find((r) => r.market === market).error, shape + " build failed");
    assert.equal(results.find((r) => r.market !== market).ok, true);
    assert.deepEqual(h.builds, ["square", "portrait"]);
    assert.equal(h.uploads.length, 1);
  });
}

test("publish deletes both covers after a marketplace throws", async (t) => {
  const h = await harness(t, { rejectMarket: "playerauctions" });
  const [eld, pa] = await h.publish();
  assert.equal(eld.ok, true);
  assert.match(pa.error, /market refused/);
  assert.deepEqual(h.uploads, [["eldorado", "square"], ["playerauctions", "portrait"]]);
});
