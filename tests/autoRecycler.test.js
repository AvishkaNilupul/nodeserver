const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createAutoRecycler, LEASE_MS } = require("../utils/autoRecycler");
const evidence = require("../utils/autoRecycleEvidence");
const DAY = evidence.DAY;
const lean = (value) => ({ lean: async () => value });
function fixture(overrides = {}) {
  let clock = Date.parse("2026-12-16T00:00:00Z");
  const af = { autoRecycle: true, autoRecycleEveryMin: 30, autoRecycleMaxPerTick: 60,
    autoRecycleSettleDays: 7, autoRecyclePaceMs: 2000, recycleDigest: false, recycleCooldownDays: 14,
    noclaimRelistRecycled: false, reuseDisconnectedSoldGames: [],
    unclaimedRetireSold: false, unclaimedRetireHandovers: false, ...overrides };
  const f = { af, rows: [], records: [], calls: [], events: [], waits: [], readCount: 0 };
  f.add = (login, changes = {}) => {
    const row = { username: login, recyclable: true, _pool: { _id: login }, ...changes };
    f.rows.push(row); return row;
  };
  let doc;
  const state = {
    findOneAndUpdate(q, u, opts) {
      f.calls.push({ q, u, opts }); f.readCount++;
      assert.equal(opts.returnDocument, "after"); assert.equal(opts.new, undefined);
      if (opts.upsert) {
        if (doc && doc.expiresAt > new Date(clock)) {
          return { lean: async () => { throw Object.assign(Error("duplicate"), { code: 11000 }); } };
        }
        doc = { ...(doc || {}), ...u.$set };
        return lean({ ...doc });
      }
      if (!doc || q.owner !== doc.owner || doc.expiresAt <= new Date(clock)) return lean(null);
      Object.assign(doc, u.$set);
      return lean({ ...doc });
    },
    async updateOne(q, u) { f.records.push({ q, u }); if (doc && doc.owner === q.owner) Object.assign(doc, u.$set); },
  };
  const spent = { RECYCLE_BATCH: 20,
    async gatherSpentAccounts() { f.readCount++; if (f.gather) await f.gather(); return f.rows; },
    async recycleBodies(bodies, opts) {
      f.batches = (f.batches || []).concat([bodies]);
      assert.equal(opts.actor, "auto-recycler");
      const selected = bodies.map((b) => f.rows.find((r) => r.username === b.login));
      const guard = await opts.prepare(selected);
      const results = [];
      for (const row of selected) {
        if (opts.shouldStop()) break;
        await opts.beforeEach(row);
        const held = guard(row);
        if (!held) await opts.beforeCommit(row);
        f.calls.push({ login: row.username, at: clock });
        const result = held || { login: row.username, recycled: true, status: "recycled", ...(f.result ? f.result(row) : {}) };
        results.push(result); await opts.onResult(result);
      }
      return results;
    },
  };
  const deps = { state, spent, getSettings: () => af, now: () => clock,
    sleep: async (ms) => { f.waits.push(ms); clock += ms; },
    loadEvidence: async (rows) => {
      f.readCount++; assert.ok(rows.length <= 20);
      return new Map(rows.map((r) => [r.username, { anchor: clock - 8 * DAY, hold: "", ...(f.facts ? f.facts(r) : {}) }]));
    },
    log: async (e) => f.events.push(e),
  };
  f.engine = createAutoRecycler(deps);
  f.another = () => createAutoRecycler(deps);
  f.advance = (ms) => { clock += ms; };
  f.doc = () => doc;
  f.setDoc = (d) => { doc = d; };
  return f;
}
for (const value of [false, undefined, "true", 1]) {
  test("autoRecycle literal switch OFF: " + String(value), async () => {
    const f = fixture({ autoRecycle: value });
    assert.equal((await f.engine.tick()).status, "disabled");
    await f.engine.poll();
    assert.equal(f.readCount, 0); assert.equal(f.events.length, 0); assert.equal(f.records.length, 0);
  });
}
test("OFF start/poll does no scheduled tick work; switching on works without restart", async () => {
  let callback, reads = 0, settings = { autoRecycle: false, recycleDigest: false };
  const service = createAutoRecycler({ getSettings: () => settings,
    setInterval: (fn) => { callback = fn; return { unref() {} }; }, clearInterval() {},
    state: { findOneAndUpdate() { reads++; return lean(null); } },
  });
  service.start(); service.start(); await callback(); await service.poll();
  assert.equal(reads, 0);
  settings = { autoRecycle: true, autoRecycleEveryMin: 30 };
  await service.poll(); assert.equal(reads, 1);
  settings.autoRecycle = false; await service.poll(); assert.equal(reads, 1);
  service.stop();
});
test("sweep batches, caps attempts, paces accounts and renews/releases its lease", async () => {
  const f = fixture({ autoRecycleMaxPerTick: 23 });
  for (let i = 0; i < 50; i++) f.add("login" + i);
  const result = await f.engine.tick();
  assert.equal(result.counts.recycled, 23);
  assert.deepEqual(f.batches.map((b) => b.length), [20, 3]);
  assert.equal(f.waits.length, 22); assert.ok(f.waits.every((v) => v === 2000));
  assert.equal(f.events.length, 1); assert.equal(f.events[0].actor, "auto-recycler");
  assert.equal(f.events[0].action, "auto_recycle_tick");
  assert.equal(f.doc().owner, ""); assert.equal(+f.doc().expiresAt, 0);
  assert.ok(f.calls.filter((c) => c.q && !c.opts.upsert).length >= 2);
});
test("settle uses newest date and holds/no anchor do not consume attempt budget", async () => {
  const f = fixture({ autoRecycleMaxPerTick: 1 });
  ["young", "missing", "test", "capture", "broken", "old", "end"].forEach((s) => f.add(s));
  f.facts = (r) => ({ young: { anchor: Date.parse("2026-12-15") }, missing: { anchor: null },
    test: { hold: "active_reuse_test" }, capture: { hold: "active_capture" }, broken: { hold: "capture_read_failed" } })[r.username] || {};
  const result = await f.engine.tick();
  assert.equal(result.counts.recycled, 1);
  assert.deepEqual(f.batches.flat().map((b) => b.login), ["old"]);
  for (const k of ["settling", "no_settle_anchor", "active_reuse_test", "active_capture", "capture_read_failed"]) assert.equal(result.counts[k], 1);
  assert.equal(evidence.newest([null, "invalid", "2026-01-01", "2026-12-01"]), Date.parse("2026-12-01"));
});
test("single flight in process and across processes; expired lease takeover", async () => {
  const f = fixture(); f.add("one");
  let release, entered;
  const inside = new Promise((r) => { entered = r; });
  f.gather = () => { entered(); return new Promise((r) => { release = r; }); };
  const first = f.engine.tick(); await inside;
  assert.equal((await f.engine.tick()).status, "busy");
  assert.equal((await f.another().tick()).status, "leased");
  assert.equal(f.events.length, 0);
  release(); await first;
  f.gather = null;
  f.setDoc({ owner: "crashed", expiresAt: new Date(Date.parse("2026-12-16") + LEASE_MS) });
  assert.equal((await f.another().tick()).status, "leased");
  f.advance(LEASE_MS + 1);
  assert.equal((await f.another().tick()).counts.recycled, 1);
});
test("three consecutive unverified stop the same batch; three ticks persist stuck logins", async () => {
  const f = fixture(); for (let i = 0; i < 8; i++) f.add("login" + i);
  f.result = () => ({ status: "rescan_unverified", recycled: false });
  for (let i = 0; i < 3; i++) {
    const result = await f.another().tick();
    assert.equal(result.attempted, 3); assert.equal(result.stoppedEarly, "rescan_unverified");
  }
  assert.equal(f.doc().unverified.filter((f) => f.count === 3).length, 3);
  const result = await f.engine.tick();
  assert.equal(result.counts.stuck_unverified, 3);
  assert.deepEqual(f.batches.at(-1).slice(0, 3).map((b) => b.login), ["login3", "login4", "login5"]);
});
test("a verified result breaks consecutive unverified streak", async () => {
  const f = fixture(); for (let i = 0; i < 6; i++) f.add("login" + i);
  f.result = (r) => ({ status: r.username === "login2" ? "recycled" : "rescan_unverified" });
  const r = await f.engine.tick(); assert.equal(r.attempted, 6);
});
test("disable during tick and lost lease prevent further commits; summary has no raw errors", async () => {
  for (const fail of ["disable", "lease", "error"]) {
    const f = fixture(); f.add("one");
    f.gather = async () => {
      if (fail === "disable") f.af.autoRecycle = false;
      if (fail === "lease") f.setDoc({ owner: "replacement", expiresAt: new Date(Date.parse("2026-12-17")) });
      if (fail === "error") throw Error("credential-secret");
    };
    const r = await f.engine.tick(); assert.equal(r.attempted, 0);
    assert.equal(f.events.length, 1); assert.ok(!JSON.stringify(r).includes("credential-secret"));
    if (fail === "lease") assert.equal(f.doc().owner, "replacement");
  }
});
test("a guard refusal does not erase per-login unverified history", async () => {
  const f = fixture(); f.add("one");
  f.result = () => ({ recycled: false, status: "rescan_unverified" });
  await f.engine.tick();
  f.result = () => ({ recycled: false, status: "not_eligible" });
  await f.engine.tick();
  assert.deepEqual(f.doc().unverified.map(({login, count}) => ({login, count})), [{ login: "one", count: 1 }]);
});
test("settings defaults, strict switches and numeric clamps use only a disposable clone fixture", () => {
  const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
  const filename = path.resolve(".codex-job/recycler-settings-" + process.pid + ".json");
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const script = `const assert = require('node:assert/strict');
    const fs = require('fs'); const settings = require('./utils/settings');
    const file = process.env.SETTINGS_FILE;
    fs.writeFileSync(file, JSON.stringify({autoFarm:{}}));
    let af=settings.getAutoFarm();
    assert.deepEqual([af.autoRecycle, af.recycleDigest, af.autoRecycleEveryMin, af.autoRecycleMaxPerTick, af.autoRecycleSettleDays, af.autoRecyclePaceMs], [false,false,30,60,7,2000]);
    fs.writeFileSync(file, JSON.stringify({autoFarm:{autoRecycle:'true',recycleDigest:1,autoRecycleEveryMin:0,autoRecycleMaxPerTick:999,autoRecycleSettleDays:-3,autoRecyclePaceMs:1}}));
    af=settings.getAutoFarm();
    assert.deepEqual([af.autoRecycle,af.recycleDigest,af.autoRecycleEveryMin,af.autoRecycleMaxPerTick,af.autoRecycleSettleDays,af.autoRecyclePaceMs], [false,false,10,200,1,500]);
    fs.writeFileSync(file, JSON.stringify({autoFarm:{autoRecycle:true,recycleDigest:true,autoRecycleEveryMin:'nonsense',autoRecycleMaxPerTick:0,autoRecycleSettleDays:99999,autoRecyclePaceMs:999999}}));
    af=settings.getAutoFarm();
    assert.deepEqual([af.autoRecycle,af.recycleDigest,af.autoRecycleEveryMin,af.autoRecycleMaxPerTick,af.autoRecycleSettleDays,af.autoRecyclePaceMs], [true,true,30,1,365,60000]);`;
  try { execFileSync(process.execPath, ["-e", script], { env: { ...process.env, SETTINGS_FILE: filename }, stdio: "pipe" }); }
  finally { for (const suffix of ["", ".lastgood"]) fs.rmSync(filename + suffix, { force: true }); }
});

test("manual recycle history resets an old stuck streak even when already re-claimed", async () => {
  const f = fixture(); const row = f.add("one");
  f.result = () => ({ status: "rescan_unverified", recycled: false });
  for (let i = 0; i < 3; i++) await f.engine.tick();
  assert.equal(f.doc().unverified[0].count, 3);
  row.status = "claimed";
  row._pool.lastRecycledAt = new Date(+f.doc().unverified[0].at + 1);
  f.advance(1000);
  f.result = () => ({ status: "recycled", recycled: true });
  const result = await f.another().tick();
  assert.equal(result.counts.recycled, 1);
  assert.equal(result.counts.stuck_unverified, undefined);
  assert.deepEqual(f.doc().unverified, []);
});
