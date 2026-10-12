/* global fetch */
// The market console's order trail, through the real router:
//
//   GET /api/market-console/order/:orderId
//
// "Everything known about ONE order, oldest first" is the view the console was
// built for, and from the day it shipped (2026-09-09) nothing could reach it.
// The route was registered AFTER /api/market-console/:market/:category, and
// Express takes routes in the order they were registered — so every trail
// request was answered by the tab route with market = "order": HTTP 400
// "unknown marketplace". Each tappable order id on the page opened a sheet that
// read "Could not load: unknown marketplace". Found 2026-10-12.
//
// Reading the source could not show it: both routes are there, both guarded,
// and the static checks in tests/marketplaceConsole.test.js were satisfied
// throughout. Only a request can tell, so these are requests — real router,
// real Mongo (mongodb-memory-server).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const session = require("express-session");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.SESSION_SECRET ||= "market-console-order-trail-test";

const MarketplaceListing = require("../models/MarketplaceListing");
const FarmServiceOrder = require("../models/FarmServiceOrder");
const SystemEvent = require("../models/SystemEvent");
const settings = require("../utils/settings");
const routes = require("../routes/marketplaceConsoleRoutes");

let mongod;
let server;
let baseUrl;
let cookie;

const realRequire2fa = settings.getRequire2fa;

// A signed-in admin's cookie. No arguments = the owner: superadmin, 2FA done.
const signIn = async (query = "") =>
  (await fetch(baseUrl + "/test/session" + query)).headers.get("set-cookie").split(";")[0];

const get = async (path, as = cookie) => {
  const res = await fetch(baseUrl + path, {
    headers: { Accept: "application/json", ...(as ? { Cookie: as } : {}) },
  });
  return { status: res.status, body: await res.json() };
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("market-console-order-trail"));
  const app = express();
  app.use(express.json());
  app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));
  app.get("/test/session", (req, res) => {
    req.session.admin = {
      id: "root",
      username: "root",
      role: req.query.role || "superadmin",
      tfa: req.query.tfa !== "0",
    };
    res.json({ success: true });
  });
  app.use(routes);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  baseUrl = "http://127.0.0.1:" + server.address().port;
  cookie = await signIn();
});
test.after(async () => {
  settings.getRequire2fa = realRequire2fa;
  if (server) await new Promise((r) => server.close(r));
  // A new listing is logged through logEvent without awaiting it; let it land.
  await new Promise((r) => setTimeout(r, 50));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

// Made-up ids and logins throughout — the repository is public.
// An hour ago, not a fixed date: SystemEvent rows expire after 90 days, and a
// date written here would one day be old enough for Mongo to delete mid-test.
const T0 = Date.now() - 60 * 60 * 1000;
const at = (minutes) => new Date(T0 + minutes * 60 * 1000);

test("an order id opens its trail: what we did for that order, oldest first", async () => {
  const order = "TESTORDER-ACCOUNT-0001";
  await MarketplaceListing.create({
    set: new mongoose.Types.ObjectId(),
    marketplace: "eldorado",
    externalId: "offer-trail-1",
    title: "Example Game Twitch Drops (3 Items)",
    price: 2.5,
    status: "active",
    origin: "manual",
    units: [
      { login: "trailacct1", addedAt: at(0), messagedAt: at(2), deliveredAt: at(3), orderId: order },
      // Still on the shelf: no order, so no part of this one's trail.
      { login: "trailacct2", addedAt: at(1) },
    ],
  });
  await SystemEvent.create({
    at: at(1),
    category: "sales",
    action: "order_received",
    actor: "eldorado",
    severity: "info",
    subject: order,
    detail: "paid order seen",
  });

  const r = await get("/api/market-console/order/" + order);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.success, true);
  assert.equal(r.body.orderId, order);
  assert.deepEqual(
    r.body.trail.map((e) => e.kind),
    ["reserved", "order_received", "message_sent", "delivered"],
    "the unit's own stamps and the audit row, in the order they happened",
  );
  const times = r.body.trail.map((e) => new Date(e.at).getTime());
  assert.deepEqual(times, [at(0), at(1), at(2), at(3)].map((d) => d.getTime()));
  const delivered = r.body.trail[3];
  assert.equal(delivered.market, "eldorado");
  assert.match(delivered.detail, /trailacct1/);
  assert.match(delivered.detail, /\$2\.50/);
  assert.doesNotMatch(JSON.stringify(r.body.trail), /trailacct2/, "another unit of the same listing is not this order");
  // The line the page prints above the trail.
  assert.deepEqual(r.body.listings, [
    {
      marketplace: "eldorado",
      title: "Example Game Twitch Drops (3 Items)",
      externalId: "offer-trail-1",
      priceUsd: 2.5,
    },
  ]);
  assert.equal(r.body.farmOrder, null);
});

test("a rent-farm order id opens its trail too: the order's stage stamps", async () => {
  const order = "TESTORDER-RENTFARM-0002";
  await FarmServiceOrder.create({
    orderId: order,
    market: "playerauctions",
    game: "Example Game",
    days: 7,
    quantity: 2,
    state: "delivered",
    accounts: [{ login: "farmacct1" }, { login: "farmacct2" }],
    createdAt: at(10),
    provisionedAt: at(11),
    messageSentAt: at(12),
    deliveredAt: at(13),
  });

  const r = await get("/api/market-console/order/" + order);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    r.body.trail.map((e) => e.kind),
    ["order_seen", "provisioned", "message_sent", "delivered"],
  );
  assert.equal(r.body.trail[1].detail, "farmacct1, farmacct2");
  assert.ok(r.body.trail.every((e) => e.market === "playerauctions"));
  assert.equal(r.body.farmOrder.orderId, order);
  assert.deepEqual(r.body.listings, []);
});

test("an order nothing is recorded for answers with an empty trail, not an error", async () => {
  // The page says "Nothing recorded for this order" for this — a finding in
  // itself. Before the fix it could not tell that apart from a broken page.
  const r = await get("/api/market-console/order/TESTORDER-NEVER-SEEN-0003");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.trail, []);
  assert.deepEqual(r.body.listings, []);
  assert.equal(r.body.farmOrder, null);
});

test("the trail is superadmin + 2FA, like every other console route", async () => {
  const path = "/api/market-console/order/TESTORDER-ACCOUNT-0001";

  const anon = await get(path, "");
  assert.equal(anon.status, 401, JSON.stringify(anon.body));

  const staff = await get(path, await signIn("?role=admin"));
  assert.equal(staff.status, 403, JSON.stringify(staff.body));
  assert.match(staff.body.message, /Superadmin/);

  // enforce2fa asks the settings on every request.
  settings.getRequire2fa = () => true;
  try {
    const notEnrolled = await get(path, await signIn("?tfa=0"));
    assert.equal(notEnrolled.status, 403, JSON.stringify(notEnrolled.body));
    assert.equal(notEnrolled.body.code, "enroll_2fa");
    assert.equal((await get(path)).status, 200, "the owner, enrolled, is let through");
  } finally {
    settings.getRequire2fa = realRequire2fa;
  }
});

test("the tab route still refuses what is not a marketplace", async () => {
  const r = await get("/api/market-console/notamarket/sales");
  assert.equal(r.status, 400);
  assert.equal(r.body.message, "unknown marketplace");
});

test("no console route sits behind one that would answer for it", () => {
  // The whole bug in one rule: /:market/:category matches ANY two segments and
  // always answers, so a two-segment route registered after it is dead code.
  // Read off the router itself, in registration order — a new route added at
  // the bottom of the file (the natural place) fails here, by name.
  const paths = routes.stack.filter((l) => l.route).map((l) => l.route.path);
  const catchAll = paths.indexOf("/api/market-console/:market/:category");
  assert.ok(catchAll >= 0, "expected the tab route; routes are: " + paths.join(", "));
  assert.ok(paths.includes("/api/market-console/order/:orderId"), "expected the trail route");
  const twoSegments = /^\/api\/market-console\/[^/]+\/[^/]+$/;
  const shadowed = paths.slice(catchAll + 1).filter((p) => twoSegments.test(p));
  assert.deepEqual(shadowed, [], "registered after /:market/:category, so never reached");
});
