const assert = require("node:assert/strict");
const test = require("node:test");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Run = require("../models/TikTokFarmRun");
const Schedule = require("../models/TikTokFarmSchedule");
const State = require("../models/TikTokFarmState");
const { createFarmAlert } = require("../utils/tiktokFarmAlert");

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const reward = (over = {}) => ({ campaign: "11", task: "22", gameId: "99", gameName: "New Game", giftId: "33", name: "Gift", needAuth: false,
  campaignStartAt: Date.now() - DAY, campaignEndAt: Date.now() + 20 * DAY, useBy: Date.now() + 20 * DAY, redeemType: 1, redeemUrl: "", instructions: "Redeem in game",
  items: [{ name: "Gold", count: 5 }], image: "", verifiedAt: Date.now(), ...over });

test("alerts: once each, again only after a failed send, and a message when it is over", async (t) => {
  const mongo = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connect(mongo.getUri());
  await Promise.all([Run.init(), Schedule.init(), State.init()]);
  let clock = Date.now(), broken = false, sent = [];
  const make = () => createFarmAlert({ now: () => clock, upSince: clock - DAY, send: async (text) => { if (broken) throw new Error("telegram down"); sent.push(text); } });
  let alert = make();
  const pass = async () => { sent = []; await alert.runOnce().catch((e) => { if (!broken) throw e; }); return sent; };
  const accounts = ["tiktok-01", "tiktok-02"];
  const alive = async (extra = {}) => {
    for (const account of accounts) await Schedule.updateOne({ account }, { $set: { enabled: true, lastHeartbeatAt: new Date(clock), lastResult: "Scan incomplete", "lastCatalog.updatedAt": clock, ...extra[account] } }, { upsert: true });
    for (const host of ["main", "backup"]) await State.updateOne({ key: "host:" + host }, { $set: { at: new Date(clock), "data.accounts": Object.fromEntries(accounts.map((a) => [a, clock])) } }, { upsert: true });
  };
  await Schedule.create({ account: "tiktok-05", enabled: false, retiredAt: new Date(), lastResult: "Sign-in check needed" });

  await alive();
  assert.deepEqual(await pass(), [], "a healthy farm is silent, retired accounts are ignored");

  // Stopped, with Telegram down for the first try.
  clock += 16 * MIN;
  broken = true;
  assert.deepEqual(await pass(), []);
  broken = false;
  assert.match((await pass()).join(), /TikTok farm has stopped/);
  alert = make(); // a restart repeats nothing
  assert.deepEqual(await pass(), []);
  clock += HOUR;
  assert.equal((await pass()).filter((m) => /stopped|answering/.test(m)).length, 0);
  await alive();
  const back = await pass();
  assert.ok(back.includes("✅ TikTok farm is working again."));
  assert.ok(!back.some((m) => /account/.test(m)), back.join("\n"));
  assert.deepEqual(await pass(), []);

  // A server that has just started does not call old silence a stop.
  clock += 5 * HOUR;
  const young = createFarmAlert({ now: () => clock, upSince: clock - 4 * MIN, send: async (text) => sent.push(text) });
  sent = []; await young.runOnce(); assert.deepEqual(sent, []);

  // Signed out: a scan in progress neither clears nor repeats it.
  const out = { "tiktok-02": { lastResult: "Sign-in check needed" } };
  await alive(out); assert.deepEqual(await pass(), []);
  clock += 30 * MIN; await alive(out);
  assert.match((await pass()).join(), /account 02 is signed out/);
  clock += 5 * MIN; await alive({ "tiktok-02": { lastResult: "Scan started" } });
  assert.deepEqual(await pass(), []);
  await alive(); assert.deepEqual(await pass(), ["✅ TikTok farm: account 02 is signed in again."]);

  // The backup goes quiet, and one account is missing on it.
  clock += 2 * HOUR; await alive();
  await State.updateOne({ key: "host:backup" }, { $set: { at: new Date(clock - 70 * MIN) } });
  assert.match((await pass()).join(), /backup MacBook Air M1 has been silent/);
  await alive(); assert.deepEqual(await pass(), ["✅ TikTok farm: the backup MacBook Air M1 is ready again."]);
  await State.updateOne({ key: "host:backup" }, { $unset: { "data.accounts.tiktok-02": 1 } });
  assert.deepEqual(await pass(), []);
  clock += 61 * MIN; await alive(); await State.updateOne({ key: "host:backup" }, { $unset: { "data.accounts.tiktok-02": 1 } });
  assert.match((await pass()).join(), /account 02 is not on the backup/);
  await alive(); await pass();

  // Rewards nobody has checked: one list, then one reminder near the end.
  const add = (n, r) => Run.create({ account: "tiktok-0" + n, campaign: "11", room: "1", task: "22", batch: "b", active: false, state: "completed", code: "x" + n, reward: r });
  const useBy = clock + 10 * DAY;
  await add(1, reward({ useBy })); await add(2, reward({ useBy }));
  await Run.create({ account: "tiktok-01", campaign: "77", room: "1", task: "78", batch: "b", active: false, state: "completed", code: "y", reward: reward({ campaign: "77", task: "78", useBy: clock + 12 * HOUR }) });
  assert.deepEqual(await pass(), []);
  clock += 31 * MIN; await alive();
  const review = await pass();
  assert.equal(review.length, 1);
  assert.match(review[0], /New Game: 2 codes \(5x Gold\)/);
  assert.ok(!/x1|x2/.test(review[0]), "no code text in a message");
  assert.deepEqual(await pass(), []);
  clock += 6 * DAY; await alive();
  assert.match((await pass()).join(), /almost too late/);
  assert.deepEqual(await pass(), []);

  // An unclear claim.
  await Run.create({ account: "tiktok-01", campaign: "5", room: "1", task: "6", batch: "b", active: false, state: "review", eventName: "Some event" });
  assert.match((await pass()).join(), /1 claim ended without a clear answer[\s\S]*Some event/);
  assert.deepEqual(await pass(), []);
  assert.ok((await State.findOne({ key: "alert-pass" }).lean()).at);
});

test("the system health row says the same as the messages", async () => {
  const health = require("../utils/systemHealth");
  const alert = require("../utils/tiktokFarmAlert");
  const now = new Date();
  const run = async (problems, passAt = now) => (await health.runAll({ now: () => now, only: ["tiktok.farm"], deps: {
    tiktokAlert: { ...alert, farmAlert: () => ({ look: async () => ({ problems }) }) },
    TikTokFarmState: { findOne: () => ({ lean: async () => ({ at: passAt }) }) },
  } })).checks.find((c) => c.id === "tiktok.farm");
  assert.deepEqual([(await run([])).status, (await run([])).measured], ["ok", 0]);
  const stopped = await run([{ key: "stopped", text: "⚠️ TikTok farm has stopped.\nFix: x" }]);
  assert.deepEqual([stopped.status, stopped.summary], ["fail", "⚠️ TikTok farm has stopped."]);
  assert.equal((await run([{ key: "reward:1", group: "reward", entry: "• New Game" }])).status, "warn");
  assert.equal((await run([], new Date(+now - HOUR))).status, "warn", "a dead alert loop is not a green tick");
});
