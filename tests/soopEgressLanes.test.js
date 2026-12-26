// Two connections at once for the SOOP farm (utils/soop/egressLanes.js): who goes
// where, when an account moves, and that the ones the first connection cannot
// carry really farm on the second. No network.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

process.env.CRED_SECRET ||= "soop-farm-test-cred-secret";

const { createLanes, createMoveNotice } = require("../utils/soop/egressLanes");
const { createGeoResolver } = require("../utils/soop/geo");
const SoopAccount = require("../models/SoopAccount");
const SoopFarmTask = require("../models/SoopFarmTask");
const farm = require("../utils/soopFarm");

// The fake SOOP lives on another branch (codex/reward-profiles-1213) until that
// is merged; without it the tests of the farm itself are skipped.
let createFakeSoop = null;
let MongoMemoryServer = null;
try {
  ({ createFakeSoop } = require("./helpers/soopFake"));
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch (err) {
  if (err.code !== "MODULE_NOT_FOUND") throw err;
}
const farmTest = (name, fn) => test(name, { skip: MongoMemoryServer ? false : "no fake SOOP here" }, fn);

const SEC = 1000;
const MIN = 60 * SEC;
const ENV = {
  SOOP_PROXY_OVERFLOW_URL: "socks5h://127.0.0.1:1089",
  SOOP_EGRESS_STATE_FILE: "main.json",
  SOOP_OVERFLOW_STATE_FILE: "overflow.json",
  SOOP_MAIN_MAX: "3",
  SOOP_LANE_MAX: "6",
};
const NAMES = { main: "Pi", backup: "MacBook", backup2: "phone" };

function rig({ env = {}, rules = {}, clock = null } = {}) {
  let t = 1_000_000_000;
  const now = clock || (() => t);
  const good = () => ({ ok: true, fails: 0 });
  const state = {
    "main.json": { active: "main", epoch: 6, names: NAMES, health: { main: good(), backup: good() } },
    "overflow.json": { active: "main", epoch: 2, names: { main: "MacBook", backup: "phone" }, health: { main: good(), backup: good() } },
  };
  const running = { "main.json": true, "overflow.json": true };
  const lanes = createLanes({
    env: { ...ENV, ...env },
    now,
    read: (f) => (state[f] ? { ...state[f], at: running[f] ? now() : now() - 10 * MIN } : null),
    rules,
    transportFactory: ({ proxyUrl }) => ({ proxyUrl }),
    geoFactory: (o) => ({ epoch: o.epoch }),
  });
  return {
    lanes,
    state,
    running,
    skip: (ms) => (t += ms),
    die: (file, ...roles) => roles.forEach((role) => (state[file].health[role] = { ok: false, fails: 5 })),
    blip: (file, role) => (state[file].health[role] = { ok: false, fails: 1 }),
  };
}
const use = (main = {}, overflow = {}) => {
  const full = (u) => ({ watching: 0, joined: 0, counted: 0, ...u });
  return { main: full(main), overflow: full(overflow) };
};
// Places n accounts one after another, as a wake does.
function placeAll(lanes, n) {
  const c = { main: 0, overflow: 0 };
  for (let i = 0; i < n; i++) c[lanes.place("a" + i, c)] += 1;
  return c;
}

test("lanes: off without all three settings, and then nothing changes", () => {
  for (const key of ["SOOP_PROXY_OVERFLOW_URL", "SOOP_EGRESS_STATE_FILE", "SOOP_OVERFLOW_STATE_FILE"]) {
    const { lanes } = rig({ env: { [key]: "" } });
    assert.equal(lanes.enabled, false, key);
    assert.deepEqual(placeAll(lanes, 9), { main: 9, overflow: 0 });
    assert.deepEqual(lanes.optionsFor("a1", true), {});
    assert.equal(lanes.trouble("a1", "link", use()), null);
    assert.equal(lanes.epoch(), null);
    assert.equal(lanes.describe(), null);
  }
});

test("place: the first fill the main lane, the leftover go to the second, a big farm is shared evenly", () => {
  assert.deepEqual(placeAll(rig().lanes, 3), { main: 3, overflow: 0 });
  assert.deepEqual(placeAll(rig().lanes, 5), { main: 3, overflow: 2 });
  assert.deepEqual(placeAll(rig().lanes, 6), { main: 3, overflow: 3 });
  assert.deepEqual(placeAll(rig().lanes, 11), { main: 6, overflow: 5 });
  const real = rig({ env: { SOOP_MAIN_MAX: "", SOOP_LANE_MAX: "" } }).lanes;
  assert.deepEqual(placeAll(real, 395), { main: 250, overflow: 145 });
});

test("place: with the second lane down everyone stays on the main one, and the other way round", () => {
  const a = rig();
  a.running["overflow.json"] = false; // its switcher is not running
  assert.deepEqual(placeAll(a.lanes, 5), { main: 5, overflow: 0 });
  const b = rig();
  b.die("overflow.json", "main", "backup");
  assert.deepEqual(placeAll(b.lanes, 5), { main: 5, overflow: 0 });
  const c = rig();
  c.running["main.json"] = false;
  assert.deepEqual(placeAll(c.lanes, 5), { main: 0, overflow: 5 });
});

test("options: the second lane has its own way out and its own country, which follows its own switches", () => {
  const { lanes, state, skip } = rig();
  placeAll(lanes, 5);
  assert.deepEqual(lanes.optionsFor("a0", true), {});
  const o = lanes.optionsFor("a4", true);
  assert.equal(o.transport.proxyUrl, ENV.SOOP_PROXY_OVERFLOW_URL);
  assert.equal(o.geo.epoch(), 2);
  assert.equal(lanes.optionsFor("a3", true).geo, o.geo, "one country lookup for the whole lane");
  state["overflow.json"].epoch = 3;
  skip(2 * SEC);
  assert.equal(o.geo.epoch(), 3);
  state["main.json"].epoch = 9;
  skip(2 * SEC);
  assert.equal(o.geo.epoch(), 3, "a switch of the main lane is not its business");
});

test("geo: the second lane asks SOOP again after its own switch", async () => {
  const { lanes, state, skip } = rig();
  const geo = createGeoResolver({ env: {}, epoch: lanes.epoch });
  let seen = "JP";
  let asked = 0;
  const look = async () => (asked++, seen);
  assert.equal((await geo.get(look)).cc, "JP");
  state["main.json"].epoch += 1;
  skip(2 * SEC);
  assert.equal((await geo.get(look)).cc, "JP");
  assert.equal(asked, 1);
  seen = "LK";
  state["overflow.json"].epoch += 1;
  skip(2 * SEC);
  assert.equal((await geo.get(look)).cc, "LK");
});

test("trouble: two failed connections on a healthy lane move the account, one does not", () => {
  const { lanes, skip } = rig();
  lanes.place("a", { main: 0, overflow: 0 });
  const u = use({ watching: 3, joined: 2 });
  assert.equal(lanes.trouble("a", "link", u), null);
  skip(5 * SEC);
  assert.equal(lanes.trouble("a", "link", u), null, "too close together to tell");
  skip(30 * SEC);
  const m = lanes.trouble("a", "link", u);
  assert.deepEqual([m.from, m.to, m.fromDevice, m.toDevice], ["main", "overflow", "Pi", "MacBook"]);
  assert.equal(lanes.laneOf("a"), "overflow");
  assert.equal(lanes.outdated("a", true), false, "no client was made yet");
});

test("trouble: failures far apart are not a pattern", () => {
  const { lanes, skip } = rig();
  lanes.place("a", { main: 0, overflow: 0 });
  for (let i = 0; i < 6; i++) {
    assert.equal(lanes.trouble("a", "link", use()), null);
    skip(11 * MIN);
  }
});

test("trouble: a lane whose device is dying is left to its switcher", () => {
  const { lanes, blip, state, skip } = rig();
  lanes.place("a", { main: 0, overflow: 0 });
  blip("main.json", "main");
  for (let i = 0; i < 5; i++) {
    skip(30 * SEC);
    assert.equal(lanes.trouble("a", "link", use()), null);
  }
  // Switched: the main lane now ends in the MacBook too, so there is nowhere better.
  state["main.json"].active = "backup";
  for (let i = 0; i < 5; i++) {
    skip(30 * SEC);
    assert.equal(lanes.trouble("a", "link", use()), null);
  }
});

test("trouble: a lane without a switcher at all is left at once", () => {
  const { lanes, running, skip } = rig();
  lanes.place("a", { main: 0, overflow: 0 });
  running["main.json"] = false;
  skip(2 * SEC);
  assert.equal(lanes.trouble("a", "link", use()).to, "overflow");
  running["main.json"] = true;
  running["overflow.json"] = false;
  skip(2 * SEC);
  assert.equal(lanes.trouble("a", "link", use()).to, "main", "and back, without waiting out the settle time");
});

test("trouble: nobody moves when SOOP itself is failing, or when the other lane is full or down", () => {
  const at = (u, prep = () => {}) => {
    const x = rig();
    x.lanes.place("a", { main: 0, overflow: 0 });
    x.lanes.place("b", { main: 3, overflow: 0 });
    prep(x);
    x.lanes.trouble("a", "link", u);
    x.skip(30 * SEC);
    return x.lanes.trouble("a", "link", u);
  };
  const stuckThere = (x) => assert.equal(x.lanes.trouble("b", "link", use({ watching: 3 }, { watching: 2 })), null);
  assert.equal(at(use({ watching: 3 }, { watching: 2, joined: 0 }), stuckThere), null, "nobody gets through there either");
  assert.equal(at(use({ watching: 3 }, { watching: 2, joined: 1 }), stuckThere).to, "overflow", "one of them did");
  assert.equal(at(use({ watching: 3 }, { watching: 2, joined: 0 })).to, "overflow", "the first ones are only just joining");
  assert.equal(at(use({ watching: 3 }, { watching: 6, joined: 6 })), null, "full");
  assert.equal(at(use(), (x) => x.blip("overflow.json", "main")), null, "failing");
  assert.equal(at(use({ watching: 3 }, { watching: 2, joined: 1 })).to, "overflow");
});

test("trouble: joined but not counted moves only where others on the same campaign are counted", () => {
  const { lanes, skip } = rig();
  lanes.place("a", { main: 0, overflow: 0 });
  assert.equal(lanes.trouble("a", "flat", use({ watching: 3, joined: 3 }, { watching: 2, joined: 2 })), null, "the stream ended for everyone");
  assert.equal(lanes.trouble("a", "flat", use({ watching: 3, joined: 3 }, { watching: 2, joined: 2, counted: 1 })).to, "overflow");
  skip(5 * MIN);
  const back = use({ watching: 3, joined: 3, counted: 3 }, { watching: 2 });
  assert.equal(lanes.trouble("a", "flat", back), null, "no bouncing");
  skip(6 * MIN);
  assert.equal(lanes.trouble("a", "flat", back).to, "main");
});

test("place: an account that moved starts there again for six hours, unless that lane is gone", () => {
  const { lanes, skip, running } = rig();
  lanes.place("a", { main: 0, overflow: 0 });
  lanes.trouble("a", "flat", use({}, { counted: 1 }));
  assert.equal(lanes.place("a", { main: 0, overflow: 0 }), "overflow");
  running["overflow.json"] = false;
  skip(2 * SEC);
  assert.equal(lanes.place("a", { main: 0, overflow: 0 }), "main");
  running["overflow.json"] = true;
  skip(7 * 60 * MIN);
  assert.equal(lanes.place("a", { main: 0, overflow: 0 }), "main");
});

test("claims and checks of an account that is not watching pass over a dead lane", () => {
  const { lanes, running, skip } = rig();
  placeAll(lanes, 5);
  assert.ok(lanes.optionsFor("a4").transport);
  assert.equal(lanes.outdated("a4"), false);
  running["overflow.json"] = false;
  skip(2 * SEC);
  assert.equal(lanes.outdated("a4"), true);
  assert.equal(lanes.outdated("a4", true), false, "a running session is handled by trouble()");
  assert.deepEqual(lanes.optionsFor("a4"), {});
  assert.equal(lanes.outdated("a4"), false);
});

test("notice: one message for a wave, retried until delivered, at most one an hour", async () => {
  let t = 0;
  let up = false;
  const sent = [];
  const n = createMoveNotice({ now: () => t, send: async (x) => up && !!sent.push(x) });
  const move = { fromDevice: "Pi", toDevice: "MacBook" };
  for (let i = 0; i < 12; i++) n.add(move);
  assert.equal(await n.pass(), false, "still settling");
  t += 3 * MIN;
  assert.equal(await n.pass(), false, "telegram is down");
  up = true;
  assert.equal(await n.pass(), true);
  assert.match(sent[0], /^SOOP connection: 12 accounts could not farm properly through the Pi, so they moved to the MacBook\.\nFarming continues there\.$/);
  n.add(move);
  t += 30 * MIN;
  assert.equal(await n.pass(), false);
  t += 31 * MIN;
  assert.equal(await n.pass(), true);
  assert.match(sent[1], /^SOOP connection: 1 account could not farm properly through the Pi, so it moved/);
  t += 90 * MIN;
  assert.equal(await n.pass(), false, "nothing new");
});

// ---- the farm itself -------------------------------------------------------

const FAST = { pollMs: 20, idleMs: 20, retryMs: 20, joinWaitMs: 300, flatPolls: 3, backoffMs: [40], readFailures: 3, primePaceMs: 1, parkCooldownMs: 60, linkLookMs: 5, rejoinSpreadMs: 5 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mongod;
let world;
let x;
let refuses; // (lane, id) => true when that lane cannot carry that account
const held = new Map(); // id -> its last stream
let mutes; // (lane, id) => true when SOOP counts nothing for it there

async function until(fn, label, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) assert.fail("timed out waiting for: " + label);
    await sleep(10);
  }
}

async function fresh() {
  x = rig({ clock: Date.now, rules: { linkSpanMs: 0 } });
  refuses = () => false;
  mutes = () => false;
  const messages = [];
  await farm._reset({ store: { ttlMs: 15 }, lanes: x.lanes, laneNotice: { add: (m) => messages.push(m), pass: async () => false } });
  await Promise.all([SoopAccount.deleteMany({}), SoopFarmTask.deleteMany({})]);
  world = createFakeSoop();
  farm.setClientFactory((cookies, o) => {
    const lane = x.lanes.optionsFor(o.id, farm.sessions.has(o.id)).transport ? "overflow" : "main";
    const c = world.clientFor(cookies, o);
    let floor = null;
    return {
      ...c,
      lane,
      openBridge: (...a) => {
        if (refuses(lane, o.id)) return { joined: false, closed: true, error: null, stop() {} };
        const b = c.openBridge(...a);
        held.set(o.id, b);
        return b;
      },
      missions: async () => {
        const rows = await c.missions();
        if (!mutes(lane, o.id)) return rows;
        floor = floor || rows.map((r) => r.minutes);
        return rows.map((r, i) => ({ ...r, minutes: floor[i] || 0 }));
      },
    };
  });
  farm.timings = FAST;
  farm.autoInventory = false;
  farm.egressEpoch = () => x.state["main.json"].epoch;
  return messages;
}

async function startBot(n) {
  const camp = world.addCampaign({ live: true, itemList: [30] });
  const ids = [];
  for (let i = 0; i < n; i++) {
    const cookies = world.addAccount({ id: "acc" + i });
    const [r] = await farm.importAccounts(JSON.stringify(cookies));
    assert.equal(r.ok, true, r.error);
    ids.push("acc" + i);
  }
  await farm.campaignsView({ force: true });
  const { ok, error, bot } = await farm.createBot({ mode: "campaign", dropsIdx: camp.dropsIdx, accountIds: ids });
  assert.equal(ok, true, error);
  return { ids, bot };
}
const lanesNow = () => {
  const c = { main: 0, overflow: 0 };
  for (const s of farm.sessions.values()) if (s.view.state === "farming") c[s.lane] += 1;
  return c;
};
const finished = (id) => Object.values(farm.progress.get(id) || {}).some((q) => q.done || q.max >= 30);
async function watchToTheEnd(ids) {
  for (let i = 0; i < 80; i++) {
    if (!farm.sessions.size) break;
    world.advance(1);
    await sleep(35);
  }
  for (const id of ids) await until(() => finished(id), id + " reaches its goal", 2000);
}

test.before(async () => {
  if (!MongoMemoryServer) return;
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
test.after(async () => {
  if (!MongoMemoryServer) return;
  await farm._reset();
  await mongoose.disconnect();
  await mongod.stop();
});

farmTest("farm: the leftover accounts watch through the second connection and all of them finish", async () => {
  await fresh();
  const { ids } = await startBot(5);
  await until(() => lanesNow().main + lanesNow().overflow === 5, "five on air");
  assert.deepEqual(lanesNow(), { main: 3, overflow: 2 });
  for (const s of farm.sessions.values()) assert.equal(farm.clients.get(s.id).lane, s.lane, "the client leaves through the lane it was given");
  assert.equal(world.bridges().length, 5, "one stream per account");
  const seen = (await farm.stateView()).egressLanes;
  assert.deepEqual([seen.main.device, seen.main.watching, seen.overflow.device, seen.overflow.watching], ["Pi", 3, "MacBook", 2]);
  await watchToTheEnd(ids);
});

farmTest("farm: accounts the first connection cannot carry move to the second by themselves and finish", async () => {
  const moved = await fresh();
  refuses = (lane, id) => lane === "main" && (id === "acc1" || id === "acc2");
  const { ids } = await startBot(3);
  await until(() => lanesNow().main === 1 && lanesNow().overflow === 2, "the two leftover on the second connection");
  assert.equal(moved.length, 2);
  assert.equal(world.bridges().length, 3);
  await watchToTheEnd(ids);
});

farmTest("farm: accounts SOOP does not count on the first connection move to where it counts", async () => {
  const moved = await fresh();
  mutes = (lane) => lane === "main";
  const { ids } = await startBot(5);
  await until(() => lanesNow().main + lanesNow().overflow === 5, "five on air");
  for (let i = 0; i < 40 && moved.length < 3; i++) {
    world.advance(1);
    await sleep(35);
  }
  assert.equal(moved.length, 3, "the three on the first connection");
  assert.ok([...farm.sessions.values()].every((s) => s.lane === "overflow"));
  await watchToTheEnd(ids);
});

farmTest("farm: when the stream itself counts nothing, nobody moves", async () => {
  const moved = await fresh();
  mutes = () => true;
  await startBot(5);
  await until(() => lanesNow().main + lanesNow().overflow === 5, "five on air");
  for (let i = 0; i < 15; i++) {
    world.advance(1);
    await sleep(25);
  }
  assert.equal(moved.length, 0);
});

farmTest("farm: the second switcher dying sends its accounts back to the first connection", async () => {
  await fresh();
  const { ids } = await startBot(5);
  await until(() => lanesNow().overflow === 2, "two on the second connection");
  x.running["overflow.json"] = false;
  refuses = (lane) => lane === "overflow";
  for (const s of farm.sessions.values()) {
    if (s.lane !== "overflow") continue;
    held.get(s.id).stop();
    held.get(s.id).closed = true;
  }
  const all = () => [...farm.sessions.values()];
  await until(() => all().length === 5 && all().every((s) => s.lane === "main"), "all five on the first", 8000);
  await watchToTheEnd(ids);
});
