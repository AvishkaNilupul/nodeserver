// The farm brain's live pilot (docs/BRAIN-PILOT.md, utils/brainPilot.js): the switch, the verdict it
// trusts, when a campaign may use it, the gap it hands the farm and the words it records. Pure: every
// model and the event writer come through the module's hooks, so no database is touched. The stock
// count itself (a database aggregation) is proven on a real Mongo in tests/brainPilotStock.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const bp = require("../utils/brainPilot");
const { MARKET_CLAIM_TAG_SET } = require("../utils/marketClaimTags");

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0);
const minsAgo = (m) => new Date(NOW - m * 60000);

// A chainable stand-in for a Mongoose query: every builder returns itself, `lean()` (or awaiting it)
// resolves the value.
function q(value) {
  const p = {
    sort: () => p,
    select: () => p,
    maxTimeMS: () => p,
    option: () => p,
    limit: () => p,
    lean: () => Promise.resolve(value),
    then: (a, b) => Promise.resolve(value).then(a, b),
  };
  return p;
}
const failing = (err) => {
  const p = q(null);
  p.lean = () => Promise.reject(err);
  p.then = (a, b) => Promise.reject(err).then(a, b);
  return p;
};

// drops [{ game, login, account, connected, soldAt, soldToUsername }], tasks [{ game, status,
// assignedAccounts, campaignId, plannedAccounts }], jobs [{ laneKey, kind, status, campaignId, payload }],
// accounts [{ _id, login, credPassword, lastScanStatus }]. The aggregate stand-in groups per lowercased
// login the way the real pipeline does (the pipeline itself is checked against Mongo elsewhere).
function world({ drops = [], tasks = [], jobs = [], accounts = null, runs = {} } = {}) {
  const accs =
    accounts ||
    [...new Map(drops.map((d) => [String(d.account || d.login), { _id: d.account || d.login, login: d.login, credPassword: "x", lastScanStatus: "ok" }])).values()];
  return {
    DropLog: {
      aggregate(pipeline) {
        const game = pipeline[0].$match.game;
        const by = new Map();
        for (const d of drops.filter((x) => x.game === game)) {
          const l = String(d.login || "").toLowerCase();
          const g = by.get(l) || { _id: l, accounts: [], gone: 0, forSale: 0 };
          const id = d.account || d.login;
          if (!g.accounts.includes(id)) g.accounts.push(id);
          const listed = MARKET_CLAIM_TAG_SET.has(String(d.soldToUsername || "").trim().toLowerCase());
          const sold = d.soldAt != null;
          if (d.connected === true || (sold && !listed)) g.gone = 1;
          if (d.connected !== true && (!sold || listed)) g.forSale = 1;
          by.set(l, g);
        }
        return q([...by.values()]);
      },
    },
    BotAccount: {
      find(filter) {
        if (filter._id) {
          const want = new Set(filter._id.$in.map(String));
          return q(accs.filter((a) => want.has(String(a._id))));
        }
        const want = new Set(filter.login.$in.map((x) => String(x).toLowerCase()));
        return q(accs.filter((a) => want.has(String(a.login).toLowerCase())));
      },
    },
    AutoFarmTask: {
      find(filter) {
        return q(tasks.filter((t) => t.game === filter.game && filter.status.$in.includes(t.status)));
      },
    },
    FarmJob: {
      find(filter) {
        return q(jobs.filter((j) => j.laneKey === filter.laneKey && j.kind === filter.kind && filter.status.$in.includes(j.status)));
      },
    },
    Run: {
      findOne(filter) {
        const r = runs[String(filter._id)];
        return r instanceof Error ? failing(r) : q(r || null);
      },
    },
  };
}

function rows(map) {
  // map: key -> row (or Error to throw)
  return {
    findOne(filter) {
      const r = map[filter.k];
      return r instanceof Error ? failing(r) : q(r || null);
    },
  };
}

const events = [];
function setup({ rowMap = {}, drops, tasks, jobs, accounts, runs } = {}) {
  bp._reset();
  events.length = 0;
  const w = world({ drops, tasks, jobs, accounts, runs });
  bp._setHooks({
    Row: () => rows(rowMap),
    Run: () => w.Run,
    DropLog: () => w.DropLog,
    BotAccount: () => w.BotAccount,
    AutoFarmTask: () => w.AutoFarmTask,
    FarmJob: () => w.FarmJob,
    rentedIndex: async () => ({ secrets: new Set(), logins: new Set(), size: 0 }),
    isRented: () => false,
    logEvent: (f) => {
      events.push(f);
      return Promise.resolve();
    },
    now: () => NOW,
  });
}

const af = (pilot) => ({ noClaimGames: ["overwatch", "rainbow six", "call of duty"], brainPilot: pilot });
const on = (games, extra = {}) => af({ enabled: true, games, ...extra });
const row = (br, at = minsAgo(20), extra = {}) => ({ k: "x", at, br, live: true, ...extra });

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

test("config reads the no-claim list from the SAME settings snapshot — never the settings file", () => {
  const settings = require("../utils/settings");
  const real = settings.getAutoFarm;
  let reads = 0;
  settings.getAutoFarm = () => {
    reads++;
    return real.call(settings);
  };
  try {
    const snap = on(["Albion Online", "Marvel Rivals", "NBA 2K27", "Plants on Fire", "Predecessor"]);
    for (let i = 0; i < 50; i++) bp.config(snap);
    assert.equal(reads, 0, "this runs on every decision of every game: no file read per listed game");
  } finally {
    settings.getAutoFarm = real;
  }
});

/* ------------------------------------ the verdict ----------------------------------- */

test("verdict: an unlisted game is not the pilot's; a fresh decided verdict is active", async () => {
  setup({ rowMap: { "albion online": row({ c: "farm", t: 15, b: "own", w: 2.02 }, minsAgo(20), { g: "Albion Online" }) } });
  const off = await bp.verdictFor("Albion Online", { af: af({ enabled: false, games: ["Albion Online"] }) });
  assert.deepEqual([off.listed, off.active], [false, false]);
  const not = await bp.verdictFor("Fortnite", { af: on(["Albion Online"]) });
  assert.deepEqual([not.listed, not.active], [false, false]);
  const p = await bp.verdictFor("Albion Online", { af: on(["Albion Online"]) });
  assert.equal(p.active, true);
  assert.equal(p.fallback, null);
  assert.deepEqual([p.verdict.c, p.verdict.t, p.verdict.b, p.verdict.ageMin, p.verdict.live, p.verdict.label], ["farm", 15, "own", 20, true, "Albion Online"]);
  assert.equal(events.length, 0, "no event while the brain decides");
});

test("verdict: missing, stale, abstained, empty or unreadable all fall back — one event per game per 6 h", async () => {
  const cases = [
    [{}, /no verdict/],
    [{ g: row({ c: "farm", t: 15 }, minsAgo(151)) }, /2\.5 h old \(limit 150 min\)/],
    [{ g: row({ c: "unknown", t: 0 }) }, /abstained \(unknown\)/],
    [{ g: row({ c: "farm", t: 0 }) }, /target is 0/],
    [{ g: row({ c: "error", t: 0 }) }, /abstained/],
    [{ g: new Error("socket hang up") }, /could not be read \(socket hang up\)/],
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
  // a verdict at the limit's edge is still used
  setup({ rowMap: { g: row({ c: "skip", t: 0 }, minsAgo(149)) } });
  assert.equal((await bp.verdictFor("G", { af: on(["G"]) })).active, true, "a skip needs no target");
});

test("the 6-hour event window holds while a usable verdict and a failing stock read alternate", async () => {
  setup({ rowMap: { g: row({ c: "farm", t: 15 }) } });
  bp._setHooks({ DropLog: () => ({ aggregate: () => failing(new Error("drop log down")) }) });
  for (let i = 0; i < 5; i++) {
    const plan = await bp.backfillPlan("G", { af: on(["G"]) });
    assert.equal(plan.active, false);
  }
  assert.equal(events.length, 1, "a fresh verdict in between must not re-arm the event");
  bp.reportFallback("G", "again");
  assert.equal(events.length, 1);
});

test("a verdict from a run with incomplete sales evidence is not acted on", async () => {
  setup({
    rowMap: { g: row({ c: "skip", t: 0, w: 0 }, minsAgo(10), { run: "run1" }), h: row({ c: "farm", t: 12 }, minsAgo(10), { run: "run2" }) },
    runs: { run1: { counts: { degradedClaim: ["no sale ledger, own sales read as zero"] } }, run2: { counts: { claimGames: 100 } } },
  });
  const p = await bp.verdictFor("G", { af: on(["G", "H"]) });
  assert.equal(p.active, false);
  assert.match(p.fallback, /incomplete sales evidence \(no sale ledger, own sales read as zero\)/);
  assert.equal((await bp.verdictFor("H", { af: on(["G", "H"]) })).active, true, "a clean run's verdict is used");
  // an unreadable run document does not block the verdict
  setup({ rowMap: { g: row({ c: "farm", t: 12 }, minsAgo(10), { run: "boom" }) }, runs: { boom: new Error("x") } });
  assert.equal((await bp.verdictFor("G", { af: on(["G"]) })).active, true);
});

/* ------------------------------- may it decide a campaign? -------------------------- */

test("campaign gate: a farm verdict always decides; a skip or probe must come from a run that saw a live campaign", () => {
  const a = on(["G"]);
  const camp = (minsOld) => ({ startAt: new Date(NOW - minsOld * 60000) });
  const P = (v, extra = {}) => ({ listed: true, active: true, key: "g", fallback: null, verdict: { c: "farm", t: 12, live: true, at: minsAgo(20), ageMin: 20, ...v }, ...extra });
  assert.deepEqual(bp.campaignGate({ listed: false }, camp(5), { af: a, now: NOW }), { use: false });
  assert.equal(bp.campaignGate(P({ live: false }), camp(5), { af: a, now: NOW }).use, true, "a farm does not depend on a live campaign");
  assert.equal(bp.campaignGate(P({ c: "skip", t: 0, live: true }), camp(5), { af: a, now: NOW }).use, true);
  assert.equal(bp.campaignGate(P({ c: "probe", t: 6, live: true }), camp(5), { af: a, now: NOW }).use, true);
  // a skip made with no campaign live, on a campaign 5 minutes old: wait for the brain's next run
  const w = bp.campaignGate(P({ c: "skip", t: 0, live: false }), camp(5), { af: a, now: NOW });
  assert.equal(w.use, false);
  assert.match(w.wait, /newest verdict \(skip, 20 min old\) was made with no campaign of the game live/);
  // the same on a campaign older than the brain's window: the old rule decides
  const f = bp.campaignGate(P({ c: "skip", t: 0, live: false }), camp(200), { af: a, now: NOW });
  assert.equal(f.wait, undefined);
  assert.match(f.fallback, /no campaign of the game live/);
  // no usable verdict at all: a young campaign waits, an old one (or one with no start) falls back
  const none = { listed: true, active: false, key: "g", fallback: "the brain has no verdict for this game yet", verdict: null };
  assert.match(bp.campaignGate(none, camp(5), { af: a, now: NOW }).wait, /no verdict/);
  assert.match(bp.campaignGate(none, camp(200), { af: a, now: NOW }).fallback, /no verdict/);
  assert.match(bp.campaignGate(none, {}, { af: a, now: NOW }).fallback, /no verdict/);
  // an abstention made WITH the campaign live will not change next run: fall back now
  const abst = { listed: true, active: false, key: "g", fallback: "the brain abstained (unknown)", verdict: { c: "unknown", t: 0, live: true, at: minsAgo(2), ageMin: 2 } };
  assert.match(bp.campaignGate(abst, camp(5), { af: a, now: NOW }).fallback, /abstained/);
  assert.match(bp.waitReason("x", bp.config(a)), /^Farm brain \(pilot\): waiting for the brain's verdict with this campaign live — x\. .* 150 min after the campaign started\.$/);
});

/* ------------------------------------- the gap -------------------------------------- */

test("gap: the brain's target minus the stock, never negative", () => {
  assert.equal(bp.gapOf(15, 5), 10);
  assert.equal(bp.gapOf(15, 65), 0);
  assert.equal(bp.gapOf(6, 0), 6);
  assert.equal(bp.gapOf("x", 3), 0);
  assert.equal(bp.gapOf(12.9, 2.2), 10);
});

test("pending: a granted plan that has not landed is stock — the gap is a reservation, not a read", async () => {
  const game = "Pending Game";
  setup({
    tasks: [
      // a planned row 4 short of its plan (the job writes it as it runs), the same campaign's job queued
      { game, status: "planned", campaignId: "c1", plannedAccounts: 10, assignedAccounts: ["p1", "p2", "p3", "p4", "p5", "p6"] },
      // a planned row with nothing landed and no job yet (a legacy dry-run plan)
      { game, status: "planned", campaignId: "c2", plannedAccounts: 7, assignedAccounts: [] },
    ],
    jobs: [
      { laneKey: "pending game", kind: "execute", status: "queued", campaignId: "c1", payload: { verdict: { decision: "farm", plannedAccounts: 10 }, granted: 10 } },
      // a reuse whose top-up is still running: its GRANT is what is on the way
      { laneKey: "pending game", kind: "execute", status: "running", campaignId: "c3", payload: { verdict: { decision: "reuse_existing", plannedAccounts: 8 }, granted: 5 } },
      // finished or given up: nothing on the way
      { laneKey: "pending game", kind: "execute", status: "done", campaignId: "c4", payload: { verdict: { decision: "farm", plannedAccounts: 9 } } },
      { laneKey: "pending game", kind: "execute", status: "failed", campaignId: "c5", payload: { verdict: { decision: "farm", plannedAccounts: 9 } } },
      // another game's job
      { laneKey: "other game", kind: "execute", status: "queued", campaignId: "x", payload: { verdict: { decision: "farm", plannedAccounts: 30 } } },
    ],
  });
  const st = await bp.stockFor(game, { owned: null });
  assert.equal(st.inFlight, 6, "the six landed on c1 are farming now");
  assert.equal(st.pending, 10 + 7 + 5, "c1: max(job 10, row 10 − 6) = 10; c2: 7; c3: the reuse grant 5");
  assert.equal(st.stock, 6 + 22);
  assert.match(bp.planReason({ c: "farm", t: 40, b: "own", w: 3 }, st, 12), /28 in stock \(0 unsold \+ 6 farming now \+ 22 on the way\) → farm 12 more\./);
});

test("warm accounts a reuse restarts count before a fresh top-up — never twice", () => {
  const st = { holders: 3, inFlight: 1, pending: 0, stock: 4, logins: new Set(["h1", "h2", "h3", "f1"]) };
  const w = bp.withWarm(st, ["H1", "w1", "W1", "w2", "", null]);
  assert.equal(w.warm, 2, "h1 is already a holder; w1/W1 are one account");
  assert.equal(w.stock, 6);
  assert.match(bp.reuseNote({ c: "farm", t: 10, b: "own", w: 1 }, w, 4), /6 in stock \(3 unsold \+ 1 farming now \+ 2 warm to restart\) → top up 4\./);
  assert.equal(bp.withWarm(st, []).stock, 4);
  const r = bp.record({ listed: true, active: true, verdict: { c: "farm", t: 10, b: "own", held: null, w: 1, at: new Date(0) } }, w, 4);
  assert.deepEqual([r.warm, r.stock, r.gap, r.pending], [2, 6, 4, 0]);
  assert.equal(r.logins, undefined, "the record carries numbers, never the login set");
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

test("record: brain-led rows carry the verdict and the stock; fallback and waiting rows say why", () => {
  assert.equal(bp.record({ listed: false }), null, "not a pilot game: nothing recorded");
  assert.deepEqual(bp.record({ listed: true, active: false, fallback: "stale" }), { pilot: true, fallback: "stale" });
  assert.deepEqual(bp.record({ listed: true, active: true, waiting: "pre-live", verdict: {} }), { pilot: true, waiting: "pre-live" });
  const at = minsAgo(10);
  const r = bp.record(
    { listed: true, active: true, verdict: { c: "farm", t: 15, b: "own", held: null, w: 2, at } },
    { holders: 5, inFlight: 1, stock: 6 },
    9,
  );
  assert.deepEqual(r, { pilot: true, c: "farm", t: 15, b: "own", held: null, w: 2, at, holders: 5, inFlight: 1, pending: 0, stock: 6, gap: 9 });
  const inputs = require("../utils/decisionInputs");
  assert.equal(inputs.isBrainLed({ brain: r }), true);
  assert.equal(inputs.isBrainLed({ brain: { pilot: true, waiting: "pre-live" } }), true, "a waiting row was not decided by the old rule either");
  assert.equal(inputs.isBrainLed({ brain: { pilot: true, fallback: "stale" } }), false, "a fallback row is the old rule's");
  assert.equal(inputs.isBrainLed({}), false);
  assert.equal(inputs.withBrainInputs({ version: 1 }, null).brain, undefined, "no record, no field");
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
  bp._setHooks({ DropLog: () => ({ aggregate: () => failing(new Error("drop log down")) }) });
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

test("status: the engine's stock per game; 'adds' only while the brain really decides it", async () => {
  setup({
    rowMap: { a: row({ c: "farm", t: 15, w: 2 }), b: row({ c: "skip", t: 0 }), d: row({ c: "farm", t: 9 }, minsAgo(400)) },
    drops: [{ game: "A", login: "h1" }, { game: "D", login: "d1" }],
    tasks: [],
  });
  const st = await bp.status({ af: af({ enabled: false, games: ["A", "B", "C", "D"] }) });
  assert.equal(st.enabled, false);
  const [a, b, c, d] = st.rows;
  assert.deepEqual([a.active, a.verdict.t, a.stock.stock, a.gap, a.wouldAdd], [false, 15, 1, null, 14], "off: what it WOULD add, never 'adds'");
  assert.equal(a.stock.logins, undefined, "numbers only");
  assert.deepEqual([b.verdict.c, b.gap, b.wouldAdd], ["skip", null, 0]);
  assert.equal(c.verdict, null);
  assert.match(c.fallback, /no verdict/);
  assert.deepEqual([d.gap, d.wouldAdd, d.stock.stock], [null, null, 1], "a stale verdict shows the stock and no number to add");
  assert.equal(events.length, 0, "a page read never writes a fallback event");
  const live = await bp.status({ af: on(["A", "D"]) });
  assert.deepEqual([live.rows[0].active, live.rows[0].gap, live.rows[0].wouldAdd], [true, 14, null]);
  assert.deepEqual([live.rows[1].active, live.rows[1].gap], [false, null]);
});
