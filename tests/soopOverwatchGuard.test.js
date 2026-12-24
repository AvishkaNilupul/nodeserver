"use strict";
/* global AbortController */
// A bot set to one game must not sleep through that game's drops because SOOP
// filed them under another number or a title that does not name the game
// (utils/soop/gameIdentity.js), and the owner hears about a new drop most
// accounts would skip (utils/soop/dropAlert.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeCampaign } = require("../utils/soop/normalize");
const { signOf, takes, rankOf } = require("../utils/soop/gameIdentity");
const { createDropAlert, message, eventMessage, codMessage, randomMessage } = require("../utils/soop/dropAlert");
const { runSession } = require("../utils/soopWorker");
const farmBots = require("../utils/soop/farmBots");

const ONLY = { mode: "game", gameNo: "12", codesOnly: true, target: "all" };
const ALL = { mode: "auto", gameNo: null, priorityGameNo: "12", codesOnly: true, target: "all" };

let next = 1;
const camp = (o = {}) =>
  normalizeCampaign(
    {
      dropsIdx: String(next++), title: "시즌 이벤트", giveCon: "term", gameNo: "900", ingameGiveYn: "N", live: true,
      startDate: "2026-12-24 10:00:00", endDate: "2026-12-24 23:00:00",
      broadIdList: [{ userId: "somebody", userNick: "somebody", onAir: true }],
      itemList: [{ itemName: "Icon", itemType: "1", giveTerm: "60" }],
      ...o,
    },
    { filter: "progress" },
  );
const OW = [{ userId: "owesports", userNick: "owesports", onAir: true }];

test("each sign alone is enough", () => {
  assert.equal(signOf(camp({ gameNo: "12" }), "12"), "number");
  assert.equal(signOf(camp({ title: "2026 WORLD FINALS DAY 3", broadIdList: OW }), "12"), "channel");
  assert.equal(signOf(camp({ cateNo: "00040058", cateName: "오버워치" }), "12"), "category");
  assert.equal(signOf(camp({ cateList: [{ cateNo: "1", cateName: "x" }, { cateNo: "00040058", cateName: "y" }] }), "12"), "category");
  for (const title of ["오버워치 2 드롭스", "오버 워치 컵", "옵치 드롭스", "OWCS 코리아", "OWWC FINALS", "OW2 드롭스", "Overwatch Champions"]) {
    assert.equal(signOf(camp({ title }), "12"), "name", title);
  }
  assert.equal(signOf(camp({ itemList: [{ itemName: "OWCS Home Skin", itemType: "1", giveTerm: "60" }] }), "12"), "name");
  assert.equal(signOf(camp({ gameNo: null, title: "OWCS" }), "12"), "name");
});

test("other games are not taken for Overwatch", () => {
  for (const title of ["이터널 리턴 마스터즈", "PUBG UNITED 2026 Drops D3", "Follow now, grow tomorrow", "SHOW DOWN", "World Championship"]) {
    assert.equal(signOf(camp({ title }), "12"), null, title);
  }
  assert.equal(signOf(camp({ gameNo: null }), "12"), null);
  assert.equal(signOf(camp({ gameNo: null }), null), null);
  assert.equal(signOf(camp(), ""), null);
  assert.equal(signOf(camp({ title: "오버워치", gameNo: "18" }), "18"), "number"); // the game asked about
});

test("the Overwatch bot takes guaranteed Overwatch only; the everything bot takes all guaranteed", () => {
  assert.equal(takes(ONLY, camp({ gameNo: "12" })), true);
  assert.equal(takes(ONLY, camp({ broadIdList: OW })), true);
  assert.equal(takes(ONLY, camp({ gameNo: "18" })), false);
  assert.equal(takes(ONLY, camp({ gameNo: "12", giveCon: "none" })), false);
  assert.equal(takes(ALL, camp({ gameNo: "18" })), true);
  assert.equal(takes(ALL, camp({ gameNo: "18", giveCon: "draw" })), false);
});

test("the number outranks the other signs, which outrank everything else", () => {
  for (const plan of [ONLY, ALL]) {
    assert.equal(rankOf(plan, camp({ gameNo: "12" })), 0);
    assert.equal(rankOf(plan, camp({ broadIdList: OW })), 1);
    assert.equal(rankOf(plan, camp({ gameNo: "18" })), 2);
  }
  assert.equal(rankOf({ mode: "auto" }, camp({ gameNo: "12" })), 2); // no priority game set
});

test("the watcher wakes the Overwatch bot for a renamed event and not for another game", async () => {
  const bot = { ...ONLY, accountIds: ["a"], doneIds: [] };
  const other = camp({ gameNo: "18" });
  const renamed = camp({ title: "2026 WORLD FINALS DAY 6", broadIdList: OW });
  const ctx = { ...farmBots, progress: new Map() };
  const now = Date.parse("2026-12-24T03:00:00Z");
  assert.deepEqual(await ctx._candidates(bot, [other]), []);
  const cands = await ctx._candidates(bot, [other, renamed]);
  assert.deepEqual(cands, [renamed]);
  assert.equal(ctx._verdict(bot, "a", cands, now).go, true);
  const real = camp({ gameNo: "12" });
  assert.equal(ctx._verdict(bot, "a", [renamed, real], now).dropsIdx, real.dropsIdx);
});

// One session against a fake SOOP: which campaign does it sit down on?
async function firstPick(plan, list) {
  const ctrl = new AbortController();
  const seen = [];
  const client = {
    missions: async () => [],
    liveInfo: async (ch) => ({ RESULT: 1, BNO: "1", BJID: ch }),
    openBridge: () => ({ joined: true, closed: false, stop() {}, close() {} }),
  };
  let t = Date.parse("2026-12-24T03:00:00Z");
  await runSession({
    id: "a",
    getClient: () => client,
    plan,
    campaigns: async () => list,
    progress: { get: () => null, set: () => {} },
    onEvent: (e) => {
      if (e.dropsIdx) {
        seen.push(String(e.dropsIdx));
        ctrl.abort();
      }
    },
    signal: ctrl.signal,
    clock: { now: () => t, sleep: async (n) => void (t += n) },
    timings: { parkAfterIdle: 1 },
  });
  return seen[0] || null;
}

test("a session picks the renamed event, and ignores another game", async () => {
  const other = camp({ gameNo: "18", endDate: "2026-12-24 13:00:00" });
  const renamed = camp({ broadIdList: OW });
  assert.equal(await firstPick(ONLY, [other]), null);
  assert.equal(await firstPick(ONLY, [other, renamed]), renamed.dropsIdx);
  assert.equal(await firstPick(ALL, [other, renamed]), renamed.dropsIdx);
});

// ---- the alert --------------------------------------------------------------

const NOW = Date.parse("2026-12-24T06:00:00Z");
function alerts(rows, { bots, fail = 0, failOn = null, history = [] } = {}) {
  const sent = [];
  const stamped = [];
  const stamps = { dropAlertAt: new Set(), randomAlertAt: new Set() };
  let t = NOW;
  const open = (r) => !stamps[r.guaranteed ? "dropAlertAt" : "randomAlertAt"].has(r.dropsIdx);
  const SoopCampaign = {
    find: () => ({ select: () => ({ lean: async () => rows.filter(open).map((r) => ({ dropsIdx: r.dropsIdx, giveCon: r.giveCon, createdAt: new Date(NOW - 60000) })) }) }),
    exists: async (q) => history.includes(q.gameNo),
    updateMany: async (q, u) => {
      stamped.push(...q.dropsIdx.$in);
      for (const id of q.dropsIdx.$in) stamps[Object.keys(u.$set)[0]].add(id);
    },
  };
  const a = createDropAlert({
    models: { SoopCampaign },
    campaigns: () => rows,
    bots: () => bots || [{ ...ONLY, accountIds: ["a", "b", "c"] }, { ...ALL, accountIds: ["d"] }],
    now: () => t,
    send: async (text) => {
      if (fail-- > 0) throw new Error("no");
      if (failOn && failOn.test(text)) {
        failOn = null;
        throw new Error("no");
      }
      sent.push(text);
    },
  });
  return { pass: a.pass, sent, stamped, later: (n) => (t += n) };
}

test("a known game says nothing", async () => {
  const x = alerts([camp({ gameNo: "18" })], { history: ["18"] });
  await x.pass();
  assert.deepEqual(x.sent, []);
});

test("an Overwatch event is announced once, with what is needed to get ready", async () => {
  const x = alerts([
    camp({
      gameNo: "12", title: "2026 WORLD FINALS DAY 3", live: false,
      startDate: "2026-12-30 12:30:00", endDate: "2026-12-31 06:00:00",
      itemList: ["A", "B", "C", "D", "E"].map((n, i) => ({ itemName: n, itemType: "1", giveTerm: String(30 + 60 * i) })),
    }),
  ]);
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 1);
  assert.equal(x.stamped.length, 1);
  const text = x.sent[0];
  assert.match(text, /^SOOP farm: a new Overwatch event is listed\n/);
  assert.match(text, /Starts 30 Dec, 12:30 JST \(in 6 days\), ends 31 Dec, 06:00 JST/);
  assert.match(text, /5 rewards for 4 h 30 min of watching: A, B, C, D and 1 more/);
  assert.match(text, /4 of 4 accounts will farm it/);
});

test("an event and an odd drop go out as two messages, and one failing does not lose or repeat the other", async () => {
  const rows = [camp({ gameNo: "12" }), camp({ gameNo: "902" })];
  const x = alerts(rows);
  await x.pass();
  assert.equal(x.sent.length, 2);
  assert.match(x.sent[0], /already running/);
  assert.match(x.sent[1], /need[s]? a look/);

  const y = alerts(rows, { failOn: /needs a look/ });
  await assert.rejects(y.pass());
  assert.deepEqual(y.stamped, [rows[0].dropsIdx]);
  y.later(11 * 60000);
  await y.pass();
  assert.equal(y.sent.length, 2);
  assert.equal(y.sent.filter((t) => /new Overwatch event/.test(t)).length, 1);
});

test("a renamed Overwatch drop, a blocked one and an unknown game are each said once", async () => {
  const x = alerts([camp({ title: "OWCS", gameNo: "901" }), camp({ gameNo: "12", ingameGiveYn: "Y" }), camp({ gameNo: "902" }), camp({ gameNo: null })]);
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 1);
  const text = x.sent[0];
  assert.match(text, /^SOOP farm: 4 new drops need a look/);
  assert.match(text, /under another game number\. 4 accounts of 4 will farm it/);
  assert.match(text, /no running bot can take it: it needs a linked game account/);
  assert.match(text, /A game not seen before\. 1 account of 4 will farm it/);
  assert.match(text, /Game not given/);
  assert.match(text, /starts 24 Dec, 10:00 JST/);
  assert.equal(x.stamped.length, 4);
});

test("nothing to say about an unknown game every account farms", async () => {
  const x = alerts([camp({ gameNo: "902" })], { bots: [{ ...ALL, accountIds: ["a"] }] });
  await x.pass();
  assert.deepEqual(x.sent, []);
});

test("a message Telegram did not take is tried again, after a pause", async () => {
  const x = alerts([camp({ gameNo: "902" })], { fail: 1 });
  await assert.rejects(x.pass());
  await x.pass();
  assert.equal(x.sent.length, 0);
  x.later(11 * 60000);
  await x.pass();
  assert.equal(x.sent.length, 1);
});

test("a random Overwatch event is said once, as skipped; other games' random events are not", async () => {
  const x = alerts([
    camp({ gameNo: "12", giveCon: "none", title: "OWCS 커피 드롭스", startDate: "2026-12-30 12:30:00", endDate: "2026-12-31 06:00:00", itemList: [{ itemName: "Genji skin", itemType: "1", giveTerm: "0" }] }),
    camp({ gameNo: "18", giveCon: "none" }),
    camp({ gameNo: "902", giveCon: "draw" }),
  ]);
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0], /^SOOP farm: an Overwatch event with random rewards listed\n/);
  assert.match(x.sent[0], /Starts 30 Dec, 12:30 JST \(in 6 days\), ends 31 Dec, 06:00 JST/);
  assert.match(x.sent[0], /Reward: Genji skin/);
  assert.match(x.sent[0], /The farm skips it/);
  assert.equal(x.stamped.length, 1);
});

test("a random event found by another sign, and one without items, still read well", async () => {
  const x = alerts([camp({ gameNo: null, giveCon: "draw", broadIdList: OW, itemList: [] }), camp({ gameNo: "12", giveCon: "none" })]);
  await x.pass();
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0], /^SOOP farm: 2 Overwatch events with random rewards listed/);
  assert.match(x.sent[0], /Reward: not given/);
  assert.match(x.sent[0], /The farm skips these/);
  assert.doesNotMatch(x.sent[0], /undefined|NaN|Infinity/);
});

test("a random promotion for many games is not called Overwatch; one mainly for Overwatch is", async () => {
  const cates = (...nos) => nos.map((cateNo) => ({ cateNo, cateName: cateNo }));
  const many = camp({ gameNo: "321", giveCon: "draw", title: "N커넥터 전용 드롭스 5회차", cateList: cates("00040004", "00040005", "00040058") });
  const main = camp({ gameNo: null, giveCon: "none", title: "커피 드롭스", cateList: cates("00040058", "00040005") });
  const x = alerts([many]);
  await x.pass();
  assert.deepEqual(x.sent, []);
  const y = alerts([main]);
  await y.pass();
  assert.equal(y.sent.length, 1);
  // A guaranteed drop with Overwatch anywhere in its list is still farmed.
  assert.equal(takes(ONLY, camp({ gameNo: "321", cateList: cates("00040004", "00040058") })), true);
});

test("a random event SOOP turns into a guaranteed one is announced as an event too", async () => {
  const rows = [camp({ gameNo: "12", giveCon: "none" })];
  const x = alerts(rows);
  await x.pass();
  rows[0] = { ...rows[0], giveCon: "term", guaranteed: true };
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 2);
  assert.match(x.sent[1], /a new Overwatch event is listed/);
});

test("Call of Duty is known by its number, categories and names", () => {
  assert.equal(signOf(camp({ gameNo: "445" }), "445"), "number");
  for (const cateNo of ["00040426", "00040108", "00360103"]) assert.equal(signOf(camp({ cateNo, cateName: "x" }), "445"), "category");
  for (const title of ["콜 오브 듀티: 모던 워페어 4 드롭스", "콜옵 드롭스", "Call of Duty Mobile", "워존 컵", "Warzone Cup", "블랙 옵스 7", "COD NEXT", "MW4 시즌 1"]) {
    assert.equal(signOf(camp({ title }), "445"), "name", title);
  }
  for (const title of ["DELTA FORCE RISE SERIES 2026 DAY 2", "서든어택 챔피언십 시즌2", "PUBG UNITED 2026", "code 이벤트", "OWCS 코리아"]) {
    assert.equal(signOf(camp({ title }), "445"), null, title);
  }
  // Knowing it changes nothing for the bots that run.
  assert.equal(takes(ONLY, camp({ gameNo: "445" })), false);
  assert.equal(takes(ALL, camp({ gameNo: "445" })), true);
});

test("a guaranteed Call of Duty drop is announced once, though its number is known", async () => {
  const x = alerts(
    [
      camp({
        gameNo: "445", title: "콜 오브 듀티: 모던 워페어 4 드롭스", live: false,
        startDate: "2026-12-30 12:30:00", endDate: "2026-12-31 06:00:00",
        itemList: [{ itemName: "Ghost Helmet", itemType: "1", giveTerm: "90" }],
      }),
      camp({ gameNo: "18" }),
    ],
    { history: ["445", "18"] },
  );
  await x.pass();
  await x.pass();
  assert.equal(x.sent.length, 1);
  assert.equal(x.stamped.length, 1);
  assert.match(x.sent[0], /^SOOP farm: a new Call of Duty drop is listed\n/);
  assert.match(x.sent[0], /Starts 30 Dec, 12:30 JST \(in 6 days\), ends 31 Dec, 06:00 JST/);
  assert.match(x.sent[0], /1 reward for 1 h 30 min of watching: Ghost Helmet/);
  assert.match(x.sent[0], /1 of 4 accounts will farm it/);
  assert.match(x.sent[0], /The other accounts are not set to farm Call of Duty/);
});

test("a Call of Duty drop is announced even when all or none of the accounts can farm it", async () => {
  const all = alerts([camp({ gameNo: "445" })], { bots: [{ ...ALL, accountIds: ["a"] }] });
  await all.pass();
  assert.match(all.sent[0], /1 of 1 account will farm it\.\nThe farm joins by itself\./);
  const none = alerts([camp({ gameNo: "445", ingameGiveYn: "Y", itemList: [] })]);
  await none.pass();
  assert.match(none.sent[0], /No account will farm it: it needs a linked game account/);
  assert.match(none.sent[0], /0 rewards: not given/);
  assert.doesNotMatch(none.sent[0], /undefined|NaN|Infinity/);
});

test("random Call of Duty drops and promotions for many games are not announced", async () => {
  const cateList = [{ cateNo: "00040004", cateName: "x" }, { cateNo: "00040426", cateName: "콜 오브 듀티: 모던 워페어 4" }];
  const x = alerts([camp({ gameNo: "445", giveCon: "none" }), camp({ gameNo: "321", title: "N커넥터 드롭스", cateList })], { history: ["445", "321"] });
  await x.pass();
  assert.deepEqual(x.sent, []);
});

test("an Overwatch, a Call of Duty and an odd drop go out as three messages", async () => {
  const x = alerts([camp({ gameNo: "902" }), camp({ gameNo: "445" }), camp({ gameNo: "12" })]);
  await x.pass();
  assert.deepEqual(x.sent.map((t) => /Overwatch event|Call of Duty|needs a look/.exec(t)[0]), ["Overwatch event", "Call of Duty", "needs a look"]);
});

test("no bot farms a random Overwatch event", () => {
  const c = camp({ gameNo: "12", giveCon: "none" });
  assert.equal(takes(ONLY, c), false);
  assert.equal(takes(ALL, c), false);
});

test("the Telegram filter never mutes it", () => {
  const { classify } = require("../utils/telegramFilter");
  if (typeof classify !== "function") return;
  assert.equal(classify(message([{ c: camp(), kind: "unknown", takers: 1, total: 4 }])), "pass");
  assert.equal(classify(eventMessage([{ c: camp({ gameNo: "12" }), takers: 4, total: 4 }], NOW)), "pass");
  assert.equal(classify(codMessage([{ c: camp({ gameNo: "445" }), takers: 1, total: 4 }], NOW)), "pass");
  assert.equal(classify(randomMessage([{ c: camp({ gameNo: "12", giveCon: "none" }) }], NOW)), "pass");
});
