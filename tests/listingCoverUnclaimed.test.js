// Offline. Only the image handoff is under test. No network, Mongo or seller calls.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const covers = require("../utils/listingCover");
const grids = require("../utils/setImage");
const offers = require("../utils/autofarmOffers");
const rotation = require("../utils/noclaimOfferRotation");
const { withProductCover } = require("../utils/unclaimedAutoList");

const game = "Escape from Tarkov";
const set = {
  coverGame: game,
  items: [["Legendary", 2], ["Rare", 3], ["Common", 4]].map(([name, qty]) => ({
    game, name, qty, image: name + ".png",
  })),
};

test("a new unclaimed offer hands its exact rendered set to the publisher and removes the file", async (t) => {
  const settings = require("../utils/settings");
  const { heldCounts, requiredFromSet } = require("../utils/noclaimStock");
  t.mock.method(settings, "getAutoFarm", () => ({
    autofarmOffers: true, eldoradoAutoDeliver: true, eldoradoDeliverDryRun: false, autofarmOfferCopySweep: false,
  }));
  t.mock.method(console, "log", () => {});
  offers.resetMemory();
  t.after(() => offers.resetMemory());
  const now = Date.parse("2026-12-18T00:00:00Z");
  const holdings = Array.from({ length: 5 }, () => ({
    farm: "autofarm", inConfig: true, items: set.items, pendingAt: now, pending: [],
  }));
  const empty = { lean: async () => [], sort: () => empty, limit: () => empty };
  const calls = [];
  const render = t.mock.method(covers, "buildSetCover", async () => "auto.png");
  const deps = {
    buildCover: offers.defaultDeps().buildCover,
    nh: {
      snapshotBase: async () => ({ holdings }), advertiseLeadMs: () => 0,
      durableItems: (h) => h.items, freeReason: () => "", isFresh: () => true,
    },
    ncs: { deliveryEnabled: () => true, heldCounts, requiredFromSet },
    MarketplaceListing: { find: () => empty },
    DropSet: { find: () => empty, countDocuments: async () => 0, create: async (doc) => ({ ...doc, _id: "new" }) },
    ual: () => ({ listingTitle: () => "Title", listingDescription: () => "Description" }),
    pricingEvidence: () => ({ evidenceFor: () => ({}) }),
    pricing: () => ({ priceListing: () => ({ price: 2 }) }),
    listingGame: () => game,
    nl: () => ({ publishNoclaim: async (market, ctx) => {
      calls.push([market, ctx.set, ctx.gridImage]);
      return { success: true, id: "new", externalId: "new" };
    } }),
    unlink: (file) => calls.push(["cleanup", file]),
    logEvent() {}, sendTelegram() {},
  };
  const dry = await offers.runPass({ deps, now, dryRun: true });
  assert.equal(dry.created.length, 1);
  assert.equal(render.mock.callCount(), 0);
  const result = await offers.runPass({ deps, now });
  assert.deepEqual(result.errors, []);
  assert.equal(result.created.length, 1);
  assert.equal(render.mock.callCount(), 1);
  const [rendered] = render.mock.calls[0].arguments;
  assert.deepEqual(rendered.items.map((i) => i.qty), [2, 3, 4]);
  assert.deepEqual(calls, [["eldorado", rendered, "auto.png"], ["cleanup", "auto.png"]]);
});

test("Eldorado unclaimed creation and automatic bundle changes pass every quantity and image", async (t) => {
  const render = t.mock.method(covers, "buildSetCover", async () => "cover.png");
  const options = { marketplace: "eldorado", kind: "unclaimed", showTotal: true };
  const bundle = { ...set, stockSource: "noclaim" };
  assert.equal(await offers.defaultDeps().buildCover(bundle), "cover.png");
  // Growth and rotation use the same dependency.
  assert.equal(await rotation.realDeps().buildCover(bundle), "cover.png");
  assert.deepEqual(render.mock.calls.map((c) => c.arguments), [[bundle, options], [bundle, options]]);
});

test("the legacy Gameflip copy keeps the old grid", async (t) => {
  const grid = t.mock.method(grids, "buildSetGridImage", async () => "grid.png");
  const render = t.mock.method(covers, "buildSetCover", async () => "cover.png");
  assert.equal(await offers.defaultDeps().buildCover(set, "gameflip"), "grid.png");
  assert.deepEqual(grid.mock.calls[0].arguments, [set, { showTotal: true }]);
  assert.equal(render.mock.callCount(), 0);
});

test("GGSel auto offers use unclaimed copy even without stockSource and clean up on either outcome", async (t) => {
  const render = t.mock.method(covers, "buildSetCover", async () => "cover.png");
  const unlink = t.mock.method(fs, "unlink", async () => {});
  const path = await withProductCover(set, "ggsel", async (img) => img);
  assert.equal(path, "cover.png");
  assert.deepEqual(render.mock.calls[0].arguments, [set, {
    marketplace: "ggsel", kind: "unclaimed", showTotal: false,
  }]);
  await assert.rejects(withProductCover(set, "ggsel", async () => { throw Error("refused"); }), /refused/);
  assert.deepEqual(unlink.mock.calls.map((c) => c.arguments), [["cover.png"], ["cover.png"]]);
});

test("GGSel still permits a text-only offer when both renderers fail", async (t) => {
  t.mock.method(covers, "buildSetCover", async () => { throw Error("render failed"); });
  const unlink = t.mock.method(fs, "unlink", async () => {});
  assert.equal(await withProductCover(set, "ggsel", async (img) => img), "");
  assert.equal(unlink.mock.callCount(), 0);
});
