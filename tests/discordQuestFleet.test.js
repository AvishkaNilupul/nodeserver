// Unit tests for utils/discordFarm/questFleet.js. The fleet orchestrates
// pluggable QuestRunners; we stub the runner so we can control how long each
// run "takes" and what it resolves to, without touching timers or Discord.

const test = require("node:test");
const assert = require("node:assert/strict");
const { QuestFleet } = require("../utils/discordFarm/questFleet");

// Minimal in-memory RunLog that mimics Mongoose's create/updateOne surface.
function fakeRunLog() {
  const docs = new Map();
  let nextId = 1;
  return {
    docs,
    async create(doc) { const _id = String(nextId++); docs.set(_id, { _id, ...doc }); return { _id }; },
    async updateOne(filter, update) {
      const d = docs.get(String(filter._id));
      if (d) Object.assign(d, update.$set);
      return { modifiedCount: d ? 1 : 0 };
    },
  };
}

// Stub runner factory: each call returns a runner whose `run(quest)` resolves
// with the preprogrammed script for that (accountId, questId) pair.
function makeFleet({ scripts, concurrency = 2 } = {}) {
  const RunLog = fakeRunLog();
  const createRunner = (session, opts) => {
    const key = session._accountId + "::" + session._questId;
    const plan = scripts[key] || { ok: true, progress: 10 };
    return {
      on() {}, off() {},
      run(quest) {
        return new Promise((resolve, reject) => {
          const abort = () => reject(Object.assign(new Error("aborted"), { aborted: true }));
          if (opts.signal) opts.signal.addEventListener("abort", abort, { once: true });
          setTimeout(() => {
            if (opts.signal && opts.signal.aborted) return; // already rejected
            resolve({ ok: plan.ok, questId: quest.id, keyName: plan.keyName || "WATCH_VIDEO",
              progress: plan.progress ?? 0, reason: plan.reason });
          }, plan.delay ?? 10);
        }).catch((e) => ({ ok: false, reason: e.aborted ? "aborted" : e.message }));
      },
    };
  };
  const fleet = new QuestFleet({ RunLog, createRunner, concurrency });
  return { fleet, RunLog };
}

function makeAccount(id, userId) {
  return { _id: id, userId, _session: { _accountId: id } };
}
function makeQuest(id, name) { return { id, name, taskConfig: { tasks: { WATCH_VIDEO: { target: 10 } } } }; }
function withSessionForQuest(acc, quest) {
  const copy = { ...acc, _session: { ...acc._session, _questId: quest.id } };
  return copy;
}

test("fleet respects concurrency cap across accounts", async () => {
  const scripts = {};
  for (let i = 0; i < 5; i++) scripts[("acc" + i) + "::q"] = { ok: true, delay: 30 };
  const { fleet } = makeFleet({ scripts, concurrency: 2 });
  const plans = Array.from({ length: 5 }, (_, i) => ({
    account: withSessionForQuest(makeAccount("acc" + i, "user" + i), makeQuest("q", "quest")),
    quest: makeQuest("q", "quest"),
  }));
  const done = fleet.start({ plans });
  // Admit one microtask tick so scheduling settles.
  await new Promise((r) => setImmediate(r));
  assert.equal(fleet.snapshot().activeCount, 2, "exactly concurrency runs go active at once");
  assert.equal(fleet.snapshot().waitingCount, 3, "remaining runs wait");
  const results = await done;
  assert.equal(results.length, 5);
  assert.ok(results.every((r) => r.ok));
  assert.equal(fleet.snapshot().activeCount, 0);
});

test("fleet enforces per-account single-flight", async () => {
  const acc = withSessionForQuest(makeAccount("accA", "userA"), makeQuest("q1", "quest 1"));
  const scripts = { "accA::q1": { ok: true, delay: 30 }, "accA::q2": { ok: true, delay: 30 } };
  const { fleet } = makeFleet({ scripts, concurrency: 5 });
  const plans = [
    { account: acc, quest: makeQuest("q1", "quest 1") },
    { account: withSessionForQuest(makeAccount("accA", "userA"), makeQuest("q2", "quest 2")), quest: makeQuest("q2", "quest 2") },
  ];
  const done = fleet.start({ plans });
  await new Promise((r) => setImmediate(r));
  const snap = fleet.snapshot();
  assert.equal(snap.activeCount, 1, "second quest on same account waits");
  assert.equal(snap.waitingCount, 1);
  const results = await done;
  assert.ok(results.every((r) => r.ok));
});

test("fleet pauses an account after 3 consecutive 401 reasons", async () => {
  const acc = makeAccount("accB", "userB");
  const scripts = {
    "accB::q1": { ok: false, reason: "video-progress HTTP 401", delay: 5 },
    "accB::q2": { ok: false, reason: "video-progress HTTP 401", delay: 5 },
    "accB::q3": { ok: false, reason: "video-progress HTTP 401", delay: 5 },
    "accB::q4": { ok: true, delay: 5 },
  };
  const { fleet } = makeFleet({ scripts, concurrency: 1 });
  const makePlan = (qid) => ({
    account: withSessionForQuest({ ...acc }, makeQuest(qid, qid)),
    quest: makeQuest(qid, qid),
  });
  // First three runs tick the 401 counter sequentially (single-flight enforces order).
  await fleet.start({ plans: [makePlan("q1"), makePlan("q2"), makePlan("q3")] });
  assert.ok(fleet.snapshot().pausedAccounts.includes("accB"));
  const [r4] = await fleet.start({ plans: [makePlan("q4")] });
  assert.equal(r4.ok, false);
  assert.match(r4.reason, /needs-reauth/);
  // Operator lifts the pause; next run is accepted.
  fleet.resumeAccount("accB");
  const [r5] = await fleet.start({ plans: [makePlan("q4")] });
  assert.equal(r5.ok, true);
});

test("fleet.stop() aborts active runs and rejects waiting ones", async () => {
  const scripts = {};
  for (let i = 0; i < 4; i++) scripts[("acc" + i) + "::q"] = { ok: true, delay: 500 };
  const { fleet } = makeFleet({ scripts, concurrency: 2 });
  const plans = Array.from({ length: 4 }, (_, i) => ({
    account: withSessionForQuest(makeAccount("acc" + i, "u" + i), makeQuest("q", "q")),
    quest: makeQuest("q", "q"),
  }));
  const done = fleet.start({ plans });
  await new Promise((r) => setImmediate(r));
  assert.equal(fleet.snapshot().activeCount, 2);
  const aborted = fleet.stop("test");
  assert.equal(aborted, 2);
  const results = await done;
  // Active runs come back with aborted reason; waiting ones with the stop reason.
  const reasons = results.map((r) => r.reason).filter(Boolean);
  assert.ok(reasons.some((r) => /abort/i.test(r)));
  assert.ok(reasons.some((r) => /test/.test(r)));
});

test("snapshot never exposes session, token, or proxy fields", async () => {
  const scripts = { "accC::q": { ok: true, delay: 20 } };
  const { fleet } = makeFleet({ scripts, concurrency: 1 });
  const plans = [{
    account: withSessionForQuest({
      _id: "accC", userId: "uC",
      _session: { _accountId: "accC", _questId: "q", token: "SECRET-TOKEN", proxy: { host: "p" } },
    }, makeQuest("q", "Q")),
    quest: makeQuest("q", "Q"),
  }];
  const done = fleet.start({ plans });
  await new Promise((r) => setImmediate(r));
  const snap = fleet.snapshot();
  const asString = JSON.stringify(snap);
  assert.ok(!asString.includes("SECRET-TOKEN"), "token must not leak via snapshot");
  assert.ok(!asString.includes("\"proxy\""), "proxy must not leak via snapshot");
  await done;
});
