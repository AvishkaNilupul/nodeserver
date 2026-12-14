"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const home = require("../utils/g2gHomeOffers");
const guard = require("../utils/g2gOfferGuard");
const { COPY_MARK, SWEPT_MARK } = require("../utils/autofarmOffers");

const row = (id, n, time, extra) => ({
  _id: id, externalId: id, title: "Drops " + id, marketplace: "g2g", status: "active",
  origin: "auto", autoClaimSet: true, set: "old",
  units: Array.from({ length: n }, (_, i) => ({ orderId: "order" + i, deliveredAt: new Date(time) })),
  ...extra,
});
const copy = { autoClaimSet: false, noclaimStock: true, note: COPY_MARK + SWEPT_MARK, status: "delisted" };
const shelf = (...rows) => ({
  rows, sets: new Map([["old", { coverGame: "Game" }], ["other", { coverGame: "Other" }]]),
  duplicates: new Set(),
});
const deps = {
  brandForGame: (game) => ({ brandId: game }),
  mp: { g2gGetOffer: async (id) => ({ status: "live", title: "Drops " + id }) },
};

test("home ranks proven units, latest sale breaks ties, no sale means no home", async () => {
  const a = row("A", 2, 20), b = row("B", 2, 30, copy);
  const empty = row("C", 0, 0, { units: [{ deliveredAt: new Date() }, { orderId: " " }] });
  assert.deepEqual(await home.choose(deps, shelf(empty), "Game"), {});
  const r = await home.choose(deps, shelf(a, b, empty, row("D", 7, 40, { set: "other" })), "Game");
  assert.deepEqual(r.home, { row: b, sales: 2, latest: 30 });
  assert.equal((await home.choose(deps, shelf(a, b, row("E", 3, 10)), "Game")).home.row._id, "E");
});

test("home ownership requires a clean auto archive or copier row, even for delisted offers", () => {
  assert.equal(home.candidate(row("x", 1, 1, { status: "delisted" })), true);
  for (const fields of [
    { origin: "manual" }, { origin: undefined }, { ...copy, origin: "manual" },
    { marketplace: "gameflip" }, { status: "removed" }, { rentFarm: true },
    { title: "Rust Automatic Farming 30 Days" }, { bulkOfferId: "id" }, { bulkPackSize: 4 },
    { title: "PACK OF 5 ACCOUNTS" }, { accountOffer: "id" }, { unclaimedGame: "Game" },
    { set: null }, { autoClaimSet: false }, { noclaimStock: true }, { ...copy, note: "mine" },
    { lastError: "evergreen: rewriting" }, { lastError: "copy: rewriting" },
    { lastError: "STOPPED" }, { lastError: "evergreen: STOPPED — why" },
  ]) assert.equal(home.candidate(row("x", 5, 1, fields)), false, JSON.stringify(fields));
});

test("hand-edited leader is excluded, unknown remote state and ambiguous identity block", async () => {
  const s = shelf(row("A", 2, 1, { title: "ours" }), row("B", 1, 1));
  assert.equal((await home.choose(deps, s, "Game")).home.row.externalId, "B");
  const unavailable = { ...deps, mp: { g2gGetOffer: async () => { throw Error("timeout"); } } };
  assert.match((await home.choose(unavailable, s, "Game")).blocked, /unreadable/);
  s.duplicates.add("A");
  assert.match((await home.choose(deps, s, "Game")).blocked, /duplicate/);
});

test("the server cannot acquire a writer during delivery, stock sync or another edit", async () => {
  const fail = () => assert.fail("second writer");
  const release = guard.enterReader("A");
  assert.ok((await guard.write("A", fail)).skipped);
  release();
  await guard.write("A", async () => {
    assert.equal(guard.enterReader("A"), null);
    assert.ok((await guard.write("A", fail)).skipped);
    assert.equal(await guard.write("B", () => 1), 1);
  });
  await assert.rejects(guard.write("A", () => { throw Error("fail"); }));
  assert.equal(await guard.write("A", () => 2), 2);
});
