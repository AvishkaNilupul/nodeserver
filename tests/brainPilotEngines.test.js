// The farm brain's live pilot end to end (docs/BRAIN-PILOT.md): the lane's decide step, the legacy
// engine's processCampaign, the backfill sweep, the +3 refill ratchet and the replay — each on a real
// in-memory Mongo, with the brain's verdict as a logged DemandBrainRow and the stock as real DropLog /
// AutoFarmTask rows. The farm host is a temp directory and container creation is stubbed, so no test
// touches a host or a marketplace.
process.env.TG_TOKEN = "";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const AutoFarmTask = require("../models/AutoFarmTask");
const AutoFarmEvent = require("../models/AutoFarmEvent");
const AvailableAccount = require("../models/AvailableAccount");
const MarketResearch = require("../models/MarketResearch");
const DemandBrainRow = require("../models/DemandBrainRow");
const DropLog = require("../models/DropLog");
const DropSet = require("../models/DropSet");
const BotAccount = require("../models/BotAccount");
const DemandBrainRun = require("../models/DemandBrainRun");
const FarmJob = require("../models/FarmJob");
const hosts = require("../utils/botHosts");
const botFactory = require("../utils/botFactory");
const autoFarmer = require("../utils/autoFarmer");
const autoLister = require("../utils/autoLister");
const decideStep = require("../utils/farm2/steps/decide");
const { BudgetCycle } = require("../utils/farm2/budget");
const replay = require("../utils/farm2/replay");
const inputsMod = require("../utils/decisionInputs");
const settings = require("../utils/settings");
const brainPilot = require("../utils/brainPilot");
const { normGame } = require("../utils/priceTracker/setIdentity");

let mem;
let tmpDir;
const created = [];
const orig = { getAutoFarm: settings.getAutoFarm, resolveHost: hosts.resolveHost, createBot: botFactory.createBot, startContainer: botFactory.startContainer };
const startedContainers = [];
const HOST = { id: "tmp", label: "Tmp host", transport: "local", runtime: "docker", dir: "" };

const hoursFromNow = (h) => new Date(Date.now() + h * 3600000);
const minsAgo = (m) => new Date(Date.now() - m * 60000);

// The auto-farm settings every internal read sees (settings.getAutoFarm is pointed here).
let AF = null;
function baseAf(pilot) {
  return {
    ...orig.getAutoFarm.call(settings),
    enabled: true,
    dryRun: false,
    hostId: "tmp",
    consolidate: false,
    probeColdStart: false,
    minHoursLeft: 12,
    maxPerGame: 30,
    maxAutoBots: 20,
    accountsPerBot: 10,
    poolReserve: 0,
    pristineReserve: 0,
    hostMinFreeMb: 0,
    perMarketStock: 3,
    platiCategoryId: "",
    forceGames: [],
    reuseOnlyGames: [],
    noClaimGames: ["overwatch", "rainbow six", "call of duty"],
    brainPilot: pilot || { enabled: false, games: [] },
  };
}
const pilotOn = (games, extra = {}) => baseAf({ enabled: true, games, maxAgeMin: 150, ...extra });

test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("brainpilot"));
  await FarmJob.init();
  await AutoFarmTask.init();
  await AvailableAccount.init();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-pilot-"));
  HOST.dir = tmpDir;
  AF = baseAf();
  settings.getAutoFarm = () => AF;
  hosts.resolveHost = (id) => (String(id) === "tmp" ? HOST : orig.resolveHost(id));
  // A reuse "restarts" its warm bots: recorded, never a real docker call.
  botFactory.startContainer = async (host, container) => {
    startedContainers.push(container);
  };
  botFactory.createBot = async (host, batch, game) => {
    created.push({ game, accounts: batch.map((a) => a.username) });
    return { host: host.id, file: "config_" + created.length + ".json", container: "twitchbotx" + (900 + created.length), config: {}, startError: "" };
  };
});

test.after(async () => {
  settings.getAutoFarm = orig.getAutoFarm;
  hosts.resolveHost = orig.resolveHost;
  botFactory.createBot = orig.createBot;
  botFactory.startContainer = orig.startContainer;
  brainPilot._reset();
  await mongoose.disconnect();
  if (mem) await mem.stop();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

async function reset(game) {
  await Promise.all([
    AutoFarmTask.deleteMany({ game }),
    MarketResearch.deleteMany({ game }),
    DemandBrainRow.deleteMany({ k: normGame(game) }),
    DropLog.deleteMany({ game }),
  ]);
  brainPilot._reset();
}
async function research(game, demandScore, sellers = 8) {
  // Fresh, so a live decision's freshResearchForGame does not try a market re-scan.
  await MarketResearch.create({ game, demandScore, sellers, scannedAt: new Date() });
}
async function brainSays(game, br, at = minsAgo(20), { live = true, run = new mongoose.Types.ObjectId() } = {}) {
  await DemandBrainRow.create({ run, at, k: normGame(game), g: game, f: "claim", live, br });
}
// `n` unsold holders of the game's drops, named prefix0..prefixN-1: a deliverable account record
// (a password, a live token) and one free drop of the game each.
async function holders(game, n, prefix = "h") {
  const out = [];
  for (let i = 0; i < n; i++) {
    const login = prefix + i;
    out.push(login);
    const acc = await BotAccount.create({ login, clientSecret: "tok-" + game + "-" + login, credPassword: "x", lastScanStatus: "ok" });
    await DropLog.create({ account: acc._id, benefitId: game + ":" + login, login, game, connected: false, soldAt: null });
  }
  return out;
}
const ctxFor = (owned) => ({
  host: HOST,
  hostOnline: true,
  farmMap: { map: new Map(), wildcard: new Set(), logins: new Set() },
  owned: new Set(owned),
  archiveHolders: null,
});
function cycleFor(game, accounts = 40) {
  const c = new BudgetCycle({ accounts, seats: 40, containers: 4, perGameCap: 60 });
  c.allocate([{ key: settings.normGameName(game), want: accounts, weight: 1 }]);
  return c;
}
async function decide(game, { campaignId = "c1", endAt = hoursFromNow(72), startAt, owned = [], hostCache = new Map(), cycle } = {}) {
  return decideStep.decideCampaign({
    campaign: { game, campaignId, name: "Weekly " + campaignId, endAt, ...(startAt ? { startAt } : {}) },
    lane: { game, gameKey: settings.normGameName(game), mode: "live" },
    cycle: cycle || cycleFor(game),
    af: AF,
    shadow: false,
    hostCache,
    ctx: ctxFor(owned),
  });
}
const strip = (v) => ({ ...v, decisionInputs: v.decisionInputs ? { ...v.decisionInputs, at: null } : v.decisionInputs });

/* ======================================= the lane ======================================= */

test("pilot off, or the game not listed: the lane decides exactly as before", async () => {
  const game = "Pilot Untouched Game";
  await reset(game);
  await research(game, 90);
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0 });
  const endAt = hoursFromNow(72);
  AF = baseAf();
  const before = strip(await decide(game, { endAt }));
  AF = baseAf({ enabled: false, games: [game] });
  const off = strip(await decide(game, { endAt }));
  AF = pilotOn(["Some Other Game"]);
  const other = strip(await decide(game, { endAt }));
  assert.equal(before.decision, "farm", "the old rule farms a proven seller");
  assert.deepEqual(off, before, "pilot off: byte-for-byte the old verdict");
  assert.deepEqual(other, before, "not a pilot game: the old verdict");
  assert.equal(before.decisionInputs.brain, undefined, "no pilot record on a non-pilot row");
});

test("brain farm below its target: the lane farms only the gap and records why", async () => {
  const game = "Pilot Gap Game";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 5);
  AF = baseAf();
  const old = await decide(game, { owned });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2.02 });
  const v = await decide(game, { owned });
  assert.equal(old.decision, "farm");
  assert.equal(old.plannedAccounts, 25, "the old rule: 30 − 5 holders");
  assert.equal(v.decision, "farm");
  assert.equal(v.plannedAccounts, 10, "the brain: 15 − 5 in stock");
  assert.equal(v.targetAccounts, 10, "the row records this campaign's share; the brain's 15 is in decisionInputs.brain.t");
  assert.equal(v.wouldFarm, true);
  assert.match(v.reason, /^Farm brain \(pilot\): sells about 2\.02 a week → keep 15 in stock; 5 in stock \(5 unsold \+ 0 farming now\) → farm 10 more\./);
  assert.deepEqual(
    (({ pilot, c, t, holders: h, inFlight, stock, gap }) => ({ pilot, c, t, h, inFlight, stock, gap }))(v.decisionInputs.brain),
    { pilot: true, c: "farm", t: 15, h: 5, inFlight: 0, stock: 5, gap: 10 },
  );
  assert.equal(inputsMod.isRecordedInputs(v.decisionInputs), true, "still a recognised snapshot");
});

test("stock at or above the brain's target: skip_already_covered, in the brain's numbers", async () => {
  const game = "Pilot Covered Game";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 20);
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const v = await decide(game, { owned });
  assert.equal(v.decision, "skip_already_covered");
  assert.equal(v.wouldFarm, false);
  assert.equal(v.targetAccounts, 0);
  assert.match(v.reason, /keep 15 in stock; 20 in stock \(20 unsold \+ 0 farming now\) — nothing to add\./);
  assert.equal(v.decisionInputs.brain.gap, 0);
});

test("accounts farming the game now are stock too: an active task's fresh accounts close the gap", async () => {
  const game = "Pilot InFlight Game";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 5);
  const fresh = ["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7"];
  await AutoFarmTask.create({ game, campaignId: "running", decision: "farm", status: "active", assignedAccounts: fresh.concat(["h0"]), executedAt: new Date() });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const v = await decide(game, { owned: owned.concat(fresh) });
  assert.equal(v.decisionInputs.brain.holders, 5);
  assert.equal(v.decisionInputs.brain.inFlight, 8, "h0 holds a drop already and is counted once, as a holder");
  assert.equal(v.plannedAccounts, 2);
});

test("the brain's skip overrides a proven seller, and no warm bot is restarted after it", async () => {
  const game = "Pilot Skip Game";
  await reset(game);
  await research(game, 90);
  await AutoFarmTask.create({ game, campaignId: "old", decision: "farm", status: "completed", assignedAccounts: ["w1"], bots: [{ host: "tmp", file: "config_1.json", container: "bot1" }] });
  AF = pilotOn([game]);
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0.16 });
  const hostCache = new Map([["tmp|config_1.json", true]]);
  const v = await decide(game, { hostCache });
  assert.equal(v.decision, "skip_low_demand");
  assert.equal(v.wouldFarm, false);
  assert.match(v.reason, /^Farm brain \(pilot\): forecast 0\.16 a week is under the brain's threshold — no accounts spent\.$/);
  assert.equal(v.decisionInputs.brain.c, "skip");
});

test("a probe the brain held for the budget is queued (retryable), not dropped", async () => {
  const game = "Pilot Budget Game";
  await reset(game);
  await research(game, 2, 0);
  AF = pilotOn([game]);
  await brainSays(game, { c: "skip", t: 0, b: "none", held: "budget", w: 0 });
  const v = await decide(game);
  assert.equal(v.decision, "skip_probe_budget");
  assert.ok(autoFarmer.RETRYABLE.has(v.decision));
});

test("a brain cold probe on a new drop is a probe of the brain's size", async () => {
  const game = "Pilot Cold Game";
  await reset(game);
  await research(game, 2, 0);
  AF = pilotOn([game]);
  await brainSays(game, { c: "probe", t: 6, b: "cold", w: 0 });
  const v = await decide(game);
  assert.equal(v.decision, "probe");
  assert.equal(v.plannedAccounts, 6);
  assert.equal(v.targetAccounts, 6);
  assert.equal(v.coldStart, true);
  assert.match(v.reason, /a new drop — small test batch → keep 6/);
});

test("the brain's farm overrides the old rule's low-demand skip", async () => {
  const game = "Pilot Overrides Skip Game";
  await reset(game);
  await research(game, 3, 20);
  AF = baseAf();
  assert.equal((await decide(game)).decision, "skip_low_demand", "the old rule skips");
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 12, b: "own", w: 1.09 });
  const v = await decide(game);
  assert.equal(v.decision, "farm");
  assert.equal(v.plannedAccounts, 12);
});

test("a stale verdict falls back to the old rule, and the row says so", async () => {
  const game = "Pilot Stale Game";
  await reset(game);
  await research(game, 90);
  AF = baseAf();
  const old = strip(await decide(game));
  AF = pilotOn([game]);
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0 }, minsAgo(240));
  const v = strip(await decide(game));
  assert.equal(v.decision, old.decision);
  assert.equal(v.plannedAccounts, old.plannedAccounts);
  assert.equal(v.reason, old.reason);
  assert.equal(v.decisionInputs.brain.pilot, true);
  assert.match(v.decisionInputs.brain.fallback, /4\.0 h old/);
  assert.equal(inputsMod.isBrainLed(v.decisionInputs), false, "a fallback row is the old rule's");
});

test("a stock read that fails falls back to the old rule — including its own skip", async () => {
  const game = "Pilot Broken Stock Game";
  await reset(game);
  await research(game, 3, 20);
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 12, b: "own", w: 1 });
  brainPilot._setHooks({ DropLog: () => ({ aggregate: () => { throw new Error("drop log down"); } }) });
  try {
    const v = await decide(game);
    assert.equal(v.decision, "skip_low_demand", "the old rule's verdict on a low-demand game");
    assert.match(v.decisionInputs.brain.fallback, /stock could not be read \(drop log down\)/);
  } finally {
    brainPilot._setHooks({ DropLog: () => DropLog });
  }
});

test("two campaigns of one pilot game in one cycle share ONE gap", async () => {
  const game = "Pilot Two Campaign Game";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 5);
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const hostCache = new Map();
  const cycle = cycleFor(game);
  const a = await decide(game, { campaignId: "ca", owned, hostCache, cycle });
  // The lane enqueues the first campaign's execute job before it decides the next one.
  await FarmJob.create({ lane: game, laneKey: settings.normGameName(game), kind: "execute", campaignId: "ca", status: "queued", payload: { verdict: { decision: a.decision, plannedAccounts: a.plannedAccounts }, granted: a.plannedAccounts } });
  const b = await decide(game, { campaignId: "cb", owned, hostCache, cycle });
  assert.equal(a.plannedAccounts, 10);
  assert.equal(b.decision, "skip_already_covered", "the second campaign finds the gap already handed out");
  assert.equal(b.decisionInputs.brain.pending, 10, "the queued plan is counted as on the way");
  // a later cycle (fresh cache) and the backfill pass see it the same way, until it lands or gives up
  const c = await decide(game, { campaignId: "cc", owned, hostCache: new Map(), cycle: cycleFor(game) });
  assert.equal(c.decision, "skip_already_covered");
  await FarmJob.updateMany({ laneKey: settings.normGameName(game) }, { $set: { status: "failed" } });
  const d = await decide(game, { campaignId: "cd", owned, hostCache: new Map(), cycle: cycleFor(game) });
  assert.equal(d.plannedAccounts, 10, "a job that gave up hands its gap back");
});

test("reuse: warm bots still restart; the fresh top-up asks only for the gap", async () => {
  const game = "Pilot Reuse Game";
  await reset(game);
  await research(game, 90);
  const warm = await holders(game, 4, "w");
  await AutoFarmTask.create({ game, campaignId: "old", decision: "farm", status: "completed", assignedAccounts: warm, bots: [{ host: "tmp", file: "config_7.json", container: "bot7" }] });
  const hostCache = () => new Map([["tmp|config_7.json", true]]);
  AF = baseAf();
  const old = await decide(game, { owned: warm, hostCache: hostCache() });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const v = await decide(game, { owned: warm, hostCache: hostCache() });
  assert.equal(old.decision, "reuse_existing");
  assert.equal(old.topUpWanted, 26, "the old rule: 30 − 4 reused");
  assert.equal(v.decision, "reuse_existing");
  assert.equal(v.plannedAccounts, 4, "the warm accounts are reused as before");
  assert.equal(v.topUpWanted, 11, "the brain: 15 − 4 in stock");
  assert.equal(v.allocTarget, 15);
  assert.match(v.reason, /Farm brain \(pilot\): .* → top up 11\.$/);
  assert.ok(v.decisionInputs.reuse && v.decisionInputs.brain, "both records ride on the row");
  // Plenty of stock: the warm bots still restart, nothing fresh is asked for.
  await holders(game, 20, "x");
  const full = await decide(game, { owned: warm.concat(Array.from({ length: 20 }, (_, i) => "x" + i)), hostCache: hostCache() });
  assert.equal(full.decision, "reuse_existing");
  assert.equal(full.topUpWanted, 0);
  assert.equal(full.wouldFarm, true, "reuse alone is still worth executing");
  assert.match(full.reason, /→ no fresh top-up\.$/);
});

test("reuse with every warm account on another live campaign and no gap: a recorded covered skip", async () => {
  const game = "Pilot Spoken For Game";
  await reset(game);
  await research(game, 90);
  const warm = await holders(game, 4, "sp");
  // An ACTIVE sibling campaign holds the warm accounts, so none are free for a new campaign.
  await AutoFarmTask.create({ game, campaignId: "sibling", decision: "reuse_existing", status: "active", assignedAccounts: warm, executedAt: new Date() });
  await AutoFarmTask.create({ game, campaignId: "source", decision: "farm", status: "completed", assignedAccounts: warm, bots: [{ host: "tmp", file: "config_8.json", container: "bot8" }] });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 3, b: "own", w: 0.5 });
  const v = await decide(game, { campaignId: "c-new", owned: warm, hostCache: new Map([["tmp|config_8.json", true]]) });
  assert.equal(v.decision, "skip_already_covered", "retryable and recorded, not an empty reuse verdict");
  assert.equal(v.wouldFarm, false);
  assert.match(v.reason, /keep 3 in stock; 4 in stock .* Its warm accounts are all on another live campaign\./);
  assert.ok(autoFarmer.RETRYABLE.has(v.decision));
});


test("a brand-new campaign waits for a verdict made with it live — never a skip decided before it existed", async () => {
  const game = "Pilot Pre-Live Game";
  await reset(game);
  await research(game, 90);
  await AutoFarmTask.create({ game, campaignId: "old", decision: "farm", status: "completed", assignedAccounts: ["pw1"], bots: [{ host: "tmp", file: "config_3.json", container: "bot3" }] });
  AF = pilotOn([game]);
  // The brain's newest row was made between campaigns: no campaign live, so it reads "skip".
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0.16 }, minsAgo(40), { live: false });
  const young = await decide(game, { startAt: minsAgo(10), hostCache: new Map([["tmp|config_3.json", true]]) });
  assert.equal(young.decision, "skip_brain_pending", "not the terminal skip_low_demand the pre-live verdict would have written");
  assert.ok(autoFarmer.RETRYABLE.has(young.decision), "re-decided every cycle until the brain has run");
  assert.equal(young.wouldFarm, false);
  assert.match(young.reason, /^Farm brain \(pilot\): waiting for the brain's verdict with this campaign live — the brain's newest verdict \(skip, 40 min old\)/);
  assert.match(young.decisionInputs.brain.waiting, /no campaign of the game live/);
  // The brain runs: with the campaign live the same game is a returning probe, held by the full budget.
  await brainSays(game, { c: "skip", t: 0, b: "none", held: "budget", w: 0.16 }, minsAgo(1), { live: true });
  const after = await decide(game, { startAt: minsAgo(10), hostCache: new Map([["tmp|config_3.json", true]]) });
  assert.equal(after.decision, "skip_probe_budget");
  // A campaign the brain has had its whole window to answer and still has not: the old rule decides.
  await DemandBrainRow.deleteMany({ k: normGame(game) });
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0.16 }, minsAgo(40), { live: false });
  const old = await decide(game, { startAt: minsAgo(400), hostCache: new Map([["tmp|config_3.json", true]]) });
  assert.equal(old.decision, "reuse_existing", "the old rule's decision for a proven seller with a warm bot");
  assert.match(old.decisionInputs.brain.fallback, /no campaign of the game live/);
});

test("a farm verdict needs no live campaign, and a missing verdict makes a young campaign wait", async () => {
  const game = "Pilot Farm Not Live";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 5, "fn");
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 }, minsAgo(30), { live: false });
  const v = await decide(game, { startAt: minsAgo(5), owned });
  assert.equal(v.decision, "farm");
  assert.equal(v.plannedAccounts, 10);
  const g2 = "Pilot No Verdict Yet";
  await reset(g2);
  await research(g2, 90);
  AF = pilotOn([g2]);
  const w = await decide(g2, { startAt: minsAgo(5) });
  assert.equal(w.decision, "skip_brain_pending");
  assert.match(w.reason, /the brain has no verdict for this game yet/);
});

test("a verdict from a run with incomplete sales evidence falls back to the old rule", async () => {
  const game = "Pilot Degraded Run Game";
  await reset(game);
  await research(game, 90);
  const run = await DemandBrainRun.create({ at: new Date(), v: 2, counts: { degradedClaim: ["no sale ledger, own sales read as zero"] } });
  AF = baseAf();
  const old = await decide(game);
  AF = pilotOn([game]);
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0 }, minsAgo(5), { run: run._id });
  const v = await decide(game);
  assert.equal(v.decision, old.decision, "the brain's skip came from a run that read no sales: not acted on");
  assert.equal(v.plannedAccounts, old.plannedAccounts);
  assert.match(v.decisionInputs.brain.fallback, /incomplete sales evidence/);
});

test("accounts on the shelf are stock too: a listing's reservation is not a sale", async () => {
  const game = "Pilot Listed Stock Game";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 4, "ls"); // 4 free
  // 5 more whose drop is reserved by a live Gameflip listing, 3 that really went to buyers
  for (let i = 0; i < 5; i++) {
    const login = "shelf" + i;
    owned.push(login);
    const acc = await BotAccount.create({ login, clientSecret: "tok-shelf-" + game + i, credPassword: "x", lastScanStatus: "ok" });
    await DropLog.create({ account: acc._id, benefitId: game + ":" + login, login, game, soldAt: new Date(), soldToUsername: "gameflip" });
  }
  for (let i = 0; i < 3; i++) {
    const login = "gone" + i;
    owned.push(login);
    const acc = await BotAccount.create({ login, clientSecret: "tok-gone-" + game + i, credPassword: "x", lastScanStatus: "ok" });
    await DropLog.create({ account: acc._id, benefitId: game + ":" + login, login, game, soldAt: new Date(), soldToUsername: "buyer" + i });
  }
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const v = await decide(game, { owned });
  assert.equal(v.decisionInputs.brain.holders, 9, "4 free + 5 on the shelf; the 3 sold are gone");
  assert.equal(v.plannedAccounts, 6, "15 − 9");
});

test("reuse: warm accounts with no drop of the game yet are stock before any fresh top-up", async () => {
  const game = "Pilot Warm Game";
  await reset(game);
  await research(game, 90);
  const warm = ["wa0", "wa1", "wa2", "wa3", "wa4", "wa5"]; // on a finished task, never claimed a drop of it
  await AutoFarmTask.create({ game, campaignId: "old", decision: "farm", status: "completed", assignedAccounts: warm, bots: [{ host: "tmp", file: "config_6.json", container: "bot6" }] });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 10, b: "own", w: 1 });
  const v = await decide(game, { owned: warm, hostCache: new Map([["tmp|config_6.json", true]]) });
  assert.equal(v.decision, "reuse_existing");
  assert.equal(v.plannedAccounts, 6);
  assert.equal(v.topUpWanted, 4, "10 − (0 in stock + 6 warm to restart), not 10");
  assert.equal(v.decisionInputs.brain.warm, 6);
  assert.match(v.reason, /\+ 6 warm to restart\) → top up 4\.$/);
});

test("a brain probe also needs the engine's own probe gate: cooldown refuses it, a full budget queues it", async () => {
  const game = "Pilot Probe Gate Game";
  await reset(game);
  await research(game, 2, 0);
  await brainSays(game, { c: "probe", t: 6, b: "market", w: 1.5 });
  // a probe of this game expired with no sale a day ago: inside the 90-day cooldown
  await AutoFarmTask.create({ game, campaignId: "dud", decision: "probe", status: "completed", probeOutcome: "expired", completedAt: new Date(Date.now() - 864e5) });
  AF = { ...pilotOn([game]), probeColdStart: true, probeCooldownDays: 90, probeMaxGames: 2 };
  const cooled = await decide(game);
  assert.equal(cooled.decision, "skip_low_demand");
  assert.match(cooled.reason, /re-probe cooldown — no accounts spent\.$/);
  // no cooldown, but the budget is full of other games' probes
  await AutoFarmTask.deleteMany({ game, campaignId: "dud" });
  for (const g of ["Other Probe A", "Other Probe B"]) {
    await AutoFarmTask.deleteMany({ game: g });
    await AutoFarmTask.create({ game: g, campaignId: "p", decision: "probe", status: "active" });
  }
  const full = await decide(game);
  assert.equal(full.decision, "skip_probe_budget");
  assert.match(full.reason, /2 probes are already running \(budget full\) — queued\./);
  for (const g of ["Other Probe A", "Other Probe B"]) await AutoFarmTask.deleteMany({ game: g });
  const open = await decide(game);
  assert.equal(open.decision, "probe", "with the gate open the brain's probe goes ahead");
  assert.equal(open.plannedAccounts, 6);
});

test("skip announcements for pilot decisions use the brain's own words, once per transition", () => {
  const laneMod = require("../utils/farm2/lane");
  const v = { decision: "skip_low_demand", game: "G", reason: "Farm brain (pilot): forecast 0.1 a week is under the brain's threshold — no accounts spent.", effectiveDemand: 90 };
  assert.equal(laneMod.skipAnnouncement(v, null), "🤖 Auto-farm SKIP (lane) — G\n" + v.reason);
  assert.equal(laneMod.skipAnnouncement(v, "skip_low_demand"), null);
  const c = { decision: "skip_already_covered", game: "G", reason: "Farm brain (pilot): sells about 2 a week → keep 15 in stock; 20 in stock (20 unsold + 0 farming now) — nothing to add.", coverage: {} };
  assert.match(laneMod.skipAnnouncement(c, "reuse_existing"), /keep 15 in stock/);
  assert.equal(laneMod.skipAnnouncement({ decision: "skip_probe_budget", game: "G", reason: "Farm brain (pilot): …" }, null), null, "queued probes stay silent, as before");
  assert.match(laneMod.skipAnnouncement({ decision: "skip_low_demand", game: "G", reason: "Effective demand 3 …", effectiveDemand: 3 }, null), /Effective demand 3 \(items not salable\)/, "the old rule's words are unchanged");
});

/* =================================== the legacy engine =================================== */

function legacyCtx(campaignId, info, owned, extra = {}) {
  return {
    af: AF,
    host: HOST,
    hostOnline: true,
    budgetMap: new Map([[campaignId, 30]]),
    infoMap: new Map([[campaignId, info]]),
    farmMap: { map: new Map(), wildcard: new Set(), logins: new Set() },
    archiveHolders: null,
    owned: new Set(owned),
    priorTasks: new Map(),
    reusableMap: new Map(),
    brainPilotCache: new Map(),
    ...extra,
  };
}
const proven = { research: { demandScore: 90, sellers: 8, scannedAt: new Date() }, sales: { count: 10, revenue: 20, avgPrice: 2 } };

test("legacy: the same rules — a pilot game plans only the gap, with the brain's record", async () => {
  const game = "Legacy Pilot Gap Game";
  await reset(game);
  const owned = await holders(game, 5);
  AF = { ...pilotOn([game]), dryRun: true };
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2.02 });
  const c = { game, campaignId: "lg1", name: "Weekly", endAt: hoursFromNow(72) };
  const r = await autoFarmer.processCampaign(c, legacyCtx("lg1", proven, owned));
  assert.equal(r.decision, "farm");
  const row = await AutoFarmTask.findOne({ game, campaignId: "lg1" }).lean();
  assert.equal(row.status, "planned");
  assert.equal(row.plannedAccounts, 10);
  assert.equal(row.targetAccounts, 10, "this campaign's share, not the game's target");
  assert.match(row.reason, /^Farm brain \(pilot\): sells about 2\.02 a week → keep 15 in stock; 5 in stock/);
  assert.equal(row.decisionInputs.brain.gap, 10, "persisted through the schema");
  assert.equal(inputsMod.isBrainLed(row.decisionInputs), true);
});

test("legacy: accounts farming the game now count as stock, exactly as in the lane", async () => {
  const game = "Legacy Pilot InFlight Game";
  await reset(game);
  const owned = await holders(game, 5);
  const fresh = ["lf0", "lf1", "lf2", "lf3", "lf4", "lf5", "lf6", "lf7"];
  await AutoFarmTask.create({ game, campaignId: "running", decision: "farm", status: "active", assignedAccounts: fresh, executedAt: new Date() });
  AF = { ...pilotOn([game]), dryRun: true };
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  await autoFarmer.processCampaign({ game, campaignId: "lf1", name: "W", endAt: hoursFromNow(72) }, legacyCtx("lf1", proven, owned.concat(fresh)));
  const row = await AutoFarmTask.findOne({ game, campaignId: "lf1" }).lean();
  assert.equal(row.decision, "farm");
  assert.equal(row.plannedAccounts, 2, "15 − (5 unsold + 8 farming now); holders alone would say 10");
  assert.equal(row.decisionInputs.brain.inFlight, 8);
});

test("legacy: covered and skipped pilot games, in the brain's words", async () => {
  const game = "Legacy Pilot Covered Game";
  await reset(game);
  const owned = await holders(game, 20);
  AF = { ...pilotOn([game]), dryRun: true };
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const r = await autoFarmer.processCampaign({ game, campaignId: "lc1", name: "W", endAt: hoursFromNow(72) }, legacyCtx("lc1", proven, owned));
  assert.equal(r.decision, "skip_already_covered");
  const row = await AutoFarmTask.findOne({ game, campaignId: "lc1" }).lean();
  assert.match(row.reason, /— nothing to add\./);

  const g2 = "Legacy Pilot Skip Game";
  await reset(g2);
  AF = { ...pilotOn([g2]), dryRun: true };
  await brainSays(g2, { c: "skip", t: 0, b: "none", w: 0.1 });
  const r2 = await autoFarmer.processCampaign({ game: g2, campaignId: "ls1", name: "W", endAt: hoursFromNow(72) }, legacyCtx("ls1", proven, []));
  assert.equal(r2.decision, "skip_low_demand");
  const row2 = await AutoFarmTask.findOne({ game: g2, campaignId: "ls1" }).lean();
  assert.match(row2.reason, /^Farm brain \(pilot\): forecast 0\.1 a week/);
});

test("legacy: a brand-new campaign waits for the brain the same way", async () => {
  const game = "Legacy Pilot Pre-Live";
  await reset(game);
  AF = { ...pilotOn([game]), dryRun: true };
  await brainSays(game, { c: "skip", t: 0, b: "none", w: 0.1 }, minsAgo(40), { live: false });
  const c = { game, campaignId: "lpl", name: "W", endAt: hoursFromNow(72), startAt: minsAgo(10) };
  const r = await autoFarmer.processCampaign(c, legacyCtx("lpl", proven, []));
  assert.equal(r.decision, "skip_brain_pending");
  const row = await AutoFarmTask.findOne({ game, campaignId: "lpl" }).lean();
  assert.equal(row.status, "skipped");
  assert.match(row.reason, /waiting for the brain's verdict with this campaign live/);
  assert.match(row.decisionInputs.brain.waiting, /no campaign of the game live/);
  assert.equal(inputsMod.isBrainLed(row.decisionInputs), true, "replay does not score a waiting row against the old rule");
});

test("legacy LIVE reuse with nothing free and no gap: a recorded covered skip, never an empty ACTIVE row", async () => {
  const game = "Legacy Pilot Spoken For";
  await reset(game);
  const warm = await holders(game, 4, "ls");
  fs.writeFileSync(path.join(tmpDir, "config_15.json"), "{}");
  await AutoFarmTask.create({ game, campaignId: "sibling", decision: "reuse_existing", status: "active", assignedAccounts: warm, executedAt: new Date() });
  const source = await AutoFarmTask.create({ game, campaignId: "source", decision: "farm", status: "completed", assignedAccounts: warm, bots: [{ host: "tmp", file: "config_15.json", container: "bot15" }] });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 3, b: "own", w: 0.5 });
  const ctx = legacyCtx("lsn", proven, warm, { reusableMap: new Map([[game, source.toObject()]]) });
  const r = await autoFarmer.processCampaign({ game, campaignId: "lsn", name: "New", endAt: hoursFromNow(72) }, ctx);
  assert.equal(r.decision, "skip_already_covered");
  const row = await AutoFarmTask.findOne({ game, campaignId: "lsn" }).lean();
  assert.equal(row.status, "skipped", "retryable skip — not an ACTIVE reuse row with 0 accounts for backfill to fill");
  assert.match(row.reason, /Its warm accounts are all on another live campaign\./);
});

test("legacy fair-share requests: a pilot game asks for the brain's number, everyone else as before", async () => {
  const farmGame = "Fair Share Pilot Farm";
  const skipGame = "Fair Share Pilot Skip";
  const oldGame = "Fair Share Old Rule";
  for (const g of [farmGame, skipGame, oldGame]) await reset(g);
  AF = pilotOn([farmGame, skipGame]);
  await brainSays(farmGame, { c: "farm", t: 12, b: "own", w: 1.1 });
  await brainSays(skipGame, { c: "skip", t: 0, b: "none", w: 0 });
  const low = { research: { demandScore: 3, sellers: 20, scannedAt: new Date() }, sales: { count: 0, revenue: 0, avgPrice: 0 } };
  const candidates = [
    { game: farmGame, campaignId: "f1" },
    { game: farmGame, campaignId: "f2" },
    { game: skipGame, campaignId: "s1" },
    { game: oldGame, campaignId: "o1" },
  ];
  const infoMap = new Map([["f1", low], ["f2", low], ["s1", proven], ["o1", proven]]);
  const reqs = Object.fromEntries((await autoFarmer.fairShareRequests(candidates, infoMap, AF)).map((r) => [r.key, r]));
  assert.equal(reqs.f1.want, 12, "the old rule would skip it (want 0) — the brain farms it");
  assert.equal(reqs.f2.want, 12);
  assert.equal(reqs.s1.want, 0, "the brain skips a game the old rule farms");
  const alloc = autoFarmer.demandAllocation(proven.research, AF, proven.sales, { game: oldGame });
  assert.equal(reqs.o1.want, Math.min(Math.max(alloc.target, autoFarmer.marketStockFloor(AF)), alloc.cap || AF.maxPerGame), "unchanged for a non-pilot game");
});

test("legacy: a brain probe also needs the engine's own probe gate (cooldown refuses, full budget queues)", async () => {
  const game = "Legacy Pilot Probe Gate";
  await reset(game);
  await brainSays(game, { c: "probe", t: 6, b: "market", w: 1.5 });
  await AutoFarmTask.create({ game, campaignId: "dud", decision: "probe", status: "completed", probeOutcome: "expired", completedAt: new Date(Date.now() - 864e5) });
  AF = { ...pilotOn([game]), dryRun: true, probeColdStart: true, probeCooldownDays: 90, probeMaxGames: 2 };
  const low = { research: { demandScore: 2, sellers: 0, scannedAt: new Date() }, sales: { count: 0, revenue: 0, avgPrice: 0 } };
  const r = await autoFarmer.processCampaign({ game, campaignId: "pg1", name: "W", endAt: hoursFromNow(72) }, legacyCtx("pg1", low, []));
  assert.equal(r.decision, "skip_low_demand");
  assert.match((await AutoFarmTask.findOne({ game, campaignId: "pg1" }).lean()).reason, /re-probe cooldown/);
  await AutoFarmTask.deleteMany({ game, campaignId: "dud" });
  for (const g of ["Legacy Other Probe A", "Legacy Other Probe B"]) await AutoFarmTask.create({ game: g, campaignId: "p", decision: "probe", status: "active" });
  const r2 = await autoFarmer.processCampaign({ game, campaignId: "pg2", name: "W", endAt: hoursFromNow(72) }, legacyCtx("pg2", low, []));
  assert.equal(r2.decision, "skip_probe_budget");
  await AutoFarmTask.deleteMany({ game: { $in: ["Legacy Other Probe A", "Legacy Other Probe B"] } });
});

test("legacy LIVE reuse: warm accounts restart, and the fresh top-up fills only the gap they leave", async () => {
  const game = "Legacy Pilot Warm Reuse";
  await reset(game);
  await AutoFarmTask.updateMany({ status: "active" }, { $set: { status: "completed" } });
  await AvailableAccount.deleteMany({});
  await pool(20, "lw");
  const warm = ["lwa0", "lwa1", "lwa2", "lwa3", "lwa4", "lwa5"]; // finished task, no drop of the game claimed yet
  fs.writeFileSync(path.join(tmpDir, "config_16.json"), "{}");
  const source = await AutoFarmTask.create({ game, campaignId: "src", decision: "farm", status: "completed", assignedAccounts: warm, bots: [{ host: "tmp", file: "config_16.json", container: "bot16" }] });
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 10, b: "own", w: 1 });
  startedContainers.length = 0;
  const ctx = legacyCtx("lw1", proven, warm, { reusableMap: new Map([[game, source.toObject()]]) });
  const r = await autoFarmer.processCampaign({ game, campaignId: "lw1", name: "New", endAt: hoursFromNow(72) }, ctx);
  assert.equal(r.decision, "reuse_existing");
  assert.deepEqual(startedContainers, ["bot16"], "the warm bot restarts as before");
  const row = await AutoFarmTask.findOne({ game, campaignId: "lw1" }).lean();
  assert.equal(row.status, "active");
  assert.equal(row.assignedAccounts.length, 10, "6 warm + a top-up of 4 = the brain's 10 — not 6 + 10");
  assert.match(row.reason, /\+ 6 warm to restart\) → top up 4\./);
  assert.equal(row.decisionInputs.brain.warm, 6);
});

test("lane and legacy agree on a pilot game: same decision, same plan, same target", async () => {
  const game = "Parity Pilot Game";
  await reset(game);
  await research(game, 90);
  const owned = await holders(game, 3);
  AF = pilotOn([game]);
  await brainSays(game, { c: "farm", t: 12, b: "own", w: 1.09 });
  const lane = await decide(game, { owned });
  AF = { ...pilotOn([game]), dryRun: true };
  await autoFarmer.processCampaign({ game, campaignId: "par", name: "W", endAt: hoursFromNow(72) }, legacyCtx("par", proven, owned));
  const row = await AutoFarmTask.findOne({ game, campaignId: "par" }).lean();
  assert.deepEqual([row.decision, row.plannedAccounts, row.targetAccounts], [lane.decision, lane.plannedAccounts, lane.targetAccounts]);
});

/* ======================================= backfill ======================================= */

async function pool(n, prefix) {
  for (let i = 0; i < n; i++) {
    const u = prefix + i;
    await AvailableAccount.create({ username: u, usernameLower: u, password: "p", clientSecret: "tok-" + u, status: "available", lastCheckStatus: "ok", lastCheckAt: new Date() });
  }
}

test("backfill: a pilot game gets only its gap, shared by its tasks; a covered one nothing; others as before", async () => {
  const gapGame = "Backfill Pilot Gap";
  const fullGame = "Backfill Pilot Full";
  const skipGame = "Backfill Pilot Skip";
  const oldGame = "Backfill Old Rule";
  for (const g of [gapGame, fullGame, skipGame, oldGame]) await reset(g);
  // backfill sweeps EVERY active task: earlier tests' active rows must not ride along
  await AutoFarmTask.updateMany({ status: "active" }, { $set: { status: "completed" } });
  await AvailableAccount.deleteMany({});
  await pool(60, "p");
  const gapHolders = await holders(gapGame, 6, "gh");
  const fullHolders = await holders(fullGame, 20, "fh");
  const mk = (game, cid, accounts, target, demandScore) =>
    AutoFarmTask.create({ game, campaignId: cid, decision: "farm", status: "active", assignedAccounts: accounts, targetAccounts: target, plannedAccounts: target, demandScore, executedAt: new Date(), campaignEndAt: hoursFromNow(72), bots: [] });
  // Two tasks of the gap game, both far under their stored (old-rule) targets.
  await mk(gapGame, "g1", gapHolders.slice(0, 3), 40, 90);
  await mk(gapGame, "g2", gapHolders.slice(3), 40, 80);
  await mk(fullGame, "f1", fullHolders.slice(0, 2), 40, 70);
  await mk(skipGame, "s1", [], 40, 60);
  await mk(oldGame, "o1", [], 18, 50);
  AF = pilotOn([gapGame, fullGame, skipGame]);
  await brainSays(gapGame, { c: "farm", t: 15, b: "own", w: 2 });
  await brainSays(fullGame, { c: "farm", t: 15, b: "own", w: 2 });
  await brainSays(skipGame, { c: "skip", t: 0, b: "none", w: 0 });
  const owned = new Set(gapHolders.concat(fullHolders));
  const lines = [];
  created.length = 0;
  const added = await autoFarmer.backfillActiveTasks(AF, HOST, (m) => lines.push(String(m)), { owned, stash: null });
  const tasks = Object.fromEntries((await AutoFarmTask.find({ game: { $in: [gapGame, fullGame, skipGame, oldGame] } }).lean()).map((t) => [t.campaignId, t]));
  assert.equal(tasks.g1.assignedAccounts.length + tasks.g2.assignedAccounts.length - 6, 9, "the gap game got 15 − 6 = 9, in total, across both tasks");
  assert.equal(tasks.f1.assignedAccounts.length, 2, "stock 20 ≥ 15: nothing added");
  assert.equal(tasks.s1.assignedAccounts.length, 0, "brain skip: nothing added");
  assert.equal(tasks.o1.assignedAccounts.length, 18, "a non-pilot game is topped up toward its stored target, as before");
  assert.equal(added, 9 + 18);
  assert.ok(lines.some((l) => /Backfilling Backfill Pilot Gap: \+9 account\(s\) toward target 15 \(have 3; farm brain pilot: target 15, stock 6, gap 9\)/.test(l)), lines.join("\n"));
  const ev = await AutoFarmEvent.findOne({ game: gapGame, type: "topped_up" }).lean();
  assert.match(ev.reason, /farm brain pilot: target 15, stock 6, gap 9/);
});

test("backfill: a pilot game's target sits under the game's own cap, like every other path", async () => {
  const game = "Backfill Pilot Capped";
  await reset(game);
  await AutoFarmTask.updateMany({ status: "active" }, { $set: { status: "completed" } });
  await AvailableAccount.deleteMany({});
  await pool(30, "cap");
  await AutoFarmTask.create({ game, campaignId: "k1", decision: "farm", status: "active", assignedAccounts: [], targetAccounts: 40, plannedAccounts: 40, demandScore: 90, executedAt: new Date(), campaignEndAt: hoursFromNow(72), bots: [] });
  AF = { ...pilotOn([game]), gameAccountCaps: { [game]: 5 } };
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  const lines = [];
  const added = await autoFarmer.backfillActiveTasks(AF, HOST, (m) => lines.push(String(m)), { owned: new Set(), stash: null });
  assert.equal(added, 5, "the owner's per-game cap of 5 holds, not the brain's 15");
  assert.equal((await AutoFarmTask.findOne({ game, campaignId: "k1" }).lean()).assignedAccounts.length, 5);
});

/* ================================= the ratchet and replay ================================ */

test("the +3 refill ratchet never raises a pilot game's target — and still does for the rest", async () => {
  const pilotGame = "Ratchet Pilot Game";
  const oldGame = "Ratchet Old Game";
  for (const g of [pilotGame, oldGame]) await reset(g);
  const set = await DropSet.create({ name: "Ratchet Set", items: [] });
  const mk = (game) =>
    AutoFarmTask.create({ game, campaignId: "r1", decision: "farm", status: "active", assignedAccounts: ["a1", "a2", "a3", "a4", "a5"], targetAccounts: 5, listing: { externalId: "gf-1", setId: set._id } });
  const tp = await mk(pilotGame);
  const to = await mk(oldGame);
  AF = pilotOn([pilotGame]);
  await brainSays(pilotGame, { c: "farm", t: 15, b: "own", w: 2 });
  const rp = await autoLister.refillMarkets(await AutoFarmTask.findById(tp._id));
  const ro = await autoLister.refillMarkets(await AutoFarmTask.findById(to._id));
  assert.equal(rp, null, "nothing to do for the pilot game");
  assert.deepEqual(ro, ["target raised to 8"]);
  assert.equal((await AutoFarmTask.findById(tp._id).lean()).targetAccounts, 5);
  assert.equal((await AutoFarmTask.findById(to._id).lean()).targetAccounts, 8);
});

test("replay reports brain-led rows and never scores them against the old economics", async () => {
  const game = "Replay Pilot Game";
  await reset(game);
  const owned = await holders(game, 5);
  AF = { ...pilotOn([game]), dryRun: true };
  await brainSays(game, { c: "farm", t: 15, b: "own", w: 2 });
  await autoFarmer.processCampaign({ game, campaignId: "rp1", name: "W", endAt: hoursFromNow(72) }, legacyCtx("rp1", proven, owned));
  const report = await replay.replayHistory({ game, af: AF });
  assert.equal(report.examined, 1);
  assert.equal(report.brainLed, 1);
  assert.equal(report.scored, 0, "not evidence for or against the old rule");
  const row = await AutoFarmTask.findOne({ game, campaignId: "rp1" }).lean();
  const one = await replay.replayDecision(row, { af: AF });
  assert.equal(one.verdict, "brain_led");
  assert.match(one.detail, /farm 15, stock 5/);
});
