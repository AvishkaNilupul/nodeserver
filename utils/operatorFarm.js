// Operator self-farm: take a PRISTINE account out of the pool and put it to work
// farming one named game for a fixed window — the operator's own accounts, not a
// paying renter's.
//
// WHY IT LIVES HERE
// Two existing renter paths each solve half of this and neither solves it alone:
//   * `POST /renters/:id/accounts/from-pool` auto-picks pristine, unentangled
//     pool accounts (utils/renterPoolEligibility) — but pins them to the
//     renter's DEFAULT games and sets no farming window.
//   * `POST /renters/:id/accounts` (quick:true) sets a specific game + window —
//     but the caller must already hold the username/token/password.
// This module composes the two. It does NOT reimplement either: it calls the
// same `gatherPoolEligibility` / `movePoolAccountToRenter` helpers the routes
// use, so every safety property they carry (claim-before-place, release-on-
// failure, auto-farm detachment, capacity assert, atomic config write) holds
// here unchanged.
//
// SELF-TERMINATING BY CONSTRUCTION
// The window is stamped as `RenterAccount.farmUntil`, which utils/renterExpiry
// already sweeps ("pull just the lapsed account"). So "farm Apex for 180 days"
// tears itself down on day 180 with no new machinery and no scheduler.
//
// THE HOLDER RENTER
// Self-farmed accounts hang off ONE reserved internal renter so they reuse all
// the lease/teardown plumbing while staying clearly separate from real paying
// renters. It is created with `accessEnd: null`, and utils/renterExpiry only
// expires renters whose accessEnd is non-null — so the holder itself is never
// torn down; only its individual accounts lapse on their own windows.
//
// CREDENTIALS ARE NOT RETURNED HERE. This returns logins only. The password is
// read separately by the operator's own authenticated browser via the existing
// `GET /account-pool/:id/password` (superadmin), so account passwords never pass
// through an LLM's context or a third-party model provider.
const Renter = require("../models/Renter");
const RenterAccount = require("../models/RenterAccount");
const AvailableAccount = require("../models/AvailableAccount");
const hosts = require("./botHosts");
const crypto = require("crypto");
const { pickCount } = require("./renterPoolEligibility");
const { placeFirstFresh } = require("./poolStock");
const { normGame } = require("./gameLabel");
const { createRenter } = require("./renters");
const { logEvent } = require("./systemLog");

// The reserved holder. Chosen to be obviously internal and unlikely to collide
// with a real renter username.
const OPERATOR_USERNAME = "operator-selffarm";
const OPERATOR_MAX_ACCOUNTS = 200;

// Lazy requires: these live on the renter-admin router (attached to its exports)
// and on the bot-config router. Requiring them at call time keeps module load
// order irrelevant and avoids any circular-require surprise at boot.
function renterAdmin() {
  return require("../routes/renterAdminRoutes");
}
function botConfig() {
  return require("../routes/botConfigRoutes");
}

// True when this pool row was already sold on the game we are about to farm.
function spentOnGame(account, game) {
  const want = normGame(game);
  if (!want) return false;
  return (Array.isArray(account && account.soldGames) ? account.soldGames : [])
    .map(normGame)
    .filter(Boolean)
    .some((sold) => sold === want || sold.includes(want) || want.includes(sold));
}

// Find (or create) the internal holder renter, and make sure it has a bot slot.
// Idempotent: safe to call on every request.
async function ensureOperatorRenter({ actor = "operator-farm" } = {}) {
  let renter = await Renter.findOne({ usernameLower: OPERATOR_USERNAME });
  if (!renter) {
    // A long random password: this account is a container for self-farmed
    // accounts, never a login. It is stored hashed (and encrypted, like every
    // renter) so the operator could still reveal it if they ever wanted to.
    const password = crypto.randomBytes(24).toString("base64url");
    await createRenter({
      username: OPERATOR_USERNAME,
      password,
      displayName: "Operator (self-farm)",
      createdBy: actor,
      maxAccounts: OPERATOR_MAX_ACCOUNTS,
      // accessEnd null => utils/renterExpiry never expires the holder itself.
      accessEnd: null,
      notes:
        "Internal holder for the operator's own self-farmed pool accounts " +
        "(utils/operatorFarm.js). Not a paying renter. Individual accounts " +
        "lapse on their own farmUntil window; this renter never expires.",
    });
    renter = await Renter.findOne({ usernameLower: OPERATOR_USERNAME });
    logEvent({
      category: "renter",
      action: "operator_renter_created",
      actor,
      subject: OPERATOR_USERNAME,
      detail: "internal holder for operator self-farming",
    });
  }
  if (!renter) throw new Error("Could not create the operator holder renter");

  // Needs a bot slot to farm on. Reuses the same stack picker the Quick-farm
  // auto-assign uses, so capacity rules are identical.
  if (!renter.botFile) {
    const stack = await renterAdmin().availableRentalStack({ forHolder: true });
    if (!stack) {
      const e = new Error(
        "No rental bot stack has room right now — free a slot or raise a stack's capacity.",
      );
      e.status = 409;
      throw e;
    }
    renter.botHost = stack.host;
    renter.botFile = stack.file;
    renter.botStoppedAt = null;
    await renter.save();
  }
  return renter;
}

// Make sure the holder is sitting on a stack that can actually take `needed`
// more accounts, moving it to one that can if not.
//
// This is the fix for the failure that cancelled Eldorado order e69b19d3 (Black
// Desert, 1 Year). A stack is chosen ONCE, when `botFile` is first empty, and
// was then never re-examined — so the holder stayed pinned to config_31.json
// long after it filled. Capacity is asserted against the LIVE config at write
// time, deep inside movePoolAccountToRenter, so the order failed at the last
// possible moment with "Rental stack capacity exceeded (10/10)" while six other
// stacks sat on 137 free slots the holder structurally could not reach.
//
// Raising a capacity only moves that wall. Re-checking here removes it: the
// holder follows the free space.
//
// Repointing is safe for accounts already placed. Every RenterAccount carries
// its OWN `configFile`, and utils/renterExpiry removes a lapsed lease using
// `a.configFile` — never the renter's current `botFile` — so previously placed
// accounts keep expiring out of the config they actually live in.
async function ensureStackWithRoom(renter, needed, actor = "operator-farm") {
  const want = Math.max(1, Math.floor(Number(needed) || 1));
  const { bots = [], offlineHosts = [] } = await renterAdmin().rentalStackOptions();
  const key = (h, f) => String(h || "local") + "|" + String(f || "");
  const current = bots.find((b) => key(b.host, b.file) === key(renter.botHost, renter.botFile));

  // Room alone is not enough to STAY, either. If the holder is parked on a
  // stack whose container is not running, its free slots are worthless and the
  // holder must follow the free space to a live stack — the same way it already
  // follows it out of a full one. Only an explicit `false` moves us: `null`
  // (host not reachable this tick) keeps the holder where it is rather than
  // stampeding every buyer onto another host over a blinked SSH read.
  //
  // Nor is a stack a direct renter has since been given: buyers and direct
  // renters never share a stack (renterAdminRoutes.usableForHolder), so the
  // holder moves on instead of filling someone's own bot with paid buyers.
  if (
    current &&
    renterAdmin().usableForHolder(current) &&
    Number(current.remaining) >= want &&
    (current.running !== false || !Number(current.accounts))
  ) {
    return { renter, stack: current, moved: false };
  }

  // An unreadable host is not a full stack. Saying "no room" because the Pi
  // blinked would take offers off sale for a network hiccup, so the distinction
  // is kept in the error the caller surfaces.
  const target = renterAdmin().chooseStackWithRoom(bots, want);
  if (!target) {
    const detail = current
      ? current.running === false
        ? "the holder's stack " + renter.botFile +
          " has room but its container is STOPPED"
        : "the holder's stack " + renter.botFile + " is full (" +
          current.accounts + "/" + current.capacity + ")"
      : "the holder's stack " + renter.botFile + " could not be read";
    const e = new Error(
      "No rental bot stack has room for " + want + " more account(s) — " + detail +
        " and no other stack has a free slot" +
        (offlineHosts.length
          ? " (host(s) offline and therefore unusable: " +
            offlineHosts.map((h) => h.label || h.id).join(", ") + ")"
          : "") +
        ". Raise a stack's capacity or free a slot.",
    );
    e.status = 409;
    e.code = "no_stack_room";
    e.offlineHosts = offlineHosts.map((h) => h.id);
    throw e;
  }

  const from = renter.botFile;
  renter.botHost = target.host;
  renter.botFile = target.file;
  renter.botStoppedAt = null;
  await renter.save();
  logEvent({
    category: "renter",
    action: "operator_stack_moved",
    actor,
    subject: OPERATOR_USERNAME,
    detail:
      "holder moved from " + (from || "(none)") + " to " + target.host + "/" +
      target.file + " (" + target.remaining + " slot(s) free) — previous stack full",
  });
  return { renter, stack: target, moved: true };
}

// Read-only: how much of the holder's own account limit (Renter.maxAccounts) is
// left — the SAME count farmFreshAccounts refuses on ("The operator holder is at
// its account limit"). null when the holder does not exist yet.
//
// This is the third ceiling beside pool supply and stack slots, and on
// 2026-09-28 it was the one that bit: the holder sat at 250/250 for seven hours
// and four paid Eldorado orders failed every tick, while 340 pristine pool
// accounts and 117 free stack slots made every capacity dial read fine. The
// capacity watcher (utils/rentFarmCapacity) reads this so it can never again be
// the limit nobody is watching.
async function holderQuota() {
  const renter = await Renter.findOne({ usernameLower: OPERATOR_USERNAME })
    .select("maxAccounts")
    .lean();
  if (!renter) return null;
  // LIVE windows only. A window that lapsed keeps its row (renterExpiry stamps
  // farmEndedAt and leaves it for the roster), and counting those made the
  // limit a lifetime-sales counter: 2000 would have been hit ~March 2027 and
  // every rent-farm order refused again, exactly as on 09-28.
  const used = await RenterAccount.countDocuments({ renter: renter._id, farmEndedAt: null });
  const max = Number(renter.maxAccounts) || 0;
  return { max, used, remaining: Math.max(0, max - used) };
}

// A stack's room as the provisioning path counts it. `running === false` zeroes
// it only when the stack already HOLDS accounts: stopped and occupied is broken
// (2026-09-20, buyers in a config nobody read). Stopped and EMPTY is a stack
// provisionEmptyConfig made and nothing has started yet — chooseAvailableStack
// picks it and farmFreshAccounts starts its container right after the first
// write — so its room is real. Same rule as ensureStackWithRoom above and
// utils/renterBotStacks.chooseAvailableStack; the preview must not disagree.
function usableRoom(stack) {
  if (!stack) return 0;
  if (stack.running === false && Number(stack.accounts) > 0) return 0;
  return Math.max(0, Number(stack.remaining) || 0);
}

// Read-only: what WOULD happen, without touching anything. Lets the coworker
// (or the UI) check availability before committing.
async function previewFreshAccounts({ count = 1 } = {}) {
  const renter = await Renter.findOne({ usernameLower: OPERATOR_USERNAME });
  // The stack is the constraint that actually bit, and the one this preview used
  // to be blind to — it answered `willAdd: 1` while config_31.json was at 10/10
  // and every order was failing. A preflight that cannot see the real limit is
  // worse than none, because it is believed.
  let stack = null;
  let stackRoom = 0;
  let offlineHosts = [];
  try {
    const opts = await renterAdmin().rentalStackOptions();
    offlineHosts = (opts.offlineHosts || []).map((h) => h.label || h.id);
    const key = (h, f) => String(h || "local") + "|" + String(f || "");
    const cur = renter
      ? (opts.bots || []).find((b) => key(b.host, b.file) === key(renter.botHost, renter.botFile))
      : null;
    const best = renterAdmin().chooseStackWithRoom(opts.bots || [], 1);
    // Same rule as ensureStackWithRoom: the holder's own stack only counts if
    // it has room AND something will read it — running, or empty and about to
    // be started by its first delivery. A stopped stack that already holds
    // accounts counts for nothing: the preview must not promise a slot on a
    // container that will never read it. Until 2026-09-30 an empty stopped
    // stack counted for nothing too, so every dry run said "stack-stopped" the
    // moment the holder's stack filled and the next one was brand new.
    const curUsable = cur && renterAdmin().usableForHolder(cur) ? cur : null;
    stack = usableRoom(curUsable) > 0 ? curUsable : best || curUsable;
    stackRoom = usableRoom(stack);
  } catch (e) {
    stack = null;
    stackRoom = 0;
    offlineHosts = ["(stack read failed: " + e.message + ")"];
  }
  const used = renter
    ? await RenterAccount.countDocuments({ renter: renter._id, farmEndedAt: null })
    : 0;
  const quotaRemaining = renter
    ? Math.max(0, (Number(renter.maxAccounts) || 0) - used)
    : OPERATOR_MAX_ACCOUNTS;
  const { eligible } = await renterAdmin().gatherPoolEligibility();
  const willAdd = Math.min(
    stackRoom,
    pickCount({
      requested: Math.floor(Number(count) || 0),
      quotaRemaining,
      eligibleTotal: eligible.length,
    }),
  );
  return {
    eligibleTotal: eligible.length,
    quotaRemaining,
    stackHost: stack ? stack.host : null,
    stackFile: stack ? stack.file : null,
    stackUsed: stack ? stack.accounts : null,
    stackCapacity: stack ? stack.capacity : null,
    stackRoom,
    offlineHosts,
    stackRunning: stack ? (stack.running === undefined ? null : stack.running) : null,
    // Empty and not started yet: its container starts on the first delivery.
    stackNotStarted: !!stack && stack.running === false && !Number(stack.accounts),
    blockedBy:
      willAdd > 0
        ? null
        : stack && stack.running === false && Number(stack.accounts) > 0
          ? "stack-stopped"
          : stackRoom <= 0
            ? "stack-full"
            : eligible.length
              ? "quota"
              : "no-eligible-accounts",
    willAdd,
    holderExists: !!renter,
    preview: eligible.slice(0, willAdd).map((a) => ({
      username: a.username,
      lastCheckStatus: a.lastCheckStatus || "",
      dropCount: a.dropCount || 0,
    })),
  };
}

// Commit: claim `count` pristine pool accounts and start them farming `game`
// for `days` days. Returns the logins added (never passwords) plus the pool
// document ids, so the operator's browser can reveal credentials itself.
async function farmFreshAccounts({
  game,
  days,
  count = 1,
  actor = "operator-farm",
} = {}) {
  const gameName = String(game || "").trim();
  if (!gameName) throw badRequest("A game is required (e.g. 'Apex Legends').");
  const nDays = Math.floor(Number(days));
  if (!Number.isFinite(nDays) || nDays <= 0) {
    throw badRequest("A positive farming window in days is required.");
  }
  const want = Math.floor(Number(count) || 0);
  if (!(want > 0)) throw badRequest("count must be a positive number.");

  const renter = await ensureOperatorRenter({ actor });
  // Re-check capacity EVERY time, and follow the free space if the holder's
  // stack has filled up since it was chosen. Without this the whole provision
  // runs — pool query, eligibility, claim — only to die at the config write.
  const { stack: targetStack } = await ensureStackWithRoom(renter, want, actor);
  const host = hosts.resolveHost(renter.botHost);
  if (!host) throw badRequest("The holder renter's host is unknown.");

  // Live windows only — see holderQuota.
  const used = await RenterAccount.countDocuments({ renter: renter._id, farmEndedAt: null });
  const quotaRemaining = Math.max(0, (Number(renter.maxAccounts) || 0) - used);
  if (quotaRemaining <= 0) {
    throw conflict(
      "The operator holder is at its account limit (" + renter.maxAccounts + ").",
    );
  }

  const { eligible: pristine } = await renterAdmin().gatherPoolEligibility();
  // Keep the existing substring exclusion. Only an exact-game verified
  // disconnect can waive it; gatherPoolEligibility's other rules still apply.
  const reuse = require("./disconnectedGameReuse");
  const reuseContext = reuse.enabledGames().includes(reuse.norm(gameName))
    ? await reuse.loadEvidence(pristine.filter((a) => spentOnGame(a, gameName))) : null;
  const eligible = pristine.filter((a) => !spentOnGame(a, gameName) || reuse.evidenceFor(reuseContext, a, gameName));
  // Three independent ceilings, and the stack is the one that used to be
  // invisible: pool supply, the holder's own quota, and the physical slots left
  // in the bot config we are about to write to.
  const stackRoom = Math.max(0, Number(targetStack && targetStack.remaining) || 0);
  const n = Math.min(
    stackRoom,
    pickCount({ requested: want, quotaRemaining, eligibleTotal: eligible.length }),
  );
  if (n <= 0) {
    throw conflict(
      eligible.length
        ? "No quota room to add accounts."
        : "No eligible pristine pool accounts right now (need: available, " +
            "verified token, has password, no drops in it (claimed or " +
            "unclaimed), not deployed/sold/listed/assigned, and not already " +
            "sold on this game).",
    );
  }

  const farmUntil = new Date(Date.now() + nDays * 86400000);
  const move = renterAdmin().movePoolAccountToRenter;

  // movePoolAccountToRenter re-reads each account's Twitch inventory live and
  // refuses one that holds anything — the buyer is promised a clean, empty
  // account. placeFirstFresh then moves on to the next eligible account rather
  // than leaving a paid order short, and re-validates each at move time to
  // close the select→move race, exactly as the from-pool route does.
  const { added, skipped } = await placeFirstFresh(eligible, {
    want: n,
    recheck: (doc) => AvailableAccount.findById(doc._id).lean(),
    place: async (fresh) => {
      if (reuseContext && spentOnGame(fresh, gameName) && !reuse.matchesEvidence(
        reuse.evidenceFor(reuseContext, fresh, gameName), fresh, gameName,
      )) throw conflict("Verified disconnect evidence no longer matches the pool account.");
      const login = await move(renter, host, fresh, {
        games: [gameName],
        farmUntil,
      });
      return { login, poolId: String(fresh._id) };
    },
  });

  // Make the bot actually pick the new accounts up. A running container is
  // restarted; a STOPPED one is now STARTED.
  //
  // It used to be left exactly as it was, silently, returning `restarted:false`
  // to callers that never read it — which is how a paid order could be marked
  // delivered against a container that was not running at all: the buyer's
  // account sat in a config file nobody was reading (2026-09-20, 13 orders x
  // 30h). startConfigContainer registers the compose service if it is missing
  // and refuses an empty config; we call it AFTER the accounts are written, so
  // its `no_accounts` guard cannot bite us.
  let restarted = false;
  let startError = "";
  if (added.length) {
    try {
      const { containerForFile, restartConfigContainer, startConfigContainer } =
        botConfig();
      const container = containerForFile(renter.botFile);
      const states = await hosts.dockerPs(host);
      const st = container && states[container];
      if (st && /^running/i.test(String(st.state || ""))) {
        await restartConfigContainer(host, renter.botFile);
      } else {
        await startConfigContainer(host, renter.botFile);
      }
      restarted = true;
    } catch (e) {
      // Still best-effort: the accounts ARE placed and a paid order must not be
      // rolled back over a docker hiccup. But no longer SILENT — "delivered to
      // a bot that is not running" is the one outcome that must never pass
      // unnoticed, and it previously left no trace anywhere.
      startError = ((e && e.message) || String(e)).slice(0, 300);
      logEvent({
        category: "renter",
        action: "operator_bot_start_failed",
        actor,
        severity: "error",
        subject: renter.botHost + "/" + renter.botFile,
        count: added.length,
        detail:
          "placed " + added.length + " account(s) but could not start the bot: " +
          startError + " — those buyers are NOT farming",
      });
      try {
        require("./telegram").sendTelegram(
          "\u26a0\ufe0f Rent-farm accounts placed but the bot is NOT running\n" +
            "stack: " + renter.botHost + "/" + renter.botFile + "\n" +
            "accounts: " + added.map((a) => a.login).join(", ") + "\n" +
            "error: " + startError,
        ).catch(() => {});
      } catch {
        /* the SystemEvent above is the durable record */
      }
    }
  }

  if (added.length) {
    logEvent({
      category: "renter",
      action: "operator_selffarm_started",
      actor,
      subject: gameName,
      count: added.length,
      detail:
        "self-farm " +
        added.length +
        " account(s) on " +
        gameName +
        " for " +
        nDays +
        "d (until " +
        farmUntil.toISOString().slice(0, 10) +
        ")",
    });
  }

  return {
    game: gameName,
    days: nDays,
    farmUntil,
    added,
    skipped,
    restarted,
    host: renter.botHost,
    botFile: renter.botFile,
    renterId: String(renter._id),
    // How the operator gets the credentials — deliberately NOT returned here.
    credentialsVia: added.map((a) => `GET /account-pool/${a.poolId}/password`),
  };
}

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}
function conflict(msg) {
  const e = new Error(msg);
  e.status = 409;
  return e;
}

module.exports = {
  OPERATOR_USERNAME,
  OPERATOR_MAX_ACCOUNTS,
  ensureOperatorRenter,
  ensureStackWithRoom,
  holderQuota,
  previewFreshAccounts,
  farmFreshAccounts,
};
