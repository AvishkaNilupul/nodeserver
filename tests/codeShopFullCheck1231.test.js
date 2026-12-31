"use strict";
// Three faults found by the full check of the code farms on 2026-12-31.
const test = require("node:test");
const assert = require("node:assert/strict");
const { queriesFor } = require("../utils/codeShop/competitors");
const { isVoucherImage } = require("../utils/codeShop/vouchers");
const { createService } = require("../utils/codeShop/service");
const { createPublisher } = require("../utils/codeShop/publish");

test("rival search words never pass the market's 50 characters", () => {
  const slots = [
    { label: "Bundle 2 - TW Ninja Wheels, TW Dune Racer Decal and Lime Ballistic Goal Explosion" },
    { label: "Bundle 2 - TW Ninja Wheels, TW Dune Racer Decal and Lime Ballistic Boost" },
    { label: "x".repeat(80) },
  ];
  const q = queriesFor({ slots }, { displayName: "Rocket League" });
  assert.ok(q.length > 1 && q.every((s) => s.length > 0 && s.length <= 50), JSON.stringify(q));
  assert.deepEqual(q, ["Bundle 2 - TW Ninja Wheels, TW Dune Racer Decal", "x".repeat(50), "Rocket League"]);
  assert.deepEqual(queriesFor({ slots: slots.slice(0, 2) }, { displayName: "Rocket League" }), [q[0], "Rocket League"],
    "two labels cut to the same words are asked once");
  assert.deepEqual(queriesFor({ slots: [{ label: "Esports Loot Box" }] }, null), ["Esports Loot Box"]);
  assert.ok(queriesFor({ competitors: { queries: ["y ".repeat(60)] } }, null)[0].length <= 50, "pinned words too");
});

test("store credit is known by its picture, and game rewards are not mistaken for it", () => {
  const at = (f) => "https://nng-phinf.pstatic.net/MjAy/MDAx.abc.PNG/" + f;
  for (const f of ["Npay.png", "npay1000.png", "npay500.png", "N_pay.png", "naver-pay.png", "NexonCash.png",
    encodeURIComponent("넥슨캐시.png"), encodeURIComponent("넥슨캐시_경품이미지_(500500)2.png"), "넥슨캐시.png".normalize("NFD")])
    assert.equal(isVoucherImage(at(f)), true, f);
  for (const f of ["FCL_drops_image.png", "15.png", encodeURIComponent("신용_포인트.png"), "Unpaid_npc.png", "npayload.png", "payday.png", "%E0%A4%A.png", ""])
    assert.equal(isVoucherImage(at(f)), false, f);
  assert.equal(isVoucherImage("https://npay.example/reward.png"), false, "only the file's own name counts");
  assert.equal(isVoucherImage(undefined), false);
});

test("a product whose reward picture is store credit is refused before publishing", async () => {
  const cfg = { sourceWords: [], markets: { eldorado: true }, sources: {} };
  const pub = createPublisher({ config: { get: async () => cfg }, models: {}, events: { log: async () => {} } });
  const doc = (image) => ({ slots: [{ slotKey: "1:a:b:1", label: "Christmas Special Reward", image }], marketGame: "music",
    markets: ["eldorado"], pricing: { priceUsd: 1 }, texts: { title: "T", description: "D", deliveryTemplate: "{password}", coverTitle: "C", coverServiceText: "S", coverBullets: [] } });
  assert.match((await pub.problems(doc("https://x/Npay.png"))).join(), /store credit/);
  assert.doesNotMatch((await pub.problems(doc("https://x/hat.png"))).join(), /store credit/);
});

// --- publishPending after a rate limit -------------------------------------------------

const T0 = Date.parse("2026-12-31T04:00:00Z");
const LIMIT = "eldorado: Request failed with status code 429";
function shop(products, answer) {
  const calls = [];
  let t = T0;
  const model = (rows) => ({ init: async () => {}, find: () => ({ lean: async () => rows }) });
  const idle = { run: async () => ({}) };
  const publisher = {
    publishProduct: async (id) => {
      calls.push(id);
      const p = products.find((x) => x._id === id);
      const r = answer(id);
      p.publish = { lastError: r.error ? "eldorado: " + r.error : "", lastAttemptAt: new Date(t) };
      return { results: [{ market: "eldorado", ...r }] };
    },
  };
  const svc = createService({
    now: () => t,
    modules: {
      config: { get: async () => ({ autoPublish: true, markets: { eldorado: true }, sources: {} }), forget() {} },
      events: { log: async () => true, stamp: async () => true },
      ingest: idle, foreign: idle, reconcile: idle, expiry: idle, claimAlert: idle, fill: idle, planner: idle, publisher,
    },
    models: { CodeProduct: model(products), MarketplaceListing: model([]), CodeStock: model([]), CodeShopConfig: model([]), CodeShopEvent: model([]) },
    mp: () => ({}),
    telegram: { send: async () => ({ sent: 1 }) },
    stock: () => ({ shelfFor: async () => 3 }),
  });
  return { calls, run: async () => (await svc.runStep("publishPending")).steps.publishPending, pass: (min) => (t += min * 60000) };
}
const product = (id, lastError, minutesAgo) => ({ _id: id, name: id, status: "active", offer: "o" + id, markets: ["eldorado"], groupKeys: [],
  publish: lastError ? { lastError, lastAttemptAt: new Date(T0 - minutesAgo * 60000) } : {} });

test("an offer refused only for asking too fast is tried again, one per run; any other failure waits for the owner", async () => {
  const s = shop(
    [product("a", LIMIT, 9999), product("b", LIMIT, 9999), product("fresh", LIMIT, 5),
      product("unsure", "eldorado: timeout; it may have been created", 9999), product("two", LIMIT + "; playerauctions: nope", 9999)],
    () => ({ ok: true }),
  );
  await s.run();
  assert.deepEqual(s.calls, ["a"], "one per run");
});

test("a second rate limit waits half an hour, then heals; a real failure is not repeated", async () => {
  let limited = true;
  const s = shop([product("a", "", 0)], () => (limited ? { ok: false, error: "Request failed with status code 429" } : { ok: true }));
  await s.run();
  s.pass(10);
  await s.run();
  assert.equal(s.calls.length, 1, "not before 30 minutes");
  s.pass(25);
  limited = false;
  await s.run();
  assert.equal(s.calls.length, 2);

  const worded = shop([product("w", "eldorado: Eldorado publish failed (HTTP 429): slow down", 9999)], () => ({ ok: true }));
  await worded.run();
  assert.equal(worded.calls.length, 1, "the create's own wording counts too");

  const bad = shop([product("x", "", 0)], () => ({ ok: false, error: "timeout; unknown outcome" }));
  await bad.run();
  bad.pass(600);
  await bad.run();
  assert.equal(bad.calls.length, 1);
});
