/* global fetch */
// The lifecycle pass over HELD auto-farm accounts on Gameflip, on a real
// MongoDB (mongodb-memory-server) with the real claim layer and the real
// auto-farm stock rules — only Gameflip itself and the bot hosts are stubbed.
//
// tests/noclaimListings.test.js and tests/autofarmStock.test.js cover these
// steps one module at a time over hand-written in-memory models. This file is
// the other half: the same steps end to end, so a query that only a fake model
// accepts (a missing field against `$nin`, `$and` beside `$or`, a
// compare-and-set on `null`) cannot hide, and so that "handed back" means what
// it has to mean — the ledger gone, the hold's stamps off, the pool row's note
// back — and not just "releaseClaim was called".
//
// The last section is a NO-CLAIM BOT's account on a cancelled (refunded)
// listing: retired like an auto-farm one, and followed through that farm's own
// post-sale path for real — noclaimStock.spendPending and the engine's
// spendAccount / retireSoldFromBots over an in-memory fleet host — down to the
// owner's message, the spent view and the demand model.
process.env.CRED_SECRET ||= "noclaim-gameflip-pass-test-cred-secret";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

// Every message to the owner's phone, captured. Swapped in BEFORE anything
// that keeps its own reference to sendTelegram is loaded (the engine and the
// sale watcher both take it at load), so nothing here can reach Telegram.
const telegram = require("../utils/telegram");
const told = [];
const realSendTelegram = telegram.sendTelegram;
telegram.sendTelegram = async (text) => {
  told.push(String(text));
};

const MarketplaceListing = require("../models/MarketplaceListing");
const UnclaimedAccount = require("../models/UnclaimedAccount");
const AvailableAccount = require("../models/AvailableAccount");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const DropSet = require("../models/DropSet");
const SaleSignal = require("../models/SaleSignal");
const RenterBotStack = require("../models/RenterBotStack");
const AutoFarmTask = require("../models/AutoFarmTask");
const NoclaimSpentAccount = require("../models/NoclaimSpentAccount");
const SystemEvent = require("../models/SystemEvent");
const mp = require("../utils/marketplaces");
const settings = require("../utils/settings");
const hosts = require("../utils/botHosts");
const afs = require("../utils/autofarmStock");
const gf = require("../utils/gameflipFulfiller");
const nl = require("../utils/noclaimListings");
const ncs = require("../utils/noclaimStock");
const ual = require("../utils/unclaimedAutoList");
const farmDemand = require("../utils/farmDemand");

let mem;
const HOUR = 60 * 60 * 1000;
const TAG = "unclaimed-sale:gameflip";

// The no-claim fleet's host, in memory: bot id -> its config. It understands
// exactly what the engine's clean-up does there — list the configs, read one,
// write one (the guarded write) — and answers nothing to the rest (docker, the
// bot markers), as a parked bot's host would.
const fleet = new Map();
const FLEET_DIR = "/home/ubuntu/twitchbot-noclaim/bots";
const fleetPath = (id) => FLEET_DIR + "/" + id + "/Configuration/config.json";
const fleetId = (file) => String(file).slice(FLEET_DIR.length + 1).split("/")[0];
const fleetWrites = [];
// Run once, in the middle of the next config write: whatever lands while a
// clean-up is at work on the bot host.
let onFleetWrite = null;
function fleetAdd(botId, user, game = "Overwatch") {
  if (!fleet.has(botId)) fleet.set(botId, { FavouriteGames: [game], TwitchSettings: { TwitchUsers: [] } });
  fleet.get(botId).TwitchSettings.TwitchUsers.push(user);
}
const fleetLogins = (botId) =>
  ((fleet.get(botId) || { TwitchSettings: { TwitchUsers: [] } }).TwitchSettings.TwitchUsers || []).map((u) => u.Login);

// What Gameflip holds, per listing id: a status, or absent = it 404s.
const gameflip = new Map();
const calls = { status: [], end: [] };
let endMode = "ok"; // "ok" deletes; "swallow" answers and changes nothing

const real = {
  gameflipListingStatus: mp.gameflipListingStatus,
  gameflipEndListing: mp.gameflipEndListing,
  gameflipListingIdsByStatus: mp.gameflipListingIdsByStatus,
  gameflipListingState: mp.gameflipListingState,
  getNoclaimShopSettings: settings.getNoclaimShopSettings,
  getAutoFarm: settings.getAutoFarm,
  parkHeld: afs.parkHeld,
  retirePending: afs.retirePending,
  relistNoclaimSuccessor: gf.relistNoclaimSuccessor,
  resolveHost: hosts.resolveHost,
  runShell: hosts.runShell,
  readFiles: hosts.readFiles,
  guardedWriteScript: hosts.guardedWriteScript,
  attachListing: ncs.attachListing,
  markSold: ncs.markSold,
  refundSale: ncs.refundSale,
  inventoryForCandidate: ual.inventoryForCandidate,
  gameflipRefundedOrders: mp.gameflipRefundedOrders,
};

// Gameflip's REFUNDED orders ("rescinded"), by listing id: what the refund
// watch reads. `refundRead` counts the reads and can make one fail.
const refunded = [];
const refundRead = { n: 0, fails: null, found: null, read: null };

function http(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("noclaim-gameflip-pass"));
  // (A listing may also be held as { status, expired, expiration }: one whose
  // date has passed while Gameflip still shows it under another status.)
  mp.gameflipListingStatus = async (id) => {
    calls.status.push(id);
    if (!gameflip.has(id)) throw http(404, 'Gameflip listing status: {"status":"FAILURE","data":null,"error":{"message":"Not Found","code":404,"http_status":404}}');
    const st = gameflip.get(id);
    if (st instanceof Error) throw st;
    return st && typeof st === "object" ? st.status : st;
  };
  mp.gameflipEndListing = async (id, opts) => {
    calls.end.push([id, opts && opts.status]);
    if (endMode === "swallow") throw http(409, "Gameflip end listing: " + id + " still exists after the delete");
    gameflip.delete(id);
    return { deleted: true, confirmed: true };
  };
  // The sale watcher's two views of Gameflip: the bulk sweeps, and one listing.
  mp.gameflipListingIdsByStatus = async (status) =>
    new Set([...gameflip].filter(([, st]) => st === status).map(([id]) => id));
  mp.gameflipListingState = async (id) => {
    if (!gameflip.has(id)) throw http(404, 'Gameflip listing status: {"status":"FAILURE","data":null,"error":{"message":"Not Found","code":404,"http_status":404}}');
    const st = gameflip.get(id);
    if (st instanceof Error) throw st;
    if (st && typeof st === "object") return st;
    return { status: st, expiration: null, expired: st === "expired" };
  };
  mp.gameflipRefundedOrders = async () => {
    refundRead.n++;
    if (refundRead.fails) throw refundRead.fails;
    return {
      orders: refunded.map((listingId) => ({ listingId, settled: new Date().toISOString(), updated: new Date().toISOString(), priceUsd: 0 })),
      found: refundRead.found == null ? refunded.length : refundRead.found,
      ...(refundRead.read == null ? {} : { read: refundRead.read }),
    };
  };
  // The pass with nothing but its Gameflip steps doing work: no live Twitch
  // re-checks, no top-up, the lister off — and no bot host is ever read (the
  // park and the sold clean-up have their own tests; the real park is run
  // further down against an empty fleet).
  settings.getNoclaimShopSettings = () => ({ enabled: true, autoDeliver: true, topUp: false, healthPerPass: 0, passEveryMin: 10 });
  settings.getAutoFarm = () => ({});
  afs.parkHeld = async () => ({ pending: 0, retired: 0, waiting: 0, removed: 0, reloaded: [], errors: [] });
  afs.retirePending = async () => ({ pending: 0, retired: 0, waiting: 0, removed: 0, reloaded: [], errors: [] });
  gf.relistNoclaimSuccessor = async () => null;
  // The fleet host (see `fleet`). The engine reaches it through these four.
  hosts.resolveHost = (id) => (id === "contabo" ? { id: "contabo", name: "contabo" } : real.resolveHost(id));
  hosts.guardedWriteScript = (dest) => "WRITE " + dest;
  hosts.runShell = async (host, script, { input } = {}) => {
    const s = String(script);
    if (s.startsWith("WRITE ")) {
      fleet.set(fleetId(s.slice(6)), JSON.parse(input));
      fleetWrites.push(fleetId(s.slice(6)));
      if (onFleetWrite) {
        const landing = onFleetWrite;
        onFleetWrite = null;
        await landing();
      }
      return { stdout: "" };
    }
    if (s.startsWith("ls -1d ")) return { stdout: [...fleet.keys()].map(fleetPath).join("\n") };
    const cat = /&& cat '([^']+)'/.exec(s);
    if (cat) return { stdout: fleet.has(fleetId(cat[1])) ? JSON.stringify(fleet.get(fleetId(cat[1]))) : "" };
    return { stdout: "" };
  };
  hosts.readFiles = async (host, files) =>
    Object.fromEntries(
      files.map((f) => [
        f,
        fleet.has(fleetId(f)) ? { ok: true, text: JSON.stringify(fleet.get(fleetId(f))) } : { ok: false, error: "Not found" },
      ]),
    );
});

test.after(async () => {
  mp.gameflipListingStatus = real.gameflipListingStatus;
  mp.gameflipEndListing = real.gameflipEndListing;
  mp.gameflipListingIdsByStatus = real.gameflipListingIdsByStatus;
  mp.gameflipListingState = real.gameflipListingState;
  mp.gameflipRefundedOrders = real.gameflipRefundedOrders;
  settings.getNoclaimShopSettings = real.getNoclaimShopSettings;
  settings.getAutoFarm = real.getAutoFarm;
  afs.parkHeld = real.parkHeld;
  afs.retirePending = real.retirePending;
  gf.relistNoclaimSuccessor = real.relistNoclaimSuccessor;
  hosts.resolveHost = real.resolveHost;
  hosts.runShell = real.runShell;
  hosts.readFiles = real.readFiles;
  hosts.guardedWriteScript = real.guardedWriteScript;
  ncs.attachListing = real.attachListing;
  ncs.markSold = real.markSold;
  ncs.refundSale = real.refundSale;
  ual.inventoryForCandidate = real.inventoryForCandidate;
  telegram.sendTelegram = realSendTelegram;
  // logEvent writes are not awaited by the modules; let them land.
  await new Promise((r) => setTimeout(r, 50));
  await mongoose.disconnect();
  if (mem) await mem.stop();
});

test.beforeEach(async () => {
  gameflip.clear();
  calls.status.length = 0;
  calls.end.length = 0;
  endMode = "ok";
  fleet.clear();
  fleetWrites.length = 0;
  onFleetWrite = null;
  refunded.length = 0;
  Object.assign(refundRead, { n: 0, fails: null, found: null, read: null });
  nl.resetClocks(); // the pass's in-memory clocks (refund watch, spent listings)
  told.length = 0;
  gf.resetRenewalAlert(); // the watcher's "said once" latches
  await Promise.all([
    SystemEvent.deleteMany({}),
    MarketplaceListing.deleteMany({}),
    UnclaimedAccount.deleteMany({}),
    AvailableAccount.deleteMany({}),
    BotAccount.deleteMany({}),
    DropLog.deleteMany({}),
    DropSet.deleteMany({}),
    SaleSignal.deleteMany({}),
    NoclaimSpentAccount.deleteMany({}),
  ]);
});

let seq = 0;
// One held auto-farm account on its Gameflip listing, exactly as a claim
// leaves it: the ledger "manual", its claimed drop and bot record stamped with
// the hold's tag, a pending note on its pool row.
async function heldUnit({ rowStatus = "active", goneInHours = 20, parked = false, attached = true, ledger = {}, row = {} } = {}) {
  const n = ++seq;
  const login = "held" + n;
  const ext = "gf-" + n;
  const set = await DropSet.create({
    name: "Brawl bundle " + n,
    stockSource: "noclaim",
    coverGame: "Brawlhalla",
    items: [{ itemKey: "a|brawlhalla", name: "A", game: "Brawlhalla", qty: 1 }],
  });
  const pool = await AvailableAccount.create({
    username: login,
    usernameLower: login,
    clientSecret: "cs-" + login,
    status: "claimed",
    claimedNote: "unclaimed sale pending — gameflip",
    listed: true,
  });
  const heldAt = new Date(Date.now() - 2 * HOUR);
  const bot = await BotAccount.create({ login, clientSecret: "cs-" + login, soldAt: heldAt, soldToUsername: TAG });
  const drop = await DropLog.create({ account: bot._id, benefitId: "benefit-" + n, name: "Old claimed drop", game: "Brawlhalla", soldAt: heldAt, soldToUsername: TAG });
  const listing = await MarketplaceListing.create({
    set: set._id,
    marketplace: "gameflip",
    externalId: ext,
    title: "Brawlhalla Twitch Drops (1 Item)",
    price: 1.09,
    status: rowStatus,
    origin: "manual",
    noclaimStock: true,
    autoDeliver: true,
    accountId: "",
    accountLogin: login,
    units: [{ contentId: "", accountId: "", login, addedAt: heldAt, deliveredAt: null, orderId: "" }],
    ...row,
  });
  const led = await UnclaimedAccount.create({
    source: "noclaim",
    farm: "autofarm",
    login,
    loginLower: login,
    game: "Brawlhalla",
    poolAccountId: String(pool._id),
    status: "manual",
    market: "gameflip",
    set: set._id,
    manualListing: attached ? String(listing._id) : "",
    manualAt: heldAt,
    manualPriorStatus: "",
    note: "manual no-claim listing — gameflip",
    farmPoolNote: "auto-farm: Brawlhalla (c-" + n + ")",
    farmParkedAt: parked ? new Date(Date.now() - HOUR) : null,
    farmGoneAt: goneInHours == null ? null : new Date(Date.now() + goneInHours * HOUR),
    drops: [{ name: "A", game: "Brawlhalla", itemKey: "a|brawlhalla" }],
    ...ledger,
  });
  gameflip.set(ext, "onsale");
  return { n, login, ext, set, pool, bot, drop, listing, led };
}

const ledgerNow = (u) => UnclaimedAccount.findById(u.led._id).lean();
const rowNow = (u) => MarketplaceListing.findById(u.listing._id).lean();
const poolNow = (u) => AvailableAccount.findById(u.pool._id).lean();
const botNow = (u) => BotAccount.findById(u.bot._id).lean();
const dropNow = (u) => DropLog.findById(u.drop._id).lean();

// Handed back, for real: no ledger, the hold's stamps off, the pool row stock again.
async function assertBackInStock(u, note) {
  assert.equal(await ledgerNow(u), null, "the hold's ledger is gone");
  const bot = await botNow(u);
  assert.equal(bot.soldAt, null);
  assert.equal(bot.soldToUsername, "");
  const drop = await dropNow(u);
  assert.equal(drop.soldAt, null, "its claimed drop is back in the archive");
  const pool = await poolNow(u);
  assert.equal(pool.claimedNote, note);
  assert.equal(pool.listed, false);
}
// Still held, for real: everything a hold put in place is in place.
async function assertStillHeld(u) {
  const led = await ledgerNow(u);
  assert.equal(led.status, "manual");
  assert.equal((await botNow(u)).soldToUsername, TAG);
  assert.equal((await dropNow(u)).soldToUsername, TAG);
  assert.equal((await poolNow(u)).claimedNote, "unclaimed sale pending — gameflip");
}

test("expiry: a held unit a day from losing its drops comes off Gameflip and is back in stock — one a pass, the one tried longest ago first", async () => {
  const soon = await heldUnit({ goneInHours: 5 });
  const later = await heldUnit({ goneInHours: 9 });
  const safe = await heldUnit({ goneInHours: 100 });
  const undated = await heldUnit({ goneInHours: null });

  let out = await nl.runPass();
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.expiring, { due: 2, removed: 1 });
  assert.deepEqual(calls.end, [[soon.ext, "onsale"]]);
  assert.equal((await rowNow(soon)).status, "delisted");
  assert.equal((await rowNow(soon)).lastError, "drops leave within 24 h");
  // Still in its bot (never parked): the note it carried goes back.
  await assertBackInStock(soon, "auto-farm: Brawlhalla (c-" + soon.n + ")");
  await assertStillHeld(later);

  out = await nl.runPass();
  assert.deepEqual(out.expiring, { due: 1, removed: 1 });
  await assertBackInStock(later, "auto-farm: Brawlhalla (c-" + later.n + ")");

  out = await nl.runPass();
  assert.deepEqual(out.expiring, { due: 0, removed: 0 });
  for (const u of [safe, undated]) {
    assert.equal((await rowNow(u)).status, "active");
    await assertStillHeld(u);
  }
});

test("expiry: a parked unit goes back as a stock hold; one Gameflip will not let go of stays held and does not block the next", async () => {
  const stuck = await heldUnit({ goneInHours: 3 });
  const parked = await heldUnit({ goneInHours: 6, parked: true });
  gameflip.set(stuck.ext, "sale_pending"); // a buyer is in the middle of paying

  let out = await nl.runPass();
  assert.deepEqual(out.expiring, { due: 2, removed: 0 });
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0], /^expiry held\d+: gameflip listing is sale_pending — not taking it down now$/);
  assert.deepEqual(calls.end, [], "a listing a buyer is paying for is never deleted");
  await assertStillHeld(stuck);
  assert.ok((await ledgerNow(stuck)).farmDownTriedAt, "its own clock was stamped");

  // Next pass: not the stuck one again — the one behind it.
  out = await nl.runPass();
  assert.deepEqual(out.expiring, { due: 2, removed: 1 });
  assert.deepEqual(calls.end, [[parked.ext, "onsale"]]);
  // In no bot any more: held as stock, in the pool check's own words.
  await assertBackInStock(parked, "unclaimed stock — 1 drop(s) (Brawlhalla) held out of the pool until sold");
  await assertStillHeld(stuck);
});

test("limbo: a row that came down while Gameflip still had the listing — finished, sold, burned or waited for, by Gameflip's word", async () => {
  // 1. Our row says delisted, Gameflip still has a draft: ended as a draft, then handed back.
  const draft = await heldUnit({ rowStatus: "delisted", goneInHours: null, ledger: { lastCheckedAt: new Date(1) } });
  gameflip.set(draft.ext, "draft");
  let out = await nl.runPass();
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.limbo, { released: 1, sold: 0, retried: 0 });
  assert.deepEqual(calls.end, [[draft.ext, "draft"]]);
  await assertBackInStock(draft, "auto-farm: Brawlhalla (c-" + draft.n + ")");

  // 2. It SOLD while our books said it was down: booked, and the demand model told once.
  const sold = await heldUnit({ rowStatus: "delisted", goneInHours: null });
  gameflip.set(sold.ext, "sold");
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 1, retried: 0 });
  let led = await ledgerNow(sold);
  assert.equal(led.status, "sold");
  assert.equal(led.soldMarket, "gameflip");
  assert.equal(led.soldPriceUsd, 1.09);
  assert.ok(led.manualDeliveredAt, "so the sold clean-up takes it out of farming");
  let row = await rowNow(sold);
  assert.equal(row.status, "sold");
  assert.equal(row.units[0].orderId, "gameflip-sale");
  assert.equal((await botNow(sold)).soldToUsername, TAG, "a sold account keeps its stamps");
  const signals = await SaleSignal.find({ source: "listing_sold" }).lean();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].marketplace, "gameflip");
  assert.equal(signals[0].priceUsd, 1.09);
  // …and a second pass adds nothing: the ledger is no longer held.
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
  assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 1);

  // 3. Paid, then cancelled: its buyer saw the login. Retired, not sold, not stock.
  const burned = await heldUnit({ rowStatus: "removed", goneInHours: null });
  gameflip.set(burned.ext, "cancelled");
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0, burned: 1 });
  led = await ledgerNow(burned);
  assert.equal(led.status, "sold");
  assert.equal(led.soldPriceUsd, 0);
  assert.equal(led.note, "gameflip sale cancelled after delivery — its login was seen");
  row = await rowNow(burned);
  assert.equal(row.status, "removed", "nobody bought it: the row is not called sold");
  assert.equal(row.units[0].orderId, "gameflip-cancelled");
  assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 1, "a refund is not demand");
  assert.equal((await botNow(burned)).soldToUsername, TAG);

  // 4. The take-down does not take (the limiter): still held, asked again next pass.
  const sticky = await heldUnit({ rowStatus: "delisted", goneInHours: null });
  endMode = "swallow";
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 1 });
  await assertStillHeld(sticky);
  endMode = "ok";
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 1, sold: 0, retried: 0 });
  await assertBackInStock(sticky, "auto-farm: Brawlhalla (c-" + sticky.n + ")");
});

test("limbo: mid-park the listing still comes down, but the account waits for the park; a missing row is pinned, never released", async () => {
  // Its bot removal is under way: Gameflip is cleared of the login now, the hand-back waits.
  const mid = await heldUnit({ rowStatus: "delisted", goneInHours: null, ledger: { farmParkStartedAt: new Date() } });
  let out = await nl.runPass();
  assert.deepEqual(calls.end, [[mid.ext, "onsale"]]);
  assert.equal(gameflip.has(mid.ext), false);
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
  await assertStillHeld(mid);
  // The park proves it out of its bot: the next look hands it back, as a stock hold.
  await UnclaimedAccount.updateOne({ _id: mid.led._id }, { $set: { farmParkedAt: new Date() } });
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 1, sold: 0, retried: 0 });
  await assertBackInStock(mid, "unclaimed stock — 1 drop(s) (Brawlhalla) held out of the pool until sold");

  // The row that named its listing is gone: nobody can ask Gameflip which listing.
  const lost = await heldUnit({ rowStatus: "delisted", goneInHours: null });
  await MarketplaceListing.deleteOne({ _id: lost.listing._id });
  out = await nl.runPass();
  assert.equal(out.limbo.pinned, 1);
  assert.equal(out.limbo.released, 0);
  const led = await ledgerNow(lost);
  assert.equal(led.status, "manual");
  assert.match(led.note, /^unrecorded publish — /);
  await assertStillHeld(lost);
  // Pinned once; later passes leave it to the owner.
  out = await nl.runPass();
  assert.equal(out.limbo.pinned || 0, 0);
});

test("manual-sold tick: a held account is booked sold by hand only once Gameflip no longer has its listing", async () => {
  // The row is "delisted" in our books; Gameflip still shows the listing on sale.
  const u = await heldUnit({ rowStatus: "delisted", goneInHours: null });
  await AvailableAccount.updateOne({ _id: u.pool._id }, { $set: { manualSold: true } });
  endMode = "swallow"; // …and its take-down keeps not taking
  let out = await nl.runPass();
  assert.ok(out.errors.some((e) => /^manual-sold held\d+: not booked as sold by hand yet — its Gameflip listing still exists \(onsale\)/.test(e)), JSON.stringify(out.errors));
  assert.equal((await ledgerNow(u)).status, "manual", "still held — so the limbo step keeps working on the listing");
  // The limiter lets go: limbo takes the listing down in a later pass…
  endMode = "ok";
  out = await nl.runPass();
  // …the manual-sold step ran first in that pass (listing still there), limbo
  // then deleted it and — the account being ticked sold — its release is the
  // one thing that must NOT happen to an account somebody already owns.
  const led = await ledgerNow(u);
  assert.ok(led, "a sold-by-hand account is never simply handed back to stock");
  out = await nl.runPass();
  const done = await ledgerNow(u);
  assert.equal(done.status, "sold");
  assert.equal(done.note, "sold by hand");
});

test("park (real query): only a held claim whose listing exists in our books, or one old enough that no publish is running", async () => {
  const attached = await heldUnit({ ledger: { manualAt: new Date() } });
  const midPublish = await heldUnit({ attached: false, ledger: { manualAt: new Date() } });
  const orphan = await heldUnit({ attached: false, ledger: { manualAt: new Date(Date.now() - 45 * 60 * 1000) } });
  const already = await heldUnit({ parked: true });
  const fleet = await heldUnit({ ledger: { farm: "" } });
  // The real park, on real models, against a fleet with no host to read.
  const deps = {
    AvailableAccount, BotAccount, DropLog, AutoFarmTask, UnclaimedAccount, SaleSignal, MarketplaceListing, RenterBotStack,
    hosts: { listHosts: () => [], resolveHost: () => null, readdir: async () => [], readFiles: async () => ({}) },
    recordPoolUsage: async () => {},
    logEvent: async () => {},
    sendTelegram: async () => {},
    removeAccountFromConfig: async () => 0,
    reloadConfig: async () => ({ done: true }),
    containerForFile: () => "",
    listingStatus: async () => "onsale",
  };
  const r = await real.parkHeld({ deps });
  assert.deepEqual(r.errors, []);
  assert.equal(r.pending, 2, "the attached one and the old orphan — nobody else");
  assert.equal(r.retired, 2);
  assert.ok((await ledgerNow(attached)).farmParkedAt);
  assert.ok((await ledgerNow(orphan)).farmParkedAt);
  const mid = await ledgerNow(midPublish);
  assert.equal(mid.farmParkStartedAt, null, "a claim inside its publish is not touched");
  assert.equal(mid.farmParkedAt, null);
  assert.equal((await ledgerNow(fleet)).farmParkStartedAt, null, "a no-claim bot's ledger is never this pass's");
  assert.ok((await ledgerNow(already)).farmParkedAt < new Date(Date.now() - 30 * 60 * 1000), "parked once, not again");
});

// ---------------------------------------------------------------------------
// The sale watcher (utils/gameflipFulfiller.syncOnce) over a held unit
// ---------------------------------------------------------------------------

test("sale watcher: a held unit that SELLS is booked once — ledger sold, stamps kept, the demand model told", async () => {
  const u = await heldUnit({ goneInHours: 100 });
  gameflip.set(u.ext, "sold");
  const r = await gf.syncOnce();
  assert.equal(r.sold, 1);
  assert.equal(r.relisted, 0, "a chain of one owes nothing more");
  const row = await rowNow(u);
  assert.equal(row.status, "sold");
  assert.equal(row.units[0].orderId, "gameflip-sale");
  const led = await ledgerNow(u);
  assert.equal(led.status, "sold");
  assert.equal(led.soldMarket, "gameflip");
  assert.equal(led.soldPriceUsd, 1.09);
  assert.ok(led.manualDeliveredAt);
  assert.equal((await botNow(u)).soldToUsername, TAG);
  assert.equal((await poolNow(u)).claimedNote, "unclaimed sale pending — gameflip", "until its clean-up says spent");
  assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", marketplace: "gameflip" }), 1);
  // Seen again on the next look: nothing more happens.
  const again = await gf.syncOnce();
  assert.equal(again.sold, 0);
  assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 1);
  // …and the pass has nothing to release, sell or retry.
  const out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
  assert.deepEqual(out.expiring, { due: 0, removed: 0 });
});

test("sale watcher: a listing Gameflip no longer has (404) retires the row and the account is back in stock on that answer", async () => {
  const u = await heldUnit({ goneInHours: 100 });
  gameflip.delete(u.ext); // deleted on Gameflip by hand
  await gf.syncOnce();
  assert.equal((await rowNow(u)).status, "removed");
  await assertBackInStock(u, "auto-farm: Brawlhalla (c-" + u.n + ")");
  // The watcher's own 404 was the proof: Gameflip was not asked a second time by the release.
  assert.deepEqual(calls.status, []);
});

test("sale watcher: retired as CANCELLED — its buyer saw the login — an auto-farm account is retired, never stock", async () => {
  const farm = await heldUnit({ goneInHours: 100 });
  gameflip.set(farm.ext, "cancelled"); // paid, then refunded
  await gf.syncOnce();
  const row = await rowNow(farm);
  assert.equal(row.status, "removed", "nobody bought it: the row is not called sold");
  assert.equal(row.units[0].orderId, "gameflip-cancelled");
  const led = await ledgerNow(farm);
  assert.equal(led.status, "sold", "closed like a sale: out of stock, and its clean-up takes it out of its bot");
  assert.equal(led.soldPriceUsd, 0);
  assert.match(led.note, /cancelled after delivery — its login was seen/);
  assert.ok(led.manualDeliveredAt);
  assert.equal((await botNow(farm)).soldToUsername, TAG, "never back in the archive as unsold");
  assert.deepEqual(calls.end, [], "a listing a buyer paid for is never deleted by us");
  assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 0, "a refund is not demand");
  // Nothing left for the pass to settle.
  const out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
});

test("sale watcher: retired as EXPIRED the listing still holds the login — held until the pass has deleted it, then back in stock", async () => {
  const u = await heldUnit({ goneInHours: 100 });
  gameflip.set(u.ext, "expired");
  await gf.syncOnce();
  assert.equal((await rowNow(u)).status, "removed");
  await assertStillHeld(u);
  const out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 1, sold: 0, retried: 0 });
  assert.deepEqual(calls.end, [[u.ext, "expired"]]);
  await assertBackInStock(u, "auto-farm: Brawlhalla (c-" + u.n + ")");
});

test("sale watcher + pass: a sale that lands while the pass is taking the unit down is booked by the watcher — once", async () => {
  // Inside its last day: the pass goes to take it down, and a buyer gets there first.
  const u = await heldUnit({ goneInHours: 5, row: { qtyRemaining: 0 } });
  let looks = 0;
  const realStatus = mp.gameflipListingStatus;
  mp.gameflipListingStatus = async (id) => {
    calls.status.push(id);
    return looks++ === 0 ? "onsale" : "sold";
  };
  endMode = "swallow";
  try {
    const out = await nl.runPass();
    assert.deepEqual(out.expiring, { due: 1, removed: 0 });
    assert.deepEqual(out.errors, []);
    // Nothing booked by the pass: the row is still active, which is what the watcher looks for.
    assert.equal((await rowNow(u)).status, "active");
    await assertStillHeld(u);
  } finally {
    mp.gameflipListingStatus = realStatus;
  }
  gameflip.set(u.ext, "sold");
  const r = await gf.syncOnce();
  assert.equal(r.sold, 1);
  assert.equal((await ledgerNow(u)).status, "sold");
  assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 1);
  assert.equal(await MarketplaceListing.countDocuments({}), 1, "one sale, no second listing");
});

// ---------------------------------------------------------------------------
// A NO-CLAIM BOT's account on a Gameflip listing
// ---------------------------------------------------------------------------

// One no-claim bot account on its Gameflip listing, as the claim layer leaves
// it: the ledger "manual" (no farm), the pool row the fleet's own and ticked
// listed, and the account in bot 7's config on the fleet host.
async function fleetUnit({ game = "Overwatch", attached = true, ledger = {}, row = {} } = {}) {
  const n = ++seq;
  const login = "fleet" + n;
  const ext = "gf-" + n;
  const secret = "cs-" + login;
  const set = await DropSet.create({
    name: game + " bundle " + n,
    stockSource: "noclaim",
    coverGame: game,
    items: [{ itemKey: "a|" + game.toLowerCase(), name: "A", game, qty: 1 }],
  });
  const pool = await AvailableAccount.create({
    username: login,
    usernameLower: login,
    clientSecret: secret,
    status: "claimed",
    claimedNote: "noclaim-farm:" + game,
    listed: true,
  });
  const heldAt = new Date(Date.now() - 2 * HOUR);
  const listing = await MarketplaceListing.create({
    set: set._id,
    marketplace: "gameflip",
    externalId: ext,
    title: game + " Twitch Drops (1 Item)",
    price: 1.49,
    status: "active",
    origin: "manual",
    noclaimStock: true,
    autoDeliver: true,
    accountId: "",
    accountLogin: login,
    units: [{ contentId: "", accountId: "", login, addedAt: heldAt, deliveredAt: null, orderId: "" }],
    ...row,
  });
  const led = await UnclaimedAccount.create({
    source: "noclaim",
    login,
    loginLower: login,
    game,
    poolAccountId: String(pool._id),
    botId: "7",
    container: "noclaim-bot-7",
    status: "manual",
    market: "gameflip",
    set: set._id,
    manualListing: attached ? String(listing._id) : "",
    manualAt: heldAt,
    manualPriorStatus: "",
    listedAt: heldAt,
    note: "manual no-claim listing — gameflip",
    drops: [{ name: "A", game, itemKey: "a|" + game.toLowerCase() }],
    ...ledger,
  });
  gameflip.set(ext, "onsale");
  fleetAdd("7", { Login: login, ClientSecret: secret, Id: "id-" + n }, game);
  return { n, login, ext, secret, set, pool, listing, led };
}

const spentViewOf = (u) => NoclaimSpentAccount.findOne({ loginLower: u.login }).lean();
// The games the fleet farms, as prod's settings name them: what the demand
// model (utils/farmDemand) buckets by. Restored to this file's quiet stub.
async function withNoClaimGames(list, fn) {
  const quiet = settings.getAutoFarm;
  settings.getAutoFarm = () => ({ noClaimGames: list });
  try {
    return await fn();
  } finally {
    settings.getAutoFarm = quiet;
  }
}

test("fleet, CANCELLED: its buyer saw the login — retired, never stock; its own farm says 'retired, not sold' and nothing counts a sale", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    const refunded = await fleetUnit();
    // The control: a unit that really sold, through the very same paths.
    const bought = await fleetUnit();
    fleetAdd("7", { Login: "bystander", ClientSecret: "cs-bystander", Id: "id-b" });
    gameflip.set(refunded.ext, "cancelled"); // paid, then refunded
    gameflip.set(bought.ext, "sold");
    const r = await gf.syncOnce();
    assert.equal(r.sold, 1);

    // --- The watcher's own look: retired on the spot, never handed back. ---
    const row = await rowNow(refunded);
    assert.equal(row.status, "removed", "nobody bought it: the row is not called sold");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    let led = await ledgerNow(refunded);
    assert.ok(led, "NOT released: before this, a claim made straight from stock was simply dropped here");
    assert.equal(led.status, "sold", "closed like a sale — the status no claim can take an account from");
    assert.ok(!ncs.FREE_STATUSES.includes(led.status));
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    assert.equal(led.soldMarket, "gameflip");
    assert.ok(led.manualDeliveredAt, "what hands it to its farm's post-sale pass");
    assert.deepEqual(calls.end, [], "a listing a buyer paid for is never deleted by us");
    assert.equal(await SaleSignal.countDocuments({ login: refunded.login }), 0, "a refund is not demand");
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", login: bought.login }), 1);
    assert.equal(told.filter((m) => m.includes(refunded.login)).length, 0, "the watcher announces sales only");
    // Still in its bot until its farm's clean-up runs — and already not stock.
    assert.deepEqual(fleetLogins("7"), [refunded.login, bought.login, "bystander"]);
    assert.notEqual(ncs.poolBlockReason(await poolNow(refunded), ["overwatch"]), "");

    // --- The fleet's post-sale pass, for real (noclaimStock.spendPending). ---
    told.length = 0;
    assert.equal(await ncs.spendPending({ limit: 10 }), 2);
    assert.deepEqual(fleetLogins("7"), ["bystander"], "both have left the bot; nobody else has");
    // The owner's phone: one message each, and the refund is not called a sale.
    assert.deepEqual(told.filter((m) => m.includes(refunded.login)), [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + refunded.login +
        "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    assert.deepEqual(told.filter((m) => m.includes(bought.login)), [
      "💰 SOLD (manual no-claim listing)\n\n" + bought.login + "\nGame: Overwatch\nSource: noclaim\nReason: gameflip sale",
    ]);
    assert.equal(told.length, 2);
    // The spent view: the refund carries neither flag, and says why it left.
    let view = await spentViewOf(refunded);
    assert.equal(view.sold, false);
    assert.equal(view.connected, false);
    assert.equal(view.soldWhy, "retired, not sold — manual no-claim listing: " + nl.BURNED_REASON);
    assert.equal(view.botId, "7");
    assert.equal(view.game, "Overwatch");
    const viewBought = await spentViewOf(bought);
    assert.equal(viewBought.sold, true);
    assert.equal(viewBought.soldWhy, "manual no-claim listing: gameflip sale");
    // Out of stock for good, exactly as a sold one is.
    const pool = await poolNow(refunded);
    assert.equal(pool.status, "claimed", "never back in the pool");
    assert.equal(pool.claimedNote, "spent — manual no-claim listing (" + nl.BURNED_REASON + ")");
    assert.deepEqual(pool.soldGames, ["overwatch"]);
    assert.equal(pool.listed, false);
    assert.equal(ncs.poolBlockReason(pool, ["overwatch"]), "sold for this game");
    led = await ledgerNow(refunded);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON, "the words every later reader tells a refund from a sale by");
    assert.equal(led.soldPriceUsd, 0, "closed at no price, and it stays that way");
    assert.ok(led.manualSpentAt);
    // Once: a second pass has nothing to do and nothing to say.
    told.length = 0;
    assert.equal(await ncs.spendPending({ limit: 10 }), 0);
    assert.deepEqual(told, []);

    // --- The demand model that sizes the fleet: ONE sale, the real one. ---
    let ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.deepEqual([...ev.units.get("overwatch").keys()], [bought.login]);
    assert.deepEqual([...ev.units.get("overwatch").get(bought.login).sources].sort(), ["ledger", "listing_sold", "swept"]);
    assert.equal(ev.undated.get("overwatch"), 0, "nor an undated one");
    assert.equal((await farmDemand.timeToSaleByBucket({ days: 90 })).get("overwatch").n, 1);
    // An operator's hand sweep of the same account flags its row "sold" like
    // any other (routes/noclaimFarmRoutes): it is still no witness of a sale.
    await NoclaimSpentAccount.updateOne({ loginLower: refunded.login }, { $set: { sold: true, soldWhy: "sold on gameflip" } });
    ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.deepEqual([...ev.units.get("overwatch").keys()], [bought.login]);
    assert.equal(ev.undated.get("overwatch"), 0);
    // A swept row that says so itself is none either, whatever became of its
    // ledger — while the same row worded as a sale is a (confirming) witness.
    const ghost = { login: "ghost", loginLower: "ghost", game: "Overwatch", sold: true, sweptAt: new Date() };
    await NoclaimSpentAccount.create({ ...ghost, soldWhy: "retired, not sold — " + nl.BURNED_REASON });
    ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.equal(ev.undated.get("overwatch"), 0);
    await NoclaimSpentAccount.updateOne({ loginLower: "ghost" }, { $set: { soldWhy: "sold on gameflip" } });
    ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.equal(ev.undated.get("overwatch"), 1);
    await NoclaimSpentAccount.deleteOne({ loginLower: "ghost" });
    // …and the owner's own counters agree: one sold, at its price.
    const line = (await require("../routes/unclaimedAutoRoutes").gamesSummary()).games.find((g) => g.game === "overwatch");
    assert.deepEqual(line.sold30, { n: 1, usd: 1.49 });
    assert.deepEqual(line.sold7, { n: 1, usd: 1.49 });
    assert.equal((await require("../utils/marketResearch").unclaimedStats("Overwatch")).overwatch.sold, 1);

    // What all of the above rests on: the very same ledger, worded as a sale,
    // IS one — so it is the burn's words, and nothing else, that kept it out.
    await UnclaimedAccount.updateOne({ _id: refunded.led._id }, { $set: { note: "gameflip sale" } });
    ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.deepEqual([...ev.units.get("overwatch").keys()].sort(), [bought.login, refunded.login].sort());
  });
});

test("fleet, CANCELLED: a claim that never reached its row is tied to it by the burn; if even that does not land, the fleet's net retires it — as retired", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    // 1. The attach that should have followed the publish never landed.
    const loose = await fleetUnit({ attached: false });
    gameflip.set(loose.ext, "cancelled");
    await gf.syncOnce();
    let led = await ledgerNow(loose);
    assert.equal(led.status, "sold");
    assert.equal(led.manualListing, String(loose.listing._id), "tied to the row whose listing was refunded");
    assert.equal(await ncs.spendPending({ limit: 10 }), 1, "so the post-sale pass sees it");
    assert.deepEqual(fleetLogins("7"), []);
    assert.match(told[told.length - 1], /^⚠️ RETIRED, not sold \(manual no-claim listing\)/);

    // 2. The attach does not land at the burn either.
    const lost = await fleetUnit({ attached: false });
    ncs.attachListing = async () => 0;
    try {
      gameflip.set(lost.ext, "cancelled");
      await gf.syncOnce();
    } finally {
      ncs.attachListing = real.attachListing;
    }
    led = await ledgerNow(lost);
    assert.equal(led.status, "sold", "closed all the same — never released");
    assert.equal(led.manualListing, "");
    assert.equal(led.note, nl.BURNED_REASON);
    told.length = 0;
    assert.equal(await ncs.spendPending({ limit: 10 }), 0, "a ledger with no listing is not the post-sale pass's");
    assert.deepEqual(fleetLogins("7"), [lost.login], "still in its bot");
    // The net under every sale (the engine's own pass, after each scan): the
    // account as the scan read it out of bot 7, and its pool row.
    const cands = [{ source: "noclaim", clientSecret: lost.secret, login: lost.login, twitchId: "", game: "Overwatch", botId: "7" }];
    const poolBySecret = new Map([[lost.secret, await poolNow(lost)]]);
    let net = await ual.retireSoldFromBots(cands, poolBySecret);
    assert.equal(net.retired, 0);
    assert.equal(net.waiting, 1, "inside the hour a sale is given to settle");
    assert.deepEqual(fleetLogins("7"), [lost.login]);
    await UnclaimedAccount.updateOne({ _id: lost.led._id }, { $set: { soldAt: new Date(Date.now() - 61 * 60 * 1000) } });
    net = await ual.retireSoldFromBots(cands, poolBySecret);
    assert.deepEqual(net.errors, []);
    assert.equal(net.retired, 1);
    assert.deepEqual(fleetLogins("7"), [], "out of its bot");
    const view = await spentViewOf(lost);
    assert.equal(view.sold, false);
    assert.equal(view.soldWhy, "retired, not sold — " + nl.BURNED_REASON + " — taken out of its bot, handed to the recycler");
    const pool = await poolNow(lost);
    assert.equal(pool.claimedNote, "spent — " + nl.BURNED_REASON + " (taken out of no-claim bot 7)");
    assert.deepEqual(pool.soldGames, ["overwatch"]);
    assert.equal(pool.listed, false);
    led = await ledgerNow(lost);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON, "the net keeps the refund's words — a sale's it rewrites");
    assert.equal(led.soldPriceUsd, 0);
    // Neither of the two is a sale to the demand model.
    const ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.equal((ev.units.get("overwatch") || new Map()).size, 0);
    assert.equal(ev.undated.get("overwatch") || 0, 0);
  });
});

test("fleet: the net words a refunded sale as itself, a sale as a sale, and waits for either to settle", () => {
  const old = new Date(Date.now() - 2 * HOUR);
  const base = { status: "sold", soldAt: old, market: "gameflip", soldMarket: "gameflip" };
  assert.equal(ual.soldRetireReason({}, { ...base, note: nl.BURNED_REASON }), nl.BURNED_REASON);
  assert.equal(ual.soldRetireReason({}, { ...base, note: "gameflip sale" }), "gameflip sale");
  // An owner listing's unit settles 30 minutes after its delivery was recorded.
  const fresh = { ...base, note: nl.BURNED_REASON, manualListing: "x", manualDeliveredAt: new Date() };
  assert.equal(ual.soldRetireReason({}, fresh), "");
  assert.equal(ual.soldRetireReason({}, { ...fresh, manualDeliveredAt: old }), nl.BURNED_REASON);
  // One reading of those words, everywhere a "sold" ledger is read as a sale.
  assert.equal(farmDemand.isRetiredUnsold(nl.BURNED_REASON), true);
  assert.equal(farmDemand.isRetiredUnsold("gameflip sale"), false);
  assert.equal(farmDemand.isRetiredUnsold(""), false);
});

test("fleet, EXPIRED or gone: the old rule — handed back at once, still farming in its bot", async () => {
  const expired = await fleetUnit();
  const gone = await fleetUnit();
  gameflip.set(expired.ext, "expired");
  gameflip.delete(gone.ext); // deleted on Gameflip by hand: its own 404
  await gf.syncOnce();
  for (const u of [expired, gone]) {
    assert.equal((await rowNow(u)).status, "removed");
    assert.equal(await ledgerNow(u), null, "released (a claim made straight from stock is dropped)");
    const pool = await poolNow(u);
    assert.equal(pool.claimedNote, "noclaim-farm:Overwatch");
    assert.equal(pool.listed, false);
    assert.equal(ncs.poolBlockReason({ ...pool, password: "x" }, ["overwatch"]), "", "stock again");
  }
  assert.deepEqual(fleetLogins("7"), [expired.login, gone.login], "nobody was taken out of the bot");
  assert.deepEqual(fleetWrites, []);
  assert.deepEqual(told, []);
  assert.equal(await NoclaimSpentAccount.countDocuments({}), 0);
});

test("the No-claim page's Removed list shows a retired account's reason — and never calls it sold", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "noclaim-farm.html"), "utf8");
  const src = /function reasonChips\(a\)\{[^]*?\n\}/.exec(html);
  assert.ok(src, "reasonChips is where it was");
  const reasonChips = new Function("esc", src[0] + "; return reasonChips;")((s) => String(s));
  const retired = reasonChips({ sold: false, connected: false, soldWhy: "retired, not sold — manual no-claim listing: " + nl.BURNED_REASON, tokenStatus: "ok" });
  assert.match(retired, /^<span class="chip warn">retired, not sold — manual no-claim listing: gameflip sale cancelled after delivery — its login was seen<\/span> $/);
  // The rows it already drew are drawn as they were.
  assert.equal(reasonChips({ sold: true, soldWhy: "manual no-claim listing: gameflip sale", tokenStatus: "ok" }), '<span class="chip off">sold · manual no-claim listing: gameflip sale</span> ');
  assert.equal(reasonChips({ sold: false, connected: false, soldWhy: "", tokenStatus: "ok" }), '<span class="muted">—</span>');

  // The Unclaimed-farms page draws an account's status as a chip, and offers it as a filter.
  const farms = fs.readFileSync(path.join(__dirname, "..", "public", "unclaimed-farms.html"), "utf8");
  const chipSrc = /function chipFor\(status\)\{[^]*?\n\}/.exec(farms);
  assert.ok(chipSrc, "chipFor is where it was");
  const chipFor = new Function(chipSrc[0] + "; return chipFor;")();
  assert.equal(chipFor("retired"), '<span class="chip warn">retired · refunded</span>');
  assert.equal(chipFor("sold"), '<span class="chip off">sold</span>');
  assert.equal((farms.match(/<option value="retired">Retired \(refunded sale\)<\/option>/g) || []).length, 2);
});

// ---------------------------------------------------------------------------
// The refund is booked BEFORE the row is retired
// ---------------------------------------------------------------------------

test("fleet, CANCELLED: a refund that cannot be booked is on record at once — the row stays on sale in our books, nothing can release the account, and the next look finishes it", async () => {
  // 1. The ledger write does not land.
  const u = await fleetUnit();
  gameflip.set(u.ext, "cancelled");
  ncs.markSold = async () => 0;
  try {
    await gf.syncOnce();
  } finally {
    ncs.markSold = real.markSold;
  }
  let row = await rowNow(u);
  assert.equal(row.status, "active", "not retired before its refund is booked");
  assert.equal(row.units[0].orderId, "gameflip-cancelled", "the refund is on the row itself: seen…");
  assert.equal(row.units[0].deliveredAt, null, "…and still to be booked");
  assert.equal((await ledgerNow(u)).status, "manual", "still committed: sold nowhere");
  assert.deepEqual(told, [], "one blip is finished by the next look — nobody is paged for it");
  // Nobody can hand it back meanwhile: a live listing still carries the login
  // (what the hand-release route refuses on), and the claim layer itself
  // refuses a ledger whose listing was refunded.
  assert.equal((await ual.activeListingsForLogin(u.login)).length, 1);
  assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand" }), 0);
  assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
  assert.equal((await ledgerNow(u)).status, "manual");
  assert.deepEqual(calls.end, [], "a listing a buyer paid for is never deleted by us");
  // The next look.
  await gf.syncOnce();
  row = await rowNow(u);
  assert.equal(row.status, "removed");
  assert.ok(row.units[0].deliveredAt);
  let led = await ledgerNow(u);
  assert.equal(led.status, "sold");
  assert.equal(led.note, nl.BURNED_REASON);

  // 2. A read fails in the middle of it.
  const v = await fleetUnit();
  gameflip.set(v.ext, "cancelled");
  const realFind = UnclaimedAccount.find;
  let failed = 0;
  UnclaimedAccount.find = function (filter, ...rest) {
    if (!failed && filter && filter.loginLower && filter.loginLower.$in) {
      failed++;
      throw new Error("MongoNetworkTimeoutError: connection timed out");
    }
    return realFind.call(this, filter, ...rest);
  };
  try {
    await gf.syncOnce();
  } finally {
    UnclaimedAccount.find = realFind;
  }
  assert.equal(failed, 1);
  assert.equal((await rowNow(v)).status, "active");
  assert.equal((await rowNow(v)).units[0].orderId, "gameflip-cancelled");
  assert.equal((await ledgerNow(v)).status, "manual");
  await gf.syncOnce();
  assert.equal((await rowNow(v)).status, "removed");
  led = await ledgerNow(v);
  assert.equal(led.status, "sold");
  assert.equal(led.note, nl.BURNED_REASON);

  // 3. The lifecycle pass gets there before the watcher's next look: it books
  // the refund, and the same pass takes the account out of its bot.
  assert.equal(await ncs.spendPending({ limit: 10 }), 2); // the two above, out of the way
  const w = await fleetUnit();
  gameflip.set(w.ext, "cancelled");
  ncs.markSold = async () => 0;
  try {
    await gf.syncOnce();
  } finally {
    ncs.markSold = real.markSold;
  }
  assert.equal((await ledgerNow(w)).status, "manual");
  told.length = 0;
  const out = await nl.runPass();
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
  assert.equal(out.spend, 1);
  assert.equal((await ledgerNow(w)).note, nl.BURNED_REASON);
  assert.ok(!fleetLogins("7").includes(w.login), "out of its bot in the same pass");
  assert.equal(told.length, 1);
  assert.match(told[0], /^⚠️ RETIRED, not sold \(manual no-claim listing\)/);
  assert.equal((await rowNow(w)).status, "active", "the row is still the watcher's to retire…");
  await gf.syncOnce();
  assert.equal((await rowNow(w)).status, "removed", "…and it does, on its next look");
  assert.equal(told.length, 1);
});

test("fleet, CANCELLED: a refund that KEEPS failing is said by the pass — after half an hour, once — and still releases nothing", async () => {
  const u = await fleetUnit();
  gameflip.set(u.ext, "cancelled");
  const realNow = Date.now;
  const t0 = realNow();
  ncs.markSold = async () => 0;
  try {
    await gf.syncOnce();
    let out = await nl.runPass();
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
    assert.ok(out.errors.some((e) => e === "refund " + u.login + ": could not be booked as retired — still committed, tried again next pass"));
    Date.now = () => t0 + 20 * 60 * 1000;
    await gf.syncOnce();
    await nl.runPass();
    assert.deepEqual(told, [], "not yet: it may still clear by itself");
    Date.now = () => t0 + 31 * 60 * 1000;
    await gf.syncOnce();
    await nl.runPass();
    assert.equal(told.length, 1);
    assert.match(told[0], /^⚠️ A refunded Gameflip sale is still not booked/);
    assert.ok(told[0].includes(u.login + " (Overwatch): its Gameflip listing " + u.ext + " was paid for and then cancelled"));
    assert.match(told[0], /stays committed, so it is sold nowhere, and nothing hands it back/);
    Date.now = () => t0 + 5 * 60 * 60 * 1000;
    await gf.syncOnce();
    out = await nl.runPass();
    assert.equal(told.length, 1, "once");
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
  } finally {
    Date.now = realNow;
    ncs.markSold = real.markSold;
  }
  assert.equal((await rowNow(u)).status, "active");
  assert.equal((await ledgerNow(u)).status, "manual");
  assert.equal(await NoclaimSpentAccount.countDocuments({}), 0);
  // The day the write lands again it is finished like any other.
  await gf.syncOnce();
  assert.equal((await rowNow(u)).status, "removed");
  assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);
});

test("fleet, CANCELLED: nothing that comes later turns the refund back into a sale — a health read begun before it, a second look, the Sold tick", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    // 1. The lifecycle pass is in the middle of a live read of the account —
    // whose refunded buyer had claimed a drop — when the watcher books the refund.
    const u = await fleetUnit();
    gameflip.set(u.ext, "sale_pending"); // paid: the buyer has the login
    await gf.syncOnce();
    assert.equal((await rowNow(u)).status, "active");
    const quiet = settings.getNoclaimShopSettings;
    settings.getNoclaimShopSettings = () => ({ ...quiet(), healthPerPass: 20 });
    ual.inventoryForCandidate = async (cand) => {
      gameflip.set(u.ext, "cancelled");
      await gf.syncOnce();
      return {
        login: cand.login,
        sellable: [],
        inv: { inProgress: [{ name: "A", game: "Overwatch", claimed: true, percent: 100 }], drops: [] },
      };
    };
    try {
      await nl.runPass();
    } finally {
      settings.getNoclaimShopSettings = quiet;
      ual.inventoryForCandidate = real.inventoryForCandidate;
    }
    let led = await ledgerNow(u);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON, "the read that came back saying 'a drop was claimed' did not re-word it");
    assert.equal(led.soldPriceUsd, 0);

    // 2. The claim layer's own rule, asked directly: a ledger closed over a
    // refund is not re-priced, re-worded or counted by a later "sale" of it…
    assert.equal(await ncs.markSold([u.led._id], { market: "gameflip", priceUsd: 1.49, reason: "buyer claimed a listed drop" }), 0);
    assert.equal(await ncs.markSold([u.led._id], { market: "gameflip", priceUsd: 0, reason: nl.BURNED_REASON }), 0);
    led = await ledgerNow(u);
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    // …while a real sale keeps the rule it had: a repeat with a price records it.
    const sale = await fleetUnit();
    gameflip.set(sale.ext, "sold");
    await gf.syncOnce();
    assert.equal(await ncs.markSold([sale.led._id], { market: "gameflip", priceUsd: 2.5 }), 1);
    assert.equal((await ledgerNow(sale)).soldPriceUsd, 2.5);
    assert.equal((await ledgerNow(sale)).note, "gameflip sale");

    // 3. The owner ticks it Sold before its own clean-up has run, and the
    // fleet's net takes it out of its bot on that tick ("sold by hand").
    await AvailableAccount.updateOne({ _id: u.pool._id }, { $set: { manualSold: true } });
    const cands = [{ source: "noclaim", clientSecret: u.secret, login: u.login, twitchId: "", game: "Overwatch", botId: "7" }];
    const net = await ual.retireSoldFromBots(cands, new Map([[u.secret, await poolNow(u)]]));
    assert.deepEqual(net.errors, []);
    assert.equal(net.retired, 1);
    led = await ledgerNow(u);
    assert.equal(led.note, nl.BURNED_REASON, "the net rewrites a sale's note — never a refund's");
    // The tick changed WHEN it left its bot, never what it is: not a hand sale.
    const view = await spentViewOf(u);
    assert.equal(view.sold, false);
    assert.equal(view.soldWhy, "retired, not sold — " + nl.BURNED_REASON + " — taken out of its bot, handed to the recycler");
    assert.equal(ual.soldRetireReason({ manualSold: true }, { status: "sold", soldAt: new Date(), note: nl.BURNED_REASON }), nl.BURNED_REASON);
    assert.equal(ual.soldRetireReason({ manualSold: true }, { status: "sold", soldAt: new Date(), note: "gameflip sale" }), "sold by hand");
    assert.equal(ual.soldRetireReason({ manualSold: true }, null), "sold by hand");
    const ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.deepEqual([...ev.units.get("overwatch").keys()], [sale.login], "one sale: the real one");

    // 4. The claim layer's rule is about a CLOSED ledger only: a held claim is
    // booked whatever its note happens to say.
    const held = await fleetUnit({ ledger: { note: "manual no-claim listing — gameflip (its login was seen by nobody)" } });
    assert.equal(await ncs.markSold([held.led._id], { market: "gameflip", priceUsd: 1.49, reason: "gameflip sale" }), 1);
    assert.equal((await ledgerNow(held)).status, "sold");
    assert.equal((await ledgerNow(held)).soldPriceUsd, 1.49);
  });
});

test("fleet, CANCELLED: booked, with its row not retired yet (the row write is what failed) — still no delivery on the owner's summary", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    const u = await fleetUnit();
    gameflip.set(u.ext, "cancelled");
    // The lifecycle's own hook, as the watcher calls it before it retires the row.
    assert.deepEqual(await nl.onGameflipCancelled(u.listing), { burned: 1, pending: 0 });
    const row = await rowNow(u);
    assert.equal(row.status, "active");
    assert.ok(row.units[0].deliveredAt);
    const line = (await require("../routes/unclaimedAutoRoutes").gamesSummary()).games.find((g) => g.game === "overwatch");
    assert.deepEqual(line.shopOffers.map((o) => o.delivered7), [0]);
    assert.deepEqual(line.sold7, { n: 0, usd: 0 });
    // Nothing in the pass, and no button, hands it back or sells it meanwhile.
    const out = await nl.runPass();
    assert.deepEqual(out.errors, []);
    assert.equal((await ledgerNow(u)).status, "sold");
    assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand" }), 0);
    // The watcher's next look retires the row, and that is all it does.
    await gf.syncOnce();
    assert.equal((await rowNow(u)).status, "removed");
    assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);
  });
});

// The real routers behind the owner's pages, on a loopback port, as a signed-in
// superadmin.
async function withApp(routerPaths, fn) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { admin: { id: "test", username: "test", role: "superadmin", tfa: true } };
    next();
  });
  for (const p of routerPaths) app.use(require(p));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (method, url, body) => {
    const r = await fetch(base + url, {
      method,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return r.json();
  };
  try {
    return await fn(call);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("fleet, CANCELLED: no page of the owner's counts or calls the refund a sale — the console, the Unclaimed-farms page, the No-claim page, the activity log", async () => {
  const twitchInventory = require("../utils/twitchInventory");
  const realFetchInventory = twitchInventory.fetchInventory;
  twitchInventory.fetchInventory = async () => ({ inProgress: [], drops: [] });
  try {
    await withNoClaimGames(["overwatch"], () =>
      withApp(
        ["../routes/unclaimedAutoRoutes", "../routes/noclaimFarmRoutes", "../routes/marketplaceConsoleRoutes"],
        async (call) => {
          const refunded = await fleetUnit();
          gameflip.set(refunded.ext, "cancelled");
          await gf.syncOnce();
          const WHY = "retired, not sold — " + nl.BURNED_REASON;

          // --- The marketplace console: not a delivered unit, not revenue. ---
          const card = (await call("GET", "/api/market-console/summary")).markets.find((m) => m.market === "gameflip");
          assert.deepEqual(
            { units: card.deliveredUnits, usd: card.deliveredRevenueUsd, sold: card.soldTotal, revenue: card.revenueUsd },
            { units: 0, usd: 0, sold: 0, revenue: 0 },
          );
          assert.deepEqual((await call("GET", "/api/market-console/gameflip/deliveries")).items, []);

          // --- The Unclaimed-farms page: the Sold stat, the Bundles table, the archive. ---
          assert.equal((await call("GET", "/api/unclaimed-auto/state")).counts.sold, 0);
          const bundles = await call("GET", "/api/unclaimed-auto/bundles");
          assert.deepEqual(bundles.games.map((g) => g.sold), [0]);
          assert.deepEqual(bundles.games.flatMap((g) => g.sets.map((x) => x.sold)), [0]);
          const byGame = (await call("GET", "/api/unclaimed-auto/archive/by-game?status=all")).games;
          assert.equal(byGame[0].byStatus.sold, 0);
          assert.equal(byGame[0].byStatus.retired, 1, "shown as what it is");
          assert.deepEqual((await call("GET", "/api/unclaimed-auto/archive/by-game?status=sold")).games, []);
          assert.equal((await call("GET", "/api/unclaimed-auto/archive/by-game?status=retired")).games[0].accounts, 1);
          const holders = (await call("GET", "/api/unclaimed-auto/archive/item-accounts?status=all&itemKey=" + encodeURIComponent("a|overwatch"))).accounts;
          assert.deepEqual(holders.map((a) => a.status), ["retired"]);
          // …and the Accounts list, whose chip is drawn from this status.
          const list = (q) => call("GET", "/api/unclaimed-auto/accounts" + q).then((j) => j.accounts.map((a) => a.login + ":" + a.status));
          assert.deepEqual(await list(""), [refunded.login + ":retired"]);
          assert.deepEqual(await list("?status=sold"), []);
          assert.deepEqual(await list("?status=retired"), [refunded.login + ":retired"]);

          // --- The No-claim page, while the account is still in its bot. ---
          const bought = await fleetUnit(); // the control: a real sale
          gameflip.set(bought.ext, "sold");
          await gf.syncOnce();
          const scan = await call("GET", "/api/noclaim-farm/spent/scan?botId=7");
          const flagged = Object.fromEntries(scan.spent.map((a) => [a.login, { sold: a.sold, soldWhy: a.soldWhy }]));
          assert.deepEqual(flagged[refunded.login], { sold: false, soldWhy: WHY }, "spent — it must leave the bot — but not sold");
          assert.deepEqual(flagged[bought.login], { sold: true, soldWhy: "sold on gameflip" });
          const drawer = (await call("GET", "/api/noclaim-farm/bots/7/accounts")).accounts;
          const notForSale = Object.fromEntries(drawer.map((a) => [a.login, a.notForSale]));
          assert.equal(notForSale[refunded.login], WHY, "never offered to a buyer, and not called sold");
          assert.equal(notForSale[bought.login], "sold on gameflip");
          // The owner sweeps the bot by hand before the farm's own clean-up has run.
          const swept = await call("POST", "/api/noclaim-farm/spent/remove", { botId: "7", accounts: scan.spent });
          assert.equal(swept.removed, 2);
          let view = await spentViewOf(refunded);
          assert.equal(view.sold, false);
          assert.equal(view.soldWhy, WHY);
          assert.equal((await spentViewOf(bought)).sold, true);
          // …and the farm's own pass after it changes none of that.
          await ncs.spendPending({ limit: 10 });
          view = await spentViewOf(refunded);
          assert.equal(view.sold, false);
          assert.match(view.soldWhy, /^retired, not sold — /);

          // --- The Unclaimed-farms page again, with the real sale beside it. ---
          assert.deepEqual(await list("?status=sold"), [bought.login + ":sold"]);
          assert.equal((await call("GET", "/api/unclaimed-auto/state")).counts.sold, 1);
          const after = (await call("GET", "/api/unclaimed-auto/archive/by-game?status=all")).games[0].byStatus;
          assert.deepEqual({ sold: after.sold, retired: after.retired }, { sold: 1, retired: 1 });

          // --- The activity log: the sale is "sold", the refund never is. ---
          await new Promise((r) => setTimeout(r, 150)); // logEvent writes are not awaited
          const sold = await SystemEvent.find({ action: "sold" }).lean();
          assert.ok(sold.length >= 1);
          for (const e of sold) assert.doesNotMatch(String(e.subject) + " " + String(e.detail), new RegExp(refunded.login + "|login was seen"));
          const retired = (await SystemEvent.find({ action: "retired" }).lean()).map((e) => e.category + ": " + e.detail);
          assert.ok(retired.includes("noclaim_shop: 1 no-claim account(s) retired, not sold (gameflip) — " + nl.BURNED_REASON));
          assert.ok(retired.some((d) => d.startsWith("unclaimed: retired, not sold (" + nl.BURNED_REASON + ") — noclaim account " + refunded.login)));
        },
      ),
    );
  } finally {
    twitchInventory.fetchInventory = realFetchInventory;
  }
});

test("a refund that was seen is never handed back, whatever Gameflip or the owner says about the listing afterwards — and the pass books it", async () => {
  // Seen cancelled, the booking failing. Then the row is retired by an
  // ORDINARY answer — each of which hands an account back.
  const pendingRefund = async (make = fleetUnit) => {
    const u = await make();
    gameflip.set(u.ext, "cancelled");
    ncs.markSold = async () => 0;
    try {
      await gf.syncOnce();
    } finally {
      ncs.markSold = real.markSold;
    }
    assert.equal((await rowNow(u)).status, "active");
    assert.equal((await ledgerNow(u)).status, "manual");
    return u;
  };
  const stillCommitted = async (u) => {
    const led = await ledgerNow(u);
    assert.ok(led, "NOT released");
    assert.equal(led.status, "manual");
  };
  const failingStill = async (fn) => {
    ncs.markSold = async () => 0;
    try {
      return await fn();
    } finally {
      ncs.markSold = real.markSold;
    }
  };

  // The listing is deleted on Gameflip: its own 404.
  const gone = await pendingRefund();
  gameflip.delete(gone.ext);
  await failingStill(() => gf.syncOnce());
  assert.equal((await rowNow(gone)).status, "removed", "the listing is gone: its row is retired");
  await stillCommitted(gone);
  // The listing reads expired.
  const expired = await pendingRefund();
  gameflip.set(expired.ext, "expired");
  await failingStill(() => gf.syncOnce());
  assert.equal((await rowNow(expired)).status, "removed");
  await stillCommitted(expired);
  // The owner delists what is left, once Gameflip no longer has the listing.
  const delisted = await pendingRefund();
  gameflip.delete(delisted.ext);
  await nl.beforeDelist(delisted.listing);
  await MarketplaceListing.updateOne({ _id: delisted.listing._id }, { $set: { status: "delisted" } });
  assert.deepEqual(await nl.afterDelist(delisted.listing, { outcome: "", gone: true }), { released: 0, sold: 0, held: 0 });
  await stillCommitted(delisted);
  // An auto-farm account: its limbo step would ask Gameflip, hear "gone" and release.
  const farm = await pendingRefund(() => heldUnit({ goneInHours: 100 }));
  gameflip.delete(farm.ext);
  await failingStill(() => gf.syncOnce());
  assert.equal((await rowNow(farm)).status, "removed");
  let out = await failingStill(() => nl.runPass());
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
  assert.equal(out.refunds.waiting, 4);
  await assertStillHeld(farm);
  // A hand release of any of them is refused by the claim layer itself.
  for (const u of [gone, expired, delisted, farm]) {
    assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
    await stillCommitted(u);
  }
  assert.deepEqual(told, [], "nothing is said while it may still clear by itself");

  // The write lands: the pass books every one of them, wherever its row ended up.
  out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 4, waiting: 0 });
  for (const u of [gone, expired, delisted, farm]) {
    const led = await ledgerNow(u);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    const unit = (await rowNow(u)).units[0];
    assert.equal(unit.orderId, "gameflip-cancelled");
    assert.ok(unit.deliveredAt);
  }
  assert.equal(out.spend, 3, "and the same pass takes the three no-claim bot accounts out of their bot");
  assert.deepEqual(fleetLogins("7"), []);
  out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 0, waiting: 0 });

  // A listing that was never seen cancelled and is simply gone: the old rule.
  const plain = await fleetUnit();
  gameflip.delete(plain.ext);
  await gf.syncOnce();
  assert.equal(await ledgerNow(plain), null, "handed back");
});

test("a refund that was seen survives the lapsed lane too — the row's units are cleared there, the refund's mark is not", async () => {
  // Seen cancelled, the booking failing; then the listing's date passes and
  // the watcher ends and settles it as LAPSED — the lane that empties a row.
  const u = await fleetUnit();
  gameflip.set(u.ext, "cancelled");
  ncs.markSold = async () => 0;
  try {
    await gf.syncOnce();
    assert.equal((await rowNow(u)).units[0].orderId, "gameflip-cancelled");
    gameflip.set(u.ext, { status: "onsale", expired: true, expiration: "2026-10-01T00:00:00.000Z" });
    await gf.syncOnce();
  } finally {
    ncs.markSold = real.markSold;
  }
  const row = await rowNow(u);
  assert.equal(row.status, "removed", "settled as lapsed");
  assert.deepEqual(row.units.map((x) => [x.login, x.orderId, x.deliveredAt]), [[u.login, "gameflip-cancelled", null]]);
  assert.equal((await ledgerNow(u)).status, "manual", "NOT handed back");
  assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
  // …so the pass can still book it.
  const out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
  assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);

  // An ordinary lapsed listing is what it was: its account handed back, its row emptied.
  const plain = await fleetUnit();
  gameflip.set(plain.ext, { status: "onsale", expired: true, expiration: "2026-10-01T00:00:00.000Z" });
  await gf.syncOnce();
  assert.equal((await rowNow(plain)).status, "removed");
  assert.deepEqual((await rowNow(plain)).units, []);
  assert.equal(await ledgerNow(plain), null, "released");
});

test("the claim layer's own rule: a refunded account is never released — found by its login when its claim points at no row, and a check that cannot be made is not a yes", async () => {
  // A claim whose attach never landed (it points at no listing), its refund seen and not booked.
  const loose = await fleetUnit({ attached: false });
  await MarketplaceListing.updateOne({ _id: loose.listing._id }, { $set: { status: "removed", "units.0.orderId": "gameflip-cancelled" } });
  assert.equal(await ncs.refundSeenFor(await ledgerNow(loose)), true);
  assert.equal(await ncs.releaseClaim([loose.led._id], { reason: "released by hand", listingGone: true }), 0);
  assert.equal((await ledgerNow(loose)).status, "manual");
  // Booked: its own row says so for good — and a "sold" ledger is not releasable anyway.
  const booked = await fleetUnit();
  gameflip.set(booked.ext, "cancelled");
  await gf.syncOnce();
  assert.equal(await ncs.refundSeenFor(await ledgerNow(booked)), true);
  // An ordinary committed account: not a refund, released as ever…
  const plain = await fleetUnit();
  await MarketplaceListing.updateOne({ _id: plain.listing._id }, { $set: { status: "delisted" } });
  assert.equal(await ncs.refundSeenFor(await ledgerNow(plain)), false);
  // …unless whether it was refunded cannot be read: then the release waits.
  const realFindOne = MarketplaceListing.findOne;
  MarketplaceListing.findOne = function (filter, ...rest) {
    if (filter && filter.noclaimStock === true && filter.$or) throw new Error("MongoNetworkTimeoutError");
    return realFindOne.call(this, filter, ...rest);
  };
  try {
    assert.equal(await ncs.releaseClaim([plain.led._id], { reason: "listing delisted" }), 0);
  } finally {
    MarketplaceListing.findOne = realFindOne;
  }
  assert.equal((await ledgerNow(plain)).status, "manual");
  assert.equal(await ncs.releaseClaim([plain.led._id], { reason: "listing delisted" }), 1);
  assert.equal(await ledgerNow(plain), null);
  // One failed read is asked again before the release is given up…
  const once = await fleetUnit();
  await MarketplaceListing.updateOne({ _id: once.listing._id }, { $set: { status: "delisted" } });
  let reads = 0;
  MarketplaceListing.findOne = function (filter, ...rest) {
    if (filter && filter.noclaimStock === true && filter.$or && reads++ === 0) throw new Error("MongoNetworkTimeoutError");
    return realFindOne.call(this, filter, ...rest);
  };
  try {
    assert.equal(await ncs.releaseClaim([once.led._id], { reason: "listing delisted" }), 1);
  } finally {
    MarketplaceListing.findOne = realFindOne;
  }
  assert.equal(reads, 2);
  // …and a unit stored under another letter case of the login is the same account.
  const cased = await fleetUnit({ attached: false });
  await MarketplaceListing.updateOne(
    { _id: cased.listing._id },
    { $set: { status: "removed", "units.0.orderId": "gameflip-cancelled", "units.0.login": cased.login.toUpperCase() } },
  );
  assert.equal(await ncs.refundSeenFor(await ledgerNow(cased)), true);
  assert.equal(await ncs.releaseClaim([cased.led._id], { reason: "released by hand" }), 0);
  // An older, BOOKED refund of the same login on some other row does not hold a later claim.
  const again = await fleetUnit();
  await MarketplaceListing.create({
    set: again.set._id, marketplace: "gameflip", externalId: "gf-old-life", title: "old", price: 1, status: "removed",
    origin: "manual", noclaimStock: true, autoDeliver: true, accountId: "", accountLogin: again.login,
    units: [{ contentId: "", accountId: "", login: again.login, addedAt: new Date(1), deliveredAt: new Date(2), orderId: "gameflip-cancelled" }],
  });
  assert.equal(await ncs.refundSeenFor(await ledgerNow(again)), false);
});

// ---------------------------------------------------------------------------
// A NO-CLAIM BOT's account whose Gameflip publish FAILED, leaving a listing
// ---------------------------------------------------------------------------

// One free no-claim bot account, and a publish of it that Gameflip accepts —
// the listing exists there as `ext`, in the state `left` — and then fails to
// finish, with the publish's own delete not taking either. Run through the real
// lane (gameflipFulfiller.publishAutoDelivery): the real second look at
// Gameflip, the real row, the real claim layer's attach. Only the claim itself
// is played — what claimForSet leaves for an account taken from stock, without
// its live Twitch read. `prior` "" = the claim created the ledger.
async function failedPublish({ game = "Overwatch", left = "ready", prior = "skipped", qty = 1, set = null, publish = null } = {}) {
  const n = ++seq;
  const login = "fleet" + n;
  const ext = "4f1b3263-aaaa-bbbb-cccc-" + String(n).padStart(12, "0");
  const secret = "cs-" + login;
  set =
    set ||
    (await DropSet.create({
      name: game + " bundle " + n,
      stockSource: "noclaim",
      coverGame: game,
      items: [{ itemKey: "a|" + game.toLowerCase(), name: "A", game, qty: 1 }],
    }));
  const pool = await AvailableAccount.create({
    username: login,
    usernameLower: login,
    clientSecret: secret,
    status: "claimed",
    claimedNote: "noclaim-farm:" + game,
    listed: true,
  });
  fleetAdd("7", { Login: login, ClientSecret: secret, Id: "id-" + n }, game);
  const played = { claimForSet: ncs.claimForSet, gameflipPublish: mp.gameflipPublish };
  let led = null;
  ncs.claimForSet = async () => {
    led = await UnclaimedAccount.create({
      source: "noclaim",
      login,
      loginLower: login,
      game,
      poolAccountId: String(pool._id),
      botId: "7",
      container: "noclaim-bot-7",
      status: "manual",
      market: "gameflip",
      set: set._id,
      manualListing: "",
      manualAt: new Date(),
      manualPriorStatus: prior,
      listedAt: new Date(),
      note: "manual no-claim listing — gameflip",
      drops: [{ name: "A", game, itemKey: "a|" + game.toLowerCase() }],
    });
    return [{ ledgerId: String(led._id), login, password: "pw-" + login, email: "", poolAccountId: String(pool._id), farm: "" }];
  };
  mp.gameflipPublish = async () => {
    if (left) gameflip.set(ext, left);
    throw new Error("Gameflip created " + ext + " but could not put it on sale (draft discarded): Too many attempts - Retry later");
  };
  let error = null;
  try {
    // `publish`: whoever asks for the unit instead of a first publish by hand
    // (the sale watcher's relist lane, say) — run with the same failure played.
    await (publish
      ? publish()
      : gf.publishAutoDelivery({
          set: set.toObject(),
          title: game + " Twitch Drops (1 Item)",
          description: "d",
          priceUsd: 1.49,
          imagePath: "",
          qtyRemaining: qty - 1,
          origin: "manual",
          noclaim: true,
        }));
  } catch (e) {
    error = e;
  } finally {
    ncs.claimForSet = played.claimForSet;
    mp.gameflipPublish = played.gameflipPublish;
  }
  const listing = await MarketplaceListing.findOne({ externalId: ext }).lean();
  return { n, login, ext, secret, set, pool, led, listing, error };
}

test("fleet, FAILED PUBLISH: the account stays held and the listing that publish left is on the books — the pass takes it down and hands the account back on Gameflip's own 404", async () => {
  endMode = "swallow"; // Gameflip answers every delete and changes nothing
  const u = await failedPublish({ left: "ready", qty: 3 });

  // --- The publish itself: held, tracked, said — and nothing released. ---
  assert.match(u.error.message, /could not put it on sale[^]* \[account kept held\] \[listing tracked\]$/);
  assert.deepEqual(calls.end, [[u.ext, "ready"]], "one more end was tried, from the status just read");
  let led = await ledgerNow(u);
  assert.equal(led.status, "manual", "before this, the account went straight back to stock here");
  assert.ok(ncs.COMMITTED_STATUSES.includes(led.status) && !ncs.FREE_STATUSES.includes(led.status));
  assert.ok(u.listing, "the listing that publish built is on our books");
  assert.equal(led.manualListing, String(u.listing._id));
  assert.equal(u.listing.status, "removed", "never 'active': nothing reads it as on sale");
  assert.equal(u.listing.qtyRemaining, 0);
  assert.equal(u.listing.noclaimStock, true);
  assert.equal(u.listing.origin, "manual");
  assert.equal(u.listing.note, "no-claim auto-delivery — " + u.login + " — publish failed");
  assert.deepEqual(u.listing.units.map((x) => [x.login, x.deliveredAt, x.orderId]), [[u.login, null, ""]]);
  assert.equal(told.length, 1);
  assert.match(told[0], /^⚠️ Gameflip: a publish of a no-claim account failed, and the listing it had built could not be confirmed deleted\./);
  assert.match(told[0], new RegExp("The account \\(" + u.login + "\\) stays held so it cannot be sold elsewhere\\. That listing is on the books now"));
  assert.match(told[0], /should it have sold\)\. Nothing to do unless this repeats\.$/, "a publish by hand is no chain: nothing is said of one");
  assert.deepEqual(fleetLogins("7"), [u.login], "still farming in its bot");

  // --- Nobody can free it while Gameflip has that listing. ---
  told.length = 0;
  calls.status.length = 0;
  assert.equal(await ncs.failedPublishBlock(led), "its Gameflip listing still exists (ready)");
  assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand" }), 0);
  assert.equal((await ledgerNow(u)).status, "manual");
  assert.deepEqual(calls.status, [u.ext, u.ext], "Gameflip itself was asked, each time");

  // --- The pass: asks again, tries the take-down, waits while it does not take. ---
  calls.end.length = 0;
  let out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 1 });
  assert.deepEqual(calls.end, [[u.ext, "ready"]]);
  assert.equal((await ledgerNow(u)).status, "manual");
  assert.equal((await ledgerNow(u)).farmLimboAt, null, "no limbo stamp on that farm's ledger");
  assert.deepEqual(told, [], "minutes of waiting are normal");

  // --- Gameflip lets go: deleted, its own 404 read back, the account is stock again. ---
  endMode = "ok";
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 1, sold: 0, retried: 0 });
  assert.deepEqual(out.errors, []);
  assert.equal(gameflip.has(u.ext), false);
  led = await ledgerNow(u);
  assert.equal(led.status, "skipped", "back where it was before the claim");
  assert.equal(led.manualListing, "");
  assert.equal(led.note, "manual listing released — its listing is gone");
  assert.equal((await poolNow(u)).listed, false, "its Listed tick is cleared: the auto-lister may take it again");
  assert.equal((await poolNow(u)).claimedNote, "noclaim-farm:Overwatch", "its pool row was never touched");
  assert.deepEqual(fleetLogins("7"), [u.login], "and it never left its bot");
  assert.deepEqual(fleetWrites, []);
  // Nothing left for a later pass, and nothing was said: it settled by itself.
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
  assert.deepEqual(told, []);

  // --- A claim that CREATED its ledger is simply dropped on the same answer.
  // (Its ledger names no pool row here: "was it ticked sold by hand?" has
  // nothing to read, which is a no — not a read that fails for good.) ---
  endMode = "swallow";
  const fresh = await failedPublish({ left: "draft", prior: "" });
  assert.equal((await ledgerNow(fresh)).status, "manual");
  await UnclaimedAccount.updateOne({ _id: fresh.led._id }, { $set: { poolAccountId: "" } });
  endMode = "ok";
  out = await nl.runPass();
  assert.deepEqual(out.errors, []);
  assert.equal(out.limbo.released, 1);
  assert.equal(await ledgerNow(fresh), null);

  // --- …and a publish whose own delete DID take holds nothing: released at once, no row. ---
  const clean = await failedPublish({ left: "" });
  assert.doesNotMatch(clean.error.message, /kept held/);
  assert.equal(clean.listing, null);
  assert.equal((await ledgerNow(clean)).status, "skipped");
});

test("fleet, FAILED PUBLISH: the listing went on sale after all — a sale is booked as a sale, a refund retires the account, and neither is ever handed back", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    endMode = "swallow";
    const bought = await failedPublish({ left: "onsale" });
    const refunded = await failedPublish({ left: "onsale" });
    assert.match(bought.error.message, /\[account kept held\] \[listing tracked\]$/);
    told.length = 0;
    // A buyer was quicker than the take-down; another paid and was refunded.
    gameflip.set(bought.ext, "sold");
    gameflip.set(refunded.ext, "cancelled");
    calls.end.length = 0;

    // One a pass, the account looked at longest ago first. (A pass starts with
    // the post-sale step, so the second one also takes the sold account out of
    // its bot before it comes to the refunded one.)
    let out = await nl.runPass();
    assert.deepEqual(out.limbo, { released: 0, sold: 1, retried: 0 });
    assert.equal(out.spend, 0);
    out = await nl.runPass();
    assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0, burned: 1 });
    assert.equal(out.spend, 1);
    assert.deepEqual(fleetLogins("7"), [refunded.login]);
    assert.deepEqual(calls.end, [], "a listing a buyer paid for is never deleted by us");

    // The sale: its ledger closed at the listing's price, its row called sold,
    // the demand model told — exactly what the sale watcher books for a live row.
    let led = await ledgerNow(bought);
    assert.equal(led.status, "sold");
    assert.equal(led.soldPriceUsd, 1.49);
    assert.equal(led.soldMarket, "gameflip");
    assert.equal(led.note, "gameflip sale");
    let row = await MarketplaceListing.findById(bought.listing._id).lean();
    assert.equal(row.status, "sold");
    assert.equal(row.units[0].orderId, "gameflip-sale");
    assert.ok(row.units[0].deliveredAt);
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", login: bought.login }), 1);

    // The refund: closed like a sale at no price, its row NOT called sold, no demand.
    led = await ledgerNow(refunded);
    assert.equal(led.status, "sold");
    assert.equal(led.soldPriceUsd, 0);
    assert.equal(led.note, nl.BURNED_REASON);
    row = await MarketplaceListing.findById(refunded.listing._id).lean();
    assert.equal(row.status, "removed");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.equal(await SaleSignal.countDocuments({ login: refunded.login }), 0);

    // Neither can be released by anybody, with or without a word about the listing.
    for (const u of [bought, refunded]) {
      assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
    }

    // Their farm's post-sale step (the first of every lifecycle pass): both
    // have left the bot now, and the owner is told which was a sale and which
    // was not.
    out = await nl.runPass();
    assert.equal(out.spend, 1);
    assert.deepEqual(fleetLogins("7"), []);
    assert.deepEqual(told.filter((m) => m.includes(bought.login)), [
      "💰 SOLD (manual no-claim listing)\n\n" + bought.login + "\nGame: Overwatch\nSource: noclaim\nReason: gameflip sale",
    ]);
    assert.deepEqual(told.filter((m) => m.includes(refunded.login)), [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + refunded.login +
        "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    assert.equal((await spentViewOf(bought)).sold, true);
    assert.equal((await spentViewOf(refunded)).sold, false);
    // The demand model that sizes the fleet: one sale.
    const ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
    assert.deepEqual([...ev.units.get("overwatch").keys()], [bought.login]);
  });
});

test("fleet, FAILED PUBLISH: only that hold waits on Gameflip — an ordinary unit of that farm whose row came down is released as it always was, and the pass never asks about it", async () => {
  // The same shapes on a real MongoDB (the fake models take no projection): a
  // row that was delisted, one retired by the watcher, one that merely lapsed.
  for (const [status, lastError] of [
    ["delisted", ""],
    ["removed", 'gameflip reports "expired" — retired by the watcher'],
    ["removed", "expired on Gameflip — renewal pending"],
  ]) {
    const plain = await fleetUnit({ row: { status, lastError } });
    // Gameflip still shows its listing: were this farm's ordinary units held on
    // Gameflip's word, this one would be.
    assert.equal(gameflip.get(plain.ext), "onsale");
    calls.status.length = 0;
    const out = await nl.runPass();
    assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 }, status);
    assert.deepEqual(calls.status, [], "the pass does not ask Gameflip about it");
    assert.equal((await ledgerNow(plain)).lastCheckedAt, null, "nor touch its ledger");
    assert.equal(await ncs.failedPublishBlock(await ledgerNow(plain)), "");
    assert.equal(await ncs.releaseClaim([plain.led._id], { reason: "listing delisted" }), 1, status);
    assert.equal(await ledgerNow(plain), null);
    assert.deepEqual(calls.status, [], "and neither does its release");
  }
  // A claim whose pointer is no row id at all (nothing writes one; the read of
  // it throws on a real MongoDB): not such a hold — released, and parked by the
  // Sold tick, exactly as before.
  const odd = await fleetUnit({ row: { status: "delisted" }, ledger: { manualListing: "not-an-id" } });
  assert.equal(await ncs.failedPublishBlock(await ledgerNow(odd)), "");
  assert.equal(await ncs.releaseClaim([odd.led._id], { reason: "listing delisted" }), 1);
  const ticked = await fleetUnit({ row: { status: "delisted" }, ledger: { manualListing: "not-an-id" } });
  await AvailableAccount.updateOne({ _id: ticked.pool._id }, { $set: { manualSold: true } });
  const r = await nl.removeForPoolAccount(String(ticked.pool._id), { actor: "owner" });
  assert.deepEqual(r.errors, []);
  assert.equal((await ledgerNow(ticked)).status, "removed");
  assert.deepEqual(calls.status, []);
});

test("fleet, FAILED PUBLISH: the Sold tick waits for Gameflip's word too; a wait of hours is said once; and with Gameflip silent nothing is released", async () => {
  // 1. Ticked sold by hand while the leftover listing still exists: not parked
  // "removed" (the pass would stop asking about that listing) until it is gone.
  endMode = "swallow";
  const ticked = await failedPublish({ left: "ready" });
  await AvailableAccount.updateOne({ _id: ticked.pool._id }, { $set: { manualSold: true, listed: false } });
  told.length = 0;
  let out = await nl.runPass();
  assert.ok(
    out.errors.includes(
      "manual-sold " + ticked.login + ": not taken off as sold by hand yet — the listing its failed publish left still exists on Gameflip (ready) — it is taken down first",
    ),
    JSON.stringify(out.errors),
  );
  assert.equal((await ledgerNow(ticked)).status, "manual");
  // Gameflip lets go: the pass takes the listing down — and does not hand a
  // hand-sold account back. The tick's own step parks it on the next pass, as
  // the hand sale it is.
  endMode = "ok";
  out = await nl.runPass();
  assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
  assert.equal(gameflip.has(ticked.ext), false, "the listing is gone from Gameflip");
  assert.equal((await ledgerNow(ticked)).status, "manual", "ticked sold by hand: never released");
  out = await nl.runPass();
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.manualSold, { units: 0, ledgers: 1 });
  const parked = await ledgerNow(ticked);
  assert.equal(parked.status, "removed");
  assert.equal(parked.note, "manual sold — removed from manual listing");
  assert.equal(ncs.poolBlockReason(await poolNow(ticked), ["overwatch"]), "manual sold");
  await new Promise((r) => setTimeout(r, 30)); // the activity log is written without being awaited
  assert.equal(await SystemEvent.countDocuments({ category: "noclaim_shop", action: "manual_sold_removed", subject: ticked.login }), 1);
  assert.equal(await SystemEvent.countDocuments({ category: "noclaim_shop", action: "released" }), 0, "its books never say it went back to stock");

  // 2. Hours of waiting: said once, on the ledger (a restart does not repeat it).
  endMode = "swallow";
  const slow = await failedPublish({ left: "ready" });
  await UnclaimedAccount.updateOne({ _id: slow.led._id }, { $set: { manualAt: new Date(Date.now() - 4 * HOUR - 60 * 1000) } });
  told.length = 0;
  await nl.runPass();
  assert.equal(told.length, 1);
  assert.match(told[0], new RegExp("^⚠️ A held no-claim account has been waiting 4 h\\n\\n" + slow.login + " \\(Overwatch\\): its Gameflip publish failed and left listing " + slow.ext + " behind"));
  assert.match(told[0], /Gameflip still has its listing \(ready\)\.\nIt stays held \(sold nowhere else\) and is tried again in its turn — one held account a pass\./);
  assert.ok((await ledgerNow(slow)).farmToldAt);
  await nl.runPass();
  await nl.runPass();
  assert.equal(told.length, 1, "once");
  assert.equal(await SystemEvent.countDocuments({ action: "held_unit_waiting", subject: slow.login }), 1);
  // A stamp from an earlier hold of the same account does not silence a new one.
  await UnclaimedAccount.updateOne({ _id: slow.led._id }, { $set: { farmToldAt: new Date(Date.now() - 30 * 24 * HOUR) } });
  await nl.runPass();
  assert.equal(told.length, 2);
  await nl.runPass();
  assert.equal(told.length, 2);

  // 3. Gameflip will not answer at all: an error line a pass, nothing released.
  gameflip.set(slow.ext, http(429, "Gameflip listing status: Too many attempts - Retry later"));
  out = await nl.runPass();
  assert.ok(out.errors.includes("limbo " + slow.login + ": gameflip status unreadable"));
  assert.equal(await ncs.failedPublishBlock(await ledgerNow(slow)), "Gameflip would not say whether its listing is gone");
  assert.equal(await ncs.releaseClaim([slow.led._id], { reason: "released by hand" }), 0);
  assert.equal((await ledgerNow(slow)).status, "manual");
});

test("fleet, FAILED PUBLISH: a relist that ends so stops its chain — the sold unit is booked, the next account is held, and the owner is told the chain is over", async () => {
  // A hand-made listing of three: one live, two queued. It sells; the sale
  // watcher books the sale and relists the next unit — and that publish fails
  // after Gameflip built the listing, with the delete not taking.
  const sold = await fleetUnit({ row: { qtyRemaining: 2 } });
  gameflip.set(sold.ext, "sold");
  endMode = "swallow";
  let tick = null;
  const next = await failedPublish({
    set: sold.set,
    left: "ready",
    publish: async () => {
      tick = await gf.syncOnce();
    },
  });
  assert.equal(next.error, null, "the watcher never throws over one chain");
  assert.equal(tick.sold, 1);
  assert.equal(tick.relisted, 0);

  // The sale itself is booked exactly as ever.
  assert.equal((await ledgerNow(sold)).status, "sold");
  const row = await rowNow(sold);
  assert.equal(row.status, "sold");
  // The chain: stopped for good — not retried five minutes later with a third account.
  assert.equal(row.qtyRemaining, 0, "it owes nothing more");
  assert.equal(row.relistRetryAt, null);
  assert.match(row.lastError, /^auto-relist stopped: Gameflip created [^ ]+ but could not put it on sale[^]*\[account kept held\] \[listing tracked\]$/);
  // The next account: held for the listing that publish left, on the books.
  assert.ok(next.led, "an account was claimed for the next unit");
  assert.equal((await ledgerNow(next)).status, "manual");
  assert.equal((await ledgerNow(next)).manualListing, String(next.listing._id));
  assert.equal(next.listing.status, "removed");
  assert.equal(next.listing.qtyRemaining, 0, "the leftover row carries no queue: nothing relists from it");
  // The owner: one message for the failed relist, and it says the chain is over.
  const said = told.filter((m) => m.includes(next.login));
  assert.equal(said.length, 1);
  assert.match(said[0], /^⚠️ Gameflip: a publish of a no-claim account failed/);
  assert.match(
    said[0],
    /\nThis publish was a relist — the next unit of an existing listing's chain — and that chain stops here: this unit and the 1 queued behind it are not put up again by themselves\. Publish the listing again once Gameflip is answering\.$/,
  );
  assert.doesNotMatch(said[0], /Nothing to do/);

  // Later ticks and passes: nothing publishes for that chain again; the held
  // account comes back once its leftover listing is really gone.
  const publishes = [];
  const realPublish = mp.gameflipPublish;
  mp.gameflipPublish = async (a) => {
    publishes.push(a);
    throw new Error("must not be called");
  };
  try {
    await gf.syncOnce();
    endMode = "ok";
    const out = await nl.runPass();
    assert.equal(out.limbo.released, 1);
    await gf.syncOnce();
  } finally {
    mp.gameflipPublish = realPublish;
  }
  assert.deepEqual(publishes, []);
  assert.equal((await ledgerNow(next)).status, "skipped");
});

test("fleet, FAILED PUBLISH: a refund the pass finds on the leftover listing is on record before it is booked — Gameflip dropping that listing later hands nothing back", async () => {
  endMode = "swallow";
  const u = await failedPublish({ left: "onsale" });
  gameflip.set(u.ext, "cancelled"); // it went on sale after all, was paid for, and refunded
  // The write that closes its ledger does not land (the claim layer answers 0).
  ncs.markSold = async () => 0;
  let out;
  try {
    out = await nl.runPass();
    assert.equal(out.limbo.burned || 0, 0);
    assert.equal((await ledgerNow(u)).status, "manual");
    // On record all the same: the row's own unit says "refunded, not booked yet"…
    let row = await MarketplaceListing.findById(u.listing._id).lean();
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.equal(row.units[0].deliveredAt, null);
    // …which is what every release goes by, whoever asks and whatever they say of the listing.
    assert.equal(await ncs.refundSeenFor(await ledgerNow(u)), true);
    assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);

    // Gameflip drops the listing. Asked again, it would answer 404 — and the
    // account, its login seen by a refunded buyer, would be back in stock.
    gameflip.delete(u.ext);
    calls.status.length = 0;
    out = await nl.runPass();
    assert.deepEqual(out.limbo, { released: 0, sold: 0, retried: 0 });
    assert.deepEqual(calls.status, [], "the pass does not even ask about it any more");
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
    assert.equal((await ledgerNow(u)).status, "manual");
  } finally {
    ncs.markSold = real.markSold;
  }
  // The write lands: retired by the pass's own refund step — never sold, never stock.
  out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
  const led = await ledgerNow(u);
  assert.equal(led.status, "sold");
  assert.equal(led.note, nl.BURNED_REASON);
  assert.equal(led.soldPriceUsd, 0);
  const row = await MarketplaceListing.findById(u.listing._id).lean();
  assert.equal(row.status, "removed", "the row is not called sold");
  assert.ok(row.units[0].deliveredAt);
  assert.equal(await SaleSignal.countDocuments({ login: u.login }), 0, "a refund is not demand");
});

// ---------------------------------------------------------------------------
// What Gameflip really does (read 2026-10-12 from its own order records and
// from production's rows — utils/marketplaces.gameflipRefundedOrders has it):
//   - an order settles 60 seconds after it is placed, and the listing reads
//     "sold" from then on, for good;
//   - a REFUND shows on the ORDER ("rescinded"), never on the listing;
//   - a listing that reads "cancelled" has never been seen.
// The sections below are what follows from that.
// ---------------------------------------------------------------------------

const SOLD_WHY = "buyer claimed a listed drop";
const minutesAgo = (n) => new Date(Date.now() - n * 60 * 1000);

// One lifecycle pass with the health step on. The live read of each login in
// `claimed` finds the listed drop CLAIMED (whoever holds the login used it);
// every other account still holds its bundle.
// (`budget`: how many accounts the step may read this pass — the one checked
// longest ago first.)
async function passWithHealth(claimed, budget = 20) {
  const quiet = settings.getNoclaimShopSettings;
  settings.getNoclaimShopSettings = () => ({ ...quiet(), healthPerPass: budget });
  ual.inventoryForCandidate = async (cand) => {
    const used = claimed.includes(cand.login);
    return {
      login: cand.login,
      sellable: used ? [] : [{ name: "A", game: cand.game, itemKey: "a|" + String(cand.game).toLowerCase() }],
      inv: { inProgress: [{ name: "A", game: cand.game, claimed: used, percent: 100 }], drops: [] },
    };
  };
  try {
    return await nl.runPass();
  } finally {
    settings.getNoclaimShopSettings = quiet;
    ual.inventoryForCandidate = real.inventoryForCandidate;
  }
}

// The settings the refund watch reads, with the fleet's game named for the
// demand model. `watch: false` = the switch as it ships.
async function withWatch(fn, { watch = true, ...extra } = {}) {
  const quiet = settings.getAutoFarm;
  settings.getAutoFarm = () => ({ noClaimGames: ["overwatch"], ...(watch ? { gameflipRefundWatch: true } : {}), ...extra });
  try {
    return await fn();
  } finally {
    settings.getAutoFarm = quiet;
  }
}

// The chain's next unit, counted (the file's stub publishes nothing).
async function countingSuccessors(fn) {
  const quiet = gf.relistNoclaimSuccessor;
  const asked = [];
  gf.relistNoclaimSuccessor = async (row) => {
    asked.push(String(row.externalId));
    return null;
  };
  try {
    return await fn(asked);
  } finally {
    gf.relistNoclaimSuccessor = quiet;
  }
}

const about = (u) => told.filter((m) => m.includes(u.login));
const said = (u, prefix) => about(u).filter((m) => m.startsWith(prefix));
const fleetCand = (u) => [{ source: "noclaim", clientSecret: u.secret, login: u.login, twitchId: "", game: "Overwatch", botId: "7" }];
const overwatchSales = async () => {
  const ev = await farmDemand.saleEvidenceByBucket({ days: 30 });
  return { units: [...(ev.units.get("overwatch") || new Map()).keys()].sort(), undated: ev.undated.get("overwatch") || 0 };
};
const overwatchLine = async () =>
  (await require("../routes/unclaimedAutoRoutes").gamesSummary()).games.find((g) => g.game === "overwatch");
// A row's last write, moved back: the lifecycle pass leaves a row alone for a
// few minutes after its unit closed (the sale watcher settles most of them).
const settled = (u, minutes = 5) =>
  MarketplaceListing.collection.updateOne({ _id: u.listing._id }, { $set: { updatedAt: minutesAgo(minutes) } });

// ---------------------------------------------------------------------------
// A listed drop claimed BEFORE the Gameflip listing sold
// ---------------------------------------------------------------------------

test("the task's own sequence — a buyer on the listing, a listed drop claimed, then Gameflip calls it cancelled: at no point a sale; retired, said once and as what it is", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    const u = await fleetUnit();
    // The control: a unit that really sold, through the very same paths.
    const bought = await fleetUnit();
    gameflip.set(bought.ext, "sold");
    await gf.syncOnce();
    assert.equal(await ncs.spendPending({ limit: 10 }), 1);
    told.length = 0;

    gameflip.set(u.ext, "sale_pending"); // a buyer is on it
    await gf.syncOnce();
    assert.equal((await rowNow(u)).status, "active", "not sold yet: the row stays on sale in our books");
    // The health step finds its listed drop claimed. It used to book a sale at
    // the listing's price here; now Gameflip is asked, and a buyer in the
    // middle of paying is left to become a sale (the watcher's) or not.
    let out = await passWithHealth([u.login]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.health.sold, 0);
    assert.ok(calls.status.includes(u.ext), "Gameflip was asked");
    assert.equal((await ledgerNow(u)).status, "manual");
    assert.equal((await rowNow(u)).units[0].orderId, "");
    assert.equal((await rowNow(u)).units[0].deliveredAt, null);
    assert.deepEqual(calls.end, [], "a listing a buyer is paying for is never deleted");
    assert.deepEqual(await overwatchSales(), { units: [bought.login], undated: 0 });
    assert.deepEqual(about(u), []);

    gameflip.set(u.ext, "cancelled"); // …and refunded
    await gf.syncOnce();
    let led = await ledgerNow(u);
    assert.ok(led, "never released");
    assert.equal(led.status, "sold", "the status no claim can take an account from");
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    assert.equal(ual.archiveStatus(led), "retired");
    const row = await rowNow(u);
    assert.equal(row.status, "removed", "nobody bought it: the row is not called sold");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.ok(row.units[0].deliveredAt);
    assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);

    // Its farm's post-sale pass: out of its bot, and said as what it is.
    out = await nl.runPass();
    assert.deepEqual(out.errors, []);
    assert.equal(out.spend, 1);
    assert.ok(!fleetLogins("7").includes(u.login));
    assert.deepEqual(about(u), [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + u.login + "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    const view = await spentViewOf(u);
    assert.equal(view.sold, false);
    assert.equal(view.soldWhy, "retired, not sold — manual no-claim listing: " + nl.BURNED_REASON);

    // Nothing counts it: the demand model, the owner's counters.
    assert.deepEqual(await overwatchSales(), { units: [bought.login], undated: 0 });
    assert.equal((await farmDemand.timeToSaleByBucket({ days: 90 })).get("overwatch").n, 1);
    const line = await overwatchLine();
    assert.deepEqual(line.sold30, { n: 1, usd: 1.49 });
    assert.deepEqual(line.sold7, { n: 1, usd: 1.49 });
    assert.equal((await require("../utils/marketResearch").unclaimedStats("Overwatch")).overwatch.sold, 1);
    assert.equal(await SaleSignal.countDocuments({ login: u.login }), 0);
    led = await ledgerNow(u);
    assert.equal(led.note, nl.BURNED_REASON);
  });
});

test("fleet, a listed drop claimed while the Gameflip listing is still ON SALE: somebody else has the login — the account is retired, the listing comes down, and it is never a sale", async () => {
  await withNoClaimGames(["overwatch"], () =>
    countingSuccessors(async (successors) => {
      const u = await fleetUnit({ row: { qtyRemaining: 4 } });
      const healthy = await fleetUnit(); // an ordinary unit: untouched
      const out = await passWithHealth([u.login]);
      assert.deepEqual(out.errors, []);
      assert.equal(out.health.sold, 0, "not a sale");
      assert.equal(out.health.used, 1);
      assert.equal(out.health.takenDown, 1);
      assert.equal(out.health.ok, 1);

      // The ledger: closed like a sale, at no price, in the words of a retirement.
      let led = await ledgerNow(u);
      assert.ok(led, "never released");
      assert.equal(led.status, "sold");
      assert.equal(led.note, nl.USED_REASON);
      assert.match(nl.USED_REASON, /login was seen/, "what every reader of a sold ledger tells 'not a sale' by");
      assert.equal(led.soldPriceUsd, 0);
      assert.equal(led.soldMarket, "gameflip");
      assert.ok(led.manualDeliveredAt, "what hands it to its farm's post-sale pass");
      assert.equal(ual.archiveStatus(led), "retired");
      // The listing: taken down for real, and its row says why.
      const row = await rowNow(u);
      assert.equal(row.status, "delisted");
      assert.equal(row.lastError, nl.USED_STAMP);
      assert.equal(row.units[0].orderId, "gameflip-cancelled", "no delivery, no revenue");
      assert.ok(row.units[0].deliveredAt);
      assert.deepEqual(calls.end, [[u.ext, "onsale"]]);
      assert.equal(gameflip.has(u.ext), false, "Gameflip no longer has it");
      assert.deepEqual(successors, [u.ext], "the chain lists its next unit: this one never sold");
      assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
      assert.equal(await SaleSignal.countDocuments({}), 0);
      assert.deepEqual(told, [], "the pass that found it announces nothing — least of all a sale");
      // The activity log says what it was — not "a sale was cancelled".
      await new Promise((r) => setTimeout(r, 150)); // logEvent writes are not awaited
      const found = await SystemEvent.findOne({ action: "used_before_sold", subject: u.login }).lean();
      assert.ok(found && found.detail.includes("was still unsold (onsale)"));
      const retiredAs = await SystemEvent.findOne({ action: "unit_burned", subject: u.login }).lean();
      assert.match(retiredAs.detail, /^a listed drop was claimed before its Gameflip listing \S+ sold — somebody has the login/);
      assert.equal(await SystemEvent.countDocuments({ action: "buyer_claimed" }), 0);

      // Its farm's post-sale pass, next: out of its bot, said as what it is.
      const next = await nl.runPass();
      assert.deepEqual(next.errors, []);
      assert.equal(next.spend, 1);
      assert.deepEqual(fleetLogins("7"), [healthy.login]);
      assert.deepEqual(told, [
        "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + u.login + "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.USED_REASON,
      ]);
      const view = await spentViewOf(u);
      assert.equal(view.sold, false);
      assert.equal(view.soldWhy, "retired, not sold — manual no-claim listing: " + nl.USED_REASON);
      const pool = await poolNow(u);
      assert.equal(pool.claimedNote, "spent — manual no-claim listing (" + nl.USED_REASON + ")");
      assert.equal(ncs.poolBlockReason(pool, ["overwatch"]), "sold for this game", "never stock again");
      // Nobody counts it.
      assert.deepEqual(await overwatchSales(), { units: [], undated: 0 });
      assert.deepEqual((await overwatchLine()).sold30, { n: 0, usd: 0 });
      // The healthy unit is what it was.
      assert.equal((await ledgerNow(healthy)).status, "manual");
      assert.equal((await rowNow(healthy)).status, "active");
      led = await ledgerNow(u);
      assert.ok(led.manualSpentAt);
      // Once.
      told.length = 0;
      await gf.syncOnce();
      await nl.runPass();
      assert.deepEqual(told, []);
      assert.deepEqual(calls.end, [[u.ext, "onsale"]]);
    }),
  );
});

test("fleet, a listed drop claimed: Gameflip's own answer decides — SOLD is the watcher's sale at its price, a buyer still paying is waited for, no answer books nothing", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    // 1. It sold there and the watcher has not looked yet: this listing's buyer after all.
    const bought = await fleetUnit();
    gameflip.set(bought.ext, "sold");
    let out = await passWithHealth([bought.login]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.health.used || 0, 0);
    assert.equal((await ledgerNow(bought)).status, "manual", "nothing booked by the health step");
    assert.equal((await rowNow(bought)).units[0].orderId, "");
    assert.deepEqual(calls.end, []);
    await gf.syncOnce();
    let led = await ledgerNow(bought);
    assert.equal(led.status, "sold");
    assert.equal(led.note, "gameflip sale");
    assert.equal(led.soldPriceUsd, 1.49, "a real sale, at its price");
    assert.equal((await rowNow(bought)).status, "sold");
    assert.deepEqual((await overwatchSales()).units, [bought.login]);

    // 2. A buyer is paying this minute: nothing is touched…
    const paying = await fleetUnit();
    gameflip.set(paying.ext, "sale_pending");
    out = await passWithHealth([paying.login]);
    assert.deepEqual(out.errors, []);
    assert.equal((await ledgerNow(paying)).status, "manual");
    assert.deepEqual(calls.end, []);
    // …the payment fails, Gameflip puts the listing back on sale, and the next pass takes it down.
    gameflip.set(paying.ext, "onsale");
    out = await passWithHealth([paying.login]);
    assert.equal(out.health.used, 1);
    assert.equal((await ledgerNow(paying)).note, nl.USED_REASON);
    assert.equal((await rowNow(paying)).status, "delisted");
    assert.deepEqual(calls.end, [[paying.ext, "onsale"]]);

    // 3. Gameflip will not say (its limiter): nothing booked, nothing touched — and it is said.
    const unread = await fleetUnit();
    gameflip.set(unread.ext, http(429, "Gameflip listing status: Too many attempts - Retry later"));
    out = await passWithHealth([unread.login]);
    assert.deepEqual(out.errors, [
      "claimed " + unread.login + ": a listed drop was claimed, but Gameflip would not say whether its listing sold — nothing booked, asked again next pass",
    ]);
    assert.equal((await ledgerNow(unread)).status, "manual");
    assert.equal((await rowNow(unread)).status, "active");
    assert.equal((await rowNow(unread)).units[0].orderId, "");
    // It answers again: handled on that pass.
    gameflip.set(unread.ext, "onsale");
    out = await passWithHealth([unread.login]);
    assert.deepEqual(out.errors, []);
    assert.equal((await ledgerNow(unread)).note, nl.USED_REASON);
    assert.equal((await rowNow(unread)).status, "delisted");
  });
});

test("fleet, several accounts found used at once: one a pass and two a day — past that nothing is retired or taken down and the owner is told to look (a wrong read must not burn through the stock)", async () => {
  await countingSuccessors(async (successors) => {
    const units = [await fleetUnit(), await fleetUnit(), await fleetUnit()];
    const all = units.map((u) => u.login);
    // Which of them are retired by now (the health step reads two at a time,
    // so WHICH one goes first is not fixed — only how many).
    const retired = async () => {
      const out = [];
      for (const u of units) {
        const l = await ledgerNow(u);
        if (l.status === "sold") {
          assert.equal(l.note, nl.USED_REASON);
          out.push(u);
        } else {
          assert.equal(l.status, "manual");
        }
      }
      return out;
    };

    // Pass 1: ONE of them — and Gameflip is asked about one listing, not three.
    let out = await passWithHealth(all);
    assert.deepEqual(out.errors, []);
    assert.equal(out.health.used, 1);
    let gone = await retired();
    assert.equal(gone.length, 1);
    assert.deepEqual([...new Set(calls.status)], [gone[0].ext]);
    assert.deepEqual(calls.end, [[gone[0].ext, "onsale"]]);
    // Pass 2: the next one.
    out = await passWithHealth(all);
    assert.equal(out.health.used, 1);
    gone = await retired();
    assert.equal(gone.length, 2);
    assert.equal(calls.end.length, 2);
    assert.deepEqual(successors.slice().sort(), gone.map((u) => u.ext).sort());
    const last = units.find((u) => !gone.includes(u));

    // Pass 3: two in a day already. The third is NOT retired, its listing is left up, and it is said.
    told.length = 0;
    out = await passWithHealth(all);
    assert.equal(out.health.used || 0, 0);
    assert.deepEqual(out.errors, [
      "claimed " + last.login + ": a listed drop was claimed before its listing sold, but 2 account(s) were already retired for that in the last 24 h — NOT retired, its listing left as it is: it needs a look",
    ]);
    assert.equal((await retired()).length, 2);
    assert.equal((await rowNow(last)).status, "active");
    assert.equal((await rowNow(last)).units[0].orderId, "");
    assert.equal(gameflip.get(last.ext), "onsale");
    assert.equal(calls.end.length, 2);
    const held = told.filter((m) => m.startsWith("⚠️ Accounts are being found USED faster than is normal"));
    assert.equal(held.length, 1);
    assert.ok(held[0].includes(last.login + " (Overwatch): a listed drop of it was claimed while its Gameflip listing " + last.ext + " is still unsold. 2 account(s) were already retired"));
    assert.ok(held[0].includes("if it really is used, tick it Sold on the No-claim page"));
    // Pass 4: still held, and not said again.
    out = await passWithHealth(all);
    assert.equal(out.errors.length, 1);
    assert.equal(told.filter((m) => m.startsWith("⚠️ Accounts are being found USED")).length, 1, "once a day");
    assert.equal((await ledgerNow(last)).status, "manual");

    // A day on, the limit has room again.
    await UnclaimedAccount.updateMany({ _id: { $in: gone.map((u) => u.led._id) } }, { $set: { soldAt: new Date(Date.now() - 25 * HOUR) } });
    out = await passWithHealth(all);
    assert.deepEqual(out.errors, []);
    assert.equal(out.health.used, 1);
    assert.equal((await retired()).length, 3);
    assert.equal((await rowNow(last)).status, "delisted");
  });
});

test("fleet: a used account that cannot be settled yet does not keep the next one waiting — and today's count that cannot be made is not a 'none'", async () => {
  const paying = await fleetUnit();
  const used = await fleetUnit();
  gameflip.set(paying.ext, "sale_pending"); // a buyer is on the first one this minute
  // One read a pass, the account checked longest ago first: `paying`.
  let out = await passWithHealth([paying.login, used.login], 1);
  assert.deepEqual(out.errors, []);
  assert.equal(out.health.checked, 1);
  assert.equal(out.health.used || 0, 0, "the one asked about could not be settled");
  assert.equal((await ledgerNow(used)).status, "manual");
  assert.ok((await ledgerNow(paying)).lastCheckedAt, "it went to the back of the queue");
  // Next pass: the other one's turn — not the same unsettled one again.
  out = await passWithHealth([paying.login, used.login], 1);
  assert.equal(out.health.used, 1);
  assert.equal((await ledgerNow(used)).note, nl.USED_REASON);
  assert.equal((await ledgerNow(paying)).status, "manual");
  assert.equal((await rowNow(paying)).status, "active");

  // The day's count cannot be read: nothing is booked on a guess.
  const third = await fleetUnit();
  const realFind = UnclaimedAccount.find;
  UnclaimedAccount.find = function (filter, ...rest) {
    if (filter && filter.note === nl.USED_REASON) throw new Error("MongoNetworkTimeoutError: connection timed out");
    return realFind.call(this, filter, ...rest);
  };
  try {
    gameflip.set(paying.ext, "sold"); // (out of the way: the watcher's)
    await gf.syncOnce();
    out = await passWithHealth([third.login]);
  } finally {
    UnclaimedAccount.find = realFind;
  }
  assert.deepEqual(out.errors, [
    "claimed " + third.login + ": a listed drop was claimed, but today's retirements could not be counted — nothing booked, asked again next pass",
  ]);
  assert.equal((await ledgerNow(third)).status, "manual");
  assert.equal((await rowNow(third)).units[0].orderId, "");
  assert.equal(gameflip.get(third.ext), "onsale");
});

test("fleet: a drop of the listed NAME is claimed but the account still holds the whole bundle unclaimed — nothing on sale was used, so nothing is retired and Gameflip is not asked", async () => {
  const u = await fleetUnit();
  const quiet = settings.getNoclaimShopSettings;
  settings.getNoclaimShopSettings = () => ({ ...quiet(), healthPerPass: 20 });
  ual.inventoryForCandidate = async (cand) => ({
    login: cand.login,
    sellable: [{ name: "A", game: cand.game, itemKey: "a|overwatch" }],
    // An older drop of the same name, claimed long ago, beside the one on sale.
    inv: { inProgress: [{ name: "A", game: cand.game, claimed: true, percent: 100 }, { name: "A", game: cand.game, claimed: false, percent: 100 }], drops: [] },
  });
  let out;
  try {
    out = await nl.runPass();
  } finally {
    settings.getNoclaimShopSettings = quiet;
    ual.inventoryForCandidate = real.inventoryForCandidate;
  }
  assert.deepEqual(out.errors, []);
  assert.equal(out.health.ok, 1);
  assert.equal(out.health.used || 0, 0);
  assert.deepEqual(calls.status, []);
  assert.deepEqual(calls.end, []);
  assert.equal((await ledgerNow(u)).status, "manual");
  assert.equal((await rowNow(u)).status, "active");
  assert.equal((await rowNow(u)).units[0].orderId, "");
});

test("fleet, claimed before it sold and the take-down will not take: the account is retired at once, the listing is tried again every pass, and one that stays up is said out loud — once", async () => {
  await countingSuccessors(async (successors) => {
    const u = await fleetUnit();
    endMode = "swallow"; // Gameflip answers and changes nothing
    let out = await passWithHealth([u.login]);
    assert.deepEqual(out.errors, ["claimed " + u.login + ": gameflip listing is onsale after the take-down — tried again next pass"]);
    let led = await ledgerNow(u);
    assert.equal(led.status, "sold", "retired whatever becomes of the listing");
    assert.equal(led.note, nl.USED_REASON);
    let row = await rowNow(u);
    assert.equal(row.status, "active", "still up, and our books say so");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.equal(row.lastError, nl.USED_STAMP);
    assert.deepEqual(successors, [], "no successor while the listing is still up");
    assert.equal(gameflip.get(u.ext), "onsale");

    // The next passes: the health step has nothing to read (the ledger is
    // closed); the row has nothing left to sell, so its listing is tried again.
    await settled(u);
    const realNow = Date.now;
    const t0 = realNow();
    try {
      out = await nl.runPass();
      assert.deepEqual(out.spent, { due: 1, removed: 0 });
      assert.deepEqual(out.errors, ["spent " + u.ext + ": gameflip listing is onsale after the take-down — tried again next pass"]);
      assert.equal(said(u, "⚠️ A Gameflip listing with nothing left to sell").length, 0, "not yet: it may still clear by itself");
      Date.now = () => t0 + 31 * 60 * 1000;
      await nl.runPass();
      await nl.runPass();
      const up = said(u, "⚠️ A Gameflip listing with nothing left to sell is still UP");
      assert.equal(up.length, 1, "once");
      assert.ok(up[0].includes(u.login + ": listing " + u.ext));
      assert.ok(up[0].includes("A buyer can still pay for it."));
    } finally {
      Date.now = realNow;
    }
    assert.equal((await rowNow(u)).status, "active");
    // The limiter lets go.
    endMode = "ok";
    out = await nl.runPass();
    assert.deepEqual(out.spent, { due: 1, removed: 1 });
    assert.deepEqual(out.errors, []);
    row = await rowNow(u);
    assert.equal(row.status, "delisted");
    assert.equal(row.lastError, nl.USED_STAMP);
    assert.equal(gameflip.has(u.ext), false);
    assert.deepEqual(successors, [u.ext]);
    led = await ledgerNow(u);
    assert.equal(led.note, nl.USED_REASON);
    out = await nl.runPass();
    assert.deepEqual(out.spent, { due: 0, removed: 0 });
  });
});

test("fleet, claimed before it sold and its ledger will not close: on record on the row at once — never released, whoever asks — said after half an hour, and closed in the right words the pass the write lands", async () => {
  const u = await fleetUnit();
  ncs.markSold = async () => 0;
  let out;
  const realNow = Date.now;
  const t0 = realNow();
  try {
    out = await passWithHealth([u.login]);
    out = await nl.runPass(); // the pass finds it waiting
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
    assert.deepEqual(told, [], "one failed pass is not worth a message");
    // Still failing half an hour on: said once, as what it is — not "a refunded sale".
    Date.now = () => t0 + 31 * 60 * 1000;
    await nl.runPass();
    await nl.runPass();
    assert.equal(told.length, 1);
    assert.ok(told[0].startsWith("⚠️ A used account is still not booked as retired\n\n" + u.login + " (Overwatch): a listed drop of it was claimed before its Gameflip listing " + u.ext + " sold — somebody has its login — but for "));
    assert.ok(told[0].includes("(its ledger could not be written)"));
    told.length = 0;
  } finally {
    Date.now = realNow;
    ncs.markSold = real.markSold;
  }
  let row = await rowNow(u);
  assert.equal(row.units[0].orderId, "gameflip-cancelled", "on record: seen…");
  assert.equal(row.units[0].deliveredAt, null, "…and still to be booked");
  assert.equal(row.lastError, nl.USED_STAMP);
  assert.equal(row.status, "delisted", "the listing came down all the same");
  assert.equal(gameflip.has(u.ext), false);
  assert.equal((await ledgerNow(u)).status, "manual");
  // The listing is gone on Gameflip, which is what hands an account back — and it is not handed back.
  assert.equal(await ncs.releaseClaim([u.led._id], { reason: "listing delisted", listingGone: true }), 0);
  assert.equal(await ncs.refundSeenFor(await ledgerNow(u)), true);
  assert.equal((await ledgerNow(u)).status, "manual");
  // The write lands: closed by the pass, as what it is — nobody bought it, so not "sale cancelled".
  out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
  const led = await ledgerNow(u);
  assert.equal(led.status, "sold");
  assert.equal(led.note, nl.USED_REASON);
  assert.equal(led.soldPriceUsd, 0);
  row = await rowNow(u);
  assert.ok(row.units[0].deliveredAt);
  assert.equal(out.spend, 1, "and the same pass takes it out of its bot");
  assert.match(about(u)[0], /^⚠️ RETIRED, not sold \(manual no-claim listing\)/);
  assert.ok(about(u)[0].endsWith("Reason: " + nl.USED_REASON));
});

test("auto-farm, a listed drop claimed while its Gameflip unit is still on sale: retired by its own clean-up's words, never back in stock, the listing down", async () => {
  await countingSuccessors(async (successors) => {
    const u = await heldUnit({ goneInHours: 100 });
    const out = await passWithHealth([u.login]);
    assert.deepEqual(out.errors, []);
    assert.equal(out.health.used, 1);
    let led = await ledgerNow(u);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.USED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    assert.equal((await rowNow(u)).status, "delisted");
    assert.deepEqual(calls.end, [[u.ext, "onsale"]]);
    assert.deepEqual(successors, [u.ext]);
    await assertNotStock(u);
    assert.deepEqual(told, []);
    // The auto-farm's own post-sale pass.
    const r = await farmCleanup();
    assert.deepEqual(r.errors, []);
    assert.equal(r.retired, 1);
    assert.deepEqual(told, [
      "⚠️ RETIRED, not sold (auto-farm unclaimed stock)\n\n" + u.login + "\nGame: Brawlhalla\nMarket: gameflip\nReason: " + nl.USED_REASON,
    ]);
    assert.equal((await poolNow(u)).claimedNote, "spent — auto-farm unclaimed sale (" + nl.USED_REASON + ")");
    assert.equal((await markerOf(u)).source, "drop_reserved", "counted by nothing");
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 0);
    led = await ledgerNow(u);
    assert.ok(led.manualSpentAt);
    await assertNotStock(u);
  });
});

// The auto-farm's own post-sale pass, for real, over a fleet with no host to
// read (the account is in no config: proved out at once).
const farmCleanup = () =>
  real.retirePending({
    deps: {
      AvailableAccount, BotAccount, DropLog, AutoFarmTask, UnclaimedAccount, SaleSignal, MarketplaceListing, RenterBotStack,
      hosts: { listHosts: () => [], resolveHost: () => null, readdir: async () => [], readFiles: async () => ({}) },
      recordPoolUsage: async () => {},
      logEvent: async () => {},
      sendTelegram: async (text) => {
        told.push(String(text));
      },
      removeAccountFromConfig: async () => 0,
      reloadConfig: async () => ({ done: true }),
      containerForFile: () => "",
      listingStatus: async () => "onsale",
    },
  });
const markerOf = (u) => SaleSignal.findOne({ dedupeKey: "afstock:" + String(u.led._id) }).lean();
// A held auto-farm account that is retired or sold keeps the stamps of its
// hold: it is never back in the archive as unsold, never a farming note again.
async function assertNotStock(u) {
  assert.equal((await botNow(u)).soldToUsername, TAG);
  assert.equal((await dropNow(u)).soldToUsername, TAG);
  assert.doesNotMatch((await poolNow(u)).claimedNote, /^auto-farm|^unclaimed stock/);
  assert.equal((await ledgerNow(u)).status, "sold");
}

test("a Gameflip listing with nothing left to sell comes down by itself: the unit the old rule booked 'buyer claimed' and left on sale — never a row closed a moment ago, never one whose refund is the watcher's", async () => {
  await countingSuccessors(async (successors) => {
    // As two production units stood for 1 and 7 days: the unit booked as a
    // sale by the health step, the row still on sale, the listing still up.
    const stale = await fleetUnit({ row: { qtyRemaining: 2 } });
    await ncs.markSold([stale.led._id], { market: "gameflip", priceUsd: 1.49, reason: SOLD_WHY });
    await MarketplaceListing.updateOne({ _id: stale.listing._id }, { $set: { "units.0.deliveredAt": new Date(), "units.0.orderId": "buyer-claimed" } });
    // Closed just now: the sale watcher settles most of these within a look or two.
    const fresh = await fleetUnit();
    await ncs.markSold([fresh.led._id], { market: "gameflip", priceUsd: 1.49, reason: SOLD_WHY });
    await MarketplaceListing.updateOne({ _id: fresh.listing._id }, { $set: { "units.0.deliveredAt": new Date(), "units.0.orderId": "buyer-claimed" } });
    // A refund seen on a listing Gameflip calls cancelled, its booking failing: the watcher's row.
    const refunding = await fleetUnit();
    gameflip.set(refunding.ext, "cancelled");
    ncs.markSold = async () => 0;
    try {
      await gf.syncOnce();
    } finally {
      ncs.markSold = real.markSold;
    }
    assert.equal((await rowNow(refunding)).status, "active");
    // An ordinary unit on sale.
    const selling = await fleetUnit();
    await settled(stale);
    await settled(refunding);
    await settled(selling);
    calls.status.length = 0;

    ncs.markSold = async () => 0; // the refund's booking keeps failing
    let out;
    try {
      out = await nl.runPass();
    } finally {
      ncs.markSold = real.markSold;
    }
    assert.deepEqual(out.spent, { due: 1, removed: 1 });
    assert.deepEqual(calls.status, [stale.ext], "only the one with nothing left to sell is asked about");
    assert.deepEqual(calls.end, [[stale.ext, "onsale"]]);
    const row = await rowNow(stale);
    assert.equal(row.status, "delisted");
    assert.equal(row.lastError, "nothing left to sell on it — taken down");
    assert.deepEqual(successors, [stale.ext], "the chain lists its next unit");
    assert.equal((await ledgerNow(stale)).note, SOLD_WHY, "its ledger is not this step's to touch");
    assert.equal((await ledgerNow(stale)).soldPriceUsd, 1.49);
    for (const u of [fresh, refunding, selling]) assert.equal((await rowNow(u)).status, "active");
    assert.equal(gameflip.get(selling.ext), "onsale");

    // In a pass whose health step takes a used account's listing down, the
    // step stands back: one take-down attempt a pass, the other row next pass.
    const second = await fleetUnit();
    await ncs.markSold([second.led._id], { market: "gameflip", priceUsd: 1.49, reason: SOLD_WHY });
    await MarketplaceListing.updateOne({ _id: second.listing._id }, { $set: { "units.0.deliveredAt": new Date(), "units.0.orderId": "buyer-claimed" } });
    await settled(second);
    const used = await fleetUnit();
    out = await passWithHealth([used.login]);
    assert.equal(out.health.used, 1);
    assert.deepEqual(out.spent, { due: 0, removed: 0 }, "not run in that pass");
    assert.deepEqual(calls.end, [[stale.ext, "onsale"], [used.ext, "onsale"]]);
    assert.equal((await rowNow(second)).status, "active");
    out = await nl.runPass();
    assert.deepEqual(out.spent, { due: 1, removed: 1 });
    assert.equal((await rowNow(second)).status, "delisted");
    calls.end.length = 0;
    calls.end.push([stale.ext, "onsale"]);

    // Gameflip says the stale one SOLD after all: the watcher's, never deleted here.
    await settled(fresh);
    gameflip.set(fresh.ext, "sold");
    out = await nl.runPass();
    assert.deepEqual(out.spent, { due: 1, removed: 0 });
    assert.deepEqual(out.errors.filter((e) => e.startsWith("spent ")), []);
    assert.deepEqual(calls.end, [[stale.ext, "onsale"]]);
    assert.equal((await rowNow(fresh)).status, "active");
    // …or a buyer is on it this minute: not a listing that "will not come
    // down" either — no error line, and nobody is told it is still up.
    gameflip.set(fresh.ext, "sale_pending");
    const realNow = Date.now;
    const t0 = realNow();
    try {
      out = await nl.runPass();
      assert.deepEqual(out.spent, { due: 1, removed: 0 });
      assert.deepEqual(out.errors.filter((e) => e.startsWith("spent ")), []);
      Date.now = () => t0 + 40 * 60 * 1000;
      await nl.runPass();
      await nl.runPass();
    } finally {
      Date.now = realNow;
    }
    assert.equal(told.filter((m) => m.includes("still UP")).length, 0);
    assert.deepEqual(calls.end, [[stale.ext, "onsale"]]);
  });
});

test("left as it is, on purpose (owner, 2026-10-12): a listing seen with a buyer on it and gone on a later look is handed back by the old rule", async () => {
  // Item 2 of the review: "sale_pending on one look, 404 on a later one —
  // released, though a buyer may have seen the login". Gameflip's own records
  // say that buyer has not: a login is delivered when the order SETTLES (60
  // seconds after it is placed), and from then on the listing reads "sold" for
  // good — never 404. A listing that goes from "sale_pending" to gone had its
  // payment fail (Gameflip puts it back on sale) and was deleted afterwards.
  // So the 404 rule is unchanged, and no "buyer seen" mark is kept.
  const u = await fleetUnit();
  gameflip.set(u.ext, "sale_pending");
  await gf.syncOnce();
  let row = await rowNow(u);
  assert.equal(row.status, "active");
  assert.equal(row.units[0].orderId, "", "nothing is recorded about the buyer");
  gameflip.delete(u.ext); // Gameflip's own 404
  await gf.syncOnce();
  row = await rowNow(u);
  assert.equal(row.status, "removed");
  assert.equal(await ledgerNow(u), null, "released");
  assert.equal(ncs.poolBlockReason({ ...(await poolNow(u)), password: "x" }, ["overwatch"]), "", "stock again");
  assert.deepEqual(told, []);
  // The one that DID settle reads sold, and is a sale: never released.
  const paid = await fleetUnit();
  gameflip.set(paid.ext, "sale_pending");
  await gf.syncOnce();
  gameflip.set(paid.ext, "sold");
  await gf.syncOnce();
  assert.equal((await ledgerNow(paid)).status, "sold");
  assert.equal(await ncs.releaseClaim([paid.led._id], { reason: "released by hand", listingGone: true }), 0);
});

// ---------------------------------------------------------------------------
// A REFUND, where Gameflip records it: the order reads "rescinded"
// ---------------------------------------------------------------------------
//
// The listing of a refunded sale stays "sold" for good, so its row is "sold",
// the sale watcher has stopped reading it, and nothing ever saw the refund: the
// ledger, the owner's phone, the spent view and the demand model that sizes
// the fleet all kept a full-price sale for an account whose buyer got the
// money back. The refund watch reads Gameflip's refunded orders (about once an
// hour, behind autoFarm.gameflipRefundWatch) and takes such a sale off the books.

const SOLD_ON_GAMEFLIP = "💰 SOLD on Gameflip";
const SOLD_BY_FARM = "💰 SOLD (manual no-claim listing)";
const REFUNDED = "↩️ REFUNDED — not a sale after all";

// A unit that really sold on Gameflip, booked by the sale watcher.
async function soldOnGameflip(u, price) {
  gameflip.set(u.ext, "sold");
  await gf.syncOnce();
  assert.equal((await rowNow(u)).status, "sold");
  assert.equal((await rowNow(u)).units[0].orderId, "gameflip-sale");
  const led = await ledgerNow(u);
  assert.equal(led.status, "sold");
  assert.equal(led.note, "gameflip sale");
  assert.equal(led.soldPriceUsd, price);
  return led;
}
const cleanedUp = (u, minutes) => UnclaimedAccount.updateOne({ _id: u.led._id }, { $set: { manualSpentAt: minutesAgo(minutes) } });

test("fleet, a sale refunded on Gameflip (its order reads rescinded, its listing still sold): seen by the refund watch, taken off the books — retired, one correction, counted nowhere", async () => {
  await withWatch(async () => {
    const u = await fleetUnit();
    const bought = await fleetUnit(); // the control: sold, and not refunded
    await soldOnGameflip(u, 1.49);
    await soldOnGameflip(bought, 1.49);
    // The sales' own clean-up: out of the bot, announced.
    let out = await nl.runPass();
    assert.deepEqual(out.errors, []);
    assert.equal(out.spend, 2);
    assert.deepEqual(out.refundWatch, { asked: true, orders: 0, seen: 0 });
    assert.equal(said(u, SOLD_ON_GAMEFLIP).length, 1);
    assert.equal(said(u, SOLD_BY_FARM).length, 1);
    assert.equal((await spentViewOf(u)).sold, true);
    assert.equal((await poolNow(u)).claimedNote, "spent — manual no-claim listing (gameflip sale)");
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", login: u.login }), 1);
    assert.deepEqual((await overwatchSales()).units, [bought.login, u.login].sort());
    assert.deepEqual((await overwatchLine()).sold7, { n: 2, usd: 2.98 });

    // An hour later Gameflip refunds the buyer. Nothing on the listing changes.
    refunded.push(u.ext);
    await cleanedUp(u, 70);
    await cleanedUp(bought, 70);
    nl.resetClocks();
    told.length = 0;
    out = await nl.runPass();
    assert.deepEqual(out.errors, []);
    assert.deepEqual(out.refundWatch, { asked: true, orders: 1, seen: 1 });
    assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });

    // The ledger: still closed — never released — and no longer a sale.
    const led = await ledgerNow(u);
    assert.ok(led, "never released");
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    assert.equal(ual.archiveStatus(led), "retired");
    assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
    // Its unit: no delivery. Its row is what Gameflip still calls it.
    const row = await rowNow(u);
    assert.equal(row.status, "sold");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.ok(row.units[0].deliveredAt);
    // What had been written and said about the sale.
    assert.deepEqual(told, [
      REFUNDED + " (manual no-claim listing)\n\n" + u.login +
        "\nGame: Overwatch\nSource: noclaim\nIt was booked as SOLD (gameflip sale, $1.49). That sale was refunded: " +
        "it is off the books as a sale.\nThe account stays retired — its login was seen — and is never sold again.\n" +
        "Reason: " + nl.BURNED_REASON,
    ]);
    const view = await spentViewOf(u);
    assert.equal(view.sold, false);
    assert.equal(view.soldWhy, "retired, not sold — manual no-claim listing: " + nl.BURNED_REASON);
    assert.equal((await poolNow(u)).claimedNote, "spent — manual no-claim listing (" + nl.BURNED_REASON + ")");
    assert.equal(ncs.poolBlockReason(await poolNow(u), ["overwatch"]), "sold for this game", "never stock again");
    // Nobody counts it: the demand model, the owner's counters, the price evidence.
    assert.deepEqual(await overwatchSales(), { units: [bought.login], undated: 0 });
    const line = await overwatchLine();
    assert.deepEqual(line.sold30, { n: 1, usd: 1.49 });
    assert.deepEqual(line.sold7, { n: 1, usd: 1.49 });
    assert.equal((await farmDemand.timeToSaleByBucket({ days: 90 })).get("overwatch").n, 1);
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", login: u.login }), 0, "the watcher's own record of the sale");
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", login: bought.login }), 1);
    // The real sale beside it is what it was.
    assert.equal((await ledgerNow(bought)).note, "gameflip sale");
    assert.equal((await ledgerNow(bought)).soldPriceUsd, 1.49);
    assert.equal((await spentViewOf(bought)).sold, true);

    // ONCE: the same refund read again an hour later changes and says nothing.
    told.length = 0;
    nl.resetClocks();
    out = await nl.runPass();
    assert.deepEqual(out.refundWatch, { asked: true, orders: 1, seen: 0 });
    assert.deepEqual(out.refunds, { booked: 0, waiting: 0 });
    assert.equal(out.spend, 0);
    assert.deepEqual(told, []);

    // The console: the refunded sale is nowhere on Gameflip's card — not a
    // delivered unit, not a sale signal, not the row's own sale counter. What
    // is left is the ONE real sale, exactly as the card shows a no-claim
    // Gameflip sale (its delivered unit and its sale signal, each once).
    require("../routes/marketplaceConsoleRoutes").resetRollupCache();
    await withApp(["../routes/marketplaceConsoleRoutes"], async (call) => {
      const card = (await call("GET", "/api/market-console/summary")).markets.find((m) => m.market === "gameflip");
      assert.deepEqual(
        { units: card.deliveredUnits, unitsUsd: card.deliveredRevenueUsd, signals: card.salesSignals, signalsUsd: card.signalRevenueUsd, counter: card.unitsSold },
        { units: 1, unitsUsd: 1.49, signals: 1, signalsUsd: 1.49, counter: 1 },
      );
      const delivered = (await call("GET", "/api/market-console/gameflip/deliveries")).items.flatMap((r) => r.deliveries.map((d) => d.login));
      assert.deepEqual(delivered, [bought.login]);
    });

    // The activity log, in its own words.
    await new Promise((r) => setTimeout(r, 150)); // logEvent writes are not awaited
    const events = (await SystemEvent.find({ subject: u.login }).lean()).map((e) => e.category + "/" + e.action);
    assert.ok(events.includes("noclaim_shop/sale_refunded"));
    assert.ok(events.includes("unclaimed/retired"));
    const off = await SystemEvent.findOne({ category: "noclaim_shop", action: "retired", detail: /taken off the books as sold/ }).lean();
    assert.ok(off && off.detail.includes(u.login + ", was \"gameflip sale\" at $1.49"));
  });
});

test("the refund watch is OFF until switched on, asks Gameflip once an hour and never sooner — not even after a read that failed — and says so when there are more refunds than it read", async () => {
  const u = await fleetUnit();
  await soldOnGameflip(u, 1.49);
  await cleanedUp(u, 70);
  refunded.push(u.ext);

  // As it ships: nothing is read, nothing changes.
  let out = await withWatch(() => nl.runPass(), { watch: false });
  assert.deepEqual(out.refundWatch, { asked: false, orders: 0, seen: 0 });
  assert.equal(refundRead.n, 0);
  assert.equal((await ledgerNow(u)).note, "gameflip sale");
  // "true" as a word is not the switch.
  out = await withWatch(() => nl.runPass(), { watch: false, gameflipRefundWatch: "true" });
  assert.equal(refundRead.n, 0);

  const realNow = Date.now;
  const t0 = realNow();
  try {
    await withWatch(async () => {
      // Switched on, and Gameflip's limiter answers: said, nothing changed…
      refundRead.fails = http(429, "Gameflip refunded orders: Too many attempts - Retry later");
      out = await nl.runPass();
      assert.equal(refundRead.n, 1);
      assert.deepEqual(out.errors, ["gameflip-refund-watch: Gameflip refunded orders: Too many attempts - Retry later"]);
      assert.equal((await ledgerNow(u)).note, "gameflip sale");
      // …and NOT asked again by the passes of the next hour.
      refundRead.fails = null;
      Date.now = () => t0 + 50 * 60 * 1000;
      out = await nl.runPass();
      assert.equal(refundRead.n, 1);
      assert.deepEqual(out.refundWatch, { asked: false, orders: 0, seen: 0 });
      assert.equal((await ledgerNow(u)).note, "gameflip sale");
      // The hour is up.
      Date.now = () => t0 + 61 * 60 * 1000;
      refundRead.found = 340; // …of which a page or three were read
      out = await nl.runPass();
      assert.equal(refundRead.n, 2);
      assert.deepEqual(out.refundWatch, { asked: true, orders: 1, seen: 1 });
      assert.deepEqual(out.errors, ["gameflip refund watch: Gameflip has 340 refunded orders, 1 were read — the rest were not looked at"]);
      assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);
      // All of them looked at, some of them not refunds after delivery (and so
      // not kept): nothing was missed, and nothing is said.
      nl.resetClocks();
      refundRead.found = 5;
      refundRead.read = 5;
      out = await nl.runPass();
      assert.deepEqual(out.refundWatch, { asked: true, orders: 1, seen: 0 });
      assert.deepEqual(out.errors, []);
      refundRead.found = null;
      refundRead.read = null;
    });
    // A slower pace, as set: not before its own interval.
    nl.resetClocks();
    const reads = refundRead.n;
    await withWatch(
      async () => {
        Date.now = () => t0 + 200 * 60 * 1000;
        await nl.runPass();
        assert.equal(refundRead.n, reads + 1);
        Date.now = () => t0 + (200 + 61) * 60 * 1000;
        await nl.runPass();
        assert.equal(refundRead.n, reads + 1, "an hour is not three");
        Date.now = () => t0 + (200 + 181) * 60 * 1000;
        await nl.runPass();
        assert.equal(refundRead.n, reads + 2);
      },
      { gameflipRefundWatchMinutes: 180 },
    );
  } finally {
    Date.now = realNow;
  }
});

test("the refund watch touches only a unit BOOKED as that listing's sale on a no-claim row: not another lane's row, not a unit still waiting, not a listing it does not know", async () => {
  await withWatch(async () => {
    // Still on sale in our books (the watcher has not seen it sold yet).
    const waiting = await fleetUnit();
    // A sale of another lane, on a row that is not no-claim stock.
    const other = await MarketplaceListing.create({
      set: new mongoose.Types.ObjectId(),
      marketplace: "gameflip", externalId: "gf-archive-lane", title: "archive chain", price: 1.25, status: "sold", origin: "auto",
      noclaimStock: false, autoDeliver: true, accountId: "", accountLogin: "someone",
      units: [{ contentId: "", accountId: "", login: "someone", addedAt: new Date(), deliveredAt: new Date(), orderId: "gameflip-sale" }],
    });
    refunded.push(waiting.ext, "gf-archive-lane", "gf-never-ours");
    const out = await nl.runPass();
    assert.deepEqual(out.errors, []);
    assert.deepEqual(out.refundWatch, { asked: true, orders: 3, seen: 0 });
    assert.deepEqual(out.refunds, { booked: 0, waiting: 0 });
    assert.equal((await rowNow(waiting)).units[0].orderId, "");
    assert.equal((await ledgerNow(waiting)).status, "manual");
    const untouched = await MarketplaceListing.findById(other._id).lean();
    assert.equal(untouched.units[0].orderId, "gameflip-sale");
    assert.ok(untouched.units[0].deliveredAt);
    assert.deepEqual(told, []);
    // The watcher books that sale; the next read, an hour on, finds it refunded.
    await soldOnGameflip(waiting, 1.49);
    nl.resetClocks();
    const next = await nl.runPass();
    assert.deepEqual(next.refundWatch, { asked: true, orders: 3, seen: 1 });
    assert.equal(next.refunds.booked, 1);
    assert.equal((await ledgerNow(waiting)).note, nl.BURNED_REASON);
  });
});

test("fleet, refunded the very hour its sale was cleaned up: the refund is on record at once and waits for that clean-up — then it is booked without Gameflip being asked again", async () => {
  await withWatch(async () => {
    const u = await fleetUnit();
    await soldOnGameflip(u, 1.49);
    let out = await nl.runPass(); // the sale's clean-up, this minute
    assert.equal(out.spend, 1);
    refunded.push(u.ext);
    nl.resetClocks();
    told.length = 0;
    out = await nl.runPass();
    assert.deepEqual(out.refundWatch, { asked: true, orders: 1, seen: 1 });
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
    assert.deepEqual(out.errors, ["refund " + u.login + ": its sale's own clean-up may still be running — tried again in a few minutes"]);
    let row = await rowNow(u);
    assert.equal(row.units[0].orderId, "gameflip-cancelled", "on record: seen…");
    assert.equal(row.units[0].deliveredAt, null, "…and still to be booked");
    assert.equal((await ledgerNow(u)).note, "gameflip sale");
    assert.deepEqual(told, []);
    // Five minutes on: booked by the pass. The watch is not due for an hour.
    await cleanedUp(u, 6);
    const reads = refundRead.n;
    out = await nl.runPass();
    assert.deepEqual(out.refundWatch, { asked: false, orders: 0, seen: 0 });
    assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
    assert.equal(refundRead.n, reads, "Gameflip was not asked again");
    assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);
    row = await rowNow(u);
    assert.ok(row.units[0].deliveredAt);
    assert.equal(said(u, REFUNDED).length, 1);
    assert.equal(told.length, 1, JSON.stringify(told));
  });
});

test("fleet, refunded before its sale was cleaned up at all: no correction is owed — its own pass announces it as retired, once", async () => {
  await withWatch(async () => {
    const u = await fleetUnit();
    await soldOnGameflip(u, 1.49);
    refunded.push(u.ext);
    told.length = 0;
    const out = await nl.runPass(); // the watch and the booking come first, the clean-up after
    assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
    assert.equal(out.spend, 1);
    assert.deepEqual(told, [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + u.login + "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    assert.equal((await spentViewOf(u)).sold, false);
    assert.equal((await poolNow(u)).claimedNote, "spent — manual no-claim listing (" + nl.BURNED_REASON + ")");
    assert.deepEqual(await overwatchSales(), { units: [], undated: 0 });
  });
});

test("fleet, refunded after the NET had taken the sold account out of its bot (its ledger re-worded by then): found by its listing, not by its words — and the net's own notes are corrected", async () => {
  await withWatch(async () => {
    const u = await fleetUnit();
    await soldOnGameflip(u, 1.49);
    // The net under every sale gets there before the pass does (it runs after
    // each scan, half an hour after the delivery was recorded).
    await UnclaimedAccount.updateOne({ _id: u.led._id }, { $set: { manualDeliveredAt: minutesAgo(40) } });
    const net = await ual.retireSoldFromBots(fleetCand(u), new Map([[u.secret, await poolNow(u)]]));
    assert.deepEqual(net.errors, []);
    assert.equal(net.retired, 1);
    let led = await ledgerNow(u);
    assert.equal(led.note, "sold — taken out of its no-claim bot, handed to the recycler");
    assert.equal(led.soldPriceUsd, 1.49);
    assert.ok(led.manualSpentAt);
    assert.equal((await spentViewOf(u)).sold, true);
    assert.equal((await poolNow(u)).claimedNote, "spent — gameflip sale (taken out of no-claim bot 7)");

    await cleanedUp(u, 70);
    refunded.push(u.ext);
    told.length = 0;
    const out = await nl.runPass();
    assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
    led = await ledgerNow(u);
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    const view = await spentViewOf(u);
    assert.equal(view.sold, false);
    assert.equal(view.soldWhy, "retired, not sold — manual no-claim listing: " + nl.BURNED_REASON);
    assert.equal((await poolNow(u)).claimedNote, "spent — " + nl.BURNED_REASON + " (taken out of no-claim bot 7)");
    assert.equal(told.length, 1);
    assert.ok(told[0].startsWith(REFUNDED + " (manual no-claim listing)"));
    assert.ok(told[0].includes("It was booked as SOLD (sold — taken out of its no-claim bot, handed to the recycler, $1.49)."));
    assert.deepEqual(await overwatchSales(), { units: [], undated: 0 });
  });
});

test("fleet: a sale taken off the books while the net is editing the bot config is not written over by the sale the net had read — the ledger stays the refund's and its own pass finishes it", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    const u = await fleetUnit();
    await soldOnGameflip(u, 1.49);
    await UnclaimedAccount.updateOne({ _id: u.led._id }, { $set: { manualDeliveredAt: minutesAgo(40) } });
    told.length = 0;
    // The net has read the ledger — a sale — and is taking the account out of
    // bot 7 when the sale is taken off the books.
    onFleetWrite = async () => {
      assert.equal((await ncs.refundSale([u.led._id], { reason: nl.BURNED_REASON, listingId: String(u.listing._id) })).length, 1);
    };
    const net = await ual.retireSoldFromBots(fleetCand(u), new Map([[u.secret, await poolNow(u)]]));
    assert.equal(onFleetWrite, null, "it did land in the middle of it");
    assert.equal(net.retired, 1);
    let led = await ledgerNow(u);
    assert.equal(led.note, nl.BURNED_REASON, "NOT re-worded as a sale by the net's stale copy");
    assert.equal(led.soldPriceUsd, 0);
    assert.equal(led.manualSpentAt, null, "so its own post-sale pass still owes it a look");
    // That pass puts right whatever the net wrote from its stale copy.
    assert.equal(await ncs.spendPending({ limit: 10 }), 1);
    const view = await spentViewOf(u);
    assert.equal(view.sold, false);
    assert.equal(view.soldWhy, "retired, not sold — manual no-claim listing: " + nl.BURNED_REASON);
    assert.equal((await poolNow(u)).claimedNote, "spent — manual no-claim listing (" + nl.BURNED_REASON + ")");
    assert.deepEqual(told, [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + u.login + "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    led = await ledgerNow(u);
    assert.equal(led.note, nl.BURNED_REASON);
    assert.ok(led.manualSpentAt);
  });
});

test("fleet: the post-sale pass spends each account as its ledger reads when its turn comes — a sale refunded while the one before it was being taken out of its bot is announced as retired, never as sold", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    const first = await fleetUnit();
    const second = await fleetUnit();
    await soldOnGameflip(first, 1.49);
    await soldOnGameflip(second, 1.49);
    // Oldest sale first.
    await UnclaimedAccount.updateOne({ _id: first.led._id }, { $set: { soldAt: minutesAgo(20) } });
    await UnclaimedAccount.updateOne({ _id: second.led._id }, { $set: { soldAt: minutesAgo(10) } });
    told.length = 0;
    onFleetWrite = async () => {
      // `first` is leaving bot 7; `second`'s sale is taken off the books meanwhile.
      assert.equal((await ncs.refundSale([second.led._id], { reason: nl.BURNED_REASON, listingId: String(second.listing._id) })).length, 1);
    };
    assert.equal(await ncs.spendPending({ limit: 10 }), 2);
    assert.equal(onFleetWrite, null);
    assert.deepEqual(about(first), [SOLD_BY_FARM + "\n\n" + first.login + "\nGame: Overwatch\nSource: noclaim\nReason: gameflip sale"]);
    assert.deepEqual(about(second), [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + second.login + "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    assert.equal((await spentViewOf(second)).sold, false);
    assert.equal((await spentViewOf(first)).sold, true);
  });
});

test("auto-farm, a sale refunded on Gameflip AFTER it was announced: one correction, its marker turned into a refund's, its pool note re-worded, the watcher's sale signal withdrawn", async () => {
  await withWatch(async () => {
    const u = await heldUnit({ goneInHours: 100 });
    await soldOnGameflip(u, 1.09);
    const r = await farmCleanup();
    assert.deepEqual(r.errors, []);
    assert.equal(r.retired, 1);
    assert.deepEqual(said(u, "💰 SOLD (auto-farm unclaimed stock)"), [
      "💰 SOLD (auto-farm unclaimed stock)\n\n" + u.login + "\nGame: Brawlhalla\nMarket: gameflip — $1.09\nReason: gameflip sale",
    ]);
    assert.equal((await poolNow(u)).claimedNote, "spent — auto-farm unclaimed sale (gameflip sale)");
    assert.equal((await markerOf(u)).priceUsd, 1.09);
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold", marketplace: "gameflip" }), 1);

    refunded.push(u.ext);
    told.length = 0;
    const out = await nl.runPass();
    assert.deepEqual(out.errors, []);
    assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
    const led = await ledgerNow(u);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    assert.deepEqual(told, [
      REFUNDED + " (auto-farm unclaimed stock)\n\n" + u.login +
        "\nGame: Brawlhalla\nMarket: gameflip\nIt was booked as SOLD (gameflip sale, $1.09). That sale was refunded: " +
        "it is off the books as a sale.\nThe account stays retired — its login was seen — and is never sold again.\n" +
        "Reason: " + nl.BURNED_REASON,
    ]);
    const marker = await markerOf(u);
    assert.equal(marker.source, "drop_reserved");
    assert.equal(marker.priceUsd, 0);
    assert.equal(marker.name, "refunded");
    assert.equal((await poolNow(u)).claimedNote, "spent — auto-farm unclaimed sale (" + nl.BURNED_REASON + ")");
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 0, "a refund is not demand");
    await assertNotStock(u);
    // ONE: another read, another pass and another clean-up say nothing.
    nl.resetClocks();
    await nl.runPass();
    await farmCleanup();
    assert.equal(told.length, 1);
    // Asked again directly — as a retried booking would — the correction is a no-op.
    assert.deepEqual(await afs.correctRefundedSale(led, nl.BURNED_REASON, {}), { told: "", pool: false });
    assert.equal(told.length, 1);
  });
});

test("auto-farm, refunded BEFORE its clean-up ran: said once, as retired — its own pass then finds the marker and says nothing; and a look by that clean-up begun a moment ago is let finish first", async () => {
  await withWatch(async () => {
    const u = await heldUnit({ goneInHours: 100 });
    await soldOnGameflip(u, 1.09);
    assert.equal(await markerOf(u), null, "its clean-up has not run: nothing announced by it");
    // retirePending stamps the look first and the "spent" last: one is under way.
    await UnclaimedAccount.updateOne({ _id: u.led._id }, { $set: { lastCheckedAt: new Date() } });
    refunded.push(u.ext);
    told.length = 0;
    let out = await nl.runPass();
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
    assert.equal((await ledgerNow(u)).note, "gameflip sale");
    assert.deepEqual(told, []);
    await UnclaimedAccount.updateOne({ _id: u.led._id }, { $set: { lastCheckedAt: minutesAgo(6) } });
    out = await nl.runPass();
    assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
    assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);
    assert.deepEqual(told, [
      "⚠️ RETIRED, not sold (auto-farm unclaimed stock)\n\n" + u.login + "\nGame: Brawlhalla\nMarket: gameflip\nReason: " + nl.BURNED_REASON,
    ]);
    let marker = await markerOf(u);
    assert.equal(marker.source, "drop_reserved", "counted by nothing");
    assert.equal(marker.priceUsd, 0);
    // Its own pass: out of farming, the pool row spent in the refund's words — and no second message.
    const r = await farmCleanup();
    assert.deepEqual(r.errors, []);
    assert.equal(r.retired, 1);
    assert.equal(told.length, 1);
    assert.equal((await poolNow(u)).claimedNote, "spent — auto-farm unclaimed sale (" + nl.BURNED_REASON + ")");
    marker = await markerOf(u);
    assert.equal(marker.source, "drop_reserved");
    assert.equal(await SaleSignal.countDocuments({ source: "listing_sold" }), 0);
  });
});

test("a refunded sale whose account is no longer that sale's — its ledger back in stock, or the owner's own hand sale — is not re-worded: stock is said out loud, a hand sale is left to the owner", async () => {
  await withWatch(async () => {
    // The ledger has been reused since (the account recycled and found sellable again).
    const reused = await fleetUnit();
    await soldOnGameflip(reused, 1.49);
    await UnclaimedAccount.updateOne({ _id: reused.led._id }, { $set: { status: "skipped", note: "held for manual sale" } });
    // The owner's own hand sale of a held auto-farm account.
    const byHand = await heldUnit({ goneInHours: 100 });
    await soldOnGameflip(byHand, 1.09);
    await UnclaimedAccount.updateOne({ _id: byHand.led._id }, { $set: { note: "sold by hand", soldPriceUsd: 0 } });
    refunded.push(reused.ext, byHand.ext);
    told.length = 0;
    const out = await nl.runPass();
    assert.deepEqual(out.refundWatch, { asked: true, orders: 2, seen: 2 });
    assert.deepEqual(out.refunds, { booked: 0, waiting: 0 });
    assert.equal((await ledgerNow(reused)).status, "skipped");
    assert.equal((await ledgerNow(byHand)).note, "sold by hand");
    for (const u of [reused, byHand]) {
      const unit = (await rowNow(u)).units[0];
      assert.equal(unit.orderId, "gameflip-cancelled", "the LISTING was refunded: its unit is no delivery");
      assert.ok(unit.deliveredAt);
    }
    // The one that is stock again while a refunded buyer has its login: said, once.
    assert.equal(told.length, 1);
    assert.match(told[0], /^⚠️ A refunded Gameflip sale left an account that could not be retired/);
    assert.ok(told[0].includes(reused.login + ": its Gameflip listing " + reused.ext));
    assert.ok(told[0].includes("its ledger says \"skipped\", which is stock"));
  });
});

// ---------------------------------------------------------------------------
// The same un-booking when it is the LISTING that reads cancelled
// ---------------------------------------------------------------------------
//
// Before the rule above, the health step booked a claimed drop on a Gameflip
// row as a sale and left the row on sale ("buyer-claimed"). Such a unit can
// still be standing (two were, in production's history), and Gameflip's docs
// do list "cancelled" as a listing status: should a listing with a unit
// already booked as its sale ever read cancelled, that sale is taken off the
// books by the very same booking.

// A unit as the old health step left it: booked as a sale, its row still on sale.
async function claimedSale(u, price) {
  assert.equal(await ncs.markSold([u.led._id], { market: "gameflip", priceUsd: price, reason: SOLD_WHY }), 1);
  await MarketplaceListing.updateOne({ _id: u.listing._id }, { $set: { "units.0.deliveredAt": new Date(), "units.0.orderId": "buyer-claimed" } });
  const led = await ledgerNow(u);
  assert.equal(led.status, "sold");
  assert.equal(led.note, SOLD_WHY);
  assert.equal(led.soldPriceUsd, price);
  assert.equal((await rowNow(u)).status, "active");
  return led;
}

test("fleet, a unit booked 'buyer claimed' whose listing then reads CANCELLED: the sale is taken off the books by the watcher's own look — and corrected once when it had been announced", async () => {
  await withNoClaimGames(["overwatch"], async () => {
    // 1. Refunded before its clean-up ran: nothing to correct.
    const early = await fleetUnit();
    await claimedSale(early, 1.49);
    assert.deepEqual((await overwatchSales()).units, [early.login]);
    gameflip.set(early.ext, "cancelled");
    await gf.syncOnce();
    let led = await ledgerNow(early);
    assert.equal(led.status, "sold");
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    let row = await rowNow(early);
    assert.equal(row.status, "removed", "nobody bought it: the row is not called sold");
    assert.equal(row.lastError, "gameflip reports \"cancelled\" — retired by the watcher");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.ok(row.units[0].deliveredAt);
    assert.deepEqual(calls.end, [], "a listing a buyer paid for is never deleted by us");
    assert.deepEqual(told, []);
    assert.equal(await ncs.spendPending({ limit: 10 }), 1);
    assert.deepEqual(about(early), [
      "⚠️ RETIRED, not sold (manual no-claim listing)\n\n" + early.login + "\nGame: Overwatch\nSource: noclaim\nReason: " + nl.BURNED_REASON,
    ]);
    assert.deepEqual(await overwatchSales(), { units: [], undated: 0 });

    // 2. Refunded after it was announced: one correction.
    const late = await fleetUnit();
    await claimedSale(late, 1.49);
    assert.equal(await ncs.spendPending({ limit: 10 }), 1);
    assert.equal(said(late, SOLD_BY_FARM).length, 1);
    await cleanedUp(late, 6);
    gameflip.set(late.ext, "cancelled");
    await gf.syncOnce();
    led = await ledgerNow(late);
    assert.equal(led.note, nl.BURNED_REASON);
    assert.equal(led.soldPriceUsd, 0);
    row = await rowNow(late);
    assert.equal(row.status, "removed");
    assert.deepEqual(said(late, REFUNDED), [
      REFUNDED + " (manual no-claim listing)\n\n" + late.login +
        "\nGame: Overwatch\nSource: noclaim\nIt was booked as SOLD (" + SOLD_WHY + ", $1.49). That sale was refunded: " +
        "it is off the books as a sale.\nThe account stays retired — its login was seen — and is never sold again.\n" +
        "Reason: " + nl.BURNED_REASON,
    ]);
    assert.equal((await spentViewOf(late)).sold, false);
    assert.equal((await poolNow(late)).claimedNote, "spent — manual no-claim listing (" + nl.BURNED_REASON + ")");
    assert.deepEqual(await overwatchSales(), { units: [], undated: 0 });
    assert.deepEqual((await overwatchLine()).sold30, { n: 0, usd: 0 });
    // Once.
    told.length = 0;
    await gf.syncOnce();
    await nl.runPass();
    assert.deepEqual(told, []);
  });
});

test("fleet: a sale is taken off the books even when its refund cannot be marked on the row — and the unit is no delivery all the same", async () => {
  const u = await fleetUnit();
  await claimedSale(u, 1.49);
  gameflip.set(u.ext, "cancelled");
  const realUpdateOne = MarketplaceListing.updateOne;
  let refused = 0;
  MarketplaceListing.updateOne = function (filter, update, ...rest) {
    const set = (update && update.$set) || {};
    // The mark that takes a sale's stamp off its unit.
    if (set["units.$.orderId"] === "gameflip-cancelled" && set["units.$.deliveredAt"] === null) {
      refused++;
      throw new Error("MongoNetworkTimeoutError: connection timed out");
    }
    return realUpdateOne.call(this, filter, update, ...rest);
  };
  try {
    await gf.syncOnce();
  } finally {
    MarketplaceListing.updateOne = realUpdateOne;
  }
  assert.equal(refused, 1);
  const led = await ledgerNow(u);
  assert.equal(led.note, nl.BURNED_REASON, "booked without its mark: the ledger is what every counter reads");
  assert.equal(led.soldPriceUsd, 0);
  const row = await rowNow(u);
  assert.equal(row.status, "removed");
  assert.equal(row.units[0].orderId, "gameflip-cancelled");
  assert.ok(row.units[0].deliveredAt);
});

test("a hand sale booked for a held account is not undone by a refund of its listing; a write that will not land leaves the row on sale in our books, is said after half an hour, and is tried again", async () => {
  // 1. The owner had sold the held account by hand: the owner's word stands.
  const byHand = await heldUnit({ goneInHours: 100 });
  await claimedSale(byHand, 1.09);
  await UnclaimedAccount.updateOne({ _id: byHand.led._id }, { $set: { note: "sold by hand", soldPriceUsd: 0 } });
  gameflip.set(byHand.ext, "cancelled");
  await gf.syncOnce();
  assert.equal((await ledgerNow(byHand)).note, "sold by hand");
  assert.equal((await rowNow(byHand)).status, "removed");
  assert.equal((await rowNow(byHand)).units[0].orderId, "gameflip-cancelled", "the LISTING was refunded: its unit is no delivery");
  assert.deepEqual(told, []);

  // 2. The claim layer's write does not land.
  const u = await fleetUnit();
  await claimedSale(u, 1.49);
  gameflip.set(u.ext, "cancelled");
  ncs.refundSale = async () => [];
  const realNow = Date.now;
  const t0 = realNow();
  try {
    await gf.syncOnce();
    assert.equal((await rowNow(u)).status, "active", "not retired before its refund is booked");
    assert.equal((await rowNow(u)).units[0].orderId, "gameflip-cancelled");
    assert.equal((await rowNow(u)).units[0].deliveredAt, null);
    assert.equal((await ledgerNow(u)).note, SOLD_WHY);
    const out = await nl.runPass();
    assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
    assert.ok(out.errors.includes("refund " + u.login + ": its sale could not be taken off the books"));
    // Still failing half an hour on: said, once, with what is wrong.
    Date.now = () => t0 + 31 * 60 * 1000;
    await gf.syncOnce();
    await gf.syncOnce();
    const waiting = told.filter((m) => m.startsWith("⚠️ A refunded Gameflip sale is still not booked"));
    assert.equal(waiting.length, 1);
    assert.ok(waiting[0].includes(u.login + " (Overwatch): its Gameflip listing " + u.ext));
    assert.ok(waiting[0].includes("could not be booked as retired (its sale could not be taken off the books)"));
  } finally {
    Date.now = realNow;
    ncs.refundSale = real.refundSale;
  }
  // Until it is off the books it is a sale, and that pass cleaned up after it as one.
  assert.equal(said(u, SOLD_BY_FARM).length, 1);
  assert.equal(said(u, REFUNDED).length, 0);
  // The write lands (the clean-up long done by then): booked by the pass, and corrected — once.
  await cleanedUp(u, 6);
  const out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 1, waiting: 0 });
  assert.equal((await ledgerNow(u)).note, nl.BURNED_REASON);
  assert.equal((await ledgerNow(u)).soldPriceUsd, 0);
  assert.equal(said(u, REFUNDED).length, 1);
  assert.equal((await spentViewOf(u)).sold, false);
  // The row is still the watcher's to retire, and it does on its next look.
  assert.equal((await rowNow(u)).status, "active");
  await gf.syncOnce();
  assert.equal((await rowNow(u)).status, "removed");
  assert.equal(said(u, REFUNDED).length, 1);
  assert.equal(said(u, SOLD_BY_FARM).length, 1);
});

test("a unit booked as a sale whose account was sold SOMEWHERE ELSE is closed with its refunded listing — that other sale is nobody's to undo here, and nothing waits on it", async () => {
  // The account's ledger is the sale of another listing…
  const elsewhere = await fleetUnit();
  await claimedSale(elsewhere, 1.49);
  await UnclaimedAccount.updateOne({ _id: elsewhere.led._id }, { $set: { manualListing: String(new mongoose.Types.ObjectId()) } });
  // …or of another market altogether.
  const otherMarket = await fleetUnit();
  await claimedSale(otherMarket, 1.49);
  await UnclaimedAccount.updateOne({ _id: otherMarket.led._id }, { $set: { soldMarket: "eldorado", note: "eldorado order 1" } });
  gameflip.set(elsewhere.ext, "cancelled");
  gameflip.set(otherMarket.ext, "cancelled");
  await gf.syncOnce();
  for (const u of [elsewhere, otherMarket]) {
    const row = await rowNow(u);
    assert.equal(row.status, "removed", "retired at once: nothing of it is waiting");
    assert.equal(row.units[0].orderId, "gameflip-cancelled");
    assert.ok(row.units[0].deliveredAt);
    assert.equal((await ledgerNow(u)).soldPriceUsd, 1.49, "left as the sale it is");
  }
  assert.equal((await ledgerNow(elsewhere)).note, SOLD_WHY);
  assert.equal((await ledgerNow(otherMarket)).note, "eldorado order 1");
  assert.deepEqual(told, [], "nothing to say: no sale of these listings was taken back");
  const out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 0, waiting: 0 });
  assert.equal(told.filter((m) => /RETIRED|REFUNDED/.test(m)).length, 0);
});

test("the claim layer's own rule: only a SALE of that listing is taken off the books — never released, never a hand sale, never twice, and only in a refund's words", async () => {
  const sale = await fleetUnit();
  const before = await soldOnGameflip(sale, 1.49);
  const listingId = String(sale.listing._id);

  // The reason is what every reader tells a refund by: one without those words is refused outright.
  await assert.rejects(() => ncs.refundSale([sale.led._id], { reason: "gameflip sale cancelled", listingId }), /must be a refund's/);
  await assert.rejects(() => ncs.refundSale([sale.led._id], { listingId }), /must be a refund's/);
  // Another listing's unit is not this one's to undo.
  assert.deepEqual(await ncs.refundSale([sale.led._id], { reason: nl.BURNED_REASON, listingId: String(new mongoose.Types.ObjectId()) }), []);
  assert.equal((await ledgerNow(sale)).note, "gameflip sale");

  // Two callers at once: one of them converts it.
  const both = await Promise.all([
    ncs.refundSale([sale.led._id], { reason: nl.BURNED_REASON, listingId }),
    ncs.refundSale([sale.led._id], { reason: nl.BURNED_REASON, listingId }),
  ]);
  assert.equal(both[0].length + both[1].length, 1);
  const mine = both[0][0] || both[1][0];
  assert.deepEqual(mine, {
    id: String(sale.led._id),
    login: sale.login,
    game: "Overwatch",
    farm: "",
    was: { note: "gameflip sale", priceUsd: 1.49, market: "gameflip", spentAt: null },
  });
  const after = await ledgerNow(sale);
  assert.equal(after.status, "sold");
  assert.equal(after.note, nl.BURNED_REASON);
  assert.equal(after.soldPriceUsd, 0);
  assert.equal(String(after.soldAt), String(before.soldAt), "when it left stock is what it was");
  assert.equal(after.soldMarket, "gameflip");
  assert.equal(String(after.manualDeliveredAt), String(before.manualDeliveredAt));
  // Again: nothing — and markSold still cannot turn it back into a sale.
  assert.deepEqual(await ncs.refundSale([sale.led._id], { reason: nl.BURNED_REASON, listingId }), []);
  assert.equal(await ncs.markSold([sale.led._id], { market: "gameflip", priceUsd: 1.49, reason: "gameflip sale" }), 0);
  assert.equal((await ledgerNow(sale)).soldPriceUsd, 0);

  // Booked "sold by hand" between its read and its write: the owner's word wins.
  const raced = await heldUnit({ goneInHours: 100 });
  await soldOnGameflip(raced, 1.09);
  const realUpdateOne = UnclaimedAccount.updateOne;
  let sneaked = 0;
  UnclaimedAccount.updateOne = function (filter, update, ...rest) {
    if (update && update.$set && update.$set.note === nl.BURNED_REASON && !sneaked++) {
      return UnclaimedAccount.collection
        .updateOne({ _id: raced.led._id }, { $set: { note: "sold by hand" } })
        .then(() => realUpdateOne.call(this, filter, update, ...rest));
    }
    return realUpdateOne.call(this, filter, update, ...rest);
  };
  try {
    assert.deepEqual(await ncs.refundSale([raced.led._id], { reason: nl.BURNED_REASON, listingId: String(raced.listing._id) }), []);
  } finally {
    UnclaimedAccount.updateOne = realUpdateOne;
  }
  assert.equal(sneaked, 1);
  assert.equal((await ledgerNow(raced)).note, "sold by hand");
  assert.equal((await ledgerNow(raced)).soldPriceUsd, 1.09);

  // A held claim is not a sale: nothing to take off the books (and nothing released).
  const held = await fleetUnit();
  assert.deepEqual(await ncs.refundSale([held.led._id], { reason: nl.BURNED_REASON }), []);
  assert.equal((await ledgerNow(held)).status, "manual");
  // The owner's own hand sale is the owner's word.
  const byHand = await heldUnit({ goneInHours: 100, ledger: { status: "sold", note: "sold by hand", soldAt: new Date(), manualDeliveredAt: new Date(), soldMarket: "gameflip" } });
  assert.deepEqual(await ncs.refundSale([byHand.led._id], { reason: nl.BURNED_REASON, listingId: String(byHand.listing._id) }), []);
  assert.equal((await ledgerNow(byHand)).note, "sold by hand");
  // The auto-lister's own sale (never this layer's row) is never touched.
  const auto = await UnclaimedAccount.create({
    source: "noclaim", login: "autolisted", loginLower: "autolisted", game: "Overwatch", status: "sold",
    market: "gameflip", soldMarket: "gameflip", soldPriceUsd: 2, soldAt: new Date(), note: "gameflip sale",
  });
  assert.deepEqual(await ncs.refundSale([auto._id], { reason: nl.BURNED_REASON }), []);
  assert.equal((await UnclaimedAccount.findById(auto._id).lean()).soldPriceUsd, 2);
});

// ---------------------------------------------------------------------------
// Smaller, same area
// ---------------------------------------------------------------------------

test("switched off, the pass still books a refund that was seen — and does nothing else", async () => {
  // Seen cancelled, the booking failing; then the listing is gone and its row retired.
  const u = await fleetUnit();
  const other = await fleetUnit(); // an ordinary unit on sale: untouched while switched off
  gameflip.set(u.ext, "cancelled");
  ncs.markSold = async () => 0;
  try {
    await gf.syncOnce();
    gameflip.delete(u.ext);
    await gf.syncOnce();
  } finally {
    ncs.markSold = real.markSold;
  }
  assert.equal((await rowNow(u)).status, "removed");
  assert.equal((await ledgerNow(u)).status, "manual", "seen, not booked, not released");
  refunded.push("gf-anything"); // …and the refund watch is switched on

  const quiet = settings.getNoclaimShopSettings;
  settings.getNoclaimShopSettings = () => ({ ...quiet(), enabled: false });
  try {
    await withWatch(async () => {
      // Still failing: it waits, and says so.
      ncs.markSold = async () => 0;
      let out;
      try {
        out = await nl.runPass();
      } finally {
        ncs.markSold = real.markSold;
      }
      assert.equal(out.skipped, "disabled");
      assert.deepEqual(out.refunds, { booked: 0, waiting: 1 });
      assert.equal((await ledgerNow(u)).status, "manual");
      // The write lands: booked, with the switch still off.
      out = await nl.runPass();
      assert.deepEqual(out, { skipped: "disabled", refunds: { booked: 1, waiting: 0 }, errors: [] });
      const led = await ledgerNow(u);
      assert.equal(led.status, "sold");
      assert.equal(led.note, nl.BURNED_REASON);
      assert.ok((await rowNow(u)).units[0].deliveredAt);
      // Nothing else of the pass ran: the account is still in its bot (its
      // clean-up is the switched-off pass's), and no market was read — not a
      // listing, not Gameflip's refunded orders.
      assert.deepEqual(fleetLogins("7"), [u.login, other.login]);
      assert.equal((await ledgerNow(other)).status, "manual");
      assert.deepEqual(calls.status, []);
      assert.deepEqual(calls.end, []);
      assert.equal(refundRead.n, 0);
      assert.deepEqual(told, []);
      // With nothing to book the answer is what it always was.
      assert.deepEqual(await nl.runPass(), { skipped: "disabled" });
    });
  } finally {
    settings.getNoclaimShopSettings = quiet;
  }
  // Back on: the clean-up it owed runs.
  const out = await nl.runPass();
  assert.equal(out.spend, 1);
  assert.deepEqual(fleetLogins("7"), [other.login]);
});

test("left as it is, on purpose: an account ticked Sold while its refund could not be booked is the owner's hand sale — never stock, and not re-worded behind the owner's back", async () => {
  const u = await fleetUnit();
  gameflip.set(u.ext, "cancelled");
  ncs.markSold = async () => 0;
  let out;
  try {
    await gf.syncOnce();
    assert.equal((await ledgerNow(u)).status, "manual");
    // The owner ticks it Sold on the No-claim page.
    await AvailableAccount.updateOne({ _id: u.pool._id }, { $set: { manualSold: true } });
    out = await nl.runPass();
  } finally {
    ncs.markSold = real.markSold;
  }
  assert.equal(out.manualSold.ledgers, 1);
  let led = await ledgerNow(u);
  assert.equal(led.status, "removed", "the status of an account sold by hand");
  assert.equal(led.note, "manual sold — removed from manual listing");
  assert.ok(!ncs.FREE_STATUSES.includes(led.status), "committed: no claim can take it");
  // The booking works again: the refund's unit is closed, the owner's record is left as the owner made it.
  out = await nl.runPass();
  assert.deepEqual(out.refunds, { booked: 0, waiting: 0 });
  await gf.syncOnce();
  assert.equal((await rowNow(u)).status, "removed");
  assert.ok((await rowNow(u)).units[0].deliveredAt);
  led = await ledgerNow(u);
  assert.equal(led.status, "removed");
  assert.equal(await ncs.releaseClaim([u.led._id], { reason: "released by hand", listingGone: true }), 0);
  assert.equal(told.filter((m) => /RETIRED|REFUNDED/.test(m)).length, 0);
});
