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

// One BotAccount record holding `drops`: [{ name, game, count?, sold?, connected?, setId?, to? }].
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
      itemKey: key(d.name, d.game),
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
  } finally {
    DropLog.aggregate = orig;
  }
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
  takenForGame.__resetCache(); // what the lapse of CACHE_MS does
  assert.equal(await stockOf(wardog), 0);
  assert.deepEqual(await shop.availableAccountsForSet(wardog), []);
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
