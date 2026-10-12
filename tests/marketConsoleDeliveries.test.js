/* global fetch */
// The market console's Delivered tab, through the real router:
//
//   GET /api/market-console/:market/deliveries
//
// The tab lists the listings that have delivered something, each with its
// delivered units and their order ids — the ids the page makes tappable. Its
// query asked for `"units.deliveredAt": { $ne: null }`, and on an ARRAY that
// does not mean "a unit was delivered": it means "no unit is undelivered". Two
// wrong answers followed, in opposite directions:
//   - a listing with no units at all passes (nothing in it is undelivered), so
//     the tab listed every such listing as a bare title and price — on the
//     quantity platforms that is nearly every row they have;
//   - a listing with stock left fails (one unit is still on the shelf), so a
//     live offer's delivered orders were not listed at all.
// The card above the tab counts units one by one and was right throughout,
// which is how the two came to disagree. Found 2026-10-12.
//
// Real router, real Mongo (mongodb-memory-server): the difference between the
// two filters exists only in the database.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const session = require("express-session");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.SESSION_SECRET ||= "market-console-deliveries-test";

const MarketplaceListing = require("../models/MarketplaceListing");
const routes = require("../routes/marketplaceConsoleRoutes");

let mongod;
let server;
let baseUrl;
let cookie;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("market-console-deliveries"));
  const app = express();
  app.use(express.json());
  app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));
  app.get("/test/session", (req, res) => {
    req.session.admin = { id: "root", username: "root", role: "superadmin", tfa: true };
    res.json({ success: true });
  });
  app.use(routes);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  baseUrl = "http://127.0.0.1:" + server.address().port;
  cookie = (await fetch(baseUrl + "/test/session")).headers.get("set-cookie").split(";")[0];
});
test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  // A new listing is logged through logEvent without awaiting it; let it land.
  await new Promise((r) => setTimeout(r, 50));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const get = async (path) => {
  const res = await fetch(baseUrl + path, { headers: { Cookie: cookie, Accept: "application/json" } });
  return { status: res.status, body: await res.json() };
};

// Every page of one marketplace's Delivered tab, in the order the page shows it.
async function tab(market, limit = 25) {
  const pages = [];
  let cursor = "";
  for (let guard = 0; guard < 50; guard += 1) {
    const r = await get(
      "/api/market-console/" + market + "/deliveries?limit=" + limit +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
    );
    assert.equal(r.status, 200, JSON.stringify(r.body));
    pages.push(r.body.items);
    if (!r.body.hasMore) return { pages, rows: pages.flat() };
    assert.ok(r.body.nextCursor, "a page that says there is more must say where");
    cursor = r.body.nextCursor;
  }
  assert.fail("the tab never ran out of pages");
}

// Made-up ids and logins throughout — the repository is public.
const ago = (minutes) => new Date(Date.now() - minutes * 60 * 1000);
const delivered = (login, orderId) => ({
  login,
  addedAt: ago(90),
  messagedAt: ago(61),
  deliveredAt: ago(60),
  orderId,
});
const onShelf = (login) => ({ login, addedAt: ago(90) });
const listing = (marketplace, externalId, units) =>
  MarketplaceListing.create({
    set: new mongoose.Types.ObjectId(),
    marketplace,
    externalId,
    title: "Example Game Twitch Drops (" + externalId + ")",
    price: 2,
    status: "active",
    origin: "manual",
    units,
  });
const ids = (rows) => rows.map((r) => r.externalId).sort();

test("a listing that has delivered nothing is not a row of the Delivered tab", async () => {
  // What a quantity platform's rows look like: no units, or units never handed over.
  await listing("gameflip", "gf-no-units-1", []);
  await listing("gameflip", "gf-no-units-2", []);
  await listing("gameflip", "gf-on-shelf", [onShelf("shelfacct1")]);

  const t = await tab("gameflip");
  assert.deepEqual(ids(t.rows), [], "none of them delivered anything");
});

test("a listing with stock left still shows what it delivered — and only that", async () => {
  await listing("eldorado", "eld-stock-left", [
    delivered("soldacct1", "TESTORDER-TAB-0001"),
    onShelf("shelfacct2"),
    onShelf("shelfacct3"),
  ]);

  const t = await tab("eldorado");
  assert.deepEqual(ids(t.rows), ["eld-stock-left"], "a live offer's delivered order is listed");
  const row = t.rows[0];
  assert.equal(row.priceUsd, 2);
  assert.deepEqual(
    row.deliveries.map((d) => [d.login, d.orderId]),
    [["soldacct1", "TESTORDER-TAB-0001"]],
    "the units still on the shelf are not deliveries",
  );
  assert.ok(row.deliveries[0].deliveredAt && row.deliveries[0].messagedAt);
});

test("a listing that delivered every unit is listed with each delivery", async () => {
  await listing("eldorado", "eld-sold-out", [
    delivered("soldacct2", "TESTORDER-TAB-0002"),
    delivered("soldacct3", "TESTORDER-TAB-0003"),
  ]);

  const t = await tab("eldorado");
  assert.deepEqual(ids(t.rows), ["eld-sold-out", "eld-stock-left"]);
  const row = t.rows.find((r) => r.externalId === "eld-sold-out");
  assert.deepEqual(
    row.deliveries.map((d) => d.orderId).sort(),
    ["TESTORDER-TAB-0002", "TESTORDER-TAB-0003"],
  );
});

test("paging hands out every delivered listing exactly once, and nothing else", async () => {
  const expected = [];
  for (let i = 1; i <= 12; i += 1) {
    const n = String(i).padStart(2, "0");
    await listing("g2g", "g2g-sold-out-" + n, [delivered("g2gacct" + n, "TESTORDER-G2G-" + n)]);
    await listing("g2g", "g2g-stock-left-" + n, [delivered("g2gmixed" + n, "TESTORDER-G2GM-" + n), onShelf("g2gshelf" + n)]);
    await listing("g2g", "g2g-no-units-" + n, []);
    expected.push("g2g-sold-out-" + n, "g2g-stock-left-" + n);
  }
  // One updatedAt for all of them — a bulk publish. The page boundaries then
  // fall inside a run of equal timestamps, where only the _id tiebreak pages
  // correctly. Written straight to the collection: a Mongoose save would stamp
  // each row with its own time.
  await MarketplaceListing.collection.updateMany({ marketplace: "g2g" }, { $set: { updatedAt: ago(5) } });

  const t = await tab("g2g", 7);
  assert.deepEqual(ids(t.rows), expected.sort(), "each delivered listing once, none of the empty ones");
  assert.equal(new Set(t.rows.map((r) => String(r._id))).size, 24);
  assert.deepEqual(t.pages.map((p) => p.length), [7, 7, 7, 3], "full pages until the rows run out");
  assert.ok(t.rows.every((r) => r.deliveries.length), "no row without a delivery line");
});

test("the card and the tab count the same deliveries", async () => {
  // The summary is cached for a minute from its first read, so this is the one
  // place in the file that asks for it — after everything above was written.
  const s = await get("/api/market-console/summary");
  assert.equal(s.status, 200, JSON.stringify(s.body));
  for (const [market, units] of [["eldorado", 3], ["g2g", 24], ["gameflip", 0]]) {
    const card = s.body.markets.find((m) => m.market === market);
    const t = await tab(market);
    const lines = t.rows.reduce((n, r) => n + r.deliveries.length, 0);
    assert.equal(card.deliveredUnits, units, market + ": the card");
    assert.equal(lines, units, market + ": the tab");
  }
});
