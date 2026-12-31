const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Run = require("../models/TikTokFarmRun");
const Schedule = require("../models/TikTokFarmSchedule");
const State = require("../models/TikTokFarmState");
const { createHostGate } = require("../utils/tiktokHosts");
const { createRouter } = require("../routes/tiktokFarmRoutes");
const { checkDelay } = require("../routes/tiktokFarmShop");

const MIN = 60_000;
// Poll and answer with nothing to do, as an idle computer does.
function idlePoll(gate, account, host) {
  const r = gate.ask(account, host);
  if (r.allowed) gate.idle(account, host);
  return r.allowed;
}

test("the backup waits while the main computer is in contact, and also right after a restart", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  assert.equal(idlePoll(gate, "a", "backup"), false, "main not seen yet, but the server only just started");
  t = 3 * MIN;
  assert.equal(idlePoll(gate, "a", "main"), true);
  for (; t < 30 * MIN; t += 6000) {
    assert.equal(idlePoll(gate, "a", "main"), true);
    assert.equal(idlePoll(gate, "a", "backup"), false);
  }
});

test("the backup takes over after 4 quiet minutes; short night wake-ups do not take it back", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  idlePoll(gate, "a", "main");
  t = 4 * MIN - 1;
  assert.equal(idlePoll(gate, "a", "backup"), false);
  t = 4 * MIN;
  assert.deepEqual(gate.ask("a", "backup"), { allowed: true, changed: true });
  gate.idle("a", "backup");
  // A lid-closed MacBook wakes for ~5 s every ~5 min, all night.
  for (const from = t; t < from + 5 * 60 * MIN; t += 5000) {
    if (t % 15_000 === 0) assert.equal(idlePoll(gate, "a", "backup"), true);
    if (t % (5 * MIN) <= 5000) assert.equal(idlePoll(gate, "a", "main"), false);
  }
});

test("the main computer gets the account back after 10 steady minutes, never in the middle of a job", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  t = 5 * MIN;
  idlePoll(gate, "a", "backup");
  const back = t;
  let returned = null;
  for (; t < back + 30 * MIN && returned === null; t += 6000) {
    // The backup is on a 12-minute watch: update contacts, no polls.
    if (t - back < 12 * MIN) { if (t === back) gate.ask("a", "backup"); else gate.contact("a", "backup"); }
    else idlePoll(gate, "a", "backup");
    if (idlePoll(gate, "a", "main")) returned = t - back;
  }
  assert.ok(returned >= 12 * MIN && returned < 13 * MIN, "handed back at " + returned / MIN + " min");
  assert.equal(idlePoll(gate, "a", "backup"), false);
});

test("a backup that always finds one more thing to do still hands the account back", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  t = 5 * MIN;
  assert.equal(gate.ask("a", "backup").allowed, true);
  const back = t;
  let returned = null;
  for (; t < back + 30 * MIN && returned === null; t += 6000) {
    if (t % 12_000 === 0) gate.ask("a", "backup"); // given work every time: never idle()
    if (gate.ask("a", "main").allowed) returned = t - back;
  }
  assert.ok(returned >= 10 * MIN && returned <= 10.5 * MIN, "handed back at " + returned / MIN + " min");
  assert.equal(gate.ask("a", "backup").allowed, false);
});

test("the backup keeps an account when the main computer was steady but has just gone quiet", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  t = 5 * MIN;
  gate.ask("a", "backup"); // a long job starts
  for (const end = t + 11 * MIN; t < end; t += 6000) { gate.contact("a", "backup"); gate.ask("a", "main"); }
  t += 3 * MIN; // the lid was closed before the job ended
  gate.contact("a", "backup");
  assert.equal(gate.ask("a", "backup").allowed, true);
});

test("two polls answered at the same moment cannot both be given work", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  t = 5 * MIN;
  for (; t < 15 * MIN; t += 30_000) { idlePoll(gate, "a", "backup"); gate.contact("a", "main"); }
  t -= 1;
  assert.equal(gate.ask("a", "backup").allowed, true); // answer still being prepared
  t += 1; // and in that moment the main computer has been steady for 10 minutes
  assert.equal(gate.ask("a", "main").allowed, false);
  gate.idle("a", "backup");
  assert.equal(gate.ask("a", "main").allowed, true);
  assert.equal(gate.ask("a", "backup").allowed, false);
  gate.idle("a", "backup"); // a late answer to the old owner changes nothing
  assert.equal(gate.ask("a", "backup").allowed, false);
});

test("if the backup dies the main computer takes over without the 10-minute wait", () => {
  let t = 0;
  const gate = createHostGate({ now: () => t });
  t = 5 * MIN;
  gate.ask("a", "backup");
  t += 4 * MIN;
  assert.deepEqual(gate.ask("a", "main"), { allowed: true, changed: true });
});

test("a failed reward check backs off to a week, or to a day while it was never verified", () => {
  const hours = (n, verified) => checkDelay(n, verified) / 3600e3;
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => hours(n, true)), [1, 2, 4, 8, 16]);
  assert.equal(hours(9, true), 168);
  assert.equal(hours(500, true), 168);
  assert.equal(hours(500, false), 24);
});

test("routes: takeover, one worker per account, durable contact and no checks of expired codes", async (t) => {
  process.env.CRED_SECRET = "test-only credential encryption secret";
  const mongo = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connect(mongo.getUri());
  await Promise.all([Run.init(), Schedule.init(), State.init()]);
  let clock = Date.now();
  const key = "fixture worker key for the backup computer tests";
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (req.headers["x-test-admin"]) req.session = { admin: { role: "superadmin", tfa: true } }; next(); });
  app.use(createRouter({ now: () => clock, workerKey: () => key }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  async function call(route, body, admin = false) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tiktok-farm/${route}`, { method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(admin ? { "x-test-admin": "1" } : { authorization: "Bearer " + key }) },
      ...(body && { body: JSON.stringify(body) }) });
    return { status: response.status, ...await response.json() };
  }
  const account = "tiktok-01", ask = { account, scanCapable: true, stockCapable: true, apiRoute: "mac" };
  const main = () => call("worker/poll", ask), backup = () => call("worker/backup-poll", { ...ask, host: "backup" });
  const event = { accounts: [account], campaign: "123", room: "456", task: "789" };

  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/tiktok-farm/worker/backup-poll`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(ask) })).status, 401);
  assert.equal((await main()).standby, undefined);
  assert.equal((await backup()).standby, true);

  // The main computer starts a watch, then falls asleep in the middle of it.
  assert.equal((await call("start", event, true)).results[0].queued, true);
  assert.equal((await backup()).job, null, "a queued run is not for the standby computer");
  const job = (await main()).job;
  assert.equal(job.account, account);
  clock += 2 * MIN;
  assert.equal((await call("worker/update", { id: job.id, lease: job.lease, phase: "watching", seconds: 90 })).status, 200);
  clock += 3 * MIN;
  assert.equal((await backup()).standby, true, "3 minutes of silence is not enough");
  clock += MIN;
  assert.equal((await backup()).standby, undefined, "taken over");
  // Waking up again, the old watch cannot continue or claim.
  assert.equal((await call("worker/update", { id: job.id, lease: job.lease, phase: "claiming", seconds: 300 })).status, 409);
  assert.equal((await main()).standby, true);
  await call("state", undefined, true);
  assert.equal((await Run.findById(job.id).lean()).state, "failed");

  // The backup farms; the main computer, awake for a long time, waits for it.
  assert.equal((await call("start", event, true)).results[0].queued, true);
  assert.equal((await main()).job, null);
  const second = (await backup()).job;
  assert.equal(second.id, job.id);
  for (let n = 0; n < 12; n++) {
    clock += MIN;
    assert.equal((await call("worker/update", { id: second.id, lease: second.lease, phase: "watching", seconds: 60 * n, host: "backup" })).status, 200);
    assert.equal((await main()).standby, true, "minute " + n);
  }
  assert.equal((await call("worker/update", { id: second.id, lease: second.lease, phase: "claiming", seconds: 800, host: "backup" })).status, 200);
  assert.equal((await call("worker/update", { id: second.id, lease: second.lease, status: "completed", seconds: 800, code: "FIXTURE-CODE-1", host: "backup" })).status, 200);
  const after = await backup();
  assert.deepEqual([after.standby, after.stock], [true, undefined], "handed back when the backup asks for its next job");
  assert.equal((await main()).stock.account, account, "the main computer carries on with the new reward");
  assert.equal((await backup()).standby, true);

  const state = await call("state", undefined, true);
  assert.deepEqual(state.computers.map((c) => [c.host, c.online, c.working]), [["main", true, 1], ["backup", true, 0]]);
  const saved = await State.findOne({ key: "host:backup" }).lean();
  assert.ok(saved.at && saved.data.accounts[account]);

  // Re-checks: an expired code is never asked for, a failing one backs off.
  await Run.updateMany({}, { $set: { rewardNextCheckAt: new Date(clock - 1), reward: { useBy: clock - 1 } } });
  assert.equal((await main()).stock, undefined);
  await Run.updateMany({}, { $set: { reward: { useBy: clock + 30 * 86400e3 } } });
  for (const hours of [1, 2, 4]) {
    const stock = (await main()).stock;
    assert.equal(stock.account, account);
    assert.equal((await call("worker/stock", { id: stock.id, account, codeHash: stock.codeHash, error: "failed" })).status, 200);
    const row = await Run.findById(stock.id).lean();
    assert.equal(+row.rewardNextCheckAt - clock, hours * 3600e3);
    assert.equal((await main()).stock, undefined);
    clock += hours * 3600e3;
  }

  // A retired account stays out of reach of both computers.
  await Schedule.updateOne({ account: "tiktok-05" }, { $set: { retiredAt: new Date() } }, { upsert: true });
  assert.equal((await call("worker/backup-poll", { ...ask, account: "tiktok-05", host: "backup" })).retired, true);
});
