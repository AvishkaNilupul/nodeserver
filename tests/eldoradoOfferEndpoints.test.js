// Eldorado moved its seller item-offer endpoints around 2026-12-01 (create is
// POST me/offers, read GET me/offers/{id}, edit PUT me/offers/{id}, list GET
// me/offers). The connector must read the new offer's id out of the create
// answer whatever wrapper it comes in: a create whose id is lost leaves an
// offer no listing row tracks, and the publishers would make it again.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { eldCreatedOfferId } = require("../utils/marketplaces");

test("reads the id from every create answer shape", () => {
  assert.equal(eldCreatedOfferId({ id: "a-1" }), "a-1");
  assert.equal(eldCreatedOfferId({ offer: { id: "b-2" } }), "b-2");
  assert.equal(eldCreatedOfferId({ offerId: "c-3" }), "c-3");
  assert.equal(eldCreatedOfferId('"d-4"'), "d-4");
  assert.equal(eldCreatedOfferId(null), undefined);
  assert.equal(eldCreatedOfferId({}), undefined);
});

test("no connector call uses the paths Eldorado retired", () => {
  // Code lines only: the comments name the old paths on purpose.
  const src = fs
    .readFileSync(path.join(__dirname, "../utils/marketplaces.js"), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
  assert.doesNotMatch(src, /me\/offers\/item["/]/, "create/edit moved to me/offers");
  assert.doesNotMatch(src, /me\/offers\/[^\n]*"\/private"/, "read moved to me/offers/{id}");
  assert.doesNotMatch(src, /me\/offers\/me\/search/, "list moved to GET me/offers");
});
