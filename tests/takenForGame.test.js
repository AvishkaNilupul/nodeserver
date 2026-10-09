// An account is sold once per game (utils/takenForGame.js).
//
// Reservation is per drop, so two bundles of one game with no item in common
// do not protect each other. Found 2026-10-09 while previewing WARDOGS "Beta &
// Launch": of the 5 accounts the auto-lister would have delivered for its one
// item, 2 had their other nine WARDOGS drops already reserved to GGSel with the
// game's "Early Access 0.1" bundle. Every seller path took candidates the same
// way; only the leanest-account ranking stood between such an account and a
// second buyer — and it only orders, it does not refuse.
//
// Real modules against an in-memory Mongo; nothing is stubbed but the
// marketplaces connector (never called) and, for one test, the settings read.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.CRED_SECRET = "taken-for-game-test-secret-0123456789abcdef";

const mpPath = require.resolve("../utils/marketplaces");
require.cache[mpPath] = { id: mpPath, filename: mpPath, loaded: true, exports: {} };

const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { encrypt } = require("../utils/secretBox");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const DropSet = require("../models/DropSet");
const AutoFarmTask = require("../models/AutoFarmTask");
const settings = require("../utils/settings");
const twins = require("../utils/accountTwins");
const rented = require("../utils/rentedAccounts");
const takenForGame = require("../utils/takenForGame");
const { reserveSetOnAccount, releaseSetForAccounts } = require("../utils/dropReservation");

let mongod;
let shop;
let catalog;
let autoLister;
test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("takenForGame"));
  shop = require("../routes/shopRoutes");
  catalog = require("../routes/catalogRoutes");
  autoLister = require("../utils/autoLister");
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const WD = "WARDOGS";
const EA = ["Gold Drop 1 [EA 0.1]", "Silver Drop 1 [EA 0.1]", "Bronze Drop 1 [EA 0.1]"];
const key = (name, game) => name.trim().toLowerCase() + "|" + game.trim().toLowerCase();
const item = (name, game) => ({ itemKey: key(name, game), name, game, qty: 1 });
let seq = 0;

async function clean() {
  await Promise.all([BotAccount.deleteMany({}), DropLog.deleteMany({}), DropSet.deleteMany({}), AutoFarmTask.deleteMany({})]);
  twins.__resetCache();
  rented.__resetCache();
  takenForGame.__resetCache();
}

// One BotAccount record holding `drops`: [{ name, game, itemKey?, count?, sold?, connected?, setId?, to? }].
async function record(login, drops) {
  seq += 1;
  const a = await BotAccount.create({
    clientSecret: "cs-" + login + "-" + seq,
    login,
    credUsername: login,
    credPassword: encrypt("pw-" + login),
    hasPassword: true,
    lastScanStatus: "ok",
  });
  let n = 0;
  for (const d of drops) {
    n += 1;
    await DropLog.create({
      account: a._id,
      benefitId: "b-" + seq + "-" + n,
      login,
      name: d.name,
      game: d.game,
      itemKey: d.itemKey || key(d.name, d.game),
      count: d.count || 1,
      connected: !!d.connected,
      soldAt: d.sold ? new Date() : null,
      soldToUsername: d.sold ? d.to || "ggsel" : "",
      soldSetId: d.sold ? d.setId || "6aa40ec0fef8fbebb4921624" : "",
    });
  }
  return a;
}

const free = (names, game) => names.map((name) => ({ name, game }));
const sold = (names, game, over = {}) => names.map((name) => ({ name, game, sold: true, ...over }));

async function setOf(name, items) {
  return (await DropSet.create({ name, items, listed: true, price: 1 })).toObject();
}

const logins = (list) => list.map((x) => x.login).sort();
const stockOf = async (set) => (await shop.stockForSets([set])).get(String(set._id)).stock;
const catalogStockOf = async (set) => (await catalog.stockForSetsBatched([set])).get(String(set._id)).stock;

test("an account already sold with another bundle of the game is not offered, and is not counted as stock", async () => {
  await clean();
  await record("clean1", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  // Delivered on GGSel with the Early Access bundle; its WARDOG drop was never part of that set.
  await record("soldea", [...free(["WARDOG"], WD), ...sold(EA, WD)]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);

  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["clean1"]);
  assert.equal(await stockOf(wardog), 1);
  assert.equal(await catalogStockOf(wardog), 1);
});

test("what an account sold for ANOTHER game does not take it for this one", async () => {
  await clean();
  await record("clean1", free(["WARDOG"], WD));
  // An "everything" account: its Rocket League bundle went to a buyer, WARDOGS did not.
  await record("mixed", [...free(["WARDOG"], WD), ...sold(["Octane Decal"], "Rocket League")]);
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);

  const avail = await shop.availableAccountsForSet(wardog);
  // Still sellable — and still ranked behind the account nobody else has a claim on.
  assert.deepEqual(avail.map((a) => a.login), ["clean1", "mixed"]);
  assert.equal(await stockOf(wardog), 2);
  assert.equal(await catalogStockOf(wardog), 2);
});

test("a redeemed drop of the game, a real sale, and a spare copy sold elsewhere all take the account", async () => {
  await clean();
  await record("clean1", free(["WARDOG"], WD));
  await record("redeemed", [...free(["WARDOG"], WD), { name: EA[0], game: WD, connected: true }]);
  await record("shopsale", [...free(["WARDOG"], WD), ...sold([EA[0]], WD, { to: "some-reseller", setId: "6ab000000000000000000001" })]);
  // Two copies of the very item, one already sold with another set: the game is taken.
  await record("twocopies", [...free(["WARDOG"], WD), ...sold(["WARDOG"], WD)]);
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);

  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["clean1"]);
  assert.equal(await stockOf(wardog), 1);
});

test("an account reserved for a live listing of the game's other bundle is that listing's — until it is released", async () => {
  await clean();
  const ea = await setOf("WARDOGS — Early Access 0.1", EA.map((n) => item(n, WD)));
  const a = await record("onlive", [...free(["WARDOG"], WD), ...sold(EA, WD, { to: "gameflip", setId: String(ea._id) })]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);

  // The Shop does not skip accounts on a live listing, so this is its only guard.
  assert.deepEqual(await shop.availableAccountsForSet(wardog), []);
  assert.equal(await stockOf(wardog), 0);

  // Delisted and released: nobody has a claim on the account any more — and the
  // release itself says so, with no wait for the cached index to lapse.
  await releaseSetForAccounts([String(a._id)], String(ea._id));
  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["onlive"]);
  assert.equal(await stockOf(wardog), 1);
});

test("the login's other record counts: a twin whose sibling sold the game's other bundle is not offered", async () => {
  await clean();
  await record("clean1", free(["WARDOG"], WD));
  await record("twinacc", free(["WARDOG"], WD));
  await record("TwinAcc", sold(EA, WD)); // the same Twitch account, re-minted token
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);

  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["clean1"]);
  assert.equal(await stockOf(wardog), 1);
  assert.equal(await catalogStockOf(wardog), 1);
});

test("the auto-lister delivers only accounts not taken for the game (WARDOGS replayed)", async () => {
  await clean();
  for (const login of ["wd1", "wd2", "wd3"]) await record(login, [...free(["WARDOG"], WD), ...free(EA, WD)]);
  // Already delivered with the Early Access bundle, on a row that is no longer live.
  for (const login of ["wd4", "wd5"]) await record(login, [...free(["WARDOG"], WD), ...sold(EA, WD)]);
  const task = { assignedAccounts: ["wd1", "wd2", "wd3", "wd4", "wd5"] };
  const items = [item("WARDOG", WD)];

  assert.deepEqual(logins(await autoLister.verifiedHoldersForItems(task, items)), ["wd1", "wd2", "wd3"]);
  assert.deepEqual(logins(await autoLister.pickDeliveryAccounts(task, 9, items)), ["wd1", "wd2", "wd3"]);
});

test("switched off, every path behaves as it did before", async () => {
  await clean();
  await record("clean1", free(["WARDOG"], WD));
  await record("soldea", [...free(["WARDOG"], WD), ...sold(EA, WD)]);
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);
  const task = { assignedAccounts: ["clean1", "soldea"] };

  const orig = settings.getAutoFarm;
  settings.getAutoFarm = () => ({ ...orig(), sameGameSaleGuard: false });
  try {
    assert.equal(takenForGame.guardOn(), false);
    assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["clean1", "soldea"]);
    assert.equal(await stockOf(wardog), 2);
    assert.equal(await catalogStockOf(wardog), 2);
    assert.deepEqual(logins(await autoLister.pickDeliveryAccounts(task, 9, [item("WARDOG", WD)])), ["clean1", "soldea"]);
  } finally {
    settings.getAutoFarm = orig;
  }
  assert.equal(takenForGame.guardOn(), true, "on unless switched off");
  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["clean1"]);
});

test("a failed read refuses the sale instead of selling anyway", async () => {
  await clean();
  await record("clean1", free(["WARDOG"], WD));
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);
  const orig = DropLog.aggregate;
  DropLog.aggregate = function (pipeline, ...rest) {
    // Only the guard's own read fails; the holdings read goes through.
    if (JSON.stringify(pipeline).includes('"$split"')) return Promise.reject(new Error("mongo went away"));
    return orig.call(this, pipeline, ...rest);
  };
  try {
    await assert.rejects(shop.availableAccountsForSet(wardog), /mongo went away/);
    await assert.rejects(autoLister.verifiedHoldersForItems({ assignedAccounts: ["clean1"] }, [item("WARDOG", WD)]), /mongo went away/);
    // The counts too: a number nobody could read is not a number to advertise.
    await assert.rejects(shop.stockForSets([wardog]), /mongo went away/);
    await assert.rejects(catalog.stockForSetsBatched([wardog]), /mongo went away/);
  } finally {
    DropLog.aggregate = orig;
  }
});

test("a key stored with capitals in its game half is the same game; a key with no game half is no game; a key that is not a string breaks nothing", async () => {
  await clean();
  // As the archive's own ASCII-only lowercasing leaves a Cyrillic game name.
  const kept = (name) => name.toLowerCase() + "|Мир Танков";
  const MT = "Мир Танков";
  await record("clean1", [{ name: "Аватар", game: MT, itemKey: kept("Аватар") }]);
  await record("soldmt", [{ name: "Аватар", game: MT, itemKey: kept("Аватар") }, { name: "Медаль", game: MT, itemKey: kept("Медаль"), sold: true }]);
  // Sold drops whose keys carry no game: one of them even reads like a game's name.
  const odd = await record("oddkeys", [{ name: "Аватар", game: MT, itemKey: kept("Аватар") }, { name: "x", game: "", itemKey: "мир танков", sold: true }]);
  // Written past the schema: an itemKey that is not a string, on a sold drop.
  await DropLog.collection.insertOne({ account: odd._id, benefitId: "raw-1", login: "oddkeys", name: "raw", game: "", itemKey: 20261009, count: 1, connected: false, soldAt: new Date(), soldToUsername: "ggsel" });
  const set = await setOf("Мир танков", [{ itemKey: kept("Аватар"), name: "Аватар", game: MT, qty: 1 }]);

  assert.deepEqual(logins(await shop.availableAccountsForSet(set)), ["clean1", "oddkeys"]);
  assert.equal(await stockOf(set), 2);
});

test("the rule is decided where the reservation is made: of two claims that both listed an account, the second is refused", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);
  const ea = await setOf("WARDOGS — Early Access 0.1", EA.map((n) => item(n, WD)));
  const freeRows = (set) => DropLog.countDocuments({ account: a._id, itemKey: { $in: set.items.map((i) => i.itemKey) }, soldAt: null });

  // Two claimers list their candidates before either has reserved anything.
  const [forWardog, forEa] = await Promise.all([shop.availableAccountsForSet(wardog), shop.availableAccountsForSet(ea)]);
  assert.deepEqual([logins(forWardog), logins(forEa)], [["acct"], ["acct"]]);

  assert.equal(await reserveSetOnAccount(forEa[0].accountId, ea, { soldToUsername: "gameflip", soldSetId: String(ea._id) }), true);
  // Its keys are all free, so nothing but the game stands in the way.
  assert.equal(await reserveSetOnAccount(forWardog[0].accountId, wardog, { soldToUsername: "g2g", soldSetId: String(wardog._id) }), false);
  assert.equal(await freeRows(wardog), 1, "handed back, not left half-stamped");
  assert.equal(await freeRows(ea), 0, "the reservation that won is untouched");

  // Recording what has already happened is never refused.
  assert.equal(await reserveSetOnAccount(a._id, wardog, { soldToUsername: "g2g", soldSetId: String(wardog._id), evenIfTaken: true }), true);
  assert.equal(await freeRows(wardog), 0);
});

test("the reservation asks the archive, not the cached index: a sale nothing here was told about still refuses it", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  await record("twinacc", free(["WARDOG"], WD));
  await record("TwinAcc", free(EA, WD));
  const other = await record("rlsold", [...free(["WARDOG"], WD), ...sold(["Octane Decal"], "Rocket League")]);
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);
  const opts = { soldToUsername: "g2g", soldSetId: String(wardog._id) };
  assert.equal((await shop.availableAccountsForSet(wardog)).length, 3); // the index is cached: nothing taken

  // Another process sells one Early Access drop; a scan marks the twin's redeemed. No hook fires.
  await DropLog.updateOne({ account: a._id, itemKey: key(EA[0], WD) }, { $set: { soldAt: new Date(), soldToUsername: "some-buyer" } });
  await DropLog.updateOne({ login: "TwinAcc", itemKey: key(EA[1], WD) }, { $set: { connected: true } });
  // The selector's copy has not lapsed: it still offers both ...
  const stale = await shop.availableAccountsForSet(wardog);
  assert.deepEqual(logins(stale), ["acct", "rlsold", "twinacc"]);
  // ... and the reservation refuses both, on what the archive says now.
  for (const login of ["acct", "twinacc"]) {
    assert.equal(await reserveSetOnAccount(stale.find((c) => c.login === login).accountId, wardog, opts), false, login);
  }
  // Sold for another game only: that is still a sale to make.
  assert.equal(await reserveSetOnAccount(other._id, wardog, opts), true);

  // Switched off, the reservation is what it was.
  await guardOff(async () => {
    assert.equal(await reserveSetOnAccount(a._id, wardog, opts), true);
  });
});

test("recording what already happened is never refused: a Digiseller line retired, a listing's own account re-reserved", async () => {
  await clean();
  const MarketplaceListing = require("../models/MarketplaceListing");
  const AuditFinding = require("../models/AuditFinding");
  await Promise.all([MarketplaceListing.deleteMany({}), AuditFinding.deleteMany({})]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);
  const takenRows = (a) => DropLog.find({ account: a._id, itemKey: key("WARDOG", WD) }, { soldAt: 1, soldToUsername: 1 }).lean();

  // Its line is already on a Digiseller product — and its Early Access drops went out elsewhere.
  const ds = require("../utils/digisellerFulfiller");
  const manual = await record("manualline", [...free(["WARDOG"], WD), ...sold(EA, WD)]);
  assert.equal(await ds.retireManualAccounts(["manualline:pw"], wardog), 1);
  assert.equal((await takenRows(manual))[0].soldToUsername, ds.DS_MANUAL_TAG);

  // A live Gameflip listing carries this account, but its drops are not reserved for it.
  const listed = await record("onlisting", [...free(["WARDOG"], WD), ...sold(EA, WD)]);
  const listing = await MarketplaceListing.create({ set: wardog._id, marketplace: "gameflip", externalId: "gf-1", status: "active", accountId: String(listed._id), accountLogin: "onlisting" });
  const finding = await AuditFinding.create({ type: "claim-mismatch", marketplace: "gameflip", listing: listing._id, accountId: String(listed._id), accountLogin: "onlisting", dedupeKey: "claim-mismatch:gf-1", status: "open" });
  const fixed = await require("../utils/guardianFixes").fixFinding(String(finding._id));
  assert.equal(fixed.action, "reserve");
  assert.equal((await takenRows(listed))[0].soldToUsername, "gameflip");
});

test("a reservation that cannot be checked is handed back and fails loudly", async () => {
  await clean();
  const a = await record("acct", free(["WARDOG"], WD));
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);
  const orig = DropLog.find;
  DropLog.find = function (query, ...rest) {
    // Only the reservation's own look at the archive fails.
    if (JSON.stringify(query).includes('"connected":true')) throw new Error("mongo went away");
    return orig.call(this, query, ...rest);
  };
  try {
    await assert.rejects(reserveSetOnAccount(a._id, wardog, { soldToUsername: "g2g", soldSetId: String(wardog._id) }), /mongo went away/);
  } finally {
    DropLog.find = orig;
  }
  assert.equal(await DropLog.countDocuments({ account: a._id, soldAt: null }), 1, "nothing left reserved by a claim that never completed");
});

test("the game is read from the item key, whatever its script and however the name is punctuated", () => {
  assert.equal(takenForGame.gameOfItemKey("wardog|wardogs"), "wardogs");
  assert.equal(takenForGame.gameOfItemKey("аватар «медаль хочу»|мир танков"), "мир танков");
  // A "|" inside the reward's own name: the game is what follows the LAST one.
  assert.equal(takenForGame.gameOfItemKey("skin | gold edition|rocket league"), "rocket league");
  // A key with no game half belongs to no game: nothing is ever refused on it.
  assert.equal(takenForGame.gameOfItemKey("legacy-benefit-id"), "");
  assert.equal(takenForGame.gameOfItemKey(""), "");
  assert.deepEqual([...takenForGame.gamesOfItems([item("A", "Game One"), item("B", "game one"), item("C", "Game Two"), { itemKey: "nokey" }, null])], ["game one", "game two"]);
  assert.equal(takenForGame.hitsGame(new Set(["wardogs"]), new Set(["rocket league", "wardogs"])), true);
  assert.equal(takenForGame.hitsGame(new Set(["wardogs"]), new Set(["rocket league"])), false);
  assert.equal(takenForGame.hitsGame(undefined, new Set(["wardogs"])), false);
});

test("a non-Latin game name is matched exactly, sold and free alike", async () => {
  await clean();
  const MT = "Мир танков";
  await record("clean1", free(["Аватар"], MT));
  await record("soldmt", [...free(["Аватар"], MT), ...sold(["Медаль"], MT)]);
  const set = await setOf("Мир танков", [item("Аватар", MT)]);
  assert.deepEqual(logins(await shop.availableAccountsForSet(set)), ["clean1"]);
  assert.equal(await stockOf(set), 1);
});

test("a bundle of several games is refused when the account is taken for ANY of them", async () => {
  await clean();
  const RL = "Rocket League";
  await record("clean1", [...free(["WARDOG"], WD), ...free(["Octane Decal"], RL)]);
  await record("rltaken", [...free(["WARDOG"], WD), ...free(["Octane Decal"], RL), ...sold(["Wheels"], RL)]);
  const both = await setOf("Two games", [item("WARDOG", WD), item("Octane Decal", RL)]);
  assert.deepEqual(logins(await shop.availableAccountsForSet(both)), ["clean1"]);
  assert.equal(await stockOf(both), 1);
});

test("a reservation made here is known at once; so is its release", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);
  const ea = await setOf("WARDOGS — Early Access 0.1", EA.map((n) => item(n, WD)));
  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["acct"]); // the index is now cached
  assert.equal(await stockOf(ea), 1);

  // The Shop sells the Early Access bundle on it (no listing row is ever written for that).
  assert.equal(await reserveSetOnAccount(a._id, ea, { soldToUsername: "some-reseller", soldSetId: String(ea._id), realSale: true }), true);
  // The very next claim for the game's other bundle must not get this account.
  assert.deepEqual(await shop.availableAccountsForSet(wardog), []);
  assert.equal(await stockOf(wardog), 0);

  // Refunded: the account is whole again, and sellable again, at once.
  await releaseSetForAccounts([String(a._id)], String(ea._id));
  assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["acct"]);
  assert.equal(await stockOf(wardog), 1);
});

// Index reads, told apart: the whole fleet, or only the accounts a release freed.
function countIndexReads(reads, hold = null) {
  const orig = DropLog.aggregate;
  DropLog.aggregate = function (pipeline, ...rest) {
    const text = JSON.stringify(pipeline);
    if (!text.includes('"$split"')) return orig.call(this, pipeline, ...rest);
    const kind = text.includes('"account":{"$in"') ? "accounts" : "fleet";
    reads[kind] += 1;
    if (hold && kind === "accounts") return hold(() => orig.call(this, pipeline, ...rest));
    return orig.call(this, pipeline, ...rest);
  };
  return () => {
    DropLog.aggregate = orig;
  };
}

test("a release re-reads the accounts it freed, not the fleet — and an account with another sale of the game stays taken", async () => {
  await clean();
  const ea = await setOf("WARDOGS — Early Access 0.1", EA.map((n) => item(n, WD)));
  const onLive = { to: "gameflip", setId: String(ea._id) };
  const a = await record("onlive", [...free(["WARDOG"], WD), ...sold(EA, WD, onLive)]);
  // Also on that listing — and one more WARDOGS drop already went to a Shop buyer.
  const b = await record("twice", [...free(["WARDOG"], WD), ...sold(EA, WD, onLive), ...sold(["Founder Tag"], WD, { to: "some-buyer", setId: "6ab000000000000000000002" })]);
  await record("elsewhere", [...free(["WARDOG"], WD), ...sold(EA, WD)]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);

  const reads = { fleet: 0, accounts: 0 };
  const restore = countIndexReads(reads);
  try {
    assert.equal(await stockOf(wardog), 0);
    // The listing is taken down: both of its accounts are released.
    await releaseSetForAccounts([String(a._id), String(b._id)], String(ea._id), "gameflip");
    assert.deepEqual(logins(await shop.availableAccountsForSet(wardog)), ["onlive"]);
    assert.equal(await stockOf(wardog), 1);
    assert.deepEqual(reads, { fleet: 1, accounts: 1 });
  } finally {
    restore();
  }
});

test("a reservation that lands while a release is being re-read is not lost: the copy is thrown away", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);
  assert.equal(await stockOf(wardog), 1); // the index is cached: nothing taken

  const reads = { fleet: 0, accounts: 0 };
  let letGo;
  // The release's re-read hangs, then answers with what it saw BEFORE the reservation below.
  const restore = countIndexReads(reads, () => new Promise((resolve) => (letGo = () => resolve([]))));
  try {
    const releasing = takenForGame.noteReleased([String(a._id)]);
    await new Promise((resolve) => setImmediate(resolve));
    await DropLog.updateOne({ account: a._id, itemKey: key(EA[0], WD) }, { $set: { soldAt: new Date(), soldToUsername: "ggsel" } });
    takenForGame.noteReserved(String(a._id), [item(EA[0], WD)]);
    letGo();
    await releasing;
    assert.deepEqual(await shop.availableAccountsForSet(wardog), []);
    assert.deepEqual(reads, { fleet: 1, accounts: 1 }, "the stale answer was not kept: the fleet was read again");
  } finally {
    restore();
  }
});

test("a write this process did not make is picked up when the cached index lapses", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  const wardog = await setOf("WARDOGS", [item("WARDOG", WD)]);
  assert.equal(await stockOf(wardog), 1); // the index is now cached

  // A scan marks one of its other drops redeemed (or a script reserves it): no hook fires.
  await DropLog.updateOne({ account: a._id, itemKey: key(EA[0], WD) }, { $set: { connected: true } });
  assert.equal(takenForGame.CACHE_MS, 30000, "the most this can lag by");
  assert.equal(await stockOf(wardog), 1);
  // Half a minute later the copy is too old to serve, and the archive is asked again.
  const realNow = Date.now;
  Date.now = () => realNow() + takenForGame.CACHE_MS + 1000;
  try {
    assert.equal(await stockOf(wardog), 0);
    assert.deepEqual(await shop.availableAccountsForSet(wardog), []);
  } finally {
    Date.now = realNow;
  }
});

test("whoever asks after a reservation is not handed a read that began before it", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  const wardog = await setOf("WARDOGS — Beta & Launch", [item("WARDOG", WD)]);
  const ea = await setOf("WARDOGS — Early Access 0.1", EA.map((n) => item(n, WD)));
  const reads = { fleet: 0, accounts: 0 };
  const orig = DropLog.aggregate;
  let letGo;
  DropLog.aggregate = function (pipeline, ...rest) {
    const text = JSON.stringify(pipeline);
    if (!text.includes('"$split"') || text.includes('"account":{"$in"')) return orig.call(this, pipeline, ...rest);
    reads.fleet += 1;
    if (reads.fleet > 1) return orig.call(this, pipeline, ...rest);
    // The first fleet read is slow, and answers with what was true when it began: nothing taken.
    return new Promise((resolve) => (letGo = () => resolve([])));
  };
  try {
    const early = takenForGame.takenIndex();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await reserveSetOnAccount(a._id, ea, { soldToUsername: "gameflip", soldSetId: String(ea._id) }), true);
    // Asked after the reservation completed, with that read still under way.
    const late = shop.availableAccountsForSet(wardog);
    const answer = await Promise.race([late, new Promise((resolve) => setTimeout(() => resolve("still waiting on the old read"), 2000))]);
    letGo();
    await early;
    await late;
    assert.deepEqual(answer, [], "answered by a read of its own, begun after the reservation");
    assert.equal(reads.fleet, 2);
  } finally {
    DropLog.aggregate = orig;
  }
});

// ---------------------------------------------------------------------------
// The storefront's profile planner (utils/catalogProfiles.js) groups accounts by
// the drops they still hold FREE for a game. What is left on an account whose
// other drops for that game went out with another listing is such a group too:
// that is where the bundles nobody could be handed came from.
// ---------------------------------------------------------------------------
const MR = "Marvel Rivals";
const OW = "Overwatch";

async function seedProfileStock() {
  // Two untouched accounts hold the whole game.
  for (const login of ["full1", "full2"]) await record(login, free(["Spray", "Nameplate", "Costume"], MR));
  // Three whose Costume went out with another listing: this is what is left on them.
  for (const login of ["left1", "left2", "left3"]) await record(login, [...free(["Spray", "Nameplate"], MR), ...sold(["Costume"], MR)]);
  // One profile, mixed: two clean accounts with two copies each ...
  for (const login of ["ow1", "ow2"]) await record(login, [{ name: "Skin", game: OW, count: 2 }]);
  // ... one whose Charm is sold (and which holds a single copy) ...
  await record("owsold", [{ name: "Skin", game: OW, count: 1 }, ...sold(["Charm"], OW)]);
  // ... and one sold for another game only, so still Overwatch stock.
  await record("owother", [{ name: "Skin", game: OW, count: 2 }, ...sold(["Octane Decal"], "Rocket League")]);
}

const guardOff = async (fn) => {
  const orig = settings.getAutoFarm;
  settings.getAutoFarm = () => ({ ...orig(), sameGameSaleGuard: false });
  try {
    return await fn();
  } finally {
    settings.getAutoFarm = orig;
  }
};

test("the storefront's profile planner bundles clean accounts only: what is left on a sold account is not a bundle", async () => {
  await clean();
  await seedProfileStock();
  const { buildCatalogProfilePlan } = require("../utils/catalogProfiles");
  const byItems = (plan) => Object.fromEntries(plan.map((p) => [p.items.map((i) => i.name).sort().join("+"), p]));

  const plan = byItems(await buildCatalogProfilePlan({ games: [MR, OW] }));
  assert.deepEqual(Object.keys(plan).sort(), ["Costume+Nameplate+Spray", "Skin"]);
  assert.deepEqual(plan["Costume+Nameplate+Spray"].logins, ["full1", "full2"]);
  // The mixed profile keeps its clean accounts — and promises what THEY hold.
  assert.deepEqual(plan.Skin.logins, ["ow1", "ow2", "owother"]);
  assert.equal(plan.Skin.stock, 3);
  assert.equal(plan.Skin.accountIds.length, 3);
  assert.equal(plan.Skin.items[0].count, 2);

  // As it was: the leftovers were a bundle of their own, bigger than the real one.
  const before = byItems(await guardOff(() => buildCatalogProfilePlan({ games: [MR, OW] })));
  assert.deepEqual(before["Nameplate+Spray"].logins, ["left1", "left2", "left3"]);
  assert.deepEqual(before.Skin.logins, ["ow1", "ow2", "owother", "owsold"]);
  assert.equal(before.Skin.items[0].count, 1);
});

test("the storefront sync takes a leftovers-only card off sale and cuts a mixed one down to the accounts a buyer can get", async () => {
  await clean();
  await seedProfileStock();
  const cards = async () =>
    Object.fromEntries(
      (await DropSet.find({ sourceType: "catalog_profile" }).lean()).map((s) => [s.items.map((i) => i.name).sort().join("+"), s]),
    );

  // The storefront as an unguarded sync leaves it.
  await guardOff(() => catalog.syncInventoryVariants({ apply: true, games: [MR, OW] }));
  const before = await cards();
  assert.equal(before["Nameplate+Spray"].listed, true);
  assert.equal(before.Skin.accountScopeLogins.length, 4);
  // Guarded, the Shop already refuses those accounts: the card shows more than a claim gets.
  assert.equal(await stockOf(before["Nameplate+Spray"]), 0);
  assert.equal(await stockOf(before.Skin), 3);

  const res = await catalog.syncInventoryVariants({ apply: true, games: [MR, OW] });
  assert.equal(res.count, 2);
  const after = await cards();
  assert.equal(after["Nameplate+Spray"].listed, false);
  assert.equal(after["Nameplate+Spray"].publicCatalog, false);
  assert.equal(after["Costume+Nameplate+Spray"].listed, true);
  assert.equal(after.Skin.listed, true);
  assert.deepEqual([...after.Skin.accountScopeLogins].sort(), ["ow1", "ow2", "owother"]);
  assert.equal(after.Skin.bulkMinQty, 3);
  assert.equal(after.Skin.items[0].qty, 2);
  // The planner's number, the Shop's number and what a claim is offered agree.
  const planned = res.plan.find((row) => row.sourceEventKey === after.Skin.sourceEventKey);
  assert.equal(planned.stock, 3);
  assert.equal(await stockOf(after.Skin), 3);
  assert.equal((await shop.availableAccountsForSet(after.Skin)).length, 3);
});

test("a read that was under way when a reservation landed is served once and not kept", async () => {
  await clean();
  const a = await record("acct", [...free(["WARDOG"], WD), ...free(EA, WD)]);
  const orig = DropLog.aggregate;
  let indexReads = 0;
  let letGo;
  DropLog.aggregate = function (pipeline, ...rest) {
    if (!JSON.stringify(pipeline).includes('"$split"')) return orig.call(this, pipeline, ...rest);
    indexReads += 1;
    if (indexReads > 1) return orig.call(this, pipeline, ...rest);
    // The first index read hangs until told to finish.
    return new Promise((resolve) => {
      letGo = () => resolve(orig.call(this, pipeline, ...rest));
    });
  };
  try {
    const underWay = takenForGame.takenIndex();
    await new Promise((resolve) => setImmediate(resolve));
    // A reservation lands while it is still reading: it cannot have seen it.
    takenForGame.noteReserved(String(a._id), [item(EA[0], WD)]);
    letGo();
    await underWay;
    await takenForGame.takenIndex();
    assert.equal(indexReads, 2, "read again rather than trusting the copy that missed the reservation");
    // And with no write in between, the copy is kept.
    await takenForGame.takenIndex();
    assert.equal(indexReads, 2);
  } finally {
    DropLog.aggregate = orig;
  }
});
