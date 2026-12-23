// What a move to the other egress costs an account, in seconds not watched.
const test = require("node:test");
const assert = require("node:assert/strict");
const { adoptRoles, createPolicy } = require("../utils/soop/egressFailover");
const { SoopError } = require("../utils/soop/errors");
const worker = require(process.env.SOOP_WORKER_UNDER_TEST || "../utils/soopWorker");

const SEC = 1000;
const MIN = 60 * SEC;
const START = 1_000_000_000;

// One account on a virtual clock. The egress dies at `dieAt` and the switcher
// moves at `switchAt` (ms from the start); `switcher: false` = none in use, the
// egress simply returns then. `frozen`: open sockets stay open until the cut.
async function outage({ dieAt, switchAt, frozen = false, switcher = true, until = 12 * MIN }) {
  let t = START;
  const ctrl = new globalThis.AbortController();
  const bridges = [];
  const joins = [];
  const events = [];
  let watched = 0;
  const down = () => dieAt != null && t >= START + dieAt && t < START + switchAt;
  const step = async (ms) => {
    let left = ms;
    while (left > 0) {
      const d = Math.min(left, 250);
      t += d;
      left -= d;
      if (down() && !frozen) for (const b of bridges) b.closed = true;
      if (switchAt != null && t >= START + switchAt && t - d < START + switchAt) for (const b of bridges) b.closed = true;
      if (!down() && bridges.some((b) => b.joined && !b.closed)) watched += d;
    }
    if (t >= START + until) ctrl.abort();
    await new Promise((r) => setImmediate(r));
  };
  const answer = async (v) => {
    if (down()) {
      await step(frozen ? 7 * SEC : 250);
      throw new SoopError("no way out", { code: frozen ? "TIMEOUT" : "EGRESS" });
    }
    return v;
  };
  const camp = { dropsIdx: "1", title: "Event", steps: [600], live: true, filter: "progress", guaranteed: true, channels: [{ id: "ch", onAir: true }] };
  const client = {
    missions: () => answer([{ dropsIdx: "1", minutes: Math.floor(watched / MIN) }]),
    liveInfo: () => answer({ RESULT: 1, IS_DROPS: 1, BNO: 5 }),
    openBridge: () => {
      const b = { joined: !down(), closed: down() && !frozen, error: null, stop: () => (b.closed = true) };
      bridges.push(b);
      if (b.joined) joins.push(t - START);
      return b;
    },
  };
  const progress = new Map();
  worker.channelMemo.clear();
  const out = await worker.runSession({
    id: "a",
    getClient: () => client,
    plan: { mode: "auto", target: "all" },
    campaigns: () => answer([camp]),
    progress: { get: (k) => progress.get(k) || null, set: (k, v) => progress.set(k, { ...progress.get(k), ...v }) },
    onEvent: (e) => events.push(e),
    signal: ctrl.signal,
    egressEpoch: switcher ? () => (switchAt != null && t >= START + switchAt ? 2 : 1) : undefined,
    clock: { now: () => t, sleep: step },
    timings: { parkAfterIdle: 2 },
  });
  return { out, joins, events, lost: (until - watched) / SEC };
}

test("a planned move costs each account seconds, not minutes", async () => {
  const r = await outage({ dieAt: null, switchAt: 5 * MIN + 7 * SEC });
  assert.equal(r.out.reason, "stopped", "never went to sleep");
  assert.equal(r.joins.length, 2);
  assert.ok(r.joins[1] - (5 * MIN + 7 * SEC) <= 11 * SEC, `rejoined after ${(r.joins[1] - 5 * MIN) / SEC - 7}s`);
  assert.ok(r.lost <= 13, `lost ${r.lost}s`);
});

for (const frozen of [false, true]) {
  test(`a ${frozen ? "frozen" : "dead"} connection: back on the other egress seconds after the switch`, async () => {
    for (const phase of [0, 13, 29, 44, 58]) {
      const dieAt = 5 * MIN + phase * SEC;
      const r = await outage({ dieAt, switchAt: dieAt + 60 * SEC, frozen });
      assert.equal(r.out.reason, "stopped", "never went to sleep");
      const back = r.joins.find((j) => j >= dieAt + 60 * SEC) - dieAt - 60 * SEC;
      assert.ok(back <= 18 * SEC, `phase ${phase}: rejoined ${back / SEC}s after the switch`);
    }
  });
}

test("an outage nothing replaces still sends the account to sleep", async () => {
  const r = await outage({ dieAt: 3 * MIN, switchAt: 60 * MIN, until: 40 * MIN });
  assert.equal(r.out.reason, "idle");
});

test("without a switcher the waits are the old ones", async () => {
  const r = await outage({ dieAt: null, switchAt: 5 * MIN + 7 * SEC, switcher: false });
  const gap = (r.joins[1] - 5 * MIN) / SEC - 7;
  assert.ok(gap >= 50 && gap <= 100, `rejoined after ${gap}s`);
});

test("one channel that times out does not hide the others, and is not remembered as nobody", async () => {
  const camp = { dropsIdx: "9", live: true, filter: "progress", channels: [{ id: "slow", onAir: true }, { id: "good", onAir: true }] };
  worker.channelMemo.clear();
  const timeout = () => Promise.reject(new SoopError("slow", { code: "TIMEOUT" }));
  const some = { liveInfo: (bj) => (bj === "slow" ? timeout() : Promise.resolve({ RESULT: 1, IS_DROPS: 1 })) };
  assert.equal(await worker.pickChannel(some, camp, () => START), "good");
  worker.channelMemo.clear();
  assert.equal(await worker.pickChannel({ liveInfo: timeout }, camp, () => START), null);
  assert.equal(worker.channelMemo.get("9"), undefined);
});

// ---- swapping which egress is the main -----------------------------------
const SAVED = { active: "main", epoch: 4, since: 5, leftMain: [1, 2], names: { main: "phone", backup: "Pi" } };

test("roles: a swap keeps the farm where it is, then moves it with a real switch", () => {
  const saved = adoptRoles(SAVED, { main: "Pi", backup: "phone" });
  let t = START;
  const p = createPolicy({ saved, now: () => t });
  assert.equal(p.active, "backup", "still the phone, under its new role");
  assert.equal(p.snapshot().epoch, 4, "the country the farm knows is still right");
  let moved = null;
  let at = 0;
  for (let i = 0; i < 200 && !moved; i++) {
    t += 10 * SEC;
    p.record("main", { ok: true, cc: "LK" });
    p.record("backup", { ok: true, cc: "JP" });
    moved = p.decide();
    at = t - START;
  }
  assert.deepEqual([moved.to, moved.why, moved.epoch], ["main", "recovered", 5], "the farm is told to ask for the country again");
  assert.ok(at >= 15 * MIN && at < 16 * MIN, `moved after ${at / MIN} min`);
});

test("roles: a new main that is not healthy is never moved to", () => {
  let t = START;
  const p = createPolicy({ saved: adoptRoles(SAVED, { main: "Pi", backup: "phone" }), now: () => t });
  for (let i = 0; i < 500; i++) {
    t += 10 * SEC;
    p.record("main", i % 30 < 3 ? { ok: false, error: "x" } : { ok: true, cc: "LK" });
    p.record("backup", { ok: true, cc: "JP" });
    assert.equal(p.decide(), null);
  }
});

test("roles: same names change nothing, unknown names start as a switch", () => {
  assert.equal(adoptRoles(SAVED, { main: "phone", backup: "Pi" }), SAVED);
  assert.equal(adoptRoles(null, { main: "Pi", backup: "phone" }), null);
  const other = adoptRoles(SAVED, { main: "A", backup: "B" });
  assert.deepEqual([other.active, other.epoch], ["main", 5]);
  const back = adoptRoles({ ...SAVED, active: "backup" }, { main: "Pi", backup: "phone" });
  assert.equal(back.active, "main", "the farm was on the Pi, which is now the main");
});
