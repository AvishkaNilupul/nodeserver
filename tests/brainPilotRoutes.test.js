// The live pilot's switch and read-out (routes/autoFarmRoutes.js, docs/BRAIN-PILOT.md §7): the real
// route file on an in-memory Mongo behind a stub superadmin session, with settings written to a temp
// file (SETTINGS_FILE) so the real utils/settings.json is never touched.
/* global fetch */
process.env.TG_TOKEN = "";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-pilot-routes-"));
process.env.SETTINGS_FILE = path.join(tmpDir, "settings.json");

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const AutoFarmTask = require("../models/AutoFarmTask");
const BotAccount = require("../models/BotAccount");
const DemandBrainRow = require("../models/DemandBrainRow");
const DropLog = require("../models/DropLog");
const PoolUsageEvent = require("../models/PoolUsageEvent");
const SystemEvent = require("../models/SystemEvent");
const settings = require("../utils/settings");
const { normGame } = require("../utils/priceTracker/setIdentity");

let mem;
let server;
let base;
let session = { admin: { id: "owner1", role: "superadmin" } };
const brainRow = (g, br, at = new Date(Date.now() - 20 * 60000)) =>
  DemandBrainRow.create({ run: new mongoose.Types.ObjectId(), at, k: normGame(g), g, f: "claim", live: true, br });

test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("brainpilotroutes"));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = session;
    next();
  });
  app.use(require("../routes/autoFarmRoutes"));
  await new Promise((r) => {
    server = app.listen(0, "127.0.0.1", r);
  });
  base = "http://127.0.0.1:" + server.address().port;
  await brainRow("Albion Online", { c: "farm", t: 15, b: "own", w: 2.02 });
  await brainRow("Marvel Rivals", { c: "farm", t: 13, b: "own", w: 1.56 });
  await brainRow("NBA 2K27", { c: "farm", t: 12, b: "own", w: 1.09 });
  await brainRow("Plants on Fire", { c: "skip", t: 0, b: "none", w: 0.16 });
  await brainRow("Warhammer 40,000: Darktide", { c: "farm", t: 12, b: "own", w: 1 });
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  if (mem) await mem.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.SETTINGS_FILE;
});

const post = (body) =>
  fetch(base + "/auto-farm/brain-pilot", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const get = () => fetch(base + "/auto-farm/brain-pilot", { headers: { Accept: "application/json" } }).then(async (r) => ({ status: r.status, body: await r.json() }));
const pilot = () => settings.getAutoFarm().brainPilot;

test("only a superadmin can read or switch the pilot", async () => {
  session = {};
  assert.equal((await get()).status, 401);
  assert.equal((await post({ enabled: true })).status, 401);
  session = { admin: { id: "helper", role: "admin" } };
  assert.equal((await post({ enabled: true })).status, 403);
  session = { admin: { id: "owner1", role: "superadmin" } };
  assert.equal(pilot().enabled, false, "nothing was switched");
});

test("the game list: no-claim games, unknown names and more than 20 games are refused", async () => {
  let r = await post({ games: ["Albion Online", "Overwatch 2"] });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /No-claim games .*Overwatch 2/);
  r = await post({ games: ["Albion Onlin"] });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /no verdict in the last 24 h for: Albion Onlin/);
  // 21 games the brain DOES know: only the cap can refuse them
  const many = [];
  for (let i = 0; i < 21; i++) {
    many.push("Cap Game " + i);
    await brainRow("Cap Game " + i, { c: "farm", t: 12, b: "own", w: 1 });
  }
  r = await post({ games: many });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /At most 20 pilot games/);
  assert.equal((await post({ games: many.slice(0, 20) })).status, 200, "20 is allowed");
  await post({ games: [] });
  r = await post({ maxAgeMin: 10 });
  assert.equal(r.status, 400);
  assert.deepEqual(pilot().games, [], "a refused request changes nothing");
});

test("games are stored under the brain's own name, one per line — a comma in a name is not a separator", async () => {
  // typed by hand in lower case, with a duplicate under another casing and a name holding a comma
  let r = await post({ games: "albion online\nMARVEL RIVALS\n\nAlbion Online\nwarhammer 40,000: darktide" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.brainPilot.games, ["Albion Online", "Marvel Rivals", "Warhammer 40,000: Darktide"], "the brain's spelling, which the drop log and the tasks use");
  // a listed game whose brain rows aged out stays editable around: only a NEW name must be known
  await DemandBrainRow.updateMany({ k: normGame("Marvel Rivals") }, { $set: { at: new Date(Date.now() - 3 * 864e5) } });
  r = await post({ games: ["Albion Online", "Marvel Rivals", "NBA 2K27"] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.brainPilot.games, ["Albion Online", "Marvel Rivals", "NBA 2K27"]);
  await brainRow("Marvel Rivals", { c: "farm", t: 13, b: "own", w: 1.56 });
  await post({ games: ["Albion Online", "Marvel Rivals"] });
});

test("listing games while off stamps no start; switching on stamps every game and the pilot", async () => {
  assert.equal(pilot().enabled, false);
  assert.deepEqual(pilot().started, {});
  let r = await post({ enabled: true });
  assert.equal(r.body.brainPilot.enabled, true);
  const s1 = r.body.brainPilot.started;
  assert.ok(s1["albion online"] && s1["marvel rivals"], "both games start now");
  assert.equal(r.body.brainPilot.since, s1["albion online"]);
  // a game joining later gets its own start; the others keep theirs
  await new Promise((res) => setTimeout(res, 5));
  r = await post({ games: ["Albion Online", "Marvel Rivals", "NBA 2K27"] });
  const s2 = r.body.brainPilot.started;
  assert.equal(s2["albion online"], s1["albion online"]);
  assert.ok(s2["nba 2k27"] > s1["albion online"]);
  // a game leaving loses its start
  r = await post({ games: ["Albion Online", "NBA 2K27"] });
  assert.equal(r.body.brainPilot.started["marvel rivals"], undefined);
  // off keeps the starts; back on restamps them all (an off period is not pilot time)
  r = await post({ enabled: false });
  assert.equal(r.body.brainPilot.enabled, false);
  assert.equal(r.body.brainPilot.started["albion online"], s1["albion online"]);
  await new Promise((res) => setTimeout(res, 5));
  r = await post({ enabled: true });
  assert.ok(r.body.brainPilot.started["albion online"] > s1["albion online"]);
  // every change is audited with who made it (the audit write is best-effort and not awaited, so
  // wait for it rather than read it once)
  let ev = [];
  for (let i = 0; i < 50 && ev.length < 5; i++) {
    ev = await SystemEvent.find({ action: "settings_changed", subject: /brainPilot/ }).lean();
    if (ev.length < 5) await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(ev.length >= 5, "5 audited changes, saw " + ev.length);
  assert.ok(ev.every((e) => e.actor === "admin:owner1"));
});

test("a switch and a list save landing together both hold", async () => {
  await post({ enabled: false, games: ["Albion Online"] });
  for (let round = 0; round < 5; round++) {
    await post({ enabled: false, games: ["Albion Online"] });
    const [a, b] = await Promise.all([post({ enabled: true }), post({ games: ["Albion Online", "NBA 2K27"] })]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(pilot().enabled, true, "round " + round + ": the switch survived the list save");
    assert.deepEqual(pilot().games, ["Albion Online", "NBA 2K27"], "round " + round + ": the list survived the switch");
  }
});

test("the read-out: verdict, the engine's stock, the gap, the last decision and before/since per game", async () => {
  await post({ games: ["Albion Online", "Plants on Fire"], enabled: true });
  for (let i = 0; i < 3; i++) {
    const acc = await BotAccount.create({ login: "alb" + i, clientSecret: "tok-alb" + i, credPassword: "x", lastScanStatus: "ok" });
    await DropLog.create({ account: acc._id, benefitId: "ab" + i, login: "alb" + i, game: "Albion Online" });
  }
  // a suspended holder is not stock, on the page as in the engine
  const dead = await BotAccount.create({ login: "albdead", clientSecret: "tok-albdead", credPassword: "x", lastScanStatus: "suspended" });
  await DropLog.create({ account: dead._id, benefitId: "abdead", login: "albdead", game: "Albion Online" });
  await AutoFarmTask.create({ game: "Albion Online", campaignId: "a1", decision: "reuse_existing", status: "active", assignedAccounts: ["alb0", "alb1", "alb2", "albdead", "fresh9"], decidedAt: new Date(), reason: "Recurring … Farm brain (pilot): …", decisionInputs: { version: 1, brain: { pilot: true, c: "farm", t: 15, stock: 4, gap: 11 } } });
  await PoolUsageEvent.create({ game: "Albion Online", event: "claimed", at: new Date(Date.now() - 3 * 864e5), username: "x" });
  const r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.body.enabled, true);
  assert.equal(r.body.error, null);
  const [albion, pof] = r.body.rows;
  assert.equal(albion.active, true);
  assert.equal(albion.verdict.t, 15);
  assert.deepEqual([albion.stock.holders, albion.stock.inFlight, albion.stock.unusable, albion.stock.stock, albion.gap], [3, 1, 1, 4, 11]);
  assert.equal(albion.lastDecision.decision, "reuse_existing");
  assert.equal(albion.lastDecision.byBrain, true);
  assert.deepEqual([albion.lastDecision.brain.stock, albion.lastDecision.brain.gap], [4, 11], "what the engine counted when it decided");
  assert.equal(albion.activity.before.claimed, 1, "the claim 3 days before the pilot started");
  assert.equal(albion.activity.since.claimed, 0);
  assert.equal(pof.verdict.c, "skip");
  assert.equal(pof.gap, 0);
  assert.equal(pof.stock, null, "a skip needs no stock read");
});

test("the switch and the list always come back, even when the read-out's queries fail", async () => {
  const realFind = AutoFarmTask.findOne;
  const realCount = PoolUsageEvent.countDocuments;
  try {
    // one row's history query fails: that row says so, the rest and the switch are intact
    PoolUsageEvent.countDocuments = () => {
      throw new Error("pool usage down");
    };
    let r = await get();
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(r.body.enabled, true);
    assert.deepEqual(r.body.games, ["Albion Online", "Plants on Fire"]);
    assert.match(r.body.rows[0].error, /pool usage down/);
    assert.equal(r.body.rows[0].verdict.t, 15, "the row still shows what it could read");
    // the whole read-out fails: still a 200 with the switch state and the list
    PoolUsageEvent.countDocuments = realCount;
    const autoFarmer = require("../utils/autoFarmer");
    const realOwned = autoFarmer.ownedAccounts;
    autoFarmer.ownedAccounts = async () => {
      throw new Error("tasks unreadable");
    };
    try {
      r = await get();
    } finally {
      autoFarmer.ownedAccounts = realOwned;
    }
    assert.equal(r.status, 200);
    assert.equal(r.body.enabled, true);
    assert.deepEqual(r.body.games, ["Albion Online", "Plants on Fire"]);
    assert.match(r.body.error, /tasks unreadable/);
    assert.deepEqual(r.body.rows, []);
    // and the OFF switch works regardless
    const off = await post({ enabled: false });
    assert.equal(off.body.brainPilot.enabled, false);
  } finally {
    AutoFarmTask.findOne = realFind;
    PoolUsageEvent.countDocuments = realCount;
  }
});

test("while the pilot is off the page says what the brain WOULD add, and shows no start", async () => {
  const r = await get();
  assert.equal(r.body.enabled, false);
  assert.equal(r.body.since, null, "not 'on since' while it is off");
  const albion = r.body.rows[0];
  assert.equal(albion.active, false);
  assert.equal(albion.gap, null);
  assert.equal(albion.wouldAdd, 11);
  assert.equal(albion.started, null);
  assert.equal(albion.activity, undefined);
});
