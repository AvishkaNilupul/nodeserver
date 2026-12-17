const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const evidence = require("../utils/autoRecycleEvidence");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Drop = require("../models/DropLog");
const Ledger = require("../models/UnclaimedAccount");
const Spent = require("../models/NoclaimSpentAccount");
const Usage = require("../models/PoolUsageEvent");
const Test = require("../models/TwitchReuseTest");
const lean = (rows) => ({ lean: async () => rows });
const old = new Date("2026-12-01");
const latest = new Date("2026-12-15");
const now = Date.parse("2026-12-16");
function setup(t) {
  const state = { ledgers: [], bots: [], drops: [], spent: [], usage: [], tests: [], captures: [] };
  const row = { username: "MiXeD", recyclable: true, botId: "b1", _pool: { _id: "p1" } };
  t.mock.method(Pool, "find", (q, projection) => {
    assert.deepEqual(q, { _id: { $in: ["p1"] } });
    assert.equal(projection.password, undefined);
    return lean([{ _id: "p1", username: "MiXeD", usernameLower: "mixed", clientSecret: "unique-token" }]);
  });
  t.mock.method(Bot, "find", (q, projection) => {
    assert.deepEqual(q.$or[0]._id.$in, ["b1"]);
    assert.deepEqual(q.$or[1].clientSecret.$in, ["unique-token"]);
    assert.ok(q.$or[2].login.$in.every((n) => typeof n === "string"));
    assert.equal(projection.password, undefined);
    return lean(state.bots);
  });
  t.mock.method(Ledger, "find", (_q, projection) => { assert.equal(projection.soldAt, 1); assert.equal(projection.manualDeliveredAt, 1); return lean(state.ledgers); });
  t.mock.method(Drop, "aggregate", async (p) => {
    assert.ok(p[0].$match.$or[1].login.$in.includes("MiXeD"));
    assert.ok(p[0].$match.$or[0].account.$in.includes("p1"));
    return state.drops;
  });
  t.mock.method(Spent, "find", () => lean(state.spent));
  t.mock.method(Usage, "aggregate", async (p) => { assert.deepEqual(p[0].$match.event.$in, ["sold", "spent"]); return state.usage; });
  t.mock.method(Test, "find", (q, projection) => { assert.equal(q.active, true); assert.deepEqual(projection, { login: 1 }); return lean(state.tests); });
  const original = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = original; });
  state.batches = []; state.items = []; state.itemQueries = 0;
  mongoose.connection.db = { collection(name) {
    assert.ok(["twitchcapturejobs", "twitchdisconnectbatches", "twitchdisconnectitems"].includes(name), name);
    return { find(q, opts) {
      if (name === "twitchdisconnectbatches") {
        assert.deepEqual(q, { active: true });
        return { toArray: async () => { if (state.captureError) throw Error("unavailable"); return state.batches; } };
      }
      assert.equal(opts.projection.login, 1); assert.ok(q.login.$in.includes("mixed"));
      if (name === "twitchdisconnectitems") {
        state.itemQueries++;
        assert.deepEqual(q.state.$nin, evidence.DISCONNECT_DONE);
        return { toArray: async () => state.items.filter((i) => q.batchId.$in.includes(i.batchId) && !q.state.$nin.includes(i.state)) };
      }
      assert.ok(q.$or.some((c) => c.active === true));
      return { toArray: async () => { if (state.captureError) throw Error("unavailable"); return state.captures; } };
    } };
  } };
  return { state, row };
}
for (const source of ["ledger-sale", "ledger-delivery", "bot", "drop", "spent", "spent-history", "usage"]) {
  test("settle newest anchor: " + source, async (t) => {
    const { state: s, row } = setup(t);
    s.ledgers = [{ poolAccountId: "p1", soldAt: old }];
    if (source === "ledger-sale") s.ledgers.push({ loginLower: "mixed", soldAt: latest });
    if (source === "ledger-delivery") s.ledgers.push({ loginLower: "mixed", manualDeliveredAt: latest });
    if (source === "bot") s.bots = [{ _id: "b1", login: "MiXeD", soldAt: latest }];
    if (source === "drop") s.drops = [{ _id: { account: "p1", login: "other" }, at: latest }];
    if (source === "spent") s.spent = [{ loginLower: "mixed", sweptAt: latest }];
    if (source === "spent-history") s.spent = [{ loginLower: "mixed", sweptAt: old, history: [{ sweptAt: latest }] }];
    if (source === "usage") s.usage = [{ _id: "p1", at: latest }];
    const facts = await evidence.loadEvidence([row]);
    assert.equal(facts.get("mixed").anchor, +latest);
    assert.equal(evidence.guard(row, facts, 7, now).status, "settling");
  });
}
test("active tests, queued/running capture jobs and a failed raw read all hold", async (t) => {
  const { state: s, row } = setup(t);
  s.usage = [{ _id: "p1", at: old }];
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now), null);
  s.tests = [{ login: "mixed" }];
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "active_reuse_test");
  s.tests = []; s.captures = [{ login: "MiXeD" }];
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "active_capture");
  s.captures = []; s.captureError = true;
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "capture_read_failed");
});
test("an account still queued in an ACTIVE disconnect batch waits; finished, inactive or other-batch items do not", async (t) => {
  const { state: s, row } = setup(t);
  s.usage = [{ _id: "p1", at: old }];
  // No active batch: one cheap batch read, no item read, recyclable.
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now), null);
  assert.equal(s.itemQueries, 0);
  s.batches = [{ _id: "b-live" }];
  for (const state of ["planned", "checking", "capturing", "unlinking", "failed", "setup_failed"]) {
    s.items = [{ batchId: "b-live", login: "MiXeD", state }];
    assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "disconnect_queued", state);
  }
  for (const state of evidence.DISCONNECT_DONE) {
    s.items = [{ batchId: "b-live", login: "mixed", state }];
    assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now), null, state);
  }
  s.items = [{ batchId: "b-old", login: "mixed", state: "planned" }];
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now), null);
  // A live capture job outranks the queued item; both hold.
  s.items = [{ batchId: "b-live", login: "mixed", state: "capturing" }]; s.captures = [{ login: "mixed" }];
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "active_capture");
});
test("no anchor fails closed; non-recyclable input does no extra evidence reads", async (t) => {
  const { row } = setup(t);
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "no_settle_anchor");
  const count = Pool.find.mock.callCount();
  assert.equal((await evidence.loadEvidence([{ ...row, recyclable: false }])).size, 0);
  assert.equal(Pool.find.mock.callCount(), count);
});
test("an identity/token change during the rescan holds before even a dead-token branding write", async (t) => {
  const { row } = setup(t);
  row._pool.clientSecret = "previous-token";
  assert.equal(evidence.guard(row, await evidence.loadEvidence([row]), 7, now).status, "claim_changed");
});
