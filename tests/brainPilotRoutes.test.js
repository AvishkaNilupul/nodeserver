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
  const brainRow = (g, br) => DemandBrainRow.create({ run: new mongoose.Types.ObjectId(), at: new Date(Date.now() - 20 * 60000), k: normGame(g), g, f: "claim", br });
  await brainRow("Albion Online", { c: "farm", t: 15, b: "own", w: 2.02 });
  await brainRow("Marvel Rivals", { c: "farm", t: 13, b: "own", w: 1.56 });
  await brainRow("NBA 2K27", { c: "farm", t: 12, b: "own", w: 1.09 });
  await brainRow("Plants on Fire", { c: "skip", t: 0, b: "none", w: 0.16 });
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

test("only a superadmin can read or switch the pilot", async () => {
  session = {};
  assert.equal((await get()).status, 401);
  assert.equal((await post({ enabled: true })).status, 401);
  session = { admin: { id: "helper", role: "admin" } };
  assert.equal((await post({ enabled: true })).status, 403);
  session = { admin: { id: "owner1", role: "superadmin" } };
  assert.equal(settings.getAutoFarm().brainPilot.enabled, false, "nothing was switched");
});

test("the game list: no-claim games and names the brain does not know are refused", async () => {
  let r = await post({ games: ["Albion Online", "Overwatch 2"] });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /No-claim games .*Overwatch 2/);
  r = await post({ games: ["Albion Onlin"] });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /no verdict in the last 24 h for: Albion Onlin/);
  r = await post({ games: Array.from({ length: 21 }, (_, i) => "G" + i) });
  assert.equal(r.status, 400);
  r = await post({ maxAgeMin: 10 });
  assert.equal(r.status, 400);
  assert.deepEqual(settings.getAutoFarm().brainPilot.games, [], "a refused request changes nothing");
});

test("listing games while off stamps no start; switching on stamps every game and the pilot", async () => {
  let r = await post({ games: "Albion Online\nMarvel Rivals\n\nalbion online" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.brainPilot.games, ["Albion Online", "Marvel Rivals"], "deduped by the brain's key");
  assert.equal(r.body.brainPilot.enabled, false);
  assert.deepEqual(r.body.brainPilot.started, {});
  r = await post({ enabled: true });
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
  // every change is audited with who made it (the audit write is best-effort and not awaited by
  // setAutoFarm, so wait for it rather than read it once)
  let ev = [];
  for (let i = 0; i < 50 && ev.length < 5; i++) {
    ev = await SystemEvent.find({ action: "settings_changed", subject: /brainPilot/ }).lean();
    if (ev.length < 5) await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(ev.length >= 5, "5 audited changes, saw " + ev.length);
  assert.ok(ev.every((e) => e.actor === "admin:owner1"));
});

test("the read-out: verdict, stock, gap, the last decision and before/since per game", async () => {
  await post({ games: ["Albion Online", "Plants on Fire"], enabled: true });
  for (let i = 0; i < 3; i++) {
    await DropLog.create({ account: new mongoose.Types.ObjectId(), benefitId: "ab" + i, login: "alb" + i, game: "Albion Online" });
  }
  await AutoFarmTask.create({ game: "Albion Online", campaignId: "a1", decision: "reuse_existing", status: "active", assignedAccounts: ["alb0", "alb1", "alb2", "fresh9"], decidedAt: new Date(), reason: "Recurring … Farm brain (pilot): …", decisionInputs: { version: 1, brain: { pilot: true, c: "farm", t: 15 } } });
  await PoolUsageEvent.create({ game: "Albion Online", event: "claimed", at: new Date(Date.now() - 3 * 864e5), username: "x" });
  const r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.body.enabled, true);
  const [albion, pof] = r.body.rows;
  assert.equal(albion.active, true);
  assert.equal(albion.verdict.t, 15);
  assert.deepEqual([albion.stock.holders, albion.stock.inFlight, albion.stock.stock, albion.gap], [3, 1, 4, 11]);
  assert.equal(albion.lastDecision.decision, "reuse_existing");
  assert.equal(albion.lastDecision.byBrain, true);
  assert.equal(albion.activity.before.claimed, 1, "the claim 3 days before the pilot started");
  assert.equal(albion.activity.since.claimed, 0);
  assert.equal(pof.verdict.c, "skip");
  assert.equal(pof.gap, 0);
  assert.equal(pof.stock, null, "a skip needs no stock read");
});
