const test = require("node:test");
const assert = require("node:assert/strict");
const mp = require("../utils/marketplaces");
const Listing = require("../models/MarketplaceListing");
const noclaim = require("../utils/noclaimStock");
const { syncUnclaimedStock } = require("../utils/playerauctionsFulfiller");
const { GAP_MS } = require("../utils/playerauctionsPace");

function setup(t, { stock, paused = false, units = 5, fail = [], gone = false }) {
  const log = [];
  const row = { _id: "1", externalId: "10", title: "T", noclaimStock: true, autoPaused: paused, lastError: "", saves: 0, async save() { this.saves++; } };
  t.mock.method(console, "error", () => {});
  t.mock.method(Listing, "find", async () => [row]);
  t.mock.method(Listing, "exists", async () => !gone);
  t.mock.method(noclaim, "stockForListing", async () => stock);
  t.mock.method(mp, "playerauctionsOffer", async () => ({ totalUnit: units }));
  for (const [name, key] of [["playerauctionsHide", "hide"], ["playerauctionsDisplay", "show"], ["playerauctionsSetQuantity", "qty"]])
    t.mock.method(mp, name, async () => { log.push(key); if (fail.includes(key)) throw new Error("Operated too frequent"); return { replaced: true, offerId: 11 }; });
  return { row, log, run: () => syncUnclaimedStock({ slot: async () => log.push("slot") }) };
}

test("a refused hide is not recorded as hidden, so the next pass tries again", async (t) => {
  const w = setup(t, { stock: 0, fail: ["hide"] });
  assert.deepEqual(await w.run(), []);
  assert.equal(w.row.autoPaused, false);
  await w.run();
  assert.deepEqual(w.log, ["slot", "hide", "slot", "hide"]);
});

test("an accepted hide is recorded", async (t) => {
  const w = setup(t, { stock: 0 });
  assert.match((await w.run())[0].action, /^hide/);
  assert.equal(w.row.autoPaused, true);
  assert.match(w.row.lastError, /^hidden: /);
});

test("a refused display stays marked hidden and pushes no stock", async (t) => {
  const w = setup(t, { stock: 3, paused: true, fail: ["show"] });
  assert.deepEqual(await w.run(), []);
  assert.equal(w.row.autoPaused, true);
  assert.deepEqual(w.log, ["slot", "show"]);
});

test("display and stock each wait for their own slot", async (t) => {
  const w = setup(t, { stock: 3, paused: true });
  assert.equal((await w.run()).length, 2);
  assert.deepEqual(w.log, ["slot", "show", "slot", "qty"]);
  assert.deepEqual([w.row.autoPaused, w.row.externalId], [false, "11"]);
});

test("a refused stock change says so and keeps the offer id; a taken-down row is left alone", async (t) => {
  const w = setup(t, { stock: 3, fail: ["qty"] });
  assert.match((await w.run())[0].action, /5 -> 3 \(not accepted/);
  assert.equal(w.row.externalId, "10");
  t.mock.restoreAll();
  const v = setup(t, { stock: 0, gone: true });
  await v.run();
  assert.deepEqual(v.log, []);
});

test("two background writes are never close together", async () => {
  const { backgroundSlot } = require("../utils/playerauctionsPace");
  let clock = 1e12; const at = [];
  for (let i = 0; i < 3; i++) { await backgroundSlot(async (ms) => { clock += ms; }, () => clock); at.push(clock); }
  assert.ok(at[1] - at[0] >= GAP_MS && at[2] - at[1] >= GAP_MS && GAP_MS >= 25000);
});
