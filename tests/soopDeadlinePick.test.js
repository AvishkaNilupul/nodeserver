// Which campaign an account farms when several compete (utils/soopWorker.js
// choose and priorityLive), against the in-memory fake SOOP. No network.
//
// On 2026-10-31 every login was an hour from the last reward of a one-day
// campaign when a campaign of the priority game, with three weeks left in its
// window, went live: all of them left at once and never got back, and that
// reward was lost on every login. On 2026-11-01, with the priority game farmed,
// a tie on the end time went to a campaign with no minutes in it over a
// half-farmed one-day campaign.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.CRED_SECRET ||= "soop-deadline-test-cred-secret";

const SoopAccount = require("../models/SoopAccount");
const SoopFarmTask = require("../models/SoopFarmTask");
const farm = require("../utils/soopFarm");
const { urgencyOf, URGENT_MS, channelMemo } = require("../utils/soopWorker");
const { createFakeSoop } = require("./helpers/soopFake");

const FAST = { pollMs: 20, idleMs: 20, retryMs: 20, joinWaitMs: 300, flatPolls: 3, backoffMs: [40], readFailures: 3, primePaceMs: 1, parkCooldownMs: 60 };
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const PRIORITY = "12";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// SOOP's times are Korea wall-clock strings with no zone.
const kst = (ms) => new Date(ms + 9 * HOUR).toISOString().replace("T", " ").slice(0, 19);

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
// Every socket the farm opened, in order, with the account's minutes on each
// campaign at that moment.
const joins = [];

const row = (id, dropsIdx) => (farm.progress.get(id) || {})[String(dropsIdx)] || {};
const max = (id, dropsIdx) => Number(row(id, dropsIdx).max) || 0;
const done = (id, dropsIdx) => row(id, dropsIdx).done === true;
const maxes = (id) => Object.fromEntries(Object.keys(farm.progress.get(id) || {}).map((d) => [d, max(id, d)]));
const on = (id) => world.bridges().filter((b) => b.id === id).map((b) => b.channel).join(",");
const switches = () => farm.activity.recent({ limit: 200 }).filter((e) => e.kind === "switch");
const channelOf = (camp) => camp.broadIdList[0].userId;

async function fresh() {
  await farm._reset({ store: { ttlMs: 15 } });
  await Promise.all([SoopAccount.deleteMany({}), SoopFarmTask.deleteMany({})]);
  world = createFakeSoop();
  joins.length = 0;
  farm.setClientFactory((cookies, o = {}) => {
    const client = world.clientFor(cookies, o);
    const open = client.openBridge;
    client.openBridge = (bj, ch, x) => {
      joins.push({ id: o.id, channel: String(bj), had: maxes(o.id) });
      return open(bj, ch, x);
    };
    return client;
  });
  farm.timings = FAST;
  farm.autoInventory = false;
}

async function addAccount(id) {
  const [r] = await farm.importAccounts(JSON.stringify(world.addAccount({ id })));
  assert.equal(r.ok, true, r.error);
}

// The farm's one auto bot, with its priority game.
async function autoBot() {
  await farm.campaignsView({ force: true });
  const r = await farm.createBot({ mode: "auto", priorityGameNo: PRIORITY, codesOnly: true, accountIds: ["acc1"] });
  assert.equal(r.ok, true, r.error);
  return r.bot;
}

// One fake minute every 35 ms until `cond()` holds.
async function watch(cond, label, minutes = 40) {
  for (let i = 0; i < minutes; i++) {
    if (await cond()) return;
    world.advance(1);
    await sleep(35);
  }
  assert.fail("never happened: " + label);
}

// A one-day campaign of another game, on air; it closes in 20 hours.
const oneDayCampaign = (itemList) =>
  world.addCampaign({ gameNo: "70", live: true, itemList, broadIdList: ["day1"], startDate: kst(Date.now() - 4 * HOUR), endDate: kst(Date.now() + 20 * HOUR) });

// A campaign of the priority game, not live yet, its one channel off air.
const priorityCampaign = (channel, endIn, itemList = [5, 10]) =>
  world.addCampaign({ gameNo: PRIORITY, live: false, itemList, broadIdList: [{ userId: channel, onAir: false }], endDate: kst(Date.now() + endIn) });

// SOOP lists the campaign live and its broadcast starts, with no poll between.
function goLive(camp) {
  world.setLive(camp.dropsIdx, true);
  channelMemo.clear(); // (a "nobody on air" note lasts 90 s)
  world.setOnAir(channelOf(camp), true);
}

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await farm._reset();
  await mongoose.disconnect();
  await mongod.stop();
});

test("urgencyOf: a window that closes within 36 hours, or one that needs more than a quarter of what is left of it", () => {
  const now = Date.UTC(2026, 10, 1, 12, 0, 0);
  const camp = (left, steps = [60]) => ({ steps, endAt: left == null ? null : new Date(now + left) });
  const u = (c, max = 0, target = "all") => urgencyOf(c, { max, target, now });

  assert.equal(URGENT_MS, 36 * HOUR);
  // No end known: never urgent, whatever is left to watch.
  assert.equal(u(camp(null, [100000])), false);
  assert.equal(u({ steps: [100000] }), false);
  assert.equal(u({ steps: [100000], endAt: "not a date" }), false);
  // The 36-hour line counts as closing.
  assert.equal(u(camp(36 * HOUR)), true);
  assert.equal(u(camp(36 * HOUR + 1000)), false);
  assert.equal(u(camp(HOUR)), true);
  assert.equal(urgencyOf({ steps: [60], endAt: new Date(now + 36 * HOUR).toISOString() }, { max: 0, target: "all", now }), true, "an end given as a string");
  // Four days left is 5760 minutes, a quarter of it 1440.
  assert.equal(u(camp(4 * DAY, [1441])), true, "1441 minutes to go");
  assert.equal(u(camp(4 * DAY, [1440])), false, "exactly a quarter is not more than a quarter");
  assert.equal(u(camp(4 * DAY, [1441]), 1), false, "minutes already watched count");
  assert.equal(u(camp(4 * DAY, [1441]), 5000), false, "and a campaign farmed past its goal needs nothing");
  // The bot's goal decides: the first step or the last.
  assert.equal(u(camp(4 * DAY, [200, 2000]), 0, "first"), false);
  assert.equal(u(camp(4 * DAY, [200, 2000]), 0, "all"), true);
});

// R1, the 2026-10-31 shape.
test("a one-day campaign two steps in keeps its account until its last step; then the account moves to the priority game", async () => {
  await fresh();
  const oneDay = oneDayCampaign([3, 6, 20]);
  const prio = priorityCampaign("prio1", 21 * DAY);
  await addAccount("acc1");
  await autoBot();
  await watch(() => max("acc1", oneDay.dropsIdx) >= 6, "two steps of the one-day campaign");
  assert.ok(max("acc1", oneDay.dropsIdx) < 20, "(the last step is still ahead)");

  goLive(prio); // three weeks left in its window
  await watch(() => done("acc1", oneDay.dropsIdx), "the one-day campaign's last step", 30);
  await watch(() => max("acc1", prio.dropsIdx) >= 2, "then the priority campaign is farmed", 20);

  assert.deepEqual(switches().map((e) => e.msg), [], "it never left the one-day campaign for the priority game");
  const first = joins.find((j) => j.channel === "prio1");
  assert.ok(first.had[oneDay.dropsIdx] >= 20, `the priority stream was joined only once the one-day campaign was finished (${JSON.stringify(first.had)})`);
});

// The same choice made afresh (a restart, or the account coming back from a
// dropped stream): the campaign that closes first, then the priority game.
test("an account choosing afresh takes a one-day campaign before a priority campaign that can wait", async () => {
  await fresh();
  const prio = priorityCampaign("prio1", 21 * DAY);
  goLive(prio);
  const oneDay = oneDayCampaign([3, 6]);
  await addAccount("acc1");
  await autoBot();
  await until(() => joins.length > 0, "joined");
  assert.equal(joins[0].channel, "day1");
  await watch(() => done("acc1", oneDay.dropsIdx), "the one-day campaign farmed", 20);
  await watch(() => max("acc1", prio.dropsIdx) >= 2, "then the priority campaign", 20);
});

// acc1 is on the one-day campaign when `roomy` goes live (it must stay), then
// `closing` (it must leave for it at once, as it always did).
async function staysForRoomyLeavesForClosing(oneDay, roomy, closing) {
  await addAccount("acc1");
  await autoBot();
  await watch(() => max("acc1", oneDay.dropsIdx) >= 3, "farming the one-day campaign");

  goLive(roomy);
  const had = max("acc1", oneDay.dropsIdx);
  await watch(() => max("acc1", oneDay.dropsIdx) >= had + 4, "still counted on the one-day campaign", 15);
  assert.equal(on("acc1"), "day1", "a priority campaign that can wait does not take the account");

  goLive(closing);
  await watch(() => on("acc1") === channelOf(closing), "left for the priority campaign that is closing too", 15);
  assert.equal(done("acc1", oneDay.dropsIdx), false);
  assert.equal(switches().length, 1);
  assert.match(switches()[0].msg, /left .* for .* — the priority game went live/);
  assert.ok(!joins.some((j) => j.channel === channelOf(roomy)), "the one that can wait was never joined");
}

// R1b
test("a priority campaign that closes within 36 hours still takes an account off a one-day campaign", async () => {
  await fresh();
  const oneDay = oneDayCampaign([3, 6, 30]);
  const roomy = priorityCampaign("prio-late", 21 * DAY);
  const closing = priorityCampaign("prio-soon", 30 * HOUR);
  await staysForRoomyLeavesForClosing(oneDay, roomy, closing);
});

// R1c
test("a priority campaign that needs more than a quarter of its window counts as closing, and takes the account", async () => {
  await fresh();
  const oneDay = oneDayCampaign([3, 6, 30]);
  // Three days left is 4320 minutes, a quarter of it 1080: 600 can wait, 1200 cannot.
  const roomy = priorityCampaign("prio-roomy", 3 * DAY, [300, 600]);
  const tight = priorityCampaign("prio-tight", 3 * DAY, [600, 1200]);
  await staysForRoomyLeavesForClosing(oneDay, roomy, tight);
});

// R2
test("a campaign whose window has ended is never joined, though SOOP still flags it live; the open one is farmed", async () => {
  await fresh();
  const now = Date.now();
  // Their streams are still on air and still say "drops", but nothing is counted on them any more.
  const ended = { startDate: kst(now - DAY), endDate: kst(now - 5 * 60e3) };
  world.addCampaign({ gameNo: "70", live: true, itemList: [3, 6], broadIdList: ["over-other"], ...ended });
  world.addCampaign({ gameNo: PRIORITY, live: true, itemList: [3, 6], broadIdList: ["over-prio"], ...ended });
  for (const ch of ["over-other", "over-prio"]) {
    world.setDrops(ch, false);
    world.setDropsFlag(ch, 1);
  }
  const open = world.addCampaign({ gameNo: "70", live: true, itemList: [3, 6, 30], broadIdList: ["open1"], endDate: kst(now + 7 * DAY) });
  await addAccount("acc1");
  await autoBot();

  // Long enough for many polls, each of which looks for the priority game.
  await watch(() => max("acc1", open.dropsIdx) >= 15, "the open campaign farmed", 25);
  assert.deepEqual(joins.map((j) => j.channel).filter((ch) => ch.startsWith("over-")), [], "neither ended campaign was joined");
  assert.deepEqual(switches(), [], "nor left for");
});

// R3
test("a priority campaign whose only stream on air says it carries no drops does not take an account off a campaign that counts", async () => {
  await fresh();
  // Both have a week left: neither is closing, so only the stream decides.
  const other = world.addCampaign({ gameNo: "70", live: true, itemList: [3, 6, 30], broadIdList: ["other1"] });
  const prio = priorityCampaign("costream", 7 * DAY, [3, 6]);
  world.setDrops("costream", false); // a co-streamer's own stream: IS_DROPS 0, nothing counted
  await addAccount("acc1");
  await autoBot();
  await watch(() => max("acc1", other.dropsIdx) >= 2, "farming the other campaign");

  goLive(prio); // SOOP lists it live; the co-streamer is its only channel on air
  const had = max("acc1", other.dropsIdx);
  await watch(() => max("acc1", other.dropsIdx) >= had + 6, "still counted on the other campaign", 15);
  assert.equal(on("acc1"), "other1");
  assert.deepEqual(switches(), []);
  assert.ok(!joins.some((j) => j.channel === "costream"), "the stream that carries no drops was never joined");
});

// R4, the 2026-11-01 shape.
test("of two closing campaigns with the same end, the one the account already has minutes in comes first", async () => {
  await fresh();
  const end = kst(Date.now() + 20 * HOUR);
  // Listed first, so the old tie-break (list order) took it.
  const untouched = world.addCampaign({ gameNo: "18", live: false, itemList: [3, 6, 30], broadIdList: [{ userId: "untouched1", onAir: false }], endDate: end });
  const half = world.addCampaign({ gameNo: "70", live: true, itemList: [3, 6, 30], broadIdList: ["half1"], endDate: end });
  await addAccount("acc1");
  const bot = await autoBot();
  await watch(() => max("acc1", half.dropsIdx) >= 3, "minutes on one of them");
  await farm.stopBot(bot.id);

  // The other one goes live too, and the account chooses again.
  world.setLive(untouched.dropsIdx, true);
  world.setOnAir("untouched1", true);
  await sleep(30); // (the 15 ms campaign cache of this test expires)
  joins.length = 0;
  await farm.resumeBot(bot.id);
  await until(() => joins.length > 0, "joined after the resume");
  assert.equal(joins[0].channel, "half1", "the half-farmed campaign was chosen");
  const had = max("acc1", half.dropsIdx);
  await watch(() => max("acc1", half.dropsIdx) >= had + 3, "and is farmed on", 15);
  assert.equal(max("acc1", untouched.dropsIdx), 0, "the other one waits its turn");
});

// R5: server.js calls start() without waiting on it, and its uncaughtException
// handler exits the process — every marketplace delivery with it.
test("start() does not reject when the first wake fails on the database, and says why in one line", async (t) => {
  await fresh();
  await SoopFarmTask.create({ label: "Everything guaranteed", mode: "auto", accountIds: ["acc1"], active: true });
  const errors = t.mock.method(console, "error", () => {});
  const logs = t.mock.method(console, "log", () => {});
  // The account list the wake reads first, failing as a Mongo buffering timeout does.
  farm._accounts = async () => {
    throw new Error("Operation `soopaccounts.find()` buffering timed out after 10000ms");
  };
  try {
    await assert.doesNotReject(farm.start());
  } finally {
    delete farm._accounts;
  }
  const said = (m) => m.mock.calls.map((c) => c.arguments.join(" "));
  assert.ok(
    said(errors).includes("[soop] boot reconcile failed: Operation `soopaccounts.find()` buffering timed out after 10000ms"),
    said(errors).join("\n"),
  );
  assert.ok(said(logs).some((l) => l.startsWith("[soop] farm service ready")), said(logs).join("\n"));
});
