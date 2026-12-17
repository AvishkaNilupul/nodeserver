// Claude runs this suite with the cached mongod binary; all host/token/Telegram
// IO is stubbed. No production connection or network download is needed.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Drop = require("../models/DropLog");
const Ledger = require("../models/UnclaimedAccount");
const Usage = require("../models/PoolUsageEvent");
const State = require("../models/AutoRecyclerState");
const Test = require("../models/TwitchReuseTest");
const Spent = require("../models/NoclaimSpentAccount");
const Listing = require("../models/MarketplaceListing");
const SystemEvent = require("../models/SystemEvent");
const AutoFarmEvent = require("../models/AutoFarmEvent");
const DropSet = require("../models/DropSet");
const settings = require("../utils/settings");
const fleet = require("../utils/fleetIntegrity");
const hosts = require("../utils/botHosts");
const inventory = require("../utils/twitchInventory");
const scanner = require("../utils/dropScanner");
const spent = require("../routes/spentAccountsRoutes");
const { createAutoRecycler, LEASE_MS } = require("../utils/autoRecycler");
const { createDigest } = require("../utils/recycleDigest");
const { classifyStuck } = require("../utils/recycleStuck");
const life = require("../utils/recycleLifecycle");
const DAY = 86400000, now = Date.now(), ago = (days) => new Date(now - days * DAY);
const models = [Pool, Bot, Drop, Ledger, Usage, State, Test, Spent, Listing, SystemEvent, AutoFarmEvent, DropSet];
let mem, sequence = 0;
test.before(async () => {
  mem = await MongoMemoryServer.create();
  await mongoose.connect(mem.getUri("auto-recycler-fixture"));
  await Promise.all(models.map((m) => m.init()));
});
test.beforeEach(async () => {
  // Raw cleanup deliberately bypasses closed-ledger immutability, test DB only.
  await Promise.all(models.map((m) => m.collection.deleteMany({})));
  await mongoose.connection.db.collection("twitchcapturejobs").deleteMany({});
  await mongoose.connection.db.collection("twitchdisconnectbatches").deleteMany({});
  await mongoose.connection.db.collection("twitchdisconnectitems").deleteMany({});
  spent.invalidateListSnapshot(); life.invalidate();
});
test.after(async () => {
  mongoose.set("debug", false);
  await mongoose.disconnect(); if (mem) await mem.stop();
});
function setup(t, extra = {}) {
  const af = { autoRecycle: true, autoRecycleEveryMin: 30, autoRecycleMaxPerTick: 60,
    autoRecycleSettleDays: 7, autoRecyclePaceMs: 2000, recycleDigest: false, recycleCooldownDays: 14,
    noclaimRelistRecycled: false, reuseDisconnectedSoldGames: [],
    unclaimedRetireSold: false, unclaimedRetireHandovers: false, ...extra };
  t.mock.method(settings, "getAutoFarm", () => af);
  t.mock.method(fleet, "recycleHomes", async () => new Set());
  t.mock.method(hosts, "resolveHost", () => ({ id: "fixture-pi" }));
  const token = t.mock.method(inventory, "fetchInventory", async () => ({ twitchId: "fixture-user" }));
  const scan = t.mock.method(scanner, "scanAccountNow", async (id, opts) => {
    if (opts) assert.equal(opts.actor, "auto-recycler");
    await Bot.updateOne({ _id: id }, { $set: { lastScanStatus: "ok" } });
    return { ok: true };
  });
  const waits = [];
  const deps = { state: State, spent, getSettings: () => af, now: () => now,
    sleep: async (ms) => { waits.push(ms); } };
  return { af, token, scan, waits, deps, engine: createAutoRecycler(deps) };
}
async function account(login, extra = {}, anchor = true) {
  const p = await Pool.create({ username: login, usernameLower: login.toLowerCase(),
    clientSecret: "fixture-token-" + (++sequence), twitchId: "user-" + login,
    status: "claimed", claimedNote: "spent — sold", claimedAt: ago(41), soldGames: ["overwatch"], ...extra });
  if (anchor) await Usage.create({ accountId: p._id, event: "spent", at: ago(40), actor: "fixture" });
  return p;
}
async function delivered(p, game = "overwatch", date = ago(40)) {
  return Drop.create({ account: p._id, accountModel: "AvailableAccount", login: p.username,
    benefitId: "fixture-drop-" + (++sequence), game, connected: true, soldAt: date, awardedAt: ago(50) });
}

test("Mongo: OFF tick and both new routes' data helpers add zero operations", async (t) => {
  const f = setup(t, { autoRecycle: false });
  const ops = [];
  mongoose.set("debug", (collection, method) => ops.push([collection, method]));
  try {
    assert.equal((await f.engine.tick()).status, "disabled");
    await f.engine.poll();
    assert.equal((await life.publicView()).enabled, false);
    assert.deepEqual(ops, []);
  } finally { mongoose.set("debug", false); }
});

test("Mongo: sweep uses the manual bodies path, honours settle/holds/cap, closes cycles and stamps both recycle paths", async (t) => {
  const f = setup(t, { autoRecycleMaxPerTick: 2, noclaimRelistRecycled: true });
  // Queued in the running disconnect batch. Rows run in login order, so the
  // name sorts before the two recycled ones and the cap of 2 still reaches it.
  const batch = (await mongoose.connection.db.collection("twitchdisconnectbatches").insertOne({ active: true, paused: false })).insertedId;
  const queued = await account("BatchQueued");
  await mongoose.connection.db.collection("twitchdisconnectitems").insertOne({ batchId: batch, login: queued.usernameLower, state: "planned" });
  const farm = await account("Farm", { manualSold: true });
  const managed = await account("Managed", { claimedNote: "sold by hand" });
  await Bot.create({ login: managed.username, clientSecret: managed.clientSecret, soldAt: ago(40), lastScanStatus: "ok" });
  await delivered(managed);
  const history = await Ledger.create({ source: "noclaim", login: farm.username, loginLower: farm.usernameLower,
    poolAccountId: String(farm._id), game: "overwatch", status: "sold", soldAt: ago(40) });
  const young = await account("Young");
  await Usage.create({ accountId: young._id, event: "sold", at: ago(2) });
  const held = await account("Held");
  await Test.create({ login: held.usernameLower, active: true, state: "pending" });
  const capture = await account("Capture");
  await mongoose.connection.db.collection("twitchcapturejobs").insertOne({ login: capture.usernameLower, status: "queued" });
  // The capture lab's real in-flight shape: active:true with a lab state.
  const lab = await account("LabJob");
  await mongoose.connection.db.collection("twitchcapturejobs").insertOne({ login: lab.usernameLower, state: "logging_in", active: true });
  const noAnchor = await account("NoAnchor", {}, false);
  // Every fixture the automatic pass picks is also eligible on the manual tab.
  const manual = await spent.gatherSpentAccounts();
  assert.ok(manual.filter((r) => [String(farm._id), String(managed._id)].includes(String(r.id))).every((r) => r.recyclable));
  const result = await f.engine.tick();
  assert.equal(result.counts.recycled, 2);
  assert.equal(result.counts.active_capture, 2); // queued job + lab job in logging_in
  assert.equal(result.counts.disconnect_queued, 1);
  const changed = await Pool.find({ status: "available" }).lean();
  assert.deepEqual(changed.map((p) => p.username).sort(), ["Farm", "Managed"]);
  assert.ok(changed.every((p) => p.recycleCount === 1 && p.lastRecycledAt instanceof Date && !p.manualSold));
  assert.ok(changed.every((p) => p.soldGames.includes("overwatch")));
  assert.equal((await Ledger.findById(history._id).lean()).cycleClosedBy, "auto-recycler");
  assert.equal(f.scan.mock.callCount(), 1); assert.equal(f.token.mock.callCount(), 1);
  assert.equal(f.waits.length, 1); assert.ok(f.waits[0] >= 500);
  assert.equal(await Usage.countDocuments({ event: "recycled", actor: "auto-recycler" }), 2);
  assert.equal(await AutoFarmEvent.countDocuments({ type: "recycled", actor: "auto-recycler" }), 2);
  assert.equal(await SystemEvent.countDocuments({ action: "auto_recycle_tick", actor: "auto-recycler" }), 1);
  assert.equal((await State.findById("sweep").lean()).owner, "");
  for (const p of [young, held, capture, lab, queued, noAnchor]) assert.equal((await Pool.findById(p._id).lean()).recycleCount, 0);
});

for (const managed of [false, true]) {
  test("Mongo: manual " + (managed ? "managed" : "farm-spent") + " recycle increments history once; CAS failure cannot increment", async (t) => {
    setup(t);
    const p = await account("Manual", managed ? { claimedNote: "sold by hand" } : {});
    if (managed) {
      await Bot.create({ login: p.username, clientSecret: p.clientSecret, lastScanStatus: "ok" });
      await delivered(p);
    }
    assert.equal((await spent.recycleBodies([{ login: p.username }]))[0].recycled, true);
    const once = await Pool.findById(p._id).lean();
    assert.equal(once.recycleCount, 1); assert.ok(once.lastRecycledAt instanceof Date);
    assert.equal((await spent.recycleBodies([{ login: p.username }]))[0].recycled, false);
    assert.equal((await Pool.findById(p._id).lean()).recycleCount, 1);
    // Stale row's guarded claim no longer matches.
    const stale = { username: p.username, recyclable: true, _pool: p.toObject(), _facts: { farmSpent: true } };
    assert.equal((await spent.recycleFarmSpentRow(stale)).recycled, false);
    assert.equal((await Pool.findById(p._id).lean()).recycleCount, 1);
  });
}

test("Mongo: in-process single flight, second-process lease exclusion, and stale takeover", async (t) => {
  const f = setup(t); await account("Lease");
  let enter, release;
  const entered = new Promise((r) => { enter = r; });
  const first = createAutoRecycler({ ...f.deps, spent: { ...spent, gatherSpentAccounts: async () => {
    enter(); await new Promise((r) => { release = r; }); return spent.gatherSpentAccounts();
  } } });
  const pending = first.tick(); await entered;
  assert.equal((await first.tick()).status, "busy");
  assert.equal((await f.engine.tick()).status, "leased");
  release(); assert.equal((await pending).counts.recycled, 1);
  await State.updateOne({ _id: "sweep" }, { $set: { owner: "crashed", expiresAt: new Date(now - 1) } });
  assert.equal((await f.engine.tick()).status, "completed");
  assert.equal((await State.findById("sweep").lean()).owner, "");
});

test("Mongo: unverified stops inside a batch and persists three-tick stuck state across instances", async (t) => {
  const f = setup(t);
  for (let i = 0; i < 4; i++) await account("Retry" + i);
  f.token.mock.mockImplementation(async () => { throw Error("fixture transient"); });
  for (let n = 0; n < 3; n++) {
    const r = await createAutoRecycler(f.deps).tick();
    assert.equal(r.attempted, 3); assert.equal(r.stoppedEarly, "rescan_unverified");
  }
  assert.equal((await State.findById("sweep").lean()).unverified.filter((f) => f.count === 3).length, 3);
  const r = await createAutoRecycler(f.deps).tick();
  assert.equal(r.counts.stuck_unverified, 3); assert.equal(r.attempted, 1);
  assert.equal(await Pool.countDocuments({ recycleCount: { $gt: 0 } }), 0);
});

test("Mongo: capture read failure and fleet read failure hold without token checks", async (t) => {
  const f = setup(t); await account("FailClosed");
  const db = mongoose.connection.db, original = db.collection.bind(db);
  const raw = t.mock.method(db, "collection", (name, ...args) => {
    if (name === "twitchcapturejobs") throw Error("fixture raw read failed");
    return original(name, ...args);
  });
  assert.equal((await f.engine.tick()).counts.capture_read_failed, 1);
  raw.mock.restore();
  fleet.recycleHomes.mock.mockImplementation(async () => { throw Error("fixture host unreadable"); });
  assert.equal((await f.engine.tick()).counts.not_eligible, 1);
  assert.equal(f.token.mock.callCount(), 0);
});

test("Mongo: a capture/reuse hold arriving during token check blocks the guarded pool write", async (t) => {
  const f = setup(t); const p = await account("NewHold");
  f.token.mock.mockImplementation(async () => {
    await Test.create({ login: p.usernameLower, state: "pending", active: true });
    return { twitchId: "fixture-user" };
  });
  const r = await f.engine.tick();
  // The new hold skips this one account; the run itself carries on.
  assert.equal(r.stoppedEarly, "");
  assert.equal(r.counts.active_reuse_test, 1);
  assert.equal(r.counts.recycled || 0, 0);
  assert.equal((await Pool.findById(p._id).lean()).recycleCount, 0);
});

test("Mongo: an expired lease after token check cannot write", async (t) => {
  const f = setup(t); const p = await account("ExpiredLease");
  let clock = now;
  f.token.mock.mockImplementation(async () => { clock += LEASE_MS + 1; return { twitchId: "fixture-user" }; });
  const r = await createAutoRecycler({ ...f.deps, now: () => clock }).tick();
  assert.equal(r.stoppedEarly, "lease_lost");
  assert.equal((await Pool.findById(p._id).lean()).recycleCount, 0);
});

test("Mongo: lifecycle counts and all five stuck classes equal fixture hand counts; cache/response contain no credentials", async (t) => {
  const f = setup(t, { reuseDisconnectedSoldGames: ["overwatch"] });
  const available = await account("Available", { status: "available", recycleCount: 1, lastRecycledAt: ago(20) });
  await Ledger.create({ source: "noclaim", loginLower: available.usernameLower, poolAccountId: String(available._id), game: "overwatch", status: "sold", soldAt: ago(40) });
  await Test.create({ login: available.usernameLower, poolId: available._id, state: "verified", active: false,
    holdReleasedAt: ago(8), reason: "disconnected_relink_delivery_pending", finishedAt: ago(8),
    plan: { target: { login: available.usernameLower, userId: available.twitchId } },
    result: { verified: true, authorizationRemoved: true, otherAppsUnchanged: true, inventoryStable: true,
      linkDisconnected: true, after: { link: { connected: false, game: "overwatch" } } } });
  await account("FarmGap", { claimedNote: "noclaim-farm:rust", claimedAt: ago(4), recycleCount: 1, lastRecycledAt: ago(10) });
  await account("Listed", { listed: true, recycleCount: 1, lastRecycledAt: ago(10) });
  const sold = await account("Resold", { recycleCount: 1, lastRecycledAt: ago(10) });
  await Usage.create({ accountId: sold._id, event: "sold", at: ago(1) });
  await account("Dead", { lastCheckStatus: "token_invalid" });
  await account("Retry");
  await State.create({ _id: "sweep", owner: "", expiresAt: new Date(0), unverified: [{ login: "retry", count: 3 }] });
  const token = await account("Token", { claimedNote: "sold by hand" }); await delivered(token);
  const expiry = await account("Expiry", { claimedNote: "sold by hand" }); await delivered(expiry);
  await Drop.create({ account: expiry._id, login: expiry.username, benefitId: "expired-fixture", game: "rust", awardedAt: ago(200), soldAt: null });
  const view = await life.publicView();
  assert.deepEqual([view.counts.recycledAvailable, view.counts.recycledFarming, view.counts.recycledListed, view.counts.resoldAfterRecycle, view.counts.deadToken], [1, 1, 1, 1, 1]);
  assert.equal(view.counts.reuseReady.overwatch, 1);
  assert.equal(view.counts.awaitingDisconnect.overwatch, 7);
  assert.deepEqual(view.counts.stuck, { farmingWithoutListing: 1, unverified: 1, poolTokenCandidate: 1, expiredDrops: 1, disconnectNotReused: 1 });
  assert.ok(!JSON.stringify(view).includes("fixture-token"));
  assert.ok(!JSON.stringify(view).includes("poolTokenCandidate\":{\""));
  const ops = [];
  mongoose.set("debug", (c, m) => ops.push([c, m]));
  try { await life.publicView(); assert.deepEqual(ops, []); } finally { mongoose.set("debug", false); }
  assert.equal(f.token.mock.callCount() + f.scan.mock.callCount(), 0);
});

test("Mongo: digest stamp permits at most one sender across concurrent processes/restarts/UTC days", async (t) => {
  const f = setup(t, { recycleDigest: true, autoRecycle: false });
  let sends = 0, clock = now;
  const deps = { state: State, getSettings: () => f.af, now: () => clock,
    load: async () => ({ stuck: classifyStuck([], clock) }),
    send: async () => { sends++; return { sent: 1, configured: true }; }, log: async () => {} };
  await Promise.all([createDigest(deps).sendDaily(), createDigest(deps).sendDaily()]);
  assert.equal(sends, 1);
  await createDigest(deps).sendDaily(); assert.equal(sends, 1);
  clock += DAY;
  await createDigest(deps).sendDaily(); assert.equal(sends, 2);
  assert.equal((await State.findById("digest").lean()).digestDay, new Date(clock).toISOString().slice(0, 10));
});

function noclaimTree(t) {
  const nc = require("../utils/noclaimFleet");
  t.mock.method(nc, "sh", async () => "__CFG__" + nc.configPath("1") + "\n" +
    JSON.stringify({ TwitchSettings: { TwitchUsers: [{ ClientSecret: "noclaim-fixture-secret", Login: "nc" }] } }) + "\n__END__1");
}

test("Mongo: unreadable bot homes stop the run at the first refusal, with no token checks", async (t) => {
  const f = setup(t); await account("HomesA"); await account("HomesB"); await account("HomesC");
  fleet.recycleHomes.mock.mockImplementation(async () => { throw Error("fixture host unreadable"); });
  const r = await f.engine.tick();
  assert.equal(r.attempted, 1);
  assert.equal(r.counts.not_eligible, 1);
  assert.equal(r.stoppedEarly, "bot_homes_unreadable");
  assert.equal(f.token.mock.callCount(), 0); assert.equal(f.waits.length, 0);
  assert.equal(await Pool.countDocuments({ status: "available" }), 0);
});

test("Mongo: a ledger host is never read live; any bot record there (token or login) blocks", async (t) => {
  setup(t, { recycleLedgerHosts: ["pi"] });
  fleet.recycleHomes.mock.restore(); // the real check, host IO stubbed below
  t.mock.method(hosts, "listHosts", () => [{ id: "pi" }, { id: "fixture-live" }]);
  t.mock.method(hosts, "resolveHost", (id) => ({ id }));
  const dirs = t.mock.method(hosts, "readdir", async (host) => {
    if (host.id === "pi") throw Error("the Pi must not be read");
    return ["config.json"];
  });
  const live = await account("LiveHomed");
  t.mock.method(hosts, "readFiles", async () => ({ "config.json": { ok: true,
    text: JSON.stringify({ TwitchSettings: { TwitchUsers: [{ ClientSecret: live.clientSecret, Login: "x", Enabled: false }] } }) } }));
  noclaimTree(t);
  const byLogin = await account("PiByLogin");
  await Bot.create({ host: "pi", login: "pibylogin", clientSecret: "old-pi-token-not-in-pool" });
  const byToken = await account("PiByToken");
  await Bot.create({ host: "pi", login: "renamed-on-pi", clientSecret: byToken.clientSecret });
  const clean = await account("Clean");
  const results = await spent.recycleBodies(["Clean", "LiveHomed", "PiByLogin", "PiByToken"].map((login) => ({ login })));
  const by = Object.fromEntries(results.map((r) => [r.login, r]));
  assert.equal(by.Clean.recycled, true, JSON.stringify(by.Clean));
  assert.match(by.LiveHomed.reason, /still in a bot config/);
  assert.match(by.PiByLogin.reason, /bot record on a host checked from server records/);
  assert.match(by.PiByToken.reason, /still in a bot config/);
  assert.ok(results.every((r) => !r.code));
  assert.deepEqual(dirs.mock.calls.map((c) => c.arguments[0].id), ["fixture-live"]);
  for (const p of [live, byLogin, byToken]) assert.equal((await Pool.findById(p._id).lean()).recycleCount, 0);
  assert.equal((await Pool.findById(clean._id).lean()).status, "available");
});

test("Mongo: without a ledger host an unreadable Pi still blocks every account", async (t) => {
  setup(t);
  fleet.recycleHomes.mock.restore();
  t.mock.method(hosts, "listHosts", () => [{ id: "pi" }, { id: "fixture-live" }]);
  t.mock.method(hosts, "resolveHost", (id) => ({ id }));
  t.mock.method(hosts, "readdir", async (host) => { if (host.id === "pi") throw Error("timeout"); return []; });
  t.mock.method(hosts, "readFiles", async () => ({}));
  noclaimTree(t);
  await account("Clean");
  const [r] = await spent.recycleBodies([{ login: "Clean" }]);
  assert.equal(r.recycled, false); assert.equal(r.code, "bot_homes_unreadable");
});
