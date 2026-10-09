// The Listings page's "in stock" figure must be the Shop's.
//
// GET /drops-archive/sets/:id/fulfillment counts a set's stock with its own
// aggregation ("Matches the Shop's 'in stock' exactly"). Once an account that
// is already taken for the set's game stops being handed out
// (utils/takenForGame.js), it must stop being counted here too — or the page
// promises units that every claim then refuses. It reads as HELD instead, the
// way an account whose own drops for the set are reserved always has.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const session = require("express-session");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.SESSION_SECRET ||= "taken-for-game-fulfillment-test-secret";
process.env.CRED_SECRET ||= "taken-for-game-fulfillment-0123456789abcdef";

const { encrypt } = require("../utils/secretBox");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const DropSet = require("../models/DropSet");
const takenForGame = require("../utils/takenForGame");
const settings = require("../utils/settings");
const dropArchiveRoutes = require("../routes/dropArchiveRoutes");
const shop = require("../routes/shopRoutes");

let mongod;
let server;
let baseUrl;
let cookie;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("taken-for-game-fulfillment"));
  const app = express();
  app.use(express.json());
  app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));
  app.get("/test/session", (req, res) => {
    req.session.admin = { id: "root", username: "root", role: "superadmin", tfa: true };
    res.json({ success: true });
  });
  app.use(dropArchiveRoutes);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = "http://127.0.0.1:" + server.address().port;
  cookie = (await fetch(baseUrl + "/test/session")).headers.get("set-cookie").split(";")[0];
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const WD = "WARDOGS";
const key = (name, game) => name.toLowerCase() + "|" + game.toLowerCase();
let seq = 0;

async function record(login, drops) {
  seq += 1;
  const a = await BotAccount.create({ clientSecret: "cs-" + login + "-" + seq, login, credUsername: login, credPassword: encrypt("pw-" + login), hasPassword: true, lastScanStatus: "ok" });
  let n = 0;
  for (const d of drops) {
    n += 1;
    await DropLog.create({
      account: a._id,
      benefitId: "b-" + seq + "-" + n,
      login,
      name: d.name,
      game: d.game,
      itemKey: key(d.name, d.game),
      count: 1,
      soldAt: d.sold ? new Date() : null,
      soldToUsername: d.sold ? "ggsel" : "",
      soldSetId: d.sold ? "6aa40ec0fef8fbebb4921624" : "",
    });
  }
  return a;
}

test("an account taken for the set's game is held, not in stock — the same number the Shop gives", async () => {
  takenForGame.__resetCache();
  await record("clean1", [{ name: "WARDOG", game: WD }, { name: "Gold Drop 1", game: WD }]);
  // Its Early Access drop went out on GGSel; WARDOG was never part of that sale.
  await record("soldea", [{ name: "WARDOG", game: WD }, { name: "Gold Drop 1", game: WD, sold: true }]);
  // An everything-account: sold for Rocket League only, so still WARDOGS stock.
  await record("mixed", [{ name: "WARDOG", game: WD }, { name: "Octane Decal", game: "Rocket League", sold: true }]);
  const set = await DropSet.create({ name: "WARDOGS — Beta & Launch", items: [{ itemKey: key("WARDOG", WD), name: "WARDOG", game: WD, qty: 1 }], listed: true, price: 1 });

  const res = await fetch(baseUrl + "/drops-archive/sets/" + set._id + "/fulfillment", { headers: { cookie } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.fullAccounts, 3, "all three hold the item");
  assert.equal(body.bundlesAvailable, 2);
  assert.equal(body.bundlesHeld, 1);
  const byLogin = Object.fromEntries(body.accounts.map((a) => [a.login, a]));
  assert.equal(byLogin.soldea.available, false);
  assert.equal(byLogin.soldea.sold, true);
  assert.equal(byLogin.clean1.available, true);
  assert.equal(byLogin.mixed.available, true);

  // The Shop's own count, and what a claim would actually be offered.
  assert.equal((await shop.stockForSets([set.toObject()])).get(String(set._id)).stock, body.bundlesAvailable);
  assert.equal((await shop.availableAccountsForSet(set.toObject())).length, body.bundlesAvailable);

  // Switched off, the page reads as it did before — and still agrees with the Shop.
  const orig = settings.getAutoFarm;
  settings.getAutoFarm = () => ({ ...orig(), sameGameSaleGuard: false });
  try {
    const off = await (await fetch(baseUrl + "/drops-archive/sets/" + set._id + "/fulfillment", { headers: { cookie } })).json();
    assert.equal(off.bundlesAvailable, 3);
    assert.equal(off.bundlesHeld, 0);
    assert.equal((await shop.stockForSets([set.toObject()])).get(String(set._id)).stock, 3);
  } finally {
    settings.getAutoFarm = orig;
  }
});
