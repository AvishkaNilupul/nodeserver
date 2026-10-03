// The pilot's stock count against a REAL MongoDB (in memory): utils/brainPilot.stockFor decides per
// login, across every drop row of the game, with one aggregation — so the pipeline itself is what is
// tested here, on the cases the review listed (docs/BRAIN-PILOT.md §3): a listing's reservation is
// shelf stock, a real sale or a redeemed drop means the account is gone for the game, casing never
// splits an account in two, and only what the lister could deliver counts.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const AutoFarmTask = require("../models/AutoFarmTask");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const FarmJob = require("../models/FarmJob");
const RenterAccount = require("../models/RenterAccount");
const bp = require("../utils/brainPilot");
const rented = require("../utils/rentedAccounts");
const settings = require("../utils/settings");

let mem;
const GAME = "Stock Game";

test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("brainpilotstock"));
});
test.after(async () => {
  await mongoose.disconnect();
  if (mem) await mem.stop();
});

async function wipe() {
  await Promise.all([AutoFarmTask.deleteMany({}), BotAccount.deleteMany({}), DropLog.deleteMany({}), FarmJob.deleteMany({}), RenterAccount.deleteMany({})]);
  rented.__resetCache();
  bp._reset();
}
let seq = 0;
// One account record and its drop rows for a game. `rows` are per drop: {} = unsold, { tag } = reserved
// with that soldToUsername, { connected: true } = redeemed.
async function account(login, rows, { game = GAME, password = "x", status = "ok", clientSecret } = {}) {
  const a = await BotAccount.create({ login, clientSecret: clientSecret || "tok-" + login + "-" + ++seq, credPassword: password, lastScanStatus: status });
  for (const r of rows) {
    await DropLog.create({
      account: a._id,
      login: r.login || login,
      benefitId: "b" + ++seq,
      itemKey: "k" + seq,
      game,
      connected: !!r.connected,
      soldAt: r.tag !== undefined ? new Date() : null,
      soldToUsername: r.tag !== undefined ? r.tag : "",
    });
  }
  return a;
}
const count = async (opts = {}) => {
  const st = await bp.stockFor(GAME, { owned: null, ...opts });
  return { holders: st.holders, inFlight: st.inFlight, pending: st.pending, stock: st.stock, gone: st.gone, unusable: st.unusable, stashed: st.stashed, other: st.other, logins: [...st.logins].sort() };
};

test("holders: unsold or reserved by a LISTING counts; sold to a buyer or redeemed is gone for the game", async () => {
  await wipe();
  await account("unsold1", [{}, {}]); // two free drops
  await account("listed1", [{ tag: "gameflip" }]); // on the shelf: the listing reserved its set, no buyer yet
  await account("listed2", [{ tag: " Eldorado " }, {}]); // tag matched trimmed and lowercased
  await account("mixed1", [{ tag: "gameflip" }, { tag: "bulk:123" }]); // one set listed, one really sold: gone
  await account("sold1", [{ tag: "some buyer" }, {}]); // sold one set of the game, still holds another: gone for the game
  await account("conn1", [{ connected: true }, {}]); // a buyer redeemed a drop: gone
  await account("handsold", [{ tag: "" }]); // reserved with no tag at all = a hand sale, a real delivery
  await account("othergame", [{}], { game: "Another Game" });
  const c = await count();
  assert.deepEqual(c.logins, ["listed1", "listed2", "unsold1"]);
  assert.equal(c.holders, 3);
  assert.equal(c.gone, 4, "mixed1, sold1, conn1, handsold");
  assert.equal(c.stock, 3);
});

test("holders: one account is one account whatever the casing, and twins are counted once", async () => {
  await wipe();
  // the same Twitch login under two records (utils/accountTwins.js) and two spellings in the drop log
  const a = await account("TwinGuy", [{}]);
  await DropLog.create({ account: a._id, login: "twinguy", benefitId: "tw2", itemKey: "tw2", game: GAME });
  await account("twinguy", [{}], { clientSecret: "other-secret" });
  // a twin whose OTHER record's copy went to a buyer: the login is gone for the game
  await account("SoldTwin", [{}]);
  await account("soldtwin", [{ tag: "buyer9" }], { clientSecret: "second" });
  const c = await count();
  assert.deepEqual(c.logins, ["twinguy"]);
  assert.equal(c.holders, 1);
  assert.equal(c.gone, 1);
});

test("holders: only what the lister could deliver — a password, a usable token, not suspended, not rented", async () => {
  await wipe();
  await account("good1", [{}]);
  await account("nopw", [{}], { password: "" });
  await account("deadtok", [{}], { status: "token_invalid" });
  await account("suspended1", [{}], { status: "suspended" });
  await account("pending1", [{}], { status: "pending" }); // not yet scanned is not "unusable"
  await account("rented1", [{}], { clientSecret: "rented-secret" });
  // the renter's stack holds this account now (utils/rentedAccounts.js matches by secret or login)
  await RenterAccount.collection.insertOne({ login: "rented1", clientSecret: "rented-secret" });
  rented.__resetCache();
  // a holder whose account record is gone cannot be delivered either
  await DropLog.create({ account: new mongoose.Types.ObjectId(), login: "orphan", benefitId: "orph", itemKey: "orph", game: GAME });
  const c = await count();
  assert.deepEqual(c.logins, ["good1", "pending1"]);
  assert.equal(c.unusable, 5, "nopw, deadtok, suspended1, rented1, orphan");
  assert.equal(c.holders, 2);
});

test("ownership and the stash: holders the auto-farm does not own, or that sit on a manual bot, are not its stock", async () => {
  await wipe();
  await account("mine1", [{}]);
  await account("mine2", [{}]);
  await account("stranger", [{}]);
  await account("stashed1", [{}]);
  const owned = new Set(["mine1", "mine2", "stashed1"]);
  const c = await count({ owned, stash: new Set(["stashed1"]) });
  assert.deepEqual(c.logins, ["mine1", "mine2"]);
  assert.deepEqual([c.other, c.stashed], [1, 1]);
  // ownership unknown: every holder counts (the coverage gate's conservative reading); stash unknown: nobody is excluded
  assert.equal((await count({ owned: null, stash: null })).holders, 4);
});

test("farming now: on a live task with no drop row of the game at all — case-insensitive, live accounts only", async () => {
  await wipe();
  await account("holder1", [{}]);
  await account("SoldOne", [{ tag: "buyer1" }]); // stored with capitals in the drop log
  await BotAccount.create({ login: "fresh1", clientSecret: "f1", credPassword: "x", lastScanStatus: "ok" });
  await BotAccount.create({ login: "deadfresh", clientSecret: "f2", credPassword: "x", lastScanStatus: "suspended" });
  await AutoFarmTask.create({ game: GAME, campaignId: "a", decision: "farm", status: "active", assignedAccounts: ["holder1", "soldone", "fresh1", "FRESH2", "deadfresh", "susp2"] });
  await AutoFarmTask.create({ game: GAME, campaignId: "b", decision: "farm", status: "planned", assignedAccounts: ["fresh2", "fresh3"], plannedAccounts: 2 });
  await AutoFarmTask.create({ game: GAME, campaignId: "c", decision: "farm", status: "completed", assignedAccounts: ["finished1"] });
  await AutoFarmTask.create({ game: "Another Game", campaignId: "d", decision: "farm", status: "active", assignedAccounts: ["elsewhere"] });
  const c = await count({ suspended: new Set(["susp2"]) });
  assert.deepEqual(c.logins, ["fresh1", "fresh2", "fresh3", "holder1"], "soldone (a sold row under another casing) is not 'farming now'");
  assert.deepEqual([c.holders, c.inFlight, c.pending, c.stock], [1, 3, 0, 4]);
});

test("on the way: queued or running execute jobs and planned rows not yet claimed, once per campaign", async () => {
  await wipe();
  const laneKey = settings.normGameName(GAME);
  await AutoFarmTask.create({ game: GAME, campaignId: "c1", decision: "farm", status: "planned", plannedAccounts: 10, assignedAccounts: ["p1", "p2"] });
  await FarmJob.create({ lane: GAME, laneKey, kind: "execute", campaignId: "c1", status: "running", payload: { verdict: { decision: "farm", plannedAccounts: 10 }, granted: 10 } });
  await FarmJob.create({ lane: GAME, laneKey, kind: "execute", campaignId: "c2", status: "queued", payload: { verdict: { decision: "reuse_existing", plannedAccounts: 30 }, granted: 4 } });
  await FarmJob.create({ lane: GAME, laneKey, kind: "execute", campaignId: "c3", status: "failed", payload: { verdict: { decision: "farm", plannedAccounts: 9 } } });
  await FarmJob.create({ lane: GAME, laneKey, kind: "decide", campaignId: "c4", status: "queued", payload: {} });
  const c = await count();
  assert.equal(c.inFlight, 2);
  assert.equal(c.pending, 10 + 4, "c1 = max(job 10, row 10 − 2); c2 = the reuse grant; a failed job and a decide job are nothing");
  assert.equal(c.stock, 16);
});
