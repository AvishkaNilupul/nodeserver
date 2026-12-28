// JavaScript | RedeemHub | Node.js 20 | MongoDB via mongodb-memory-server
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const router = require("../routes/tiktokFarmRoutes");
const Stock = require("../models/CodeStock");

let db, server, url;
test.before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri("tiktok-sales-test"));
  const app = express();
  app.use((req, res, next) => {
    if (req.headers.role) req.session = { admin: { role: req.headers.role, tfa: true } };
    next();
  });
  app.use(router);
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  url = "http://127.0.0.1:" + server.address().port + "/api/tiktok-farm/sales/sold";
});
test.after(async () => {
  if (server) server.close();
  await mongoose.disconnect();
  if (db) await db.stop();
});
const get = (query = "", role = "superadmin") => fetch(url + query, { headers: { role, Accept: "application/json" } });

test("only superadmins can read history and invalid page numbers are rejected", async () => {
  assert.equal((await get("", "")).status, 401);
  assert.equal((await get("", "admin")).status, 403);
  for (const query of ["?page=0", "?page=1.5", "?page=2&page=3"]) assert.equal((await get(query)).status, 400);
});

test("history groups TikTok codes by market and order before pagination and omits secrets", async () => {
  const empty = await get();
  assert.equal(empty.headers.get("cache-control"), "no-store");
  assert.deepEqual(await empty.json(), { rows: [], orders: 0, codes: 0, usd: 0, page: 1, pages: 1 });
  const base = { loginId: "tiktok:test", gameName: "Rocket League", state: "sold", market: "eldorado",
    orderId: "one", soldAt: new Date(1000), saleUsd: 0.5, name: "Wheels", codeShape: "private", code: "private" };
  const rows = [base, { ...base, state: "dead", name: "Decal" },
    { ...base, market: "playerauctions", soldAt: new Date(2000), saleUsd: 1 },
    { ...base, market: "replacement" }, { ...base, state: "in_unit" }, { ...base, loginId: "soop:test" }];
  await Stock.collection.insertMany(rows.map((row, i) => ({ ...row, itemKey: String(i) })));
  const history = await (await get()).json();
  assert.deepEqual([history.orders, history.codes, history.usd], [2, 3, 2]);
  assert.equal(history.rows[0].market, "playerauctions");
  const sale = history.rows[1];
  assert.deepEqual({ ...sale, rewards: [...sale.rewards].sort() }, { orderId: "one", market: "eldorado",
    games: ["Rocket League"], soldAt: base.soldAt.toISOString(), rewards: ["Decal", "Wheels"], usd: 1 });
  await Stock.collection.insertMany(Array.from({ length: 19 }, (_, i) => ({
    ...base, orderId: "", unit: new mongoose.Types.ObjectId(), itemKey: "extra" + i, soldAt: new Date(3000),
  })));
  const next = await (await get("?page=2")).json();
  assert.deepEqual([next.orders, next.codes, next.pages, next.page], [21, 22, 2, 2]);
  assert.deepEqual(next.rows, [sale]);
});
