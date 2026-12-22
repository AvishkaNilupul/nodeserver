"use strict";
process.env.CRED_SECRET = "giveaway-stock-synthetic-test-secret";
const test = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server");
const mongoose = require("mongoose");
const sharp = require("sharp");
const { createService } = require("../utils/codeShop/service");
const { createShop } = require("../routes/alienwareShop");
const { mergeAccount } = require("../utils/alienwareDashboard");
const { profiles, inspect, rows, copy } = require("../utils/codeShop/giveaways");
const { checkBuyerText } = require("../utils/codeShop/textGuard");
const box = require("../utils/secretBox");
const Model = require("../models/AlienwareAccount");
const Stock = require("../models/CodeStock");
const Product = require("../models/CodeProduct");
const Unit = require("../models/SuppliedAccount");
const Listing = require("../models/MarketplaceListing");
const NOW = Date.UTC(2026, 11, 22, 10);
const WAR = "2176917", FARM = "2176920";
const code1 = "TESTONLY-12345-FAKE1", code2 = "SYNTHETICTEST000";
const key = (giveawayId = WAR, code = code1, extra = {}) => ({
  giveawayId, code, title: profiles[giveawayId]?.expected || "Unreviewed campaign", assignedAt: new Date(NOW - 86400e3), ...extra,
});
const input = (account, keys) => ({ account, keys, profile: {}, snapshot: { account }, phoneReportedAt: new Date(NOW) });
const save = (keys, account = "owner") => Model.create(mergeAccount(null, input(account, keys)));
let mongo, service, shop, now, published, delisted;
test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([Stock, Product, Unit, Listing, Model, require("../models/CodeShopEvent"), require("../models/CodeShopConfig")].map(m => m.init()));
});
test.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
test.beforeEach(async () => {
  now = NOW; published = []; delisted = [];
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
  service = createService({
    now: () => now,
    mp: () => ({ eldoradoDelist: async id => { delisted.push(id); }, eldoradoPublish: async p => {
      const meta = await sharp(p.coverImagePath).metadata();
      assert.deepEqual([meta.width, meta.height], [1024, 1024]);
      assert.equal(p.quantity, 1);
      published.push(p);
      return { externalId: "mock-" + p.game, url: "https://www.eldorado.gg/twitch-drops/oi/fixture" };
    } }),
    stock: () => ({ shelfFor: offer => Unit.countDocuments({ offer, status: "available" }), shareOfShelf: n => n }),
    telegram: { send: async () => true }, fetch: async () => { throw Error("Unexpected network call"); },
  });
  shop = createShop({ Model, service, now: () => now });
  await service.modules.config.set({ autoPublish: true, markets: { playerauctions: true } });
  await shop.enable(true);
});

test("real shop ingests and publishes only the dated pack, including exact encrypted delivery, with no duplicate on retry", async () => {
  await save([key(), key(FARM, code2), key("2176958"), key("1234"), key("2156808", "OLD", { assignedAt: new Date("2021-08-12") })]);
  assert.equal((await service.modules.ingest.run()).added, 1);
  assert.equal((await service.modules.ingest.run()).added, 0);
  const draft = await service.modules.planner.run();
  assert.equal(draft.created, 1);
  const drafts = await Product.find().lean();
  for (const p of drafts) {
    assert.deepEqual(p.markets, ["eldorado"]);
    assert.equal(p.pricing.priceUsd, 1);
    assert.deepEqual(await service.modules.publisher.problems(p), []);
    assert.ok(p.texts.deliveryTemplate.includes("{password}"));
    assert.doesNotMatch(JSON.stringify(p), /Alienware|SYNTHETICTEST000|TESTONLY/i);
  }
  const result = await service.runStep("autoPublish");
  assert.equal(result.steps.autoPublish.approved, 1, JSON.stringify(result.steps));
  assert.equal(published.length, 1, JSON.stringify(result.steps));
  const view = await shop.dashboard();
  assert.deepEqual(view.sales.counts, { in_unit: 1, closed: 2, review: 2 });
  assert.ok(view.sales.listings.some(p => p.status === "active" && p.quantity === 1 && p.url));
  assert.ok(view.sales.listings.some(p => p.status === "date needed" && !p.cutoff && !p.url));
  assert.doesNotMatch(JSON.stringify(view), /codeHash|codeEncrypted|withheldHashes|TESTONLY|SYNTHETIC|\{password\}/);
  assert.equal((await shop.reveal("owner", WAR)).status, 409);
  const units = await Unit.find({ status: "available" }).lean();
  assert.equal(units.length, 1);
  assert.deepEqual(units.map(u => box.decrypt(u.password)).sort(), ["1) Flag Pack = " + code1].sort());
  await service.modules.ingest.run(); await service.modules.fill.run();
  await service.modules.planner.run(); await service.runStep("autoPublish");
  assert.equal(await Stock.countDocuments(), 1); assert.equal(await Unit.countDocuments(), 1);
  assert.equal(published.length, 1);
  now = Date.parse("2027-03-26T23:59:59Z");
  await service.modules.expiry.run();
  assert.equal(delisted.length, 0);
  now += 1000;
  await shop.enable(false); // Closing stays active even with new listings off.
  await service.modules.expiry.run();
  await service.modules.expiry.run();
  assert.deepEqual(delisted, ["mock-World of Warships"]);
  assert.equal(await Listing.countDocuments({status:"delisted"}), 1);
  const paused = await Product.findOne({status:"paused"});
  assert.ok(paused);
  await shop.enable(true);
  assert.equal((await service.modules.publisher.resume(paused._id)).ok, false);
  now = Date.parse(profiles[WAR].deadline) - 36 * 3600000;
  assert.equal((await service.modules.expiry.run()).pulled, 1);
  assert.equal(await Unit.countDocuments({ status: "available" }), 0);
  assert.equal(await Stock.countDocuments({ state: "expiring" }), 1);
});

test("pause prevents imports, title or key replacement is rejected and unverified inventory stays private", async () => {
  const a = await save([key(), key(FARM, "broken")]);
  await shop.enable(false);
  assert.equal((await service.modules.ingest.run()).added, 0);
  const cfg = await service.modules.config.get();
  assert.equal(cfg.autoPublish, true); assert.equal(cfg.markets.playerauctions, true);
  await shop.enable(true);
  assert.equal((await rows(service.deps)).length, 1);
  const original = a.toObject();
  for (const k of [key(WAR, code1, { title: "Unrelated game" }), key(WAR, "TESTONLY-XXXXX-FAKE2")])
    assert.throws(() => mergeAccount(original, input("owner", [k])), /assignment changed/);
  assert.equal(inspect(key(WAR, code1, { assignedAt: null }), NOW).state, "review");
  assert.equal(inspect(key(WAR, code1, { assignedAt: new Date(NOW + 86400e3) }), NOW).state, "review");
  assert.equal(inspect(key(), Date.parse(profiles[WAR].deadline) - 36 * 3600000).state, "closed");
});

test("only unallocated keys can be revealed, including duplicate copies across accounts and sold rows", async () => {
  await save([key(), key(FARM, code2)]); await save([key()], "second"); await save([key(WAR, "TESTONLY-12345-FAKE2")], "free");
  assert.equal((await shop.reveal("owner", WAR)).code, code1);
  await service.modules.ingest.run();
  assert.equal(await Stock.countDocuments(), 1);
  assert.equal((await shop.reveal("free", WAR)).code, "TESTONLY-12345-FAKE2");
  assert.equal((await Stock.findOne()).state, "held");
  assert.equal((await rows(service.deps)).length, 0);
  await Stock.updateOne({}, { $set: { state: "sold", soldAt: new Date(now) } });
  assert.equal((await shop.reveal("free", WAR)).status, 409);
  assert.equal((await shop.reveal("owner", "0000")).status, 404);
  const view = await shop.dashboard();
  assert.doesNotMatch(JSON.stringify(view), /withheldHashes|codeHash|codeEncrypted|TESTONLY/);
});

test("two distinct keys replenish one campaign and a duplicate cannot be exposed", async () => {
  await save([key()]); await save([key()], "duplicate");
  await service.modules.ingest.run();
  assert.equal(await Stock.countDocuments({ state: "in_stock" }), 1);
  assert.equal(await Stock.countDocuments({ state: "held" }), 1);
  await service.modules.planner.run(); await service.runStep("autoPublish");
  for (const account of ["owner", "duplicate"]) assert.equal((await shop.reveal(account, WAR)).status, 409);
  await save([key(WAR, "TESTONLY-12345-FAKE2")], "another");
  await service.modules.ingest.run(); await service.modules.fill.run(); await service.modules.planner.run();
  assert.equal(await Product.countDocuments(), 1);
  assert.equal(await Unit.countDocuments({ status: "available" }), 2);
});

test("verified dates appear in delivery and listing, no source or guessed expiry", () => {
  const w = copy(profiles[WAR]), f = copy(profiles[FARM]);
  assert.match(w.description, /New players only/); for (const s of [w.description, w.deliveryTemplate]) {
    assert.match(s, /Expires 30 March 2027/); assert.match(s, /Redeem by 28 March 2027/);
  }
  assert.match(f.title, /New Accounts Only/); assert.match(f.deliveryTemplate, /New accounts only/);
  assert.doesNotMatch(JSON.stringify(f), /2026|2027|valid until/i);
  assert.equal(checkBuyerText({ ...w, title: "Alienware gift" }, { sourceWords: [] }).length, 1);
  assert.deepEqual(checkBuyerText(f), []);
});

test("expiry retries a refused delist without re-publishing, and leaves sold units alone", async () => {
  await save([key()]);
  await service.modules.ingest.run(); await service.modules.planner.run(); await service.runStep("autoPublish");
  await Unit.updateOne({}, { $set: { status: "sold", deliveredAt: new Date(now) } });
  const old = service.deps.mp;
  service.deps.mp = () => ({ eldoradoDelist: async () => { throw Error("temporary refusal"); } });
  now = Date.parse("2027-03-27");
  assert.equal((await service.modules.expiry.run()).errors, 1);
  assert.equal(await Listing.countDocuments({ status: "active" }), 1);
  service.deps.mp = old;
  await service.modules.expiry.run();
  assert.equal(await Listing.countDocuments({ status: "active" }), 0);
  assert.equal(delisted.length, 1);
  now = Date.parse("2027-03-31");
  await service.modules.expiry.run();
  assert.equal(await Unit.countDocuments({ status: "sold" }), 1);
  assert.equal(published.length, 1);
});

test("one private review enables future keys without a deploy, unknown dates and edited deadlines never sell", async () => {
  const id = "2198765";
  await save([key(id, "SAMPLE-A1")]);
  const fields = { verified: true, game: "Stargazer", label: "Blue Ice", help: "Open the in-game store and select Redeem.",
    details: "One ice trail cosmetic.", eligibility: "One per PC account.", deadline: "2027-01-31" };
  for (const patch of [{ deadline: null }, { deadline: "2027-02-29" }, { deadline: "2026-12-25" }, { verified: false },
    { label: "Alienware Starter Pack" }, { game: "SAMPLE-A1" }, { help: "Use {password}" }])
    await assert.rejects(shop.review(id, { ...fields, ...patch }));
  assert.equal((await service.modules.ingest.run()).added, 0);
  await shop.review(id, fields);
  await assert.rejects(shop.review(id, { ...fields, deadline: "2027-05-01" }));
  await service.modules.ingest.run(); await service.modules.planner.run();
  const step = await service.runStep("autoPublish");
  assert.equal(published.length, 1, JSON.stringify(step));
  assert.match(published[0].description, /Expires 31 January 2027/);
  assert.doesNotMatch(JSON.stringify(published), /Unreviewed campaign|SAMPLE-A1/);
  assert.equal((await shop.dashboard()).sales.listings[0].quantity, 1);
  await save([key(id, "SAMPLE-A2")], "second");
  assert.equal((await service.modules.ingest.run()).added, 1);
  await service.modules.fill.run();
  assert.equal(await Unit.countDocuments({ status: "available" }), 2);
  now = Date.parse("2027-01-28");
  await service.modules.expiry.run();
  assert.equal(delisted.length, 1);
});
