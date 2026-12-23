// A SOOP login that is refused mid-watch is signed in again right away, a few
// at a time, and not over and over. Fake SOOP, stubbed Twitch sign-in, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.CRED_SECRET ||= "soop-renew-test-cred-secret";

const SoopAccount = require("../models/SoopAccount");
const SoopFarmTask = require("../models/SoopFarmTask");
const TwitchWebCookie = require("../models/TwitchWebCookie");
const farm = require("../utils/soopFarm");
const twitchOauth = require("../utils/twitchOauthRefresher");
const { encrypt } = require("../utils/secretBox");
const { createFakeSoop } = require("./helpers/soopFake");

const FAST = {
  pollMs: 20, idleMs: 20, retryMs: 20, joinWaitMs: 300, flatPolls: 3, backoffMs: [40], readFailures: 3,
  primePaceMs: 1, parkCooldownMs: 60, renewPaceMs: 1, renewRetryMs: 30,
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail("timed out waiting for: " + label);
    await sleep(10);
  }
}

let mongod;
let world;
let calls; // soopId of every sign-in that was tried
let running;
let most;
let answer;
const realRefresh = twitchOauth.refreshSoopCookies;

async function fresh(ids, { linked = true } = {}) {
  await farm._reset({ store: { ttlMs: 15 } });
  await Promise.all([SoopAccount.deleteMany({}), SoopFarmTask.deleteMany({}), TwitchWebCookie.deleteMany({})]);
  world = createFakeSoop();
  farm.setClientFactory(world.clientFor);
  farm.timings = FAST;
  farm.autoInventory = false;
  calls = [];
  running = most = 0;
  answer = (id) => ({ ok: true, cookies: world.addAccount({ id }), cookieCount: 1, took_ms: 1 });
  twitchOauth.refreshSoopCookies = async ({ soopId }) => {
    calls.push(soopId);
    most = Math.max(most, (running += 1));
    await sleep(15);
    running -= 1;
    return answer(soopId, calls.filter((c) => c === soopId).length);
  };
  const camp = world.addCampaign({ live: true, itemList: [600] });
  for (const id of ids) {
    const [r] = await farm.importAccounts(JSON.stringify(world.addAccount({ id })));
    assert.equal(r.ok, true, r.error);
    if (!linked) continue;
    await farm.setTwitchLogin(id, "tw_" + id);
    await TwitchWebCookie.create({ twitchLogin: "tw_" + id, cookies: encrypt("[]") });
  }
  await farm.campaignsView({ force: true });
  await farm.createBot({ mode: "campaign", dropsIdx: camp.dropsIdx, accountIds: ids });
  await until(() => ids.every((id) => socketsOf(id) === 1), "all farming");
}
const socketsOf = (id) => world.bridges().filter((b) => b.id === id).length;
const doc = (id) => SoopAccount.findOne({ loginId: id }).lean();

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  twitchOauth.refreshSoopCookies = realRefresh;
  await farm._reset();
  await mongoose.disconnect();
  await mongod.stop();
});

test("a login refused while watching is signed in again at once and goes back to farming", async () => {
  await fresh(["acc1"]);
  world.logout("acc1");
  await until(() => calls.length === 1, "sign-in started without waiting for the refresher");
  await until(async () => (await doc("acc1")).status === "ok", "login works again");
  await farm._reconcile({ force: true });
  await until(() => socketsOf("acc1") === 1, "farming again");
  await sleep(100);
  assert.deepEqual(calls, ["acc1"], "one sign-in, not several");
});

test("twelve logins dropped together all come back, two at a time", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => "m" + i);
  await fresh(ids);
  for (const id of ids) world.logout(id);
  await until(async () => (await SoopAccount.countDocuments({ status: "ok", renewedAt: { $ne: null } })) === 12, "all renewed", 8000);
  assert.deepEqual([...calls].sort(), [...ids].sort(), "each exactly once");
  assert.equal(most, 2);
  assert.equal(farm.renewWorkers, 0);
  assert.equal(farm.renewQueue.size, 0);
});

test("a sign-in that broke off on the way is tried again; a refusal is not", async () => {
  await fresh(["net", "exp"]);
  answer = (id, n) => {
    if (id === "exp") return { ok: false, reason: "twitch_session_expired", detail: "x" };
    if (n < 3) return { ok: false, reason: "soop_oauth_fail", detail: "socks5 socket timeout" };
    return { ok: true, cookies: world.addAccount({ id }), cookieCount: 1, took_ms: 1 };
  };
  world.logout("net");
  world.logout("exp");
  await until(async () => calls.filter((c) => c === "net").length === 3 && (await doc("net")).status === "ok", "third try worked");
  await sleep(150);
  assert.equal(calls.filter((c) => c === "net").length, 3);
  assert.equal(calls.filter((c) => c === "exp").length, 1);
  assert.match((await doc("exp")).renewError, /twitch_session_expired/);
});

test("a dead connection is not hammered: three tries, then left to the refresher", async () => {
  await fresh(["acc1"]);
  answer = () => ({ ok: false, reason: "soop_oauth_fail", detail: "down" });
  world.logout("acc1");
  await until(() => calls.length === 3, "three tries");
  await sleep(200);
  assert.equal(calls.length, 3);
});

test("a login refused again right after a renewal does not loop", async () => {
  await fresh(["acc1"]);
  await SoopAccount.updateOne({ loginId: "acc1" }, { $set: { renewedAt: new Date() } });
  world.logout("acc1");
  await until(async () => (await doc("acc1")).status === "not_logged_in", "marked");
  await sleep(120);
  assert.deepEqual(calls, []);
});

test("a login without a Twitch jar is left for the owner, as before", async () => {
  await fresh(["acc1"], { linked: false });
  world.logout("acc1");
  await until(async () => (await doc("acc1")).status === "not_logged_in", "marked");
  await sleep(120);
  assert.deepEqual(calls, []);
  assert.equal((await doc("acc1")).renewError || "", "");
});
