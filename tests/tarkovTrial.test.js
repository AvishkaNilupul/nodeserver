// No external reads. All inventory and seller operations are in-memory fixtures.
const test = require("node:test");
const assert = require("node:assert/strict");
const settings = require("../utils/settings");
const game = "Escape from Tarkov";
const arena = game + ": Arena";
const trial = { tarkovBundleOfferId: "chosen", ggselEnabled: false, platiEnabled: false };
settings.getAutoFarm = () => trial;
settings.gameMarketsFor = () => null;
const ual = require("../utils/unclaimedAutoList");
const offers = require("../utils/autofarmOffers");
const nh = require("../utils/noclaimHoldings");
const mp = require("../utils/marketplaces");
const ncs = require("../utils/noclaimStock");
const Listing = require("../models/MarketplaceListing");
const DropSet = require("../models/DropSet");
const { syncBundleStock } = require("../utils/eldoradoFulfiller");

test("dedicated shelf blocks vault publishing only for the base game", async () => {
  assert.deepEqual((await ual.enabledMarketsForGame(game)).markets, []);
  assert.deepEqual((await ual.enabledMarketsForGame(arena)).markets, ["gameflip"]);
  assert.equal(offers.sameKey("escape from tarkov", "escape from tarkov arena"), false);
  assert.equal(offers.sameKey("overwatch", "overwatch 2"), true);
});

test("an earlier Arena campaign with the same name cannot shorten base case expiry", () => {
  const name = "Daily event";
  const campaignEnds = nh.campaignEndIndex([
    { game, name, endAt: new Date(5000) }, { game: arena, name, endAt: new Date(1000) },
  ]);
  const base = { campaignEnds, expiry: { on: true, claimWindowMs: 500 } };
  assert.equal(nh.waveGoneAt(base, game, name, 0), 5500);
  assert.equal(nh.waveGoneAt(base, arena, name, 0), 1500);
});

function fixture({ id = "chosen", state = "Paused", paused = true, stock = 3, badPrice = false, label = game } = {}) {
  const calls = [];
  const row = {
    set: "test", title: "Cases", externalId: id, autoPaused: paused, noclaimStock: true,
    save: async () => calls.push("save"),
  };
  Listing.find = (q) => q.marketplace ? [row] : { lean: async () => [] };
  DropSet.findById = () => ({ lean: async () => ({ items: [{ game: label }] }) });
  ncs.stockForListing = async () => stock;
  let current = {
    offerState: state, offerTitle: row.title, quantity: 7,
    volumeDiscounts: [{ quantity: 3 }, { quantity: 5 }], pricePerUnit: { amount: 1.19 },
  };
  mp.eldoradoOffer = async () => current;
  mp.eldoradoUpdateOffer = async (key, patch) => {
    calls.push(["edit", key, patch]);
    current = { ...current, ...patch, pricePerUnit: { amount: badPrice ? 1.29 : 1.19 } };
    return current;
  };
  mp.eldoradoRelist = async () => {
    calls.push("resume");
    current = { ...current, offerState: "Active" };
  };
  mp.eldoradoSetQuantity = async () => calls.push("quantity");
  mp.eldoradoDelist = async () => calls.push("pause");
  return { row, calls };
}

for (const state of ["Paused", "Closed"]) {
  test(state + " primary restores only its verified stock before reopening", async () => {
    const { row, calls } = fixture({ state });
    await syncBundleStock({ dryRun: true });
    assert.deepEqual(calls, []);
    await syncBundleStock();
    assert.deepEqual(calls, [
      ["edit", "chosen", { quantity: 3, volumeDiscounts: [{ quantity: 3 }] }],
      "resume", "save",
    ]);
    assert.equal(row.autoPaused, false);
    assert.equal(row.qtyTarget, 3);
  });

  test(state + " sibling stays off sale when its exact set returns", async () => {
    const { calls } = fixture({ state, id: "old" });
    await syncBundleStock();
    assert.deepEqual(calls, []);
  });
}

test("manual pause and failed price verification both block resume", async (t) => {
  const manual = fixture({ paused: false });
  await syncBundleStock();
  assert.deepEqual(manual.calls, []);
  const changed = fixture({ badPrice: true });
  const error = t.mock.method(console, "error", () => {});
  await syncBundleStock();
  assert.equal(error.mock.calls.length, 1);
  assert.equal(changed.calls.length, 1);
  assert.equal(changed.row.autoPaused, true);
});

test("active stock still pauses at zero and other games retain their normal resume", async () => {
  const active = fixture({ state: "Active", stock: 0, paused: false });
  await syncBundleStock();
  assert.deepEqual(active.calls, ["pause", "save"]);
  const other = fixture({ label: arena, id: "other" });
  await syncBundleStock();
  assert.deepEqual(other.calls, ["resume", "save", "quantity"]);
});
