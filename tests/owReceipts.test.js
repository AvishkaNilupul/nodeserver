"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { MongoMemoryServer } = require("mongodb-memory-server");
const mongoose = require("mongoose");
const {
  capture,
  recover,
  previous,
  key,
  audit,
  snapshot,
  COLLECTION,
  DAY,
} = require("../utils/codeShop/receipts");
const { report } = require("../utils/codeShop/receiptPage");
const { tick, alerts, eldCase, deadline, paCase, syncCases } = require("../utils/codeShop/receiptWatch");
const { defaultTexts, marketInstruction } = require("../utils/codeShop/texts");
const { guideFor } = require("../utils/codeShop/games");
const { isCodeOffer } = require("../utils/codeShop/owBundle");
const { layout } = require("../utils/codeShop/owCover");
const { suppliedMessages } = require("../utils/playerauctionsFulfiller");
const { proofSvg } = require("../utils/playerauctionsProof");
const market = "eldorado",
  orderId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  now = new Date("2026-12-18T07:00Z");
const slots = [
  { label: "DAY5 Loot Box", slotKey: "a" },
  { label: "OWCS Home Example Skin", slotKey: "b" },
];
const product = { _id: "ow", offer: "offer", slots, gameNo: "12" };
const order = {
  id: orderId,
  buyerId: "private-buyer",
  orderOfferDetails: {
    offerTitle: "<script>test</script>",
    description: "Original terms AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
  },
  stateLogs: [{ state: "Delivered", createdDate: now }],
  purchaseQuantity: 2,
};
const units = [1, 2].map((_id) => ({ _id, market, orderId, status: "sold", offer: "offer", deliveredAt: now }));
const codes = units.flatMap((u) =>
  slots.map((s) => ({
    unit: u._id,
    slotKey: s.slotKey,
    product: "ow",
    codeHash: "private-value" + u._id + s.slotKey,
  })),
);
let mem, db, store;
before(async () => {
  process.env.CRED_SECRET = "test-only";
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("receiptTest"));
  db = mongoose.connection.db;
  store = db.collection(COLLECTION);
  await db.collection("codeproducts").insertOne(product);
  await db.collection("suppliedaccounts").insertMany(units);
  await db.collection("codestocks").insertMany(codes);
});
after(async () => {
  await mongoose.disconnect();
  await mem?.stop();
});
test("Only Overwatch codes get the new buyer checks and cover", () => {
  const guide = guideFor("12");
  const texts = defaultTexts({ slots, guide, eventStarts: [new Date("2026-12-06T00:00Z")] });
  assert.ok(isCodeOffer(texts));
  assert.equal(isCodeOffer({ title: "Overwatch account", deliveryTemplate: "{password}" }), false);
  assert.match(
    texts.description,
    /CHECK BEFORE BUYING[\s\S]+Earlier drops[\s\S]+Marketplace protections still apply[\s\S]+YOU RECEIVE/,
  );
  assert.ok(texts.description.indexOf(slots[0].label) < texts.description.indexOf(slots[1].label));
  assert.match(texts.deliveryTemplate, /Before redeeming[\s\S]+\{password\}[\s\S]+Hide the code/);
  assert.ok(marketInstruction(guide, 500).length <= 500);
  const tile = layout({ texts, slots });
  assert.equal(tile.day, "DAY 5");
  assert.match(tile.date, /6 DEC 2026/);
  assert.match(tile.headline, /EXAMPLE/);
  const one = defaultTexts({ slots: slots.slice(0, 1), guide });
  assert.match(one.description, /1 UNUSED REDEEM CODE\b/);
  assert.doesNotMatch(one.description, /bundle/);
});
test("PlayerAuctions keeps each code whole, flags invalid bundles and labels quantity correctly", () => {
  const offer = defaultTexts({ slots, guide: guideFor("12") });
  const stock = { deliveryText: (a, o) => o.deliveryTemplate.replace("{password}", a.text) };
  const list = [1, 2].map((n) => ({
    text: Array.from({ length: 16 }, (_, i) => i + 1 + ") Reward = TEST" + n + "X" + i + "END").join("\n"),
  }));
  const messages = suppliedMessages(stock, list, offer);
  const body = messages.join("\n");
  assert.ok(messages.every((m) => m.length <= 300));
  assert.match(body, /CODE BUNDLE 1 of 2[\s\S]+CODE BUNDLE 2 of 2/);
  assert.equal(new Set(body.match(/TEST\dX\d+END/g)).size, 32);
  assert.doesNotMatch(body, /Login:|Password:|ACCOUNT 1/);
  assert.throws(() => suppliedMessages(stock, [{ text: "malformed" }], offer), /manual delivery/);
  assert.match(
    proofSvg({ orderId: "23", offerTitle: offer.title, codeBundle: true, accountCount: 2 }),
    /2 code bundles/,
  );
});
test("Audit rejects duplicate codes, missing and duplicate slots, and flagged entries", () => {
  assert.ok(audit(product, units, codes).consistent);
  for (const change of [
    { codeHash: codes[1].codeHash },
    { slotKey: "b" },
    { problem: "issue" },
    { after: { status: "dead" } },
    { codeHash: "" },
  ]) {
    assert.equal(audit(product, units, [{ ...codes[0], ...change }, ...codes.slice(1)]).consistent, false);
  }
  assert.equal(audit(product, units, codes.slice(1)).consistent, false);
});
test("Historical orders never inherit later listing terms or partial delivery claims", async () => {
  const listing = { title: "New title", description: "New policy" };
  assert.equal(snapshot(market, {}, listing, true).description, "");
  assert.equal(snapshot("playerauctions", {}, listing, false).descriptionSource, "Seller listing at delivery");
  assert.equal(await capture(db, { market, orderId, order: { ...order, purchaseQuantity: 3 } }), null);
  assert.equal(await capture(db, { market, orderId, order: { ...order, stateLogs: [] }, recovered: true }), null);
  assert.equal(await capture(db, { market, orderId, order: { ...order, id: "wrong" } }), null);
  await assert.rejects(recover(db, { eldRequest: async () => ({ id: "wrong" }) }, market, orderId), /Wrong/);
  const row = await recover(db, {}, market, orderId, order);
  assert.ok(row.recovered && row.check.consistent);
  assert.equal(row.quantity, 2);
  assert.ok(row.buyerRef);
  assert.doesNotMatch(JSON.stringify(row), /private-buyer|private-value|BBBBB/);
  const again = await capture(db, {
    market,
    orderId,
    listing,
    order: { ...order, orderOfferDetails: { description: "New policy" } },
  });
  assert.equal(again.terms.fingerprint, row.terms.fingerprint);
  assert.equal(await store.countDocuments({}), 1);
  const html = report(again, true);
  assert.match(html, /Original terms/);
  assert.match(html, /reconstructed/);
  assert.doesNotMatch(html, /New policy|<script>|private-buyer|private-value|BBBBB|<nav>/);
  assert.ok(!html.includes(row.buyerRef));
});
test("Real route denies anonymous and staff, restricts input and can download a clean HTML record", async () => {
  const app = express();
  let role;
  app.use((req, res, next) => {
    req.session = role ? { admin: { role } } : {};
    next();
  });
  app.use(require("../routes/codeShopRoutes")({ service: {} }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/api/code-shop/receipts";
    const req = (q = "") => fetch(url + q, { headers: { accept: "application/json" } });
    assert.equal((await req()).status, 401);
    role = "admin";
    assert.equal((await req()).status, 403);
    role = "superadmin";
    assert.equal((await req("?order=anything")).status, 404);
    assert.match(await (await req()).text(), /Overwatch order evidence/);
    const r = await req("?order=" + orderId + "&download=1");
    assert.match(r.headers.get("cache-control"), /no-store/);
    assert.match(r.headers.get("content-disposition"), /attachment/);
    assert.match(await r.text(), /Ledger counts match/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
test("Seller deadlines follow submission status and seller turn", () => {
  const proof = new Date(+now + 3600000);
  const dispute = { proofSubmissionDeadlineDate: proof };
  assert.equal(eldCase({ latestDispute: dispute }, now).stage, "Submit proof");
  assert.equal(eldCase({ latestDispute: dispute }, proof).stage, "Proof window passed");
  assert.equal(
    deadline(eldCase({ latestDispute: { ...dispute, latestDisputeProof: { submittedDate: now } } }, now)),
    null,
  );
  assert.equal(+deadline(paCase({ mainStatus: "Open", timeOut: proof, rights: { turnSelf: true } })), +proof);
  assert.equal(deadline(paCase({ mainStatus: "Open", timeOut: proof })), null);
});
test("Failed and repeat alerts retry, successful alerts deduplicate, failed scans don't close cases", async () => {
  const proof = new Date(+now + 3 * 3600000);
  const mp = {
    eldRequest: async (_, path) =>
      path.includes("?")
        ? { results: [order] }
        : { ...order, latestDispute: { proofSubmissionDeadlineDate: proof } },
    playerauctionsDisputes: async () => ({ count: 0, items: [] }),
  };
  const r = await store.findOne({ _id: key(market, orderId) });
  const other = { ...r, _id: "earlier", deliveredAt: new Date(+now - DAY - 1), orderId: "older" };
  await store.insertOne(other);
  assert.equal(await previous(store, r), null);
  await store.updateOne({ _id: "earlier" }, { $set: { deliveredAt: new Date(+now - 2000) } });
  assert.equal((await previous(store, r)).orderId, "older");
  await syncCases(db, mp, market, now);
  await alerts(db, async () => ({ sent: 0 }), now);
  const seen = [];
  const send = async (text) => {
    seen.push(text);
    return { sent: 1 };
  };
  await alerts(db, send, now);
  await alerts(db, send, now);
  assert.equal(seen.length, 2);
  assert.match(seen.join(" "), /Repeat Overwatch/);
  await alerts(db, send, new Date(+now + 3700000));
  assert.equal(seen.length, 3);
  assert.match(seen[2], /two hours/);
  await assert.rejects(syncCases(db, { eldRequest: async () => ({}) }, market, now));
  assert.ok((await store.findOne({ _id: r._id })).dispute.open);
  assert.deepEqual(await tick(db, { ...mp, eldRequest: async () => ({ results: [] }) }, send, now), []);
  assert.equal((await store.findOne({ _id: r._id })).dispute.open, false);
});

test("Long bundles keep every reward and the event restriction under the listing limit", () => {
  const list = Array.from({ length: 30 }, (_, i) => ({
    label: "Reward number " + String(i + 1).padStart(2, "0") + " with a long name x",
  }));
  const t = defaultTexts({
    slots: list,
    guide: guideFor("12"),
    eventStarts: [new Date("2026-10-11")],
    useBy: new Date("2027-02-28"),
  });
  assert.ok(t.description.length <= 2000, String(t.description.length));
  assert.ok(list.every((s) => t.description.includes("- " + s.label + "\n")));
  assert.match(t.description, /Each event reward works once/);
});
test("PlayerAuctions can recover a missing receipt, detect a seller turn, and keep a case open on an incomplete read", async () => {
  const m = "playerauctions",
    id = "12345";
  await db
    .collection("suppliedaccounts")
    .insertOne({ ...units[0], _id: 3, market: m, orderId: id, deliveredAt: new Date(+now - 360000) });
  await db
    .collection("codestocks")
    .insertMany(
      codes
        .slice(0, 2)
        .map(({ slotKey }) => ({ slotKey, unit: 3, product: "ow", codeHash: "different" + slotKey })),
    );
  const mp = {
    playerauctionsOrderDetail: async () => ({
      id: Number(id),
      orderInfo: { offerInfo: { title: "Paid title" }, user: { name: "private-buyer" } },
    }),
    playerauctionsOfferIdFromUrl: () => "65555",
    playerauctionsDisputes: async () => ({
      count: 1,
      items: [{ mainStatus: "Open", disputeId: 789, orderId: id }],
    }),
    playerauctionsDisputeInfo: async () => ({
      mainStatus: "Open",
      disputeID: 789,
      order: { orderID: id },
      rights: { turnSelf: true },
      timeOut: new Date(+now + 3600000),
    }),
  };
  const { reconcile } = require("../utils/codeShop/receiptWatch");
  await reconcile(db, mp, now);
  const row = await store.findOne({ _id: key(m, id) });
  assert.ok(row.recovered && row.check.consistent && row.buyerRef);
  assert.equal(row.terms.title, "Paid title");
  assert.equal(row.terms.description, "");
  await syncCases(db, mp, m, now);
  await assert.rejects(
    syncCases(db, { ...mp, playerauctionsDisputes: async () => ({ count: 1, items: [] }) }, m, now),
  );
  const updated = await store.findOne({ _id: key(m, id) });
  assert.ok(updated.dispute.open);
  assert.equal(updated.dispute.stage, "Seller response required");
  assert.doesNotMatch(report(updated), /private-buyer|private-value/);
});

test("Strict public offer IDs survive redaction while codes and untrusted text stay hidden", () => {
  const ref = "12345678-abcd-4f01-a234-0123456789ab";
  assert.equal(snapshot(market, { offerId: ref }, {}, true).offerId, ref);
  assert.equal(snapshot(market, {}, { externalId: ref }, false).offerId, ref);
  assert.equal(snapshot(market, { offerId: "12345-ABCDE-67890-XYZAB" }, {}, false).offerId, "");
  assert.equal(snapshot("playerauctions", { offerId: ref }, {}, true).offerId, "");
  assert.equal(snapshot("playerauctions", { offerId: 9876 }, {}, false).offerId, "9876");
});
test("Later marketplace confirmation leaves the original paid-order terms unchanged", async () => {
  const id = "00aaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const prior = await store.findOne({ _id: key(market, orderId) });
  const terms = snapshot(market, { ...order, id, stateLogs: [] }, {}, false);
  await store.insertOne({ ...prior, _id: key(market, id), orderId: id, terms });
  const mp = {
    eldRequest: async (_, path) =>
      path.includes("?") ? { results: [{ id }] } : { ...order, id, latestDispute: {} },
  };
  await syncCases(db, mp, market, now);
  const row = await store.findOne({ _id: key(market, id) });
  assert.equal(row.terms.fingerprint, terms.fingerprint);
  assert.equal(+row.marketplaceDelivery, +now);
  assert.match(report(row, true), /Marketplace marked delivered/);
});
