// When GGSel stops answering, the per-listing sweeps must not wait out every
// timeout: after a few failed reads in a row they are answered from memory with
// the same "unreadable", and the first read that works ends the pause.
// No network and no waiting.
//
// Run: node --test tests/ggselNotAnswering.test.js
const test = require("node:test");
const assert = require("node:assert");

const settings = require("../utils/settings");
settings.loadSettings = () => ({ marketplaces: { ggsel: { apiKey: "test-only" } } });
const axios = require("axios");
let gets = 0;
let answer;
axios.get = async (url) => {
  gets++;
  return answer(url);
};
const mp = require("../utils/marketplaces");

const http = (status) => () => {
  throw Object.assign(new Error("HTTP " + status), { isAxiosError: true, response: { status } });
};
const refused = () => {
  throw Object.assign(new Error("connect ECONNREFUSED"), { isAxiosError: true, code: "ECONNREFUSED" });
};
const works = (url) =>
  /offers\?/.test(url)
    ? { data: { data: [{ id: 1, status: "active", in_stock_products_count: 4 }] } }
    : { data: { data: { id: 1, status: "active", in_stock_products_count: 4 } } };

const realError = console.error;
let lines;
test.beforeEach(() => {
  gets = 0;
  lines = [];
  console.error = (...a) => lines.push(a.join(" "));
  Object.assign(mp.ggDown, { fails: 0, since: 0, until: 0, reason: "", skipped: 0 });
});
test.afterEach(() => (console.error = realError));

const fail = async (n) => {
  let r;
  for (let i = 0; i < n; i++) r = await mp.ggselOfferStockDetailed(1);
  return r;
};

test("after a few failed reads the rest are answered from memory, with the same reason", async () => {
  answer = refused;
  const real = await fail(mp.GG_DOWN_AFTER);
  const sent = gets;
  for (let i = 0; i < 90; i++) assert.deepEqual(await mp.ggselOfferStockDetailed(1), real);
  assert.equal(real.stock, null);
  assert.equal(await mp.ggselOfferStatus(1), null);
  assert.equal(gets, sent);
  assert.equal(lines.filter((l) => /not answering/.test(l)).length, 1);
});

test("the first read after the pause is real: still down pauses again, working ends it", async () => {
  answer = refused;
  await fail(mp.GG_DOWN_AFTER);
  mp.ggDown.until = Date.now() - 1;
  let before = gets;
  await fail(1);
  assert.ok(gets > before);
  before = gets;
  await fail(5);
  assert.equal(gets, before);
  mp.ggDown.until = Date.now() - 1;
  answer = works;
  assert.equal((await mp.ggselOfferStockDetailed(1)).stock, 4);
  assert.equal(await mp.ggselOfferStatus(1), "active");
  assert.equal(mp.ggDown.until, 0);
});

test("a read that works from another caller ends the pause at once", async () => {
  answer = refused;
  await fail(mp.GG_DOWN_AFTER);
  answer = works;
  await mp.ggselOfferPrice(1);
  assert.equal((await mp.ggselOfferStockDetailed(1)).stock, 4);
});

test("a refused key and a missing offer are answers, never a pause", async () => {
  for (const status of [401, 403, 404, 422]) {
    answer = http(status);
    await fail(mp.GG_DOWN_AFTER + 2);
    assert.equal(mp.ggDown.until, 0, String(status));
  }
});

test("single failures between working reads never add up to a pause", async () => {
  for (let i = 0; i < 6; i++) {
    answer = refused;
    await fail(mp.GG_DOWN_AFTER - 1);
    answer = works;
    await fail(1);
  }
  assert.equal(mp.ggDown.until, 0);
});

test("too many requests counts as not answering", async () => {
  answer = http(429);
  await fail(mp.GG_DOWN_AFTER);
  assert.ok(mp.ggDown.until > Date.now());
});
