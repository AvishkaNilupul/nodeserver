// The auto-farm lister's minimum number of accounts (autoFarm.autofarmOfferMinHolders).
// Run: node --test tests/autofarmOfferMinHolders.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleFor } = require("../utils/autofarmOffers");

const accounts = (n, names) =>
  Array.from({ length: n }, () => ({ items: new Map(names.map((x) => [x, { qty: 1 }])) }));
const got = (b) => b && [[...b.items.keys()].join(""), b.cover];
const set = ["a", "b", "c", "d"];

test("a game with three or four accounts is offered at a minimum of 3, not at 5", () => {
  assert.equal(bundleFor(accounts(4, set), 5), null);
  assert.deepEqual(got(bundleFor(accounts(4, set), 3)), ["abcd", 4]);
  assert.deepEqual(got(bundleFor(accounts(3, set), 3)), ["abcd", 3]);
  assert.equal(bundleFor(accounts(2, set), 3), null);
});

test("a longer bundle of three accounts never replaces one that twenty hold", () => {
  const mixed = [...accounts(17, set), ...accounts(3, [...set, "e"])];
  assert.deepEqual(got(bundleFor(mixed, 5)), ["abcd", 20]);
  assert.deepEqual(got(bundleFor(mixed, 3)), ["abcd", 20]);
});

test("a minimum above 5 is still respected", () => {
  assert.equal(bundleFor(accounts(7, set), 8), null);
  assert.deepEqual(got(bundleFor(accounts(8, set), 8)), ["abcd", 8]);
});
