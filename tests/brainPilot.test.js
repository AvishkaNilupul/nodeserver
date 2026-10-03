// The farm brain's live pilot (docs/BRAIN-PILOT.md, utils/brainPilot.js): the switch, the verdict it
// trusts, the stock it counts ("carry the old sets") and the gap it hands the farm. Pure: every model
// and the event writer come through the module's hooks, so no database is touched.
const test = require("node:test");
const assert = require("node:assert/strict");

const bp = require("../utils/brainPilot");

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0);
const minsAgo = (m) => new Date(NOW - m * 60000);

// A chainable stand-in for a Mongoose query: every builder returns itself, `lean()` (or awaiting it)
// resolves the value.
function q(value, onCall) {
  const p = {
    sort: () => p,
    select: () => p,
    maxTimeMS: () => p,
    limit: () => p,
    lean: () => Promise.resolve(typeof value === "function" ? value() : value),
    then: (a, b) => Promise.resolve(typeof value === "function" ? value() : value).then(a, b),
  };
  if (onCall) onCall();
  return p;
}

function rows(map) {
  // map: key -> row (or Error to throw)
  return {
    findOne(filter) {
      const r = map[filter.k];
      if (r instanceof Error) {
        const p = q(null);
        p.lean = () => Promise.reject(r);
        return p;
      }
      return q(r || null);
    },
  };
}

// DropLog: rows [{ game, login, connected, soldAt }]; AutoFarmTask: tasks [{ game, status, assignedAccounts }]
function world({ drops = [], tasks = [] } = {}) {
  return {
    DropLog: {
      distinct(field, filter) {
        let out = drops.filter((d) => d.game === filter.game);
        if (filter.connected) out = out.filter((d) => d.connected !== true);
        if ("soldAt" in filter) out = out.filter((d) => d.soldAt == null);
        if (filter.login && filter.login.$in) {
          const want = new Set(filter.login.$in);
          out = out.filter((d) => want.has(d.login));
        }
        return q([...new Set(out.map((d) => d.login))]);
      },
    },
    AutoFarmTask: {
      find(filter) {
        return q(tasks.filter((t) => t.game === filter.game && filter.status.$in.includes(t.status)));
      },
    },
  };
}

const events = [];
function setup({ rowMap = {}, drops, tasks } = {}) {
  bp._reset();
  events.length = 0;
  const w = world({ drops, tasks });
  bp._setHooks({
    Row: () => rows(rowMap),
    DropLog: () => w.DropLog,
    AutoFarmTask: () => w.AutoFarmTask,
    logEvent: (f) => {
      events.push(f);
      return Promise.resolve();
    },
    now: () => NOW,
  });
}

const af = (pilot) => ({ noClaimGames: ["overwatch", "rainbow six", "call of duty"], brainPilot: pilot });
const on = (games, extra = {}) => af({ enabled: true, games, ...extra });

/* ------------------------------------ the switch ------------------------------------ */

test("config: off by default, games keyed and deduped, no-claim games refused, age clamped", () => {
  assert.equal(bp.config(af(undefined)).enabled, false);
  assert.equal(bp.config(af({ enabled: "yes" })).enabled, false, "only a real true turns it on");
  const c = bp.config(
    on(["Albion Online", "albion  online", "Overwatch 2", " Marvel Rivals ", "", "Tom Clancy's Rainbow Six Siege"], {
      maxAgeMin: 5,
      started: { "albion online": "2026-10-03T10:00:00Z", "fortnite": "2026-10-01T00:00:00Z", "marvel rivals": "junk" },
    }),
  );
  assert.deepEqual(c.games, ["Albion Online", "Marvel Rivals"]);
  assert.ok(c.keys.has("albion online") && c.keys.has("marvel rivals"));
  assert.equal(c.maxAgeMin, 30, "an hourly brain cannot be held to 5 minutes");
  assert.equal(bp.config(on([], { maxAgeMin: 99999 })).maxAgeMin, 1440);
  assert.equal(bp.config(on([], { maxAgeMin: "x" })).maxAgeMin, 150);
  assert.deepEqual(c.started, { "albion online": "2026-10-03T10:00:00.000Z" }, "only listed games with a real time");
  assert.equal(bp.listed("ALBION ONLINE", on(["Albion Online"])), true);
  assert.equal(bp.listed("Albion Online", af({ enabled: false, games: ["Albion Online"] })), false);
});

/* ------------------------------------ the verdict ----------------------------------- */

const row = (br, at = minsAgo(20)) => ({ k: "x", at, br });

test("verdict: an unlisted game is not the pilot's; a fresh decided verdict is active", async () => {
  setup({ rowMap: { "albion online": row({ c: "farm", t: 15, b: "own", w: 2.02 }) } });
  const off = await bp.verdictFor("Albion Online", { af: af({ enabled: false, games: ["Albion Online"] }) });
  assert.deepEqual([off.listed, off.active], [false, false]);
  const not = await bp.verdictFor("Fortnite", { af: on(["Albion Online"]) });
  assert.deepEqual([not.listed, not.active], [false, false]);
  const p = await bp.verdictFor("Albion Online", { af: on(["Albion Online"]) });
  assert.equal(p.active, true);
  assert.equal(p.fallback, null);
  assert.deepEqual([p.verdict.c, p.verdict.t, p.verdict.b, p.verdict.ageMin], ["farm", 15, "own", 20]);
  assert.equal(events.length, 0, "no event while the brain decides");
});

test("verdict: missing, stale, abstained, empty or unreadable all fall back — once-per-6h event", async () => {
  const cases = [
    [{}, /no verdict/],
    [{ "g": row({ c: "farm", t: 15 }, minsAgo(151)) }, /2\.5 h old \(limit 150 min\)/],
    [{ "g": row({ c: "unknown", t: 0 }) }, /abstained \(unknown\)/],
    [{ "g": row({ c: "farm", t: 0 }) }, /target is 0/],
    [{ "g": row({ c: "error", t: 0 }) }, /abstained/],
    [{ "g": new Error("socket hang up") }, /could not be read \(socket hang up\)/],
  ];
  for (const [rowMap, re] of cases) {
    setup({ rowMap });
    const p = await bp.verdictFor("G", { af: on(["G"]) });
    assert.equal(p.listed, true);
    assert.equal(p.active, false);
    assert.match(p.fallback, re);
    await bp.verdictFor("G", { af: on(["G"]) });
    assert.equal(events.length, 1, "one event per game per 6 h, not one per decision: " + re);
    assert.equal(events[0].action, "brain_pilot_fallback");
    assert.equal(events[0].severity, "warn");
  }
  // quiet (the page, the health check) never writes one
  setup({});
  await bp.verdictFor("G", { af: on(["G"]), quiet: true });
  assert.equal(events.length, 0);
  // a stale verdict at the limit's edge is still used
  setup({ rowMap: { g: row({ c: "skip", t: 0 }, minsAgo(149)) } });
  assert.equal((await bp.verdictFor("G", { af: on(["G"]) })).active, true, "a skip needs no target");
});

/* ------------------------------------- the stock ------------------------------------ */

test("stock: unsold holders the farm owns + accounts farming it with no drop of it yet", async () => {
  const game = "Marvel Rivals";
  setup({
    drops: [
      { game, login: "Hold1" }, // unsold holder, owned
      { game, login: "hold2" }, // unsold holder, owned (also on the active task)
      { game, login: "stash1" }, // on a manual bot: not stock
      { game, login: "stranger" }, // belongs to no auto task: not stock
      { game, login: "sold1", soldAt: new Date() }, // sold: not stock
      { game, login: "conn1", connected: true }, // the buyer linked it: not stock
      { game: "Other", login: "fresh1" }, // another game's drop does not make fresh1 a holder here
    ],
    tasks: [
      { game, status: "active", assignedAccounts: ["hold2", "fresh1", "FRESH2", "sold1", "conn1", "susp1"] },
      { game, status: "planned", assignedAccounts: ["fresh3", "fresh2"] },
      { game, status: "completed", assignedAccounts: ["old1"] }, // finished: not farming now
      { game: "Other", status: "active", assignedAccounts: ["elsewhere"] },
    ],
  });
  const owned = new Set(["hold1", "hold2", "stash1", "sold1", "conn1", "fresh1", "fresh2", "fresh3"]);
  const st = await bp.stockFor(game, { owned, stash: new Set(["stash1"]), suspended: new Set(["susp1"]) });
  assert.deepEqual(st, { holders: 2, inFlight: 3, stock: 5, stashed: 1, other: 1 });
  // ownership unknown: every non-stashed holder counts (the coverage gate's conservative reading)
  const st2 = await bp.stockFor(game, { owned: null, stash: null, suspended: null });
  assert.equal(st2.holders, 4, "Hold1, hold2, stash1, stranger");
  assert.equal(st2.inFlight, 4, "fresh1, fresh2, fresh3, susp1 (no suspended list)");
});

test("gap: the brain's target minus the stock, never negative", () => {
  assert.equal(bp.gapOf(15, 5), 10);
  assert.equal(bp.gapOf(15, 65), 0);
  assert.equal(bp.gapOf(6, 0), 6);
  assert.equal(bp.gapOf("x", 3), 0);
  assert.equal(bp.gapOf(12.9, 2.2), 10);
});

/* ------------------------------ the words and the record ---------------------------- */

test("reasons say what the brain decided and on what stock", () => {
  const v = { c: "farm", t: 15, b: "own", w: 2.02 };
  const st = { holders: 57, inFlight: 8, stock: 65 };
  assert.equal(bp.planReason(v, st, 0), "Farm brain (pilot): sells about 2.02 a week → keep 15 in stock; 65 in stock (57 unsold + 8 farming now) — nothing to add.");
  assert.match(bp.planReason({ ...v, b: "cold", c: "probe", t: 6 }, { holders: 0, inFlight: 0, stock: 0 }, 6), /a new drop — small test batch → keep 6 in stock; 0 in stock .* → farm 6 more\./);
  assert.match(bp.reuseNote(v, st, 0), /→ no fresh top-up\.$/);
  assert.match(bp.reuseNote(v, { holders: 3, inFlight: 2, stock: 5 }, 10), /→ top up 10\.$/);
  assert.match(bp.skipReason({ c: "skip", w: 0.16 }), /^Farm brain \(pilot\): forecast 0\.16 a week is under the brain's threshold — no accounts spent\.$/);
  assert.match(bp.skipReason({ c: "skip", held: "budget" }), /probe budget is full — queued/);
  assert.match(bp.skipReason({ c: "skip", dud: "probe" }), /a past probe of this game sold nothing/);
  assert.match(bp.skipReason({ c: "skip", held: "tested" }), /rivals list it but it does not sell/);
});

test("record: brain-led rows carry the verdict and the stock; a fallback row says why", () => {
  assert.equal(bp.record({ listed: false }), null, "not a pilot game: nothing recorded");
  assert.deepEqual(bp.record({ listed: true, active: false, fallback: "stale" }), { pilot: true, fallback: "stale" });
  const at = minsAgo(10);
  const r = bp.record(
    { listed: true, active: true, verdict: { c: "farm", t: 15, b: "own", held: null, w: 2, at } },
    { holders: 5, inFlight: 1, stock: 6 },
    9,
  );
  assert.deepEqual(r, { pilot: true, c: "farm", t: 15, b: "own", held: null, w: 2, at, holders: 5, inFlight: 1, stock: 6, gap: 9 });
  const inputs = require("../utils/decisionInputs");
  assert.equal(inputs.isBrainLed({ brain: r }), true);
  assert.equal(inputs.isBrainLed({ brain: { pilot: true, fallback: "stale" } }), false, "a fallback row is the old rule's");
  assert.equal(inputs.isBrainLed({}), false);
  assert.equal(inputs.withBrainInputs({ version: 1 }, null).brain, undefined, "no record, no field");
});

test("the cycle ledger: one gap per game, shared by its campaigns", () => {
  const cache = new Map();
  assert.equal(bp.grantedSoFar(cache, "g"), 0);
  bp.noteGranted(cache, "g", 4);
  bp.noteGranted(cache, "g", 3);
  bp.noteGranted(cache, "g", 0);
  bp.noteGranted(cache, "g", -2);
  assert.equal(bp.grantedSoFar(cache, "g"), 7);
  assert.equal(bp.grantedSoFar(cache, "h"), 0);
  assert.equal(bp.grantedSoFar(null, "g"), 0, "no cache, no ledger");
});

/* --------------------------------- backfill and ratchet ----------------------------- */

test("backfill plan: skip adds nothing, farm adds only the gap, a broken stock read falls back", async () => {
  setup({ rowMap: { s: row({ c: "skip", t: 0 }), f: row({ c: "farm", t: 15 }) }, drops: [{ game: "F", login: "a" }], tasks: [{ game: "F", status: "active", assignedAccounts: ["a", "b"] }] });
  const s = await bp.backfillPlan("S", { af: on(["S", "F"]) });
  assert.deepEqual([s.active, s.gapLeft, s.target], [true, 0, 0]);
  const f = await bp.backfillPlan("F", { af: on(["S", "F"]), owned: new Set(["a", "b"]) });
  assert.deepEqual([f.active, f.target, f.stock.stock, f.gapLeft], [true, 15, 2, 13]);
  const off = await bp.backfillPlan("F", { af: af({ enabled: false, games: ["F"] }) });
  assert.equal(off.active, false);
  bp._setHooks({
    DropLog: () => ({
      distinct: () => {
        const p = q(null);
        p.maxTimeMS = () => Promise.reject(new Error("drop log down"));
        return p;
      },
    }),
  });
  const broken = await bp.backfillPlan("F", { af: on(["S", "F"]) });
  assert.equal(broken.active, false);
  assert.match(broken.fallback, /stock could not be read \(drop log down\)/);
});

test("the ratchet is held only while the brain decides the game", async () => {
  setup({ rowMap: { f: row({ c: "farm", t: 15 }), stale: row({ c: "farm", t: 15 }, minsAgo(500)) } });
  assert.equal(await bp.holdsTarget("F", { af: on(["F", "Stale"]) }), true);
  assert.equal(await bp.holdsTarget("Stale", { af: on(["F", "Stale"]) }), false, "a fallback lets the old ratchet run");
  assert.equal(await bp.holdsTarget("Other", { af: on(["F"]) }), false);
  assert.equal(await bp.holdsTarget("F", { af: af({ enabled: false, games: ["F"] }) }), false);
});

test("status: per game the verdict, stock and gap — the brain's view even while the pilot is off", async () => {
  setup({
    rowMap: { a: row({ c: "farm", t: 15, w: 2 }), b: row({ c: "skip", t: 0 }) },
    drops: [{ game: "A", login: "h1" }],
    tasks: [],
  });
  const st = await bp.status({ af: af({ enabled: false, games: ["A", "B", "C"] }) });
  assert.equal(st.enabled, false);
  const [a, b, c] = st.rows;
  assert.deepEqual([a.active, a.verdict.t, a.stock.stock, a.gap], [false, 15, 1, 14], "shown, not active, while off");
  assert.deepEqual([b.verdict.c, b.gap], ["skip", 0]);
  assert.equal(c.verdict, null);
  assert.match(c.fallback, /no verdict/);
  assert.equal(events.length, 0, "a page read never writes a fallback event");
  const live = await bp.status({ af: on(["A"]) });
  assert.equal(live.rows[0].active, true);
});
