const { test } = require("node:test");
const assert = require("node:assert/strict");
const { classifyStuck, CLASSES } = require("../utils/recycleStuck");
const { createDigest, formatDigest } = require("../utils/recycleDigest");
const life = require("../utils/recycleLifecycle");
const { DAY } = require("../utils/autoRecycleEvidence");
const now = Date.parse("2026-12-16T00:00:00Z");
const ago = (days) => new Date(now - days * DAY);
const lean = (data) => ({ lean: async () => data });
const switches = { autoRecycle: false, recycleDigest: false, noclaimRelistRecycled: false,
  reuseDisconnectedSoldGames: [], unclaimedRetireSold: false, unclaimedRetireHandovers: false };

test("stuck classifier handles the five classes, boundaries, unknown dates and deduplication", () => {
  const rows = [
    { login: "Farm", recycled: true, farming: true, noclaimFarm: true, farmGame: "rainbow six", farmingAt: ago(4) },
    { login: "retry", recyclable: true, unverified: 3 },
    { login: "token", needsBotRescan: true, hasToken: true },
    { login: "expiry", dropsBlocked: true, spentAt: ago(31), unsoldDrops: 2, expiredDrops: 2 },
    { login: "proof", disconnects: [{ at: ago(8), reused: false }] },
    { login: "farm", recycled: true, farming: true, noclaimFarm: true, farmGame: "rainbow six", farmingAt: ago(4) },
    { login: "young", recycled: true, farming: true, noclaimFarm: true, farmGame: "rainbow six", farmingAt: ago(3),
      dropsBlocked: true, spentAt: ago(30), unsoldDrops: 2, expiredDrops: 2,
      disconnects: [{ at: ago(7), reused: false }] },
    { login: "listed", recycled: true, farming: true, noclaimFarm: true, farmGame: "rainbow six", farmingAt: ago(4), farmListed: true },
    { login: "resold", recycled: true, farming: true, noclaimFarm: true, farmGame: "rainbow six", farmingAt: ago(4), resold: true },
    { login: "dead", needsBotRescan: true, hasToken: true, deadToken: true },
    { login: "mixed", dropsBlocked: true, spentAt: ago(31), unsoldDrops: 3, expiredDrops: 2 },
    { login: "unknown", recycled: true, farming: true, noclaimFarm: true, farmGame: "game", farmingAt: null, disconnects: [{ at: "invalid" }] },
    { login: "reused", disconnects: [{ at: ago(8), reused: true }] },
    { login: "two", recyclable: true, unverified: 2 },
    { login: "autofarm", recycled: true, farming: true, noclaimFarm: false, farmGame: "minecraft", farmingAt: ago(40) },
  ];
  const out = classifyStuck(rows, now);
  assert.deepEqual(CLASSES.map((c) => out[c].logins), [["farm"], ["retry"], ["token"], ["expiry"], ["proof"]]);
  assert.ok(CLASSES.every((c) => out[c].count === 1));
  const lots = classifyStuck(Array.from({ length: 10 }, (_, i) => ({ login: "l" + i, recyclable: true, unverified: 3 })), now);
  assert.equal(lots.unverified.count, 10); assert.equal(lots.unverified.logins.length, 5);
  assert.ok(formatDigest(out, "2026-12-16").includes("pool token could be checked (unverified)"));
});

test("lifecycle waits normalized by blocker; farm game notes stay concrete", () => {
  const result = life.initialCounts([
    { recyclable: true }, { status: "claimed", reason: "still has 30 drop(s) left to sell" },
    { status: "claimed", reason: "still has 1 drop(s) left to sell" },
    { status: "claimed", reason: "within the 14-day cooldown" },
    { status: "available", reason: "already recycled" },
    { status: "claimed", reason: "token token_invalid", lastCheckStatus: "token_invalid" },
  ], ["overwatch"]);
  assert.equal(result.recyclable, 1); assert.equal(result.deadToken, 1);
  assert.deepEqual(result.waiting, { "drops left to sell": 2, cooldown: 1, "dead token": 1 });
  assert.equal(life.farmGame({ claimedNote: "noclaim-farm:Overwatch 2" }), "overwatch 2");
  assert.equal(life.farmGame({ claimedNote: "auto-farm: Rust (campaign-id)" }), "rust");
  assert.equal(life.farmGame({ claimedNote: "rented to bob" }), "");
});

test("both new routes keep superadmin middleware; OFF endpoints do zero Mongo work", async (t) => {
  const settings = require("../utils/settings");
  t.mock.method(settings, "getAutoFarm", () => ({ ...switches }));
  for (const m of ["AvailableAccount", "BotAccount", "DropLog", "UnclaimedAccount", "AutoRecyclerState", "PoolUsageEvent"]) {
    const model = require("../models/" + m);
    for (const method of ["find", "findById", "findOneAndUpdate", "aggregate"]) {
      t.mock.method(model, method, () => { throw Error("unexpected read " + m + "." + method); });
    }
  }
  const router = require("../routes/spentAccountsRoutes");
  const auth = require("../middleware/auth").requireSuperadmin;
  const route = (path) => router.stack.find((r) => r.route.path === path).route;
  const get = route("/spent-accounts/lifecycle"), run = route("/spent-accounts/auto-recycle/run");
  assert.equal(get.stack[0].handle, auth); assert.equal(run.stack[0].handle, auth);
  let response, code = 200;
  const res = { status(n) { code = n; return this; }, json(v) { response = v; } };
  await get.stack.at(-1).handle({}, res);
  assert.equal(response.enabled, false); assert.equal(response.counts, null);
  await run.stack.at(-1).handle({}, res);
  assert.equal(code, 409); assert.match(response.message, /autoFarm.autoRecycle is off/);
  const middleware = router.requireRecyclerOrigin;
  let next = 0;
  middleware({ protocol: "https", get: (k) => ({ origin: "https://example.test", host: "example.test" })[k], is: () => true }, res, () => next++);
  assert.equal(next, 1);
  middleware({ protocol: "https", get: (k) => ({ origin: "https://evil.test", host: "example.test" })[k], is: () => true }, res, () => next++);
  assert.equal(next, 1); assert.equal(code, 400);
});

test("Run now starts the tick in the background and answers at once", async (t) => {
  const recycler = require("../utils/autoRecycler");
  const router = require("../routes/spentAccountsRoutes");
  const run = router.stack.find((r) => r.route.path === "/spent-accounts/auto-recycle/run").route.stack.at(-1).handle;
  let code, body;
  const res = { status(n) { code = n; return this; }, json(v) { body = v; } };
  let release;
  const tick = t.mock.method(recycler, "tick", () => new Promise((r) => { release = r; }));
  t.mock.method(recycler, "status", () => ({ enabled: true, running: false }));
  await run({}, res); // returns although the tick has not finished
  assert.equal(code, 202); assert.equal(body.result.status, "started"); assert.equal(tick.mock.callCount(), 1);
  release({ status: "completed" });
  recycler.status.mock.mockImplementation(() => ({ enabled: true, running: true }));
  await run({}, res);
  assert.equal(code, 409); assert.match(body.message, /already in progress/); assert.equal(tick.mock.callCount(), 1);
});

test("lifecycle hand counts with scoped fixtures and projected pages", async (t) => {
  const Pool = require("../models/AvailableAccount"), Usage = require("../models/PoolUsageEvent");
  const Bot = require("../models/BotAccount"), Drop = require("../models/DropLog"), Ledger = require("../models/UnclaimedAccount");
  const State = require("../models/AutoRecyclerState");
  const pools = [
    { _id: "available", status: "available" },
    { _id: "farm", status: "claimed", claimedNote: "noclaim-farm:rust", claimedAt: ago(4) },
    { _id: "listed", status: "claimed", listed: true },
    { _id: "sold", status: "claimed" },
    { _id: "retry", status: "claimed", lastRecycledAt: null },
    { _id: "token", status: "claimed", lastRecycledAt: null },
    { _id: "expiry", status: "claimed", lastRecycledAt: null },
  ].map((p) => ({ username: p._id, usernameLower: p._id, clientSecret: "token-" + p._id, soldGames: ["overwatch"], lastRecycledAt: ago(10), ...p }));
  t.mock.method(Pool, "find", (q, fields) => {
    assert.equal(fields.password, undefined); assert.equal(fields.clientSecret, 1);
    assert.ok(!JSON.stringify(q).includes("$regex"));
    return { sort() { return this; }, limit(n) { assert.equal(n, 200); return this; }, lean: async () => pools };
  });
  t.mock.method(Bot, "find", (q, fields) => {
    assert.ok(q.$or[0].login.$in.every((n) => typeof n === "string"));
    assert.equal(fields.password, undefined); return lean([]);
  });
  t.mock.method(State, "findById", () => lean({ unverified: [{ login: "retry", count: 3 }] }));
  t.mock.method(require("../models/MarketplaceListing"), "find", () => lean([]));
  t.mock.method(Usage, "aggregate", async () => []);
  t.mock.method(Ledger, "find", () => lean([{ loginLower: "sold", soldAt: ago(1) }]));
  t.mock.method(Drop, "aggregate", async (pipeline) => pipeline[0].$match.soldAt === null ? [{ _id: "expiry", total: 2, expired: 2 }] : []);
  const rows = pools.map((p) => ({ username: p.username, status: p.status, _pool: { _id: p._id }, recyclable: p._id === "retry",
    needsBotRescan: p._id === "token", reason: p._id === "expiry" ? "still has 2 drop(s) left to sell" : p._id === "token" ? "no BotAccount available for a fresh rescan" : "",
    _facts: { newestDeliveredAt: ago(31) } }));
  const out = await life.build({ rows, at: now }, { ...switches }, now);
  assert.deepEqual([out.counts.recyclable, out.counts.recycledAvailable, out.counts.recycledFarming, out.counts.recycledListed, out.counts.resoldAfterRecycle], [1, 1, 1, 1, 1]);
  assert.deepEqual(CLASSES.map((c) => out.counts.stuck[c]), [1, 1, 1, 1, 0]);
  assert.ok(!JSON.stringify(out).includes("token-"));
  const Listing = require("../models/MarketplaceListing");
  for (const [game, gap] of [["overwatch", 1], ["rust", 0]]) {
    Listing.find.mock.mockImplementation(() => lean([{ unclaimedGame: game,
      units: [{ accountId: "farm", login: "farm", addedAt: ago(3) }] }]));
    const live = await life.build({ rows, at: now }, { ...switches }, now);
    assert.equal(live.counts.recycledListed, 2);
    assert.equal(live.stuck.farmingWithoutListing.count, gap);
  }
  pools.find((p) => p._id === "retry").lastRecycledAt = ago(10);
  State.findById.mock.mockImplementation(() => lean({ unverified: [{ login: "retry", count: 3, at: ago(20) }] }));
  const reset = await life.build({ rows, at: now }, { ...switches }, now);
  assert.equal(reset.stuck.unverified.count, 0);
  t.mock.method(require("../utils/settings"), "getAutoFarm", () => ({ ...switches, autoRecycle: true }));
  t.mock.method(require("../routes/spentAccountsRoutes"), "listSnapshot", async () => ({ rows, at: now }));
  life.invalidate();
  const first = await life.publicView();
  const reads = Pool.find.mock.callCount();
  const second = await life.publicView();
  assert.equal(Pool.find.mock.callCount(), reads);
  assert.deepEqual(first.counts, second.counts);
  assert.ok(Object.values(first.counts.stuck).every((v) => typeof v === "number"));
  assert.ok(!JSON.stringify(first).includes("token-"));
});

function digestFixture() {
  let stamp, date = now, sends = 0, scans = 0;
  const af = { ...switches, recycleDigest: true };
  const state = {
    findById: () => lean(stamp),
    findOneAndUpdate(q, u, opts) {
      assert.equal(opts.returnDocument, "after"); assert.equal(opts.new, undefined);
      if (stamp?.digestDay >= u.$set.digestDay) return { lean: async () => { throw Object.assign(Error("duplicate"), { code: 11000 }); } };
      stamp = { ...u.$set }; return lean(stamp);
    },
    async updateOne() {},
  };
  const deps = { getSettings: () => af, state, now: () => date,
    load: async () => { scans++; return { stuck: classifyStuck([], date) }; },
    send: async () => { sends++; return { sent: 1, failed: 0, configured: true }; }, log: async () => {} };
  return { af, deps, service: createDigest(deps), sends: () => sends, scans: () => scans, advance: () => { date += DAY; } };
}
test("digest is literal-switch gated, stamps once across restarts/processes, and sends next UTC day", async () => {
  const f = digestFixture();
  for (const value of [false, "true", 1]) {
    f.af.recycleDigest = value; assert.equal((await f.service.sendDaily()).status, "disabled");
  }
  assert.equal(f.scans(), 0); assert.equal(f.sends(), 0);
  f.af.recycleDigest = true;
  await Promise.all([f.service.sendDaily(), f.service.sendDaily(), createDigest(f.deps).sendDaily()]);
  assert.equal(f.sends(), 1);
  await createDigest(f.deps).sendDaily(); assert.equal(f.sends(), 1);
  f.advance(); await createDigest(f.deps).sendDaily(); assert.equal(f.sends(), 2);
});
test("digest never retries a failed/ambiguous send that day; classifier failure does not stamp", async () => {
  const f = digestFixture();
  const failed = { ...f.deps, send: async () => { throw Error("secret in provider error"); } };
  const r = await createDigest(failed).sendDaily();
  assert.equal(r.status, "error"); assert.ok(!JSON.stringify(r).includes("secret"));
  assert.equal((await createDigest(f.deps).sendDaily()).status, "already_sent");
  assert.equal(f.sends(), 0);
  const fresh = digestFixture();
  assert.equal((await createDigest({ ...fresh.deps, load: async () => { throw Error("offline"); } }).sendDaily()).status, "error");
  assert.equal((await fresh.service.sendDaily()).status, "sent");
});
test("a failed digest build backs off 30 minutes instead of re-gathering every minute", async () => {
  const f = digestFixture();
  let t = f.deps.now(), loads = 0;
  const failing = createDigest({ ...f.deps, now: () => t, load: async () => { loads++; throw Error("offline"); } });
  assert.equal((await failing.sendDaily()).status, "error");
  for (let i = 0; i < 29; i++) { t += 60000; assert.equal((await failing.sendDaily()).status, "backoff"); }
  assert.equal(loads, 1);
  t += 60000; await failing.sendDaily(); assert.equal(loads, 2);
});
