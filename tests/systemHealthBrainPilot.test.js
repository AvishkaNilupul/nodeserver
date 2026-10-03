// The health page's "farm.brainPilot" check (utils/systemHealth.js, docs/BRAIN-PILOT.md §7): while the
// live pilot is on, every pilot game should be decided by the brain — a usable verdict AND a newest
// decision the old rule did not make. No DB, no network: the check's dependencies are injected.
const test = require("node:test");
const assert = require("node:assert/strict");

const health = require("../utils/systemHealth");
const bp = require("../utils/brainPilot");

const NOW = new Date("2026-10-03T12:00:00Z");
const afOf = (pilot) => ({ noClaimGames: ["overwatch"], brainPilot: pilot });

// verdicts: game -> { active, fallback, verdict }; lastDecisions: game -> AutoFarmTask row | Error
async function run({ pilot, verdicts = {}, lastDecisions = {} } = {}) {
  const af = afOf(pilot);
  const seen = [];
  const r = await health.runAll({
    only: ["farm.brainPilot"],
    now: () => NOW,
    deps: {
      settings: { getAutoFarm: () => af },
      brainPilot: {
        config: bp.config,
        verdictFor: async (game, opts) => {
          seen.push({ game, quiet: opts && opts.quiet });
          const v = verdicts[game];
          if (v instanceof Error) throw v;
          return v || { listed: true, active: false, fallback: "the brain has no verdict for this game yet", verdict: null };
        },
      },
      AutoFarmTask: {
        findOne(filter) {
          const row = lastDecisions[filter.game];
          const p = { sort: () => p, lean: () => (row instanceof Error ? Promise.reject(row) : Promise.resolve(row || null)) };
          return p;
        },
      },
    },
  });
  const check = (r.checks || r.results || []).find((c) => c.id === "farm.brainPilot") || r;
  return { check, seen };
}
const fresh = (c, t, ageMin = 12) => ({ listed: true, active: true, fallback: null, verdict: { c, t, ageMin } });

test("the check is registered once, in the loops group", () => {
  const found = health.CHECKS.filter((c) => c.id === "farm.brainPilot");
  assert.equal(found.length, 1);
  assert.equal(found[0].group, "loops");
});

test("pilot off: ok, and it says which games are listed for later", async () => {
  const { check, seen } = await run({ pilot: { enabled: false, games: ["Albion Online"] } });
  assert.equal(check.status, "ok");
  assert.match(check.summary, /The live pilot is off — every game uses the old rule\. Listed for when it is on: Albion Online\./);
  assert.equal(seen.length, 0, "nothing is read while the pilot is off");
});

test("pilot on with no game listed: a warning, not 'all 0 games decided'", async () => {
  const { check } = await run({ pilot: { enabled: true, games: [] } });
  assert.equal(check.status, "warn");
  assert.match(check.summary, /lists no game/);
});

test("all pilot games brain-led: ok, each with its verdict", async () => {
  const { check, seen } = await run({
    pilot: { enabled: true, games: ["Albion Online", "Plants on Fire"] },
    verdicts: { "Albion Online": fresh("farm", 15), "Plants on Fire": fresh("skip", 0) },
    lastDecisions: { "Albion Online": { decision: "reuse_existing", decisionInputs: { brain: { pilot: true, c: "farm", t: 15, stock: 270, gap: 0 } } } },
  });
  assert.equal(check.status, "ok");
  assert.equal(check.measured, "2 of 2 brain-led");
  assert.match(check.summary, /All 2 pilot game\(s\) decided by the brain: Albion Online → farm 15, Plants on Fire → skip/);
  assert.ok(seen.every((s) => s.quiet === true), "a health read never writes a fallback event");
});

test("a stale verdict warns and names the game and why", async () => {
  const { check } = await run({
    pilot: { enabled: true, games: ["Albion Online", "Marvel Rivals"] },
    verdicts: { "Albion Online": fresh("farm", 15), "Marvel Rivals": { listed: true, active: false, fallback: "the brain's verdict is 3.1 h old (limit 150 min)", verdict: { c: "farm", t: 13, ageMin: 186 } } },
  });
  assert.equal(check.status, "warn");
  assert.equal(check.measured, "1 of 2 brain-led");
  assert.match(check.summary, /1 pilot game\(s\) on the old rule: Marvel Rivals \(the brain's verdict is 3\.1 h old \(limit 150 min\)\)/);
});

test("a fresh verdict is not enough: a newest decision that fell back to the old rule warns", async () => {
  const { check } = await run({
    pilot: { enabled: true, games: ["NBA 2K27"] },
    verdicts: { "NBA 2K27": fresh("farm", 12) },
    lastDecisions: { "NBA 2K27": { decision: "reuse_existing", decisionInputs: { brain: { pilot: true, fallback: "stock could not be read (drop log down)" } } } },
  });
  assert.equal(check.status, "warn");
  assert.match(check.summary, /NBA 2K27 \(its newest decision \(reuse_existing\) fell back to the old rule: stock could not be read \(drop log down\)\)/);
});

test("it never throws: a failing verdict read is a warning, a failing decision read leaves the verdict's word", async () => {
  const { check } = await run({
    pilot: { enabled: true, games: ["A Game", "B Game"] },
    verdicts: { "A Game": new Error("mongo down"), "B Game": fresh("farm", 12) },
    lastDecisions: { "B Game": new Error("tasks down") },
  });
  assert.equal(check.status, "warn");
  const a = check.items.find((i) => i.label === "A Game");
  const b = check.items.find((i) => i.label === "B Game");
  assert.equal(a.status, "warn");
  assert.match(a.note, /mongo down/);
  assert.equal(b.status, "ok");
});
