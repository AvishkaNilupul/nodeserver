// Lane step 1 — DECIDE: should this campaign be farmed, and with how many
// accounts?
//
// This step deliberately contains NO economics of its own. Every number comes
// from utils/autoFarmer.js's exported helpers, because that logic is the
// hard-won part of the system: the demand tiers, the internal-sales boost, the
// price factor, the cold-start probe gate and the per-game cap all encode bugs
// that were found and fixed the expensive way (phantom demand counting stock
// claims as sales, the coverage-gate wildcard, the probe stop-loss).
//
// Reimplementing any of it here would create a second source of truth that
// silently drifts from the Auto-farm page and the allocation forecast, and
// would reintroduce those bugs one at a time. So: the lane engine owns
// SCHEDULING and ISOLATION; the legacy module remains the brain.
//
// What this step adds is that the decision is now a durable, inspectable record
// with its own retry clock, instead of a line in an in-memory progress array.

const settings = require("../../settings");
// The action-class table and the two engines' decision vocabularies. This used
// to be written out twice IN THIS FILE (`classOf` for the stale branch,
// `actionClass` for the live one) with no shared definition — two copies of the
// rule that gates whether a lane may take over a real game.
const classes = require("../decisionClasses");
// The decision-inputs snapshot the legacy engine also writes; one shape for
// both engines and for replay (utils/decisionInputs.js).
const {
  buildDecisionInputs,
  buildReuseInputs,
  withReuseInputs,
  withBrainInputs,
} = require("../../decisionInputs");
// The farm brain's live pilot (docs/BRAIN-PILOT.md): for the owner's pilot
// games the brain's verdict replaces demandAllocation's, and only the gap
// between its target and the stock already there is farmed.
const brainPilot = require("../../brainPilot");
// The account-count half of the shadow comparison, scored only when both
// engines counted the same thing (utils/farm2/accountGap.js).
const { compareAccounts } = require("../accountGap");

// Load the legacy engine lazily. autoFarmer pulls in a wide dependency graph
// (and, on prod, the catalog integration) and requires autoLister lazily itself
// to dodge a cycle — requiring it at module load here would risk reintroducing
// one through a different path.
function brain() {
  return require("../../autoFarmer");
}

// Mirror of the legacy engine's cold-start probe gate. Kept as a thin wrapper
// over the same AutoFarmTask queries so a probe decision made in a lane matches
// the one the legacy engine would have made for the same campaign.
async function probeGate(game, af) {
  if (!af.probeColdStart) return { probeAllowed: true, probeBudgetBlocked: false };
  const AutoFarmTask = require("../../../models/AutoFarmTask");
  const cooldownCut = new Date(
    Date.now() - Math.max(0, Number(af.probeCooldownDays) || 0) * 86400000,
  );
  const recentlyFailed = await AutoFarmTask.exists({
    game,
    probeOutcome: "expired",
    completedAt: { $gte: cooldownCut },
  });
  const otherProbes = await AutoFarmTask.countDocuments({
    decision: "probe",
    status: { $in: ["active", "planned"] },
    game: { $ne: game },
  });
  const underBudget = otherProbes < (Number(af.probeMaxGames) || 0);
  return {
    probeAllowed: !recentlyFailed && underBudget,
    probeBudgetBlocked: !recentlyFailed && !underBudget,
  };
}

// Reuse-first check: can this campaign be served by restarting the game's
// EXISTING warm bots instead of spending fresh pool accounts?
//
// This mirrors step 4 of the legacy processCampaign, and its absence was the
// first real defect the shadow trial caught. Without it the lane always reached
// for fresh accounts, so a recurring campaign on a game that already has warm
// bots (Albion Online, Black Desert and World of Tanks were ALL in exactly that
// state) would have claimed real pool accounts and burned container slots to do
// something strictly worse than what was already running.
//
// Reuse is close to free — the bots exist, the accounts already hold prior
// drops, and warm accounts carry accumulated watch time that fresh ones cannot
// match in a short campaign — so it must be checked BEFORE allocation, not as a
// fallback.
//
// The bot-file existence check is a host READ. Shadow mode's contract is "no
// writes, no spending"; reads are both allowed and necessary, because a reuse
// decision that skipped them would not match what a live lane would do and the
// comparison would be worthless. Reads go through the cycle's SSH semaphore and
// a per-cycle cache so several lanes cannot storm the Pi.
//
// `campaignId` is the campaign being decided. It is needed because of the one
// thing legacy's inline reuse never has to think about — see the spoken-for
// computation below.

// Is this AutoFarmTask row the (game, campaignId) row of the campaign being
// decided? Matched on the normalised game name plus the campaign id, which is
// exactly the row record() upserts.
function ownRowMatcher(game, campaignId) {
  if (campaignId === null || campaignId === undefined) return () => false;
  const gameKey = settings.normGameName(game);
  const id = String(campaignId);
  return (t) =>
    !!t && String(t.campaignId) === id && settings.normGameName(t.game || "") === gameKey;
}

async function reuseCandidate(game, { cycle, hostCache, campaignId = null } = {}) {
  const b = brain();
  const hosts = require("../../botHosts");
  const isOwnRow = ownRowMatcher(game, campaignId);

  const reusable = await b.reusableTaskForGame(game);
  if (!reusable || !(reusable.bots || []).length) return null;

  // Retired bots (deleted container, config renamed .done-*) cannot be
  // restarted. Drop them; if none survive there is nothing to reuse.
  const live = [];
  for (const bot of reusable.bots || []) {
    const h = hosts.resolveHost(bot.host);
    if (!h) continue;
    const key = bot.host + "|" + bot.file;
    let exists = hostCache ? hostCache.get(key) : undefined;
    if (exists === undefined) {
      try {
        const read = () => hosts.exists(h, bot.file);
        exists = cycle ? await cycle.withHost(read) : await read();
      } catch {
        // Host unreachable — treat as not reusable rather than assuming a bot
        // is there. Claiming reuse against a bot we cannot see would produce a
        // task that farms nothing.
        exists = false;
      }
      if (hostCache) hostCache.set(key, exists);
    }
    if (exists) live.push(bot);
  }
  if (!live.length) return null;

  // Which of the reusable task's accounts are still free? An account already
  // assigned to another live task — ACTIVE or PLANNED — is spoken for and must
  // not be double-counted. `planned` matters: the legacy inline reuse counts
  // it (autoFarmer.js, the spokenFor query beside the reuse record), the
  // lane's execute step recomputes with it, and in a live cycle a sibling
  // campaign for the same game is written as `planned` by upsertTask moments
  // before its accounts are claimed. Counting only `active` here let a shadow
  // verdict plan more reuse accounts than legacy would for the same inputs.
  //
  // THE CAMPAIGN'S OWN ROW IS NOT A COMPETITOR. Legacy's inline reuse decides
  // a campaign only while it has no active/planned row — so from legacy's
  // seat, the campaign's own row can never be in this set. The lane has no
  // such guarantee: it re-decides every campaign every cycle, and in shadow
  // it decides campaigns the legacy engine has ALREADY acted on. By then the
  // legacy row for this very campaign is active and holds the accounts legacy
  // reused for it — the same accounts that sit on the warm task the lane is
  // about to reuse. Counting that row here subtracts, from this campaign, the
  // accounts legacy assigned TO this campaign.
  //
  // Measured on production (2026-09-05): every negative account delta on a
  // reuse-vs-reuse shadow row was exactly this. EVE Online: source held 19,
  // the campaign's own legacy row overlapped 12, the lane saw 7 against
  // legacy's 19. Black Desert: 40 held, 40 overlapped, the lane saw 0 against
  // 40. Excluding the own row restores legacy's number in each case. The
  // sibling-campaign case is unchanged: another campaign's active row still
  // speaks for its accounts, as it must (the incident in FARM2-VERIFICATION
  // §11 is what happens when it does not).
  //
  // In a live lane this changes no action: an own row that is active always
  // carries executedAt, so lane.js's alreadyDone check stops execution before
  // this count is ever spent; a planned own row never carries accounts on the
  // reuse path. What changes is what a re-decision REPORTS — the count the lane
  // would reuse if it were deciding fresh, which is the count legacy recorded.
  const AutoFarmTask = require("../../../models/AutoFarmTask");
  const others = await AutoFarmTask.find(
    { status: { $in: ["active", "planned"] }, _id: { $ne: reusable._id } },
    { assignedAccounts: 1, game: 1, campaignId: 1, status: 1, executedAt: 1 },
  ).lean();
  const held = new Set((reusable.assignedAccounts || []).map((u) => String(u).toLowerCase()));
  const spokenFor = new Set();
  let ownRow = null;
  // The live tasks that hold any of the source's accounts — WHO spoke for
  // them, not just how many. The comparison needs this to tell a rule
  // difference from a world that moved between the two engines' decisions: a
  // competitor activated after legacy decided is one legacy could not have
  // seen (FARM2-VERIFICATION §13).
  const competitors = [];
  for (const t of others) {
    if (isOwnRow(t)) {
      let overlap = 0;
      for (const u of t.assignedAccounts || []) if (held.has(String(u).toLowerCase())) overlap += 1;
      ownRow = { taskId: t._id, status: t.status, accounts: (t.assignedAccounts || []).length, overlap };
      continue;
    }
    let overlap = 0;
    for (const u of t.assignedAccounts || []) {
      const k = String(u).toLowerCase();
      spokenFor.add(k);
      if (held.has(k)) overlap += 1;
    }
    if (overlap) {
      competitors.push({
        taskId: t._id,
        game: t.game,
        campaignId: t.campaignId,
        status: t.status,
        executedAt: t.executedAt || null,
        overlap,
      });
    }
  }
  const mine = (reusable.assignedAccounts || []).filter(
    (u) => !spokenFor.has(String(u).toLowerCase()),
  );

  return {
    taskId: reusable._id,
    bots: live,
    accounts: mine,
    // The campaign's own active/planned row, when one exists — reported so a
    // verdict says which accounts it did NOT count against itself, and why.
    ownRow,
    competitors,
    // The same facts in the recorded shape (utils/decisionInputs.js), so a
    // lane row carries its reuse inputs exactly as a legacy row does.
    inputs: buildReuseInputs({
      sourceTaskId: reusable._id,
      sourceHeld: (reusable.assignedAccounts || []).length,
      free: mine.length,
      competitors: competitors.map((c) => c.taskId),
      ownRowExcluded: ownRow ? ownRow.overlap : null,
      dryRun: false,
    }),
    reason:
      "Recurring campaign for a game we already farm — reusing existing bot" +
      (live.length > 1 ? "s" : "") +
      " (" +
      live.map((x) => x.container).join(", ") +
      ") with their " +
      mine.length +
      " accounts instead of spending new pool accounts.",
  };
}

// ---------------------------------------------------------------------------
// Decision context.
//
// Legacy processCampaign receives a `ctx` the tick assembled once: the farm
// host and whether it answered, the manual-bot stash, the auto system's own
// account set, per-game archive coverage. The lane resolves the same things
// lazily here and memoises them in the cycle's shared hostCache, so several
// lanes running in one cycle never repeat a host sweep the legacy tick does
// once. A caller may also hand in a ready-made `ctx` (tests do; a future
// supervisor could), in which case nothing is fetched.
//
// Every one of these is a READ. Shadow mode's contract is "no writes, no
// spending"; the probe, the stash sweep and the config reads are exactly the
// reads the legacy engine performs each tick, routed through the cycle's SSH
// semaphore. A lane that skipped them would decide differently from the engine
// it is being measured against, and the comparison would be measuring the
// skip rather than the lane.
// ---------------------------------------------------------------------------

// Memoise an async read in the per-cycle cache. The PROMISE is stored, so two
// lanes asking at the same moment share one in-flight read.
function memo(hostCache, key, fn) {
  if (!hostCache) return fn();
  if (!hostCache.has(key)) hostCache.set(key, Promise.resolve().then(fn));
  return hostCache.get(key);
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const emptyStash = () => ({ map: new Map(), wildcard: new Set(), logins: new Set() });

// Legacy: `hostOnline = host ? await probeHost(host) : false`. No configured
// farm host is OFFLINE, not unknown — the legacy engine records
// skip_host_offline for every campaign in that state, and so must the lane.
async function resolveHostState({ af, cycle, hostCache }) {
  return memo(hostCache, "__farm2:host", async () => {
    const b = brain();
    const host = b.resolveFarmHost(af);
    if (!host) return { host: null, hostOnline: false };
    // probeHost carries the flap-tolerant retry the legacy engine learned the
    // hard way (three attempts, seconds apart, after one false negative rewrote
    // ~30 campaigns as unreachable). Fall back to a single readdir only if this
    // checkout's autoFarmer predates the export.
    const probe = () =>
      typeof b.probeHost === "function"
        ? b.probeHost(host)
        : require("../../botHosts")
            .readdir(host)
            .then(() => true);
    let hostOnline = false;
    try {
      hostOnline = !!(cycle ? await cycle.withHost(probe) : await probe());
    } catch {
      hostOnline = false;
    }
    return { host, hostOnline };
  });
}

// The manual-bot stash: every login deployed on a manual bot, and the games it
// farms. The legacy tick sweeps every config on every host once and uses an
// EMPTY stash when the farm host is offline. This is the most expensive read in
// the whole decision, so it is shared by every lane in the cycle.
async function resolveStash({ hostOnline, cycle, hostCache }) {
  if (!hostOnline) return emptyStash();
  return memo(hostCache, "__farm2:stash", async () => {
    const b = brain();
    if (typeof b.manualFarmMap !== "function") return emptyStash();
    // The same registry the legacy sweep excludes: every bot file any auto
    // task has ever registered, whatever that task's status is now.
    const AutoFarmTask = require("../../../models/AutoFarmTask");
    const rows = await AutoFarmTask.find({ "bots.0": { $exists: true } }, { bots: 1 }).lean();
    const autoKeys = new Set();
    for (const t of rows) {
      for (const bot of t.bots || []) autoKeys.add(bot.host + "|" + bot.file);
    }
    const sweep = () => b.manualFarmMap(autoKeys);
    try {
      return cycle ? await cycle.withHost(sweep) : await sweep();
    } catch {
      return emptyStash();
    }
  });
}

// Every account any auto task has ever been given — what the auto-lister can
// deliver from, and so what counts as the system's OWN stock. null means
// unknown, which the legacy gate reads conservatively (every non-stashed holder
// is credited). Passed straight through here for the same reason.
function resolveOwned({ hostCache }) {
  return memo(hostCache, "__farm2:owned", () => brain().ownedAccounts());
}

// The coverage gate's inputs for one game, from the same helpers and the same
// constants the legacy gate uses. `arch` may be supplied in legacy's
// ctx.archiveHolders shape ({ holders, stashed, other }); otherwise it comes
// from the exported one-game aggregation.
async function coverageFor(game, { stash, owned, arch, hostCache }) {
  const b = brain();
  const gameKey = String(game).toLowerCase();
  const holders =
    arch ||
    (await memo(hostCache, "__farm2:arch|" + gameKey, async () => {
      const m = await b.archiveHoldersByGame([game], stash.logins, owned);
      return m.get(gameKey) || { holders: 0, stashed: 0, other: 0 };
    }));
  const gameSpecificFarmers = stash.map.get(gameKey) ? stash.map.get(gameKey).size : 0;
  // Both constants are exported by the legacy engine. The fallbacks are their
  // current values and apply only if this checkout's autoFarmer predates the
  // export — a wildcard account cannot deliver every campaign at once, and the
  // manual fleet is the long-term stash, not stock for this campaign.
  const wildcardCap = Number.isFinite(b.WILDCARD_CREDIT_CAP) ? b.WILDCARD_CREDIT_CAP : 0;
  const countManual = b.COUNT_MANUAL_AS_COVERAGE === true;
  const manualFarmers = gameSpecificFarmers + Math.min(stash.wildcard.size, wildcardCap);
  const archiveHolders = holders.holders || 0;
  // Fail closed exactly as the legacy gate does: a NaN here would make every
  // comparison downstream false and read as "nothing is covered".
  const coveredRaw = countManual ? manualFarmers + archiveHolders : archiveHolders;
  return {
    manualFarmers,
    archiveHolders,
    stashHolders: holders.stashed || 0,
    otherHolders: holders.other || 0,
    covered: Number.isFinite(coveredRaw) ? coveredRaw : 0,
  };
}

// Free capacity: container slots first, then — ONLY when no slot is free —
// spare seats inside running bots, which costs one config read per container
// and so is paid only when it can change the answer. The legacy gate computes
// both from a tick-start host snapshot; the cycle's free-container count is
// the lane's equivalent of that snapshot.
async function seatCapacityFor({ host, af, cycle, hostCache }) {
  const b = brain();
  const perBot = Math.max(1, Number(af.accountsPerBot) || 1);
  let slotsFree;
  // The RAM gate, as the cycle budget or the legacy helper read it: while it
  // is shut no NEW container is created, and no seat in a PARKED one counts
  // either (filling it restarts it) — running bots' free seats stay usable.
  let ram = { blocked: false, reason: "", requested: 0 };
  if (cycle && Number.isFinite(cycle.totalContainers)) {
    // Already 0 while the farm host is short of RAM (budget.js).
    slotsFree = Math.max(0, cycle.totalContainers);
    ram = {
      blocked: !!cycle.ramBlocked,
      reason: cycle.ramReason || "",
      requested: cycle.ramBlocked ? Number(cycle.ramDenied) || 0 : slotsFree,
    };
  } else {
    const active =
      typeof b.activeAutoBotCount === "function" ? await b.activeAutoBotCount({}) : 0;
    slotsFree = Math.max(0, (Number(af.maxAutoBots) || 0) - active);
    if (typeof b.containerSlots === "function") {
      const gate = await b.containerSlots(host, slotsFree);
      ram = { blocked: !!gate.blocked, reason: gate.reason || "", requested: slotsFree };
      slotsFree = gate.slots;
    }
  }
  if (slotsFree >= 1) {
    return { seatCapacity: slotsFree * perBot, slotsFree, freeSeats: null, ram };
  }
  const runningOnly = ram.blocked;
  const freeSeats = await memo(
    hostCache,
    "__farm2:freeSeats|" + (host ? host.id : "-") + (runningOnly ? "|running" : ""),
    async () => {
      if (!host || typeof b.autoSeatCapacity !== "function") return 0;
      const read = () => b.autoSeatCapacity(host, af, {}, { runningOnly });
      try {
        return Number(cycle ? await cycle.withHost(read) : await read()) || 0;
      } catch {
        return 0;
      }
    },
  );
  return { seatCapacity: slotsFree * perBot + freeSeats, slotsFree, freeSeats, ram };
}

// Reuse-only games (World of Tanks / UFL) never draw a fresh pool account. The
// legacy engine settles this at CLAIM time: claimPoolAccounts with recycledOnly
// finds nothing and executeTask rewrites the row as skip_reuse_only. A lane has
// to know at DECISION time, so this counts what that claim would find — the
// recycled pass of claimPoolAccounts, composed from its exported primitives.
//
// This is the one place this file leans on the SHAPE of a legacy query rather
// than calling it: if the recycled filter in claimPoolAccounts changes, this
// must change with it. The alternative was a claim with n=0, which claims
// nothing and therefore tells us nothing.
async function recycledPoolCount(game) {
  const b = brain();
  const { normGame } = require("../../gameLabel");
  const AvailableAccount = require("../../../models/AvailableAccount");
  const ready =
    typeof b.readyPoolQuery === "function" ? b.readyPoolQuery() : { status: "available" };
  // claimPoolAccounts ANDs the pristine-reserve filter into this pass
  // (2026-10-03), so the count does too — or a lane would plan a reuse-only
  // farm on recycled accounts the claim is not allowed to take. A filter that
  // cannot be read makes the claim take nothing, so it counts nothing here.
  let pristineGuard;
  try {
    pristineGuard = await require("../../pristineReserve").farmClaimFilter();
  } catch {
    return 0;
  }
  return AvailableAccount.countDocuments({
    $and: [
      {
        ...ready,
        claimedNote: new RegExp("^recycled after " + escapeRe(game) + "$", "i"),
        soldGames: { $ne: normGame(game) },
      },
      pristineGuard,
    ],
  });
}

// Decide one campaign.
//
// Returns a plain object describing the verdict. In shadow mode that object is
// the ENTIRE output — nothing is written to AutoFarmTask, no pool account is
// claimed, no host is written to — which is what lets a lane run against a live
// game that the legacy engine is still really farming.
//
// GATE ORDER IS THE LEGACY ORDER. The comparison is only meaningful if the two
// engines stop at the same gate for the same inputs, so the sequence below is
// processCampaign's, not a tidier one:
//
//   sellability -> host -> reuse-first -> time -> coverage -> pool floor ->
//   capacity -> reuse-only -> farm/probe
//
// Until this rewrite the lane implemented only the first and third of those,
// so on any campaign the legacy engine settled at one of the other six a live
// lane would have carried on and spent. That gap went unobserved because the
// shadow comparison it should have surfaced in was itself broken.
async function decideCampaign({ campaign, lane, cycle, af, shadow, hostCache, ctx }) {
  const game = campaign.game || campaign.name || "?";
  const af2 = af || settings.getAutoFarm();
  const b = brain();

  // --- 1. Sellability ------------------------------------------------------
  // Shadow lanes use the READ-ONLY research lookup. freshResearchForGame can
  // trigger a live marketplace re-scan, which is a real side effect (API spend,
  // rate-limit budget) and must not happen from a mode whose contract is
  // "changes nothing". A live lane wants the freshest data and pays for it.
  //
  // Read ONCE per game per cycle, as the legacy tick's infoMap does: two
  // campaigns for one game share the exact same market and sales snapshot,
  // and a live lane's fresh lookup may re-scan a marketplace — that must
  // happen once per game per cycle, not once per campaign.
  const info = await memo(
    hostCache,
    "__farm2:info|" + (shadow ? "ro" : "fresh") + "|" + settings.normGameName(game),
    async () => ({
      research:
        shadow || typeof b.freshResearchForGame !== "function"
          ? await b.researchForGame(game)
          : await b.freshResearchForGame(game),
      salesRaw: await b.internalSalesForGame(game),
    }),
  );
  const research = info.research;
  const salesRaw = info.salesRaw;
  const sales = b.salesOf(salesRaw);

  const { probeAllowed, probeBudgetBlocked } = await probeGate(game, af2);
  // `game` is what lets the per-game cap override and the coverage model apply
  // (autoFarmer.capForGame). The legacy tick passes it at both of its own call
  // sites, so omitting it here would make the lane engine decide a smaller
  // ceiling than legacy for the same campaign — a disagreement the shadow
  // comparison would report as a real divergence.
  const alloc = b.demandAllocation(research, af2, salesRaw, { probeAllowed, game });

  // The farm brain pilot. For a pilot game with a usable verdict, `pv` is the
  // brain's call and decides below; `alloc` stays computed and recorded (the
  // old rule's view, and the fallback whenever the verdict is not usable).
  // A shadow lane decides nothing real, so it never takes the pilot.
  let pilot = shadow
    ? { listed: false, active: false, key: "", fallback: null, verdict: null }
    : await brainPilot.verdictFor(game, { af: af2 });
  let pv = pilot.active ? pilot.verdict : null;

  // Non-probe campaigns must at least fill every enabled market's shelf. Read
  // here, once, because it is both a coverage-gate input and part of the
  // recorded snapshot.
  const floor = alloc.probe ? 0 : Number(b.marketStockFloor(af2)) || 0;

  // What this decision saw, in the same shape the legacy engine records, so a
  // lane-created row is replayable exactly as a legacy one. Carried on every
  // verdict via `common`; the execute step persists it.
  const recordedInputs = buildDecisionInputs({
    research,
    sales,
    af: af2,
    probeAllowed,
    probeBudgetBlocked,
    floor,
  });

  const demandScore = research ? Number(research.demandScore || 0) : null;
  const hrs = campaign.endAt ? (new Date(campaign.endAt) - Date.now()) / 3600000 : Infinity;
  const common = {
    game,
    campaignId: campaign.campaignId,
    campaignName: campaign.name || "",
    campaignEndAt: campaign.endAt || null,
    demandScore,
    hadResearch: !!research,
    internalSales: sales.count,
    effectiveDemand: alloc.effective ?? null,
    hoursLeft: Number.isFinite(hrs) ? Math.round(hrs * 10) / 10 : null,
    // A pilot game's row says which rule decided it (the brain, or the old
    // rule as its fallback); the stock is added once it has been read.
    decisionInputs: withBrainInputs(recordedInputs, brainPilot.record(pilot)),
  };
  const skip = (decision, reason, extra = {}) => ({
    ...common,
    decision,
    wouldFarm: false,
    plannedAccounts: 0,
    targetAccounts: 0,
    reason,
    ...extra,
  });

  // The old rule's sellability skip — also what a pilot game falls back to.
  const oldSkip = () => {
    const budgetHold = alloc.probeBlocked && probeBudgetBlocked;
    return skip(
      budgetHold ? "skip_probe_budget" : "skip_low_demand",
      alloc.probeBlocked
        ? budgetHold
          ? `Untested market — ${Number(af2.probeMaxGames) || 0} probes already running (budget full); queued.`
          : "Untested market, but within the post-failure cooldown — no accounts spent."
        : `Effective demand ${alloc.demand} (market research + ${sales.count} own recent sales) — items for this game don't sell.`,
    );
  };

  // The brain decides THIS campaign only on a verdict that answers a live
  // campaign. A farm verdict holds either way; a skip or a probe made before
  // the campaign existed (or with none live) does not — the brain reads a quiet
  // game as "skip" and the same game with a campaign live as "returning probe"
  // — and acting on it would be terminal. So a young campaign WAITS for the
  // brain's next hourly run (retryable, re-decided every cycle), and one the
  // brain still has not answered by then goes to the old rule.
  if (pilot.listed) {
    const gate = brainPilot.campaignGate(pilot, campaign, { af: af2 });
    if (gate.wait) {
      common.decisionInputs = withBrainInputs(recordedInputs, brainPilot.record({ ...pilot, waiting: gate.wait }));
      return skip("skip_brain_pending", brainPilot.waitReason(gate.wait, brainPilot.config(af2)));
    }
    if (!gate.use && pilot.active) {
      pilot = { ...pilot, active: false, fallback: gate.fallback };
      pv = null;
      brainPilot.reportFallback(game, pilot.fallback);
      common.decisionInputs = withBrainInputs(recordedInputs, brainPilot.record(pilot));
    }
  }

  if (pv && pv.c === "skip") {
    // The brain's skip. A probe it held for the budget is queued (retryable),
    // as the engine queues its own; anything else is terminal, as today.
    return skip(pv.held === "budget" ? "skip_probe_budget" : "skip_low_demand", brainPilot.skipReason(pv));
  }
  if (pv && pv.c === "probe" && !probeAllowed) {
    // The brain counted the probe budget at its last run (and never holds a
    // market-led probe for it); the engine's own gate, read now, says no —
    // the budget is full, or this game is inside its post-failure cooldown.
    // Both must allow a probe, as the engine's own probe would need.
    return skip(
      probeBudgetBlocked ? "skip_probe_budget" : "skip_low_demand",
      "Farm brain (pilot): a probe of " +
        pv.t +
        ", but " +
        (probeBudgetBlocked
          ? (Number(af2.probeMaxGames) || 0) + " probes are already running (budget full) — queued."
          : "a probe of this game sold nothing inside its re-probe cooldown — no accounts spent."),
    );
  }
  if (!pv && alloc.skip) return oldSkip();

  // --- 2. Host gate --------------------------------------------------------
  // Before reuse-first, as in the legacy engine: an unreachable host cannot
  // restart a warm bot any more than it can take a fresh one.
  const hostState =
    ctx && Object.prototype.hasOwnProperty.call(ctx, "hostOnline")
      ? { host: ctx.host || null, hostOnline: !!ctx.hostOnline }
      : await resolveHostState({ af: af2, cycle, hostCache });
  if (!hostState.hostOnline) {
    return skip(
      "skip_host_offline",
      "Farm host " +
        (hostState.host ? hostState.host.label || hostState.host.id : "?") +
        " unreachable — will retry next tick.",
    );
  }

  // The pilot game's stock — what the old system already built for it, which
  // the brain's target is measured against (docs/BRAIN-PILOT.md §3) — read
  // once here, for both the reuse top-up and the fresh plan. A read failure
  // makes this decision fall back to the old rule, including its own skip.
  let pilotStock = null;
  if (pv) {
    try {
      const stashNow =
        ctx && ctx.farmMap ? ctx.farmMap : await resolveStash({ hostOnline: true, cycle, hostCache });
      const ownedNow =
        ctx && Object.prototype.hasOwnProperty.call(ctx, "owned") ? ctx.owned : await resolveOwned({ hostCache });
      const suspended = await memo(hostCache, "__brainPilot:suspended", () =>
        require("../../suspendedAccounts")
          .suspendedLoginSet()
          .catch(() => null),
      );
      pilotStock = await brainPilot.stockFor(game, {
        owned: ownedNow,
        stash: stashNow && stashNow.logins ? stashNow.logins : null,
        suspended,
      });
    } catch (e) {
      pilot = {
        ...pilot,
        active: false,
        fallback: "stock could not be read (" + String((e && e.message) || e).slice(0, 80) + ")",
      };
      pv = null;
      brainPilot.reportFallback(game, pilot.fallback);
      common.decisionInputs = withBrainInputs(recordedInputs, brainPilot.record(pilot));
      if (alloc.skip) return oldSkip();
    }
  }
  // What the brain still wants added for the game: its target minus the stock.
  // The stock already includes what was granted and has not landed yet (a
  // queued or running execute job, a planned row's remainder), so a second
  // campaign decided this cycle, the next cycle, or the backfill pass cannot
  // hand the same gap out twice (utils/brainPilot.stockFor).
  const pilotGap = (st = pilotStock) => brainPilot.gapOf(pv.t, st.stock);
  // Every row from here on carries the stock and gap it was decided against.
  if (pv) common.decisionInputs = withBrainInputs(recordedInputs, brainPilot.record(pilot, pilotStock, pilotGap()));

  // Forced games (af.forceGames — multi-day events whose per-day campaigns are
  // each shorter than the floor) bypass the time gate, and only it. Needed by
  // the reuse top-up below as well as the time gate, so resolved once here.
  const forced = typeof b.isForcedGame === "function" ? b.isForcedGame(game, af2) : false;

  // --- 3. Reuse-first ------------------------------------------------------
  // Checked BEFORE the time gate and the budget, because reuse costs no pool
  // accounts and no container slots, and warm bots carry accumulated watch
  // time that can finish a drop fresh accounts never could. A lane with a zero
  // account budget can still reuse; the legacy engine reuses in exactly this
  // situation.
  const reuse = await reuseCandidate(game, {
    cycle,
    hostCache,
    campaignId: campaign.campaignId,
  });
  if (reuse) {
    // THE TOP-UP. Legacy's inline reuse does not stop at restarting the warm
    // bots: demand ABOVE what the reused accounts freely cover is worth fresh
    // pool accounts too (they farm only this event and sell it solo), so it
    // appends `min(alloc.target − mine, budget)` fresh accounts through
    // executeTask — best-effort, and only when the campaign is long enough for
    // fresh accounts to finish a drop (or the game is forced). On prod that
    // path fired 17 times in 60 days (EVE Online +19 the day before this was
    // written). The lane had no top-up at all, so a live lane would have
    // capped every reused game at whatever its warm bots happened to hold.
    //
    // The lane records what it WANTS here; the lane runner grants what the
    // arbiter allows and the execute step spends it. `plannedAccounts` stays
    // the reused count — that is what legacy's reuse row records — and the
    // top-up shows up as assignedAccounts growth, exactly as legacy's does.
    // A pilot game tops up only the brain's gap — its target minus the stock
    // already there, the warm accounts this reuse restarts included (one on a
    // finished task that holds no drop of the game yet is not stock until it
    // farms it, so it is added here) — never `old target − reused`.
    const reuseStock = pv ? brainPilot.withWarm(pilotStock, reuse.accounts) : null;
    const gapNow = pv ? pilotGap(reuseStock) : null;
    const topUpWanted = pv ? gapNow : Math.max(0, (Number(alloc.target) || 0) - reuse.accounts.length);
    const topUpAllowed = hrs >= af2.minHoursLeft || forced;
    if (pv) common.decisionInputs = withBrainInputs(recordedInputs, brainPilot.record(pilot, reuseStock, gapNow));
    if (pv && reuse.accounts.length === 0 && topUpWanted === 0) {
      // Nothing to reuse (every warm account is already on another live
      // campaign) and no gap to fill: the brain's covered skip, retryable and
      // recorded — not a reuse verdict with nothing in it, which the lane would
      // neither execute nor write, leaving the campaign invisible on the
      // Auto-farm tab while it is re-decided every cycle.
      return skip(
        "skip_already_covered",
        brainPilot.planReason(pv, reuseStock, 0) + " Its warm accounts are all on another live campaign.",
      );
    }
    return {
      ...common,
      decision: "reuse_existing",
      // Worth executing when there is something to reuse OR something to top
      // up. A campaign whose warm accounts are all spoken for but whose demand
      // warrants fresh accounts still gets executed, as legacy would.
      wouldFarm: reuse.accounts.length > 0 || (topUpAllowed && topUpWanted > 0),
      plannedAccounts: reuse.accounts.length,
      targetAccounts: reuse.accounts.length,
      allocTarget: pv ? pv.t : Number(alloc.target) || 0,
      topUpWanted,
      topUpAllowed,
      reuseTaskId: reuse.taskId,
      reuseBots: reuse.bots.map((x) => x.container),
      reuseOwnRow: reuse.ownRow,
      reuseCompetitors: reuse.competitors,
      // The sellability snapshot plus the reuse inputs — what this decision
      // counted on, recorded so the comparison can hold the world still.
      decisionInputs: withReuseInputs(common.decisionInputs, reuse.inputs),
      // Reuse itself spends nothing from the cycle budget; only the top-up
      // draws on it, and that is granted separately by the runner.
      budgetLimited: false,
      reason: reuse.reason + (pv ? brainPilot.reuseNote(pv, reuseStock, gapNow) : ""),
    };
  }

  // --- 4. Time gate --------------------------------------------------------
  // FRESH-account path only, which is why it sits after reuse-first.
  if (hrs < af2.minHoursLeft && !forced) {
    return skip(
      "skip_ends_soon",
      "Campaign ends in " +
        Math.max(0, Math.round(hrs)) +
        "h (< " +
        af2.minHoursLeft +
        "h) and no warm bots to reuse — too late to farm with fresh accounts.",
    );
  }

  // --- 5. Coverage gate ----------------------------------------------------
  // How much of the tier target is ALREADY covered by unsold accounts of the
  // system's own holding this game's items. Only the uncovered remainder is
  // worth new accounts. This is the gate whose wildcard bug once silently
  // blocked all farming; it comes from the legacy helpers, not a rewrite.
  const stash =
    ctx && ctx.farmMap ? ctx.farmMap : await resolveStash({ hostOnline: true, cycle, hostCache });
  const owned =
    ctx && Object.prototype.hasOwnProperty.call(ctx, "owned")
      ? ctx.owned
      : await resolveOwned({ hostCache });
  const archFromCtx =
    ctx && ctx.archiveHolders && typeof ctx.archiveHolders.get === "function"
      ? ctx.archiveHolders.get(String(game).toLowerCase()) || { holders: 0, stashed: 0, other: 0 }
      : null;
  const cov = await coverageFor(game, { stash, owned, arch: archFromCtx, hostCache });
  const coverage = {
    manualFarmers: cov.manualFarmers,
    archiveHolders: cov.archiveHolders,
    stashHolders: cov.stashHolders,
    otherHolders: cov.otherHolders,
  };

  // `floor` was read once, above, alongside the snapshot.
  //
  // A pilot game wants the brain's target (it already holds the shelf floor
  // for a farm) and is short only by its gap: the target minus the stock the
  // old system built, holders AND accounts farming it now. The coverage
  // numbers above are still recorded beside it.
  const wanted = pv
    ? pv.t
    : Math.min(Math.max(Number(alloc.target) || 0, floor), alloc.cap || Number(af2.maxPerGame) || 0);
  const uncovered = pv ? pilotGap() : Math.max(0, wanted - cov.covered);
  // The target a pilot campaign's ROW records is its own share — the gap it is
  // meant to fill — not the brain's game-wide target (that is kept in
  // decisionInputs.brain.t). Per-task readers (backfill on a fallback, the
  // allocation forecast) would otherwise count the game's target once per
  // campaign. The old rule records `wanted`, unchanged.
  const rowTarget = pv ? uncovered : wanted;
  if (pv && uncovered < 1) {
    return skip("skip_already_covered", brainPilot.planReason(pv, pilotStock, 0), {
      targetAccounts: 0,
      coverage,
    });
  }
  if (uncovered < 1) {
    return skip(
      "skip_already_covered",
      "Demand target of " +
        wanted +
        " accounts is already covered by " +
        cov.archiveHolders +
        " unsold account(s) of its OWN holding this game's items. Not counted: " +
        cov.manualFarmers +
        " manual farmer(s), " +
        cov.stashHolders +
        " stashed holder(s), " +
        cov.otherHolders +
        " archive holder(s) it cannot sell.",
      { targetAccounts: wanted, coverage },
    );
  }

  // --- 6. Pool floor -------------------------------------------------------
  // The arbiter's sealed allowance is the lane's fair share of the spendable
  // pool, exactly as budgetMap is in the legacy tick. Fail closed alongside the
  // coverage gate: `target < 1` is false for NaN.
  const budget = cycle ? cycle.remainingAccounts(lane.gameKey) : uncovered;
  const target = Math.min(uncovered, budget);
  if (!Number.isFinite(target) || target < 1) {
    // The legacy row's words, naming the pristine reserve when it is what
    // holds the pool (autoFarmer.poolShortReason).
    return skip(
      "skip_no_accounts",
      typeof b.poolShortReason === "function"
        ? b.poolShortReason(af2.poolReserve, cycle ? cycle.pristineHeld : 0)
        : "Pool has no spendable accounts (reserve floor " +
            af2.poolReserve +
            " protects manual work) — will retry when the pool refills.",
      { targetAccounts: rowTarget, coverage },
    );
  }

  // --- 7. Capacity gate ----------------------------------------------------
  // Free SEATS, not just container slots: a running bot with a spare
  // TwitchUsers slot can absorb accounts without a new container.
  const cap = await seatCapacityFor({ host: hostState.host, af: af2, cycle, hostCache });
  if (cap.seatCapacity < 1) {
    return skip(
      "skip_no_capacity",
      // The legacy row's words: a shut RAM gate is named with its host and
      // MB, not reported as "all slots busy" (autoFarmer.capacityShortReason).
      typeof b.capacityShortReason === "function"
        ? b.capacityShortReason(af2, hostState.host, cap.ram)
        : "All " +
            af2.maxAutoBots +
            " auto-bot slots on " +
            (hostState.host ? hostState.host.label || hostState.host.id : "?") +
            " are busy and no running bot has a free seat — queued; retries when a " +
            "campaign ends and frees capacity.",
      // The legacy row keeps the intended plan on a capacity skip.
      { plannedAccounts: target, targetAccounts: rowTarget, coverage },
    );
  }

  // --- 8. Reuse-only -------------------------------------------------------
  // Settled by the legacy engine at claim time; the lane settles it here so a
  // shadow lane records what the legacy row will end up saying.
  const reuseOnly = (() => {
    try {
      return settings.isReuseOnlyGame(game);
    } catch {
      return false;
    }
  })();
  if (reuseOnly && (await recycledPoolCount(game)) < 1) {
    return skip(
      "skip_reuse_only",
      "Reuse-only game (" +
        game +
        "): no fresh pool accounts are ever spent here — only accounts already " +
        "farmed on this game. None of its own recycled accounts are free right " +
        "now; will retry when one recycles back to the pool.",
      { targetAccounts: rowTarget, coverage },
    );
  }

  // --- 9. Plan -------------------------------------------------------------
  // Trim to what free seats can hold, as the legacy plan does. targetAccounts
  // is the full tier target INCLUDING the market floor — the same `wanted` the
  // legacy row records, which is what backfill tops the task up toward and
  // what the replay harness rebuilds to check against.
  const planned = Math.min(target, cap.seatCapacity);
  if (pv) {
    // The brain's plan: its class, and only the gap to fill (the row records
    // the gap as its target; the brain's own target is in decisionInputs.brain).
    const isProbe = pv.c === "probe";
    return {
      ...common,
      decision: isProbe ? "probe" : "farm",
      wouldFarm: planned > 0,
      plannedAccounts: planned,
      targetAccounts: rowTarget,
      probe: isProbe,
      coldStart: isProbe && pv.b === "cold",
      reuseOnly,
      coverage,
      budgetLimited: planned < uncovered,
      reason:
        brainPilot.planReason(pv, pilotStock, planned) +
        (planned < uncovered
          ? ` Trimmed to ${planned} of ${uncovered} by this cycle's account budget and free seats.`
          : ""),
    };
  }
  return {
    ...common,
    decision: alloc.probe ? "probe" : "farm",
    wouldFarm: planned > 0,
    plannedAccounts: planned,
    targetAccounts: wanted,
    probe: !!alloc.probe,
    coldStart: !!alloc.coldStart,
    reuseOnly,
    coverage,
    budgetLimited: planned < wanted,
    reason:
      (alloc.tierNote || "") +
      (planned < wanted
        ? ` — trimmed to ${planned} of ${wanted} by this cycle's account budget and free seats`
        : ""),
  };
}

// Compare a lane's shadow verdict against what the LEGACY engine actually
// recorded for the same campaign. This is the core of the trial: a shadow lane
// is only trustworthy once its decisions agree with the engine that is really
// running the game.
//
// Returns null when there is nothing to compare against yet (the legacy engine
// has not decided this campaign), which is a normal transient state, not a
// mismatch.
// How recent a legacy decision must be to be worth comparing against.
//
// The legacy tick runs every 10 minutes, so anything decided within a few hours
// was made under substantially the same conditions. Beyond that the two engines
// are answering different questions.
const COMPARABLE_WINDOW_MS = 6 * 60 * 60 * 1000;

async function diffAgainstLegacy(verdict) {
  const AutoFarmTask = require("../../../models/AutoFarmTask");
  const legacy = await AutoFarmTask.findOne({
    game: verdict.game,
    campaignId: verdict.campaignId,
  })
    .select(
      "decision plannedAccounts targetAccounts demandScore status reason decidedAt dryRun decisionInputs",
    )
    .lean();
  if (!legacy) return null;

  // STALENESS GATE.
  //
  // Once the legacy engine acts on a campaign it never re-decides it — only
  // retryable skips come back round. So a lane deciding a campaign today is
  // routinely compared against a legacy decision made days ago, under
  // conditions that no longer exist. Every one of the first trial's ten
  // "disagreements" was this, and all ten were both engines being RIGHT for
  // their own moment:
  //
  //   legacy said `probe` 171h ago when a game was untested; the probe found no
  //   sales, so the lane now correctly says skip_low_demand
  //   legacy said `farm` 229h ago when the game had no bots; it created them, so
  //   the lane now correctly says reuse_existing
  //
  // Counting those as disagreement would block promotion forever on a
  // comparison that was never valid. Counting the stale AGREEMENTS is just as
  // wrong in the other direction — it inflates confidence. So a stale row is
  // reported as "not comparable" (agree: null), exactly like having no legacy
  // row at all, and the readiness gate ignores it.
  const legacyAt = legacy.decidedAt ? new Date(legacy.decidedAt).getTime() : 0;
  const ageMs = legacyAt ? Date.now() - legacyAt : Infinity;

  const classOf = classes.actionClass;

  if (ageMs > COMPARABLE_WINDOW_MS) {
    return {
      legacyDecision: legacy.decision,
      legacyPlanned: Number(legacy.plannedAccounts || 0),
      laneDecision: verdict.decision,
      lanePlanned: Number(verdict.plannedAccounts || 0),
      // Classes are still recorded on a stale row. They are not used for
      // agreement (agree stays null), but their PRESENCE marks the row as
      // scored by the current logic — without them a stale row is
      // indistinguishable from a pre-gate one and gets counted in both
      // buckets, making the "recorded vs comparable" explanation wrong.
      laneClass: classOf(verdict.decision),
      legacyClass: classOf(legacy.decision),
      stale: true,
      // Explicit reason code rather than leaving the caller to infer "why" from
      // a combination of flags. Same discipline as the presence checks: a row
      // states what happened to it, it is not read by elimination.
      comparability: "stale",
      legacyAgeHours: Number.isFinite(ageMs) ? Math.round(ageMs / 3600000) : null,
      agree: null,
      accountComparable: false,
      accountNote: "stale",
    };
  }

  // Group decisions by the ACTION they cause, not by their string.
  //
  // The first version of this lumped "farm", "probe" and "reuse_existing"
  // together as one "act" class, and that hid the trial's first real finding:
  // the lane said "farm" (spend fresh pool accounts, burn a container slot)
  // while the legacy engine said "reuse_existing" (restart warm bots, spend
  // nothing) — reported as agreement, when in fact promoting that lane would
  // have made the system actively worse.
  //
  // Spending and reusing are different actions with different costs, so they
  // are different classes. Getting this wrong is not a cosmetic reporting bug:
  // the readiness gate is built on it.
  const actionClass = classes.actionClass;
  const laneClass = actionClass(verdict.decision);
  const legacyClass = actionClass(legacy.decision);
  const sameClass = laneClass === legacyClass;

  // An unclassified decision on either side is NOT a disagreement — it is a
  // comparison we are not equipped to make. Scoring it as `false` would block
  // promotion on a reporting gap; scoring it as `true` would pass a lane on a
  // decision nobody classified. Both are wrong, so it is simply not evidence.
  if (laneClass === "unknown" || legacyClass === "unknown") {
    return {
      legacyDecision: legacy.decision,
      legacyPlanned: Number(legacy.plannedAccounts || 0),
      laneDecision: verdict.decision,
      lanePlanned: Number(verdict.plannedAccounts || 0),
      laneClass,
      legacyClass,
      stale: false,
      comparability: "unknown_class",
      legacyAgeHours: Math.round(ageMs / 3600000),
      agree: null,
      accountComparable: false,
      accountNote: "unknown_class",
    };
  }

  // Why did they differ? "12 disagreements" is not actionable on its own: a
  // disagreement caused by a gate the lane does not implement needs a feature,
  // one caused by the arbiter needs no action at all, and only the remainder
  // needs a human to work out which engine was right.
  const taxonomy = classes.classifyDisagreement(verdict.decision, legacy.decision);

  // The ACCOUNT comparison is scored separately, and only when both sides
  // counted the same thing (utils/farm2/accountGap.js). The old
  // `lane.plannedAccounts − legacy.plannedAccounts` compared two numbers that
  // rarely meant the same quantity: a leftover on skip rows, 0 by construction
  // on dry-run reuse rows, and on reuse rows a count made against a world
  // legacy's own write had already changed. The result carries the honest
  // legacyPlanned (null when the row has none), the raw field beside it, and
  // either a scorable delta or the reason there is none.
  const accounts = await compareAccounts({ verdict, legacy, legacyAt });

  return {
    legacyDecision: legacy.decision,
    legacyTarget: Number(legacy.targetAccounts || 0),
    legacyDemand: legacy.demandScore ?? null,
    laneDecision: verdict.decision,
    laneClass,
    legacyClass,
    sameClass,
    stale: false,
    comparability: "comparable",
    // The taxonomy of the difference (agree / lane_missing_gate /
    // class_mismatch). `lane_missing_gate` is the important one: the lane's
    // decision vocabulary is a strict subset of the legacy engine's, so on any
    // campaign the legacy engine settles with a gate the lane does not
    // implement, the lane will disagree deterministically until that gate is
    // built. Reporting it as an ordinary disagreement sends an operator looking
    // for a bug that is really a missing feature.
    disagreementKind: taxonomy.kind,
    disagreementNote: taxonomy.note || "",
    laneCanEmitLegacy: classes.laneCanEmit(legacy.decision),
    legacyAgeHours: Math.round(ageMs / 3600000),
    // lanePlanned, legacyPlanned, legacyPlannedField, accountDelta,
    // accountComparable, accountBasis, accountNote, sourceVerified (and the
    // competitor counts when a world-moved check fired).
    ...accounts,
    // "agree" is the headline the tab shows and what the readiness gate blocks
    // on. Account COUNTS are a separate, weaker signal — scored only on reuse
    // rows the comparison could hold still, and then only warned about — but
    // the action class must match.
    agree: sameClass,
  };
}

module.exports = {
  decideCampaign,
  diffAgainstLegacy,
  probeGate,
  reuseCandidate,
  // One definition of "this campaign's own row", shared with the execute
  // step's recompute so the two cannot drift.
  ownRowMatcher,
  COMPARABLE_WINDOW_MS,
  // Re-exported so callers reading a diff do not need a second require to
  // interpret it, and so there remains exactly one definition of these.
  actionClass: classes.actionClass,
  LANE_DECISIONS: classes.LANE_DECISIONS,
  LEGACY_ONLY_DECISIONS: classes.LEGACY_ONLY_DECISIONS,
};
