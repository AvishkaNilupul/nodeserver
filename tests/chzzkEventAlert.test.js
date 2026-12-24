"use strict";
// The CHZZK farm takes only the games that sell (utils/chzzk/games.js) and
// sleeps when none has an event. The owner hears once about an event with
// guaranteed Overwatch or Call of Duty codes (utils/chzzk/eventAlert.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEventAlert, message } = require("../utils/chzzk/eventAlert");
const { gameOf, isWanted } = require("../utils/chzzk/games");
const { campaignWhy, accountView } = require("../utils/chzzk/views");
const { Farm } = require("../utils/chzzkFarm");

const NOW = Date.parse("2026-10-23T04:30:00Z");
const reward = (o = {}) => ({ rewardNo: 1, title: "Gas Ready", rewardType: "CODE_FIRST_COME", minutes: 30, remaining: 22000, ...o });
let next = 1;
const camp = (o = {}) => ({
  campaignNo: next++, title: "Call of Duty: MW4 드롭스 이벤트", categoryId: "Call_of_Duty_Modern_Warfare4",
  categoryValue: "콜 오브 듀티: 모던 워페어 4", startAt: new Date("2026-10-22T15:00:00Z"), endAt: new Date("2026-10-29T14:59:00Z"),
  needsLink: false, enabled: true, rewards: [reward(), reward({ title: "Ghost Helmet", minutes: 90, remaining: 30000 })], ...o,
});
const overwatch = (o = {}) => camp({ title: "러너리그 시즌5", categoryId: "OVERWATCH", categoryValue: "오버워치", ...o });

function setup(rows, { fail = 0, stampFails = false } = {}) {
  const sent = [];
  const log = [];
  const alert = createEventAlert({
    Campaign: {
      find: (q) => ({ lean: async () => rows.filter((r) => !r.eventAlertAt && r.endAt > q.endAt.$gt) }),
      updateOne: async (q, u) => {
        if (stampFails) throw new Error("db");
        rows.find((r) => r.campaignNo === q.campaignNo).eventAlertAt = u.$set.eventAlertAt;
      },
    },
    Account: { countDocuments: async (q) => (q.status === "ok" ? 7 : 8) },
    activity: { add: (e) => log.push(e) },
    now: () => NOW,
    send: async (t) => {
      if (fail-- > 0) throw new Error("no");
      sent.push(t);
    },
  });
  return { pass: alert.pass, sent, log };
}

test("a guaranteed Call of Duty event is told once, with what is needed to decide", async () => {
  const x = setup([camp()]);
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 1);
  assert.equal(x.log.length, 1);
  const t = x.sent[0];
  assert.match(t, /^CHZZK farm: a new Call of Duty event is running\n/);
  assert.match(t, /Started 23 Oct, 00:00 JST, ends 29 Oct, 23:59 JST \(in 6 days\)/);
  assert.match(t, /2 codes for 1 h 30 min of watching: Gas Ready, Ghost Helmet/);
  assert.match(t, /Codes left: 22,000 \/ 30,000/);
  assert.match(t, /7 of 8 logins can farm it/);
});

test("an Overwatch event is known by its category though the title does not name it", async () => {
  const x = setup([overwatch({ rewards: [reward({ title: "일반 전리품 상자", minutes: 180 })] })]);
  await x.pass();
  assert.match(x.sent[0], /^CHZZK farm: a new Overwatch event is running\n/);
  assert.match(x.sent[0], /\(러너리그 시즌5\)/);
  assert.match(x.sent[0], /1 code for 3 h of watching: Standard Loot Box/);
});

test("raffles, in-game rewards, other games and ended events are not told", async () => {
  const x = setup([
    overwatch({ rewards: [reward({ rewardType: "CODE_LOTTERY" })] }),
    camp({ rewards: [reward({ rewardType: "IN_APP" })] }),
    camp({ title: "드롭스", categoryId: "Honkai_Impact_Star_Rail", categoryValue: "붕괴: 스타레일" }),
    camp({ title: "델타포스 Drops", categoryId: "DeltaForce_HawkOps", categoryValue: "델타포스" }),
    camp({ endAt: new Date(NOW - 1) }),
  ]);
  await x.pass();
  assert.deepEqual(x.sent, []);
});

test("every Call of Duty category is recognised", () => {
  for (const categoryId of ["Call_of_Duty_Modern_Warfare4", "Call_of_Duty_Warzone", "Call_of_Duty_Black_Ops_7", "Call_of_Duty_Mobile"]) {
    assert.equal(gameOf({ categoryId, title: "이벤트" }), "Call of Duty", categoryId);
  }
  assert.equal(gameOf({}), null);
});

test("a message Telegram did not take is tried on the next pass", async () => {
  const x = setup([camp()], { fail: 1 });
  await assert.rejects(x.pass());
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 1);
});

test("a stamp that could not be saved does not repeat the message", async () => {
  const x = setup([camp()], { stampFails: true });
  await assert.rejects(x.pass());
  await x.pass();
  assert.equal(x.sent.length, 1);
});

test("it says why no login can farm it", () => {
  const logins = { ready: 8, total: 8 };
  assert.match(message(camp({ needsLink: true }), "Call of Duty", logins, NOW), /needs a linked game account/);
  assert.match(message(camp({ rewards: [reward({ remaining: 0 })] }), "Call of Duty", logins, NOW), /already gone\.$/); // no word about more logins
  assert.match(message(camp(), "Call of Duty", logins, NOW), /ask Claude soon\.$/);
  assert.match(message(camp({ enabled: false }), "Call of Duty", logins, NOW), /switched off in the panel/);
  const odd = message(camp({ startAt: null, rewards: [reward({ title: "", minutes: 0, remaining: null })] }), "Call of Duty", logins, NOW);
  assert.match(odd, /Start not given/);
  assert.doesNotMatch(odd, /undefined|NaN|Infinity|Codes left/);
});

test("the farm runs it on a timer, and the Telegram filter never mutes it", async () => {
  const names = [];
  const none = { find: () => ({ lean: async () => [] }) };
  const farm = new Farm({ Account: none, Campaign: none, Reward: none, activity: { add() {} }, telegram: {}, transport: {}, createCollector: () => ({}) });
  farm._schedule = (name) => names.push(name);
  farm.start();
  assert.ok(names.includes("event-alert") && names.includes("alert"));
  assert.deepEqual(await farm.eventAlert.pass(), { sent: 0 });
  const { classify } = require("../utils/telegramFilter");
  assert.equal(classify(message(camp(), "Call of Duty", { ready: 8, total: 8 }, NOW)), "pass");
});

test("the farm takes the five games that sold, and any event added by number", () => {
  for (const categoryId of ["OVERWATCH", "Call_of_Duty_Modern_Warfare4", "FIFA_ONLINE4", "League_of_Legends", "Honkai_Impact_Star_Rail"]) {
    assert.equal(isWanted({ categoryId, title: "이벤트" }), true, categoryId);
  }
  for (const categoryId of ["Black_Survival_Eternal_Return", "Embers_of_the_Uncrowned", "dokkaebi", "FIFA_Mobile", "DeltaForce_HawkOps", "Teamfight_Tactics", ""]) {
    assert.equal(isWanted({ categoryId, title: "이벤트" }), false, categoryId);
  }
  assert.equal(isWanted({ categoryId: "dokkaebi", source: "manual" }), true);
  assert.match(campaignWhy(camp({ title: "드롭스", categoryId: "dokkaebi", categoryValue: "도깨비의세계" }), NOW), /Not a game that sells/);
  assert.equal(campaignWhy(camp(), NOW), "");
});

function farmWith(campaigns, accounts) {
  const ran = [];
  const lean = (rows) => ({ lean: async () => rows });
  const farm = new Farm({
    Account: { find: () => lean(accounts), updateOne: async () => ({}) },
    Campaign: { find: () => lean(campaigns), findOne: () => lean(null) },
    Reward: {}, activity: { add() {} }, telegram: {}, transport: {}, settings: { getAutoFarm: () => ({}) }, now: () => NOW,
    makeClient: () => ({}),
    runSession: ({ account, campaigns: store, onEvent, signal }) => {
      ran.push(String(account._id));
      onEvent({ state: "watching" });
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ reason: "abort" }))).then(async (r) => (await store.list(), r));
    },
  });
  farm.state.egress.ok = true;
  farm._clientFor = () => ({});
  return { farm, ran };
}
const login = (id, progress = {}) => ({ _id: id, status: "ok", progress });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("logins sleep until a game that sells has an event, then start by themselves", async () => {
  const campaigns = [camp({ title: "드롭스", categoryId: "dokkaebi", categoryValue: "도깨비의세계" })];
  const { farm, ran } = farmWith(campaigns, [login("a"), login("b")]);
  await farm._supervise();
  assert.deepEqual(ran, []);
  assert.deepEqual([...farm.asleep], ["a", "b"]);
  campaigns.push(camp());
  await farm._supervise();
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(farm.asleep.size, 0);
  await farm.stop();
});

test("a login that finished every event sleeps; one that is still watching is never cut off", async () => {
  const c = camp();
  const finished = { [c.campaignNo]: { done: true, verified: true } };
  const unproven = { [c.campaignNo]: { done: true } };
  const accounts = [login("done", finished), login("todo", unproven)];
  const { farm, ran } = farmWith([c], accounts);
  await farm._supervise();
  assert.deepEqual(ran, ["todo"]);

  accounts[1].progress = finished; // the event is done, but the worker still watches
  await farm._supervise();
  assert.equal(farm.workers.has("todo"), true);
  farm.workers.get("todo").current = { state: "idle" };
  await farm._supervise();
  assert.equal(farm.workers.has("todo"), false);
  await settle();
  await farm.stop();
});

test("a worker is offered only events the farm takes", async () => {
  const mine = camp();
  const { farm } = farmWith([mine, camp({ title: "드롭스", categoryId: "dokkaebi", categoryValue: "도깨비의세계" })], []);
  assert.deepEqual((await farm._campaignsStoreFor("a").list()).map((c) => c.campaignNo), [mine.campaignNo]);
});

test("the panel says a login is asleep, but names a real problem first", () => {
  const view = (a, o) => accountView(a, { worker: null, switchOn: true, egressOk: true, asleep: true, now: NOW, ...o }).why;
  assert.match(view(login("a")), /^Asleep until/);
  assert.equal(view(login("a"), { asleep: false }), "Starting…");
  assert.match(view({ ...login("a"), status: "not_logged_in" }), /Logged out/);
  assert.match(view(login("a"), { egressOk: false }), /Egress is down/);
});
