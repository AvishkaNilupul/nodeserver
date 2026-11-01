// PlayerAuctions stock pushes that could put a sold-out offer back on sale.
//
// - The offer body floors totalUnit at 1, so "set quantity 0" after the last
//   sale replaced the offer and put it back on sale at quantity 1 with nothing
//   behind it. Nothing left is now a hide, and the setter refuses 0 outright.
// - A refused hide ("Operated too frequent") was saved as done, and a row marked
//   hidden is never looked at again. Now only a hide PlayerAuctions took marks
//   the row; a refused one is tried again at the next stock sync. Same for a
//   refused display.
//
// No Mongo, no network: the marketplace calls, the ledger read and the listing
// model are stubbed on their shared module objects. All ids are made up.
process.env.CRED_SECRET ||= "test";

const test = require("node:test");
const assert = require("node:assert/strict");

const settings = require("../utils/settings");
settings.getAutoFarm = () => ({});

const mp = require("../utils/marketplaces");
const supplied = require("../utils/suppliedStock");
const MarketplaceListing = require("../models/MarketplaceListing");
const pa = require("../utils/playerauctionsFulfiller");
// The real setter, kept before any test stubs it out.
const realSetQuantity = mp.playerauctionsSetQuantity;

function fakeRow(fields = {}) {
  const row = {
    externalId: "300000001",
    title: "Made-up Game | 3 Codes Bundle",
    accountOffer: "6a0000000000000000000001",
    autoPaused: false,
    lastError: "",
    saves: 0,
    ...fields,
  };
  row.save = async function save() {
    row.saves += 1;
    return row;
  };
  return row;
}

function calls() {
  const log = [];
  mp.playerauctionsHide = async (id) => {
    log.push("hide " + id);
  };
  mp.playerauctionsDisplay = async (id) => {
    log.push("display " + id);
  };
  mp.playerauctionsSetQuantity = async (id, n) => {
    log.push("qty " + id + " " + n);
    return { offerId: id, replaced: false };
  };
  return log;
}

const stockOf = (n) => () => ({ stock: { stockFor: async () => n } });

/* ---------------------- the push after a sale ---------------------- */

test("after the last sale the offer is hidden, never pushed to 0 (which PlayerAuctions turns into 1)", async () => {
  const log = calls();
  const row = fakeRow();
  const left = await pa.syncStock(row, stockOf(0));
  assert.equal(left, 0);
  assert.deepEqual(log, ["hide 300000001"]);
  assert.equal(row.autoPaused, true);
  assert.match(row.lastError, /no accounts left/);
});

test("a refused hide after the last sale is not recorded as hidden", async () => {
  const log = calls();
  mp.playerauctionsHide = async () => {
    log.push("hide refused");
    throw new Error("PlayerAuctions update offer failed (code 1): Operated too frequent, please try again later");
  };
  const row = fakeRow();
  const left = await pa.syncStock(row, stockOf(0));
  assert.equal(left, 0);
  assert.deepEqual(log, ["hide refused"], "no quantity push either");
  assert.equal(row.autoPaused, false, "the next stock sync must still see it as on sale");
});

test("stock left is still pushed as a quantity", async () => {
  const log = calls();
  const row = fakeRow();
  assert.equal(await pa.syncStock(row, stockOf(3)), 3);
  assert.deepEqual(log, ["qty 300000001 3"]);
  assert.equal(row.autoPaused, false);
});

test("the quantity setter refuses 0 instead of listing 1", async () => {
  await assert.rejects(realSetQuantity("300000001", 0), /cannot list 0 units/);
  await assert.rejects(realSetQuantity("300000001", -2), /cannot list 0 units/);
});

/* --------------------------- the stock sync --------------------------- */

function syncWorld(row, shelf) {
  MarketplaceListing.find = async () => [row];
  MarketplaceListing.exists = async () => ({ _id: "x" });
  supplied.stockFor = async () => shelf.n;
  mp.playerauctionsOffer = async () => ({ totalUnit: shelf.advertised });
}

test("a hide refused by the stock sync is tried again at the next sync, and only then marked", async () => {
  const log = calls();
  let refuse = true;
  mp.playerauctionsHide = async (id) => {
    log.push((refuse ? "refused " : "hide ") + id);
    if (refuse) throw new Error("PlayerAuctions update offer failed (code 1): Operated too frequent, please try again later");
  };
  const row = fakeRow();
  syncWorld(row, { n: 0, advertised: 2 });
  await pa.syncUnclaimedStock();
  assert.equal(row.autoPaused, false, "a refused hide leaves the row unmarked");
  assert.match(row.lastError, /hide failed, retried at the next stock sync/);
  refuse = false;
  await pa.syncUnclaimedStock();
  assert.deepEqual(log, ["refused 300000001", "hide 300000001"]);
  assert.equal(row.autoPaused, true);
  assert.match(row.lastError, /^hidden: /);
  await pa.syncUnclaimedStock();
  assert.equal(log.length, 2, "a hidden row is not hidden again");
});

test("a display refused by the stock sync keeps the row marked hidden, so it is tried again", async () => {
  const log = calls();
  let refuse = true;
  mp.playerauctionsDisplay = async (id) => {
    log.push((refuse ? "refused " : "display ") + id);
    if (refuse) throw new Error("made-up refusal");
  };
  const row = fakeRow({ autoPaused: true, lastError: "hidden: this account listing has no accounts left — add more" });
  syncWorld(row, { n: 4, advertised: 4 });
  await pa.syncUnclaimedStock();
  assert.equal(row.autoPaused, true);
  assert.match(row.lastError, /show failed/);
  refuse = false;
  await pa.syncUnclaimedStock();
  assert.equal(row.autoPaused, false);
  assert.equal(row.lastError, "");
  assert.deepEqual(log, ["refused 300000001", "display 300000001"]);
});
