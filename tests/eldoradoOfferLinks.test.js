const { test } = require("node:test");
const assert = require("node:assert/strict");
const { eldoradoOfferUrl } = require("../utils/marketplaces");
const { eldoradoOfferIdOf, parseCompetitorIds } = require("../routes/funpayResaleRoutes");
const { saleState } = require("../utils/listingSaleState");

const ID = "8dab02ee-90ad-46b5-043a-08df57619add";

test("a new Eldorado listing links to the offer's own page", () => {
  assert.equal(eldoradoOfferUrl({ id: ID }), "https://www.eldorado.gg/twitch-drops/oi/" + ID);
  assert.equal(eldoradoOfferUrl(null), "");
  assert.equal(eldoradoOfferUrl({}), "");
});

test("an offer id is read from both link styles and nothing else", () => {
  for (const s of [ID, ID.toUpperCase(), eldoradoOfferUrl({ id: ID }), eldoradoOfferUrl({ id: ID }) + "?x=1",
    "eldorado.gg/twitch-drops/oi/" + ID + "/", "https://www.eldorado.gg/twitch-drops/i/235?offerId=" + ID]) {
    assert.equal(eldoradoOfferIdOf(s), ID, s);
  }
  for (const s of ["", "https://www.eldorado.gg/twitch-drops/i/235", "https://www.eldorado.gg/twitch-drops/oi/nope",
    "https://example.com/oi/" + ID]) assert.equal(eldoradoOfferIdOf(s), "", s);
  assert.deepEqual(parseCompetitorIds(eldoradoOfferUrl({ id: ID }) + "\n" + ID), [ID]);
});

test("a paused or empty listing is not called active", () => {
  assert.equal(saleState({ status: "active" }), "active");
  assert.equal(saleState({ status: "active", autoPaused: false, lastError: "price refused" }), "active");
  assert.equal(saleState({ status: "active", autoPaused: true, lastError: "paused: no claimable stock" }), "paused");
  assert.equal(saleState({ status: "active", autoPaused: true, lastError: "paused: the account list is empty" }), "sold out");
  assert.equal(saleState({ status: "active", autoPaused: true }), "paused");
  assert.equal(saleState({ status: "delisted", autoPaused: true }), "delisted");
  assert.equal(saleState(null), "");
});
