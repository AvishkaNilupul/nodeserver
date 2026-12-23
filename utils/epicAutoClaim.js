// Auto-claim orchestrator for Epic free games.
//
// Called by utils/epicClaimer for each (account, freebie) pair that the
// account doesn't own yet. Before falling back to the operator-tap Telegram
// link this module tries to complete the checkout headlessly against Epic's
// payment-website-pci endpoints via utils/epicClient.autoClaimFreebie. If
// Talon captcha fires, a configured 2Captcha / CapSolver key is used to
// solve it and the confirm call is retried.
//
// Everything is gated by the epicAutoClaim block in utils/settings.js and
// defaults to OFF, so the module is inert until the operator flips it on.
// Per-account cool-downs and a fleet-wide daily cap keep this from firing
// hundreds of confirms at Epic during a Mega Sale week (which is exactly
// how you get the whole account pool suspended in one wave).
const axios = require("axios");
const rateBackoff = require("./epicClaimBackoff");
const claimRoutes = require("./epicClaimRoutes");
const claimMetrics = require("./epicClaimMetrics");
const {checkoutGapMs} = require("./epicCheckoutPacing");
const {offerState} = require("./epicOfferWindow");
const region = require("./epicRegion");
let claimRunning = false;
const epic = require("./epicClient");
const { verifyClaimResult } = require("./epicClaimResult");
const { accountAccessToken } = require("./epicAccountToken");
const settings = require("./settings");
const captchaSolver = require("./captchaSolver");
const { decrypt } = require("./secretBox");

// Optional Pi-worker path (residential IP). When EPIC_CLAIM_WORKER_URL and
// EPIC_CLAIM_WORKER_TOKEN are set, we hand the claim to that worker (which
// drives headless Chromium past Cloudflare, submits the token to Epic, and
// solves Talon hCaptcha via 2Captcha). If the env vars are missing we fall
// through to the direct-API path (which is blocked by CF on our OVH IP but
// still runs unit-tested logic in dev).
const WORKER_URL = process.env.EPIC_CLAIM_WORKER_URL || "";
const WORKER_TOKEN = process.env.EPIC_CLAIM_WORKER_TOKEN || "";

async function callWorker({ accessToken, namespace, offerId, capSolverKey, jobId, accountKey, displayName, proxyRoute }) {
  const code = await epic.exchangeCode(accessToken);
  const res = await axios.post(
    WORKER_URL.replace(/\/$/, "") + "/claim",
    {
      exchangeCode: code,
      namespace,
      offerId,
      capSolverKey,
      jobId,
      accountKey,
      displayName,
      ...(proxyRoute ? {proxyRoute} : {}),
    },
    {
      headers: { Authorization: "Bearer " + WORKER_TOKEN },
      timeout: 300000,
      validateStatus: () => true,
    },
  );
  if (res.status !== 200) {
    // The Mac bridge says why it refused ("Mac screen is locked; ..."); keep
    // that wording for the page and Telegram.
    const why = res.data && typeof res.data.error === "string" && res.data.error;
    return {
      status: res.status === 409 ? "busy" : res.status === 503 ? "worker_unavailable" : "error",
      error: why ? why.slice(0, 300) : "worker HTTP " + res.status + ": " + JSON.stringify(res.data).slice(0, 200),
    };
  }
  if (proxyRoute && res.data?.proxyRoute !== proxyRoute) {
    return {status: "error", pause: true, error: "Phone proxy route proof did not match the assigned account"};
  }
  return res.data;
}

// Whether the Mac bridge can take a claim now, asked without minting an
// exchange code or touching Epic. Returns { ready, reason }.
async function workerReady() {
  if (!WORKER_URL || !WORKER_TOKEN) return { ready: true };
  try {
    const res = await axios.get(WORKER_URL.replace(/\/$/, "") + "/health", {
      headers: { Authorization: "Bearer " + WORKER_TOKEN },
      timeout: 10000,
      validateStatus: () => true,
    });
    const h = res.status === 200 && res.data && typeof res.data === "object" ? res.data : null;
    if (!h) return { ready: false, reason: "Mac claim bridge answered HTTP " + res.status };
    if (claimRoutes.enabled && !h.supportsProxyRoutes) return {ready: false, reason: "Phone proxy route support is not ready"};
    // A bridge from before 2026-11-01 has no `ready` field.
    const ready = typeof h.ready === "boolean" ? h.ready : !!h.connected && !h.busy;
    if (ready) return { ready: true };
    return { ready: false, reason: String(h.reason || (h.busy ? "Mac is running another claim" : "Chrome claim helper is not checking in")).slice(0, 200) };
  } catch (err) {
    return { ready: false, reason: "Mac claim bridge unreachable (" + (err.code || err.message || "error") + ")" };
  }
}

const state = {
  // { yyyymmdd: number } — UTC day → confirmed-or-attempted count
  dayCounts: {},
  // last N outcomes across the fleet for /status
  recent: [],
  startedAt: null,
  // Earliest time the next checkout may reach Epic (see checkoutGapMs).
  nextCheckoutAt: 0,
};

// Minimum gap between two checkouts that reach Epic. 2026-10-29: 17
// checkouts in 27 minutes got Epic's HTTP 429 on confirm-order, and the
// limit still held 13 h later. EPIC_CHECKOUT_GAP_MIN overrides (0 = off).
// Statuses that prove Epic's checkout answered normally (no 429).
const EPIC_ANSWERED = new Set(["claimed", "already_owned", region.REFUSED, "not_free"]);

function todayKey() {
  const d = new Date();
  return (
    d.getUTCFullYear() * 10000 +
    (d.getUTCMonth() + 1) * 100 +
    d.getUTCDate()
  ).toString();
}

function rememberOutcome(entry) {
  state.recent.unshift(entry);
  if (state.recent.length > 100) state.recent.length = 100;
}

function bumpDayCount() {
  const k = todayKey();
  state.dayCounts[k] = (state.dayCounts[k] || 0) + 1;
  // Prune old days so the map doesn't grow unbounded.
  for (const key of Object.keys(state.dayCounts)) {
    if (key !== k && Math.abs(Number(key) - Number(k)) > 7) {
      delete state.dayCounts[key];
    }
  }
}

function todayCount() {
  return state.dayCounts[todayKey()] || 0;
}

// Push one entry onto the account's on-disk autoClaimLog (capped at 20).
async function recordAccountOutcome(acc, offerId, status, extra) {
  try {
    if (!Array.isArray(acc.autoClaimLog)) acc.autoClaimLog = [];
    acc.autoClaimLog.unshift({
      at: new Date(),
      offerId,
      status,
      orderId: (extra && extra.orderId) || "",
      error: (extra && extra.error) || "",
    });
    if (acc.autoClaimLog.length > 20) acc.autoClaimLog.length = 20;
    if (status === "claimed") {
      acc.autoClaimCount = (acc.autoClaimCount || 0) + 1;
      acc.lastAutoClaimAt = new Date();
    }
    await acc.save();
  } catch {
    /* best-effort */
  }
}

// A failed attempt is retried on a later tick. Talon decides per session
// whether to show its captcha (the 2026-10-08 drop went through clean on
// both accounts; on 2026-10-15 all four tries hit it), so a pair that hit
// the captcha at drop time gets more tries later in the giveaway week.
// 17 h lands on every third 6-hourly claimer tick (~18 h apart), so each
// retry falls at a different time of day. Both can be overridden in the
// epicAutoClaim settings block (retryAfterH, maxAttemptsPerOffer).
const RETRY_AFTER_H = 17;
const MAX_ATTEMPTS_PER_OFFER = 5;
// Outcomes that end it for an (account, offer) pair — never retried.
const FINAL_STATUSES = new Set(["claimed", "already_owned"]);

function attemptsForOffer(acc, offerId) {
  const log = Array.isArray(acc.autoClaimLog) ? acc.autoClaimLog : [];
  return log.filter((e) => e && e.offerId === offerId);
}

function retryPolicy(cfg) {
  const num = (v, d) =>
    v == null || v === "" || !Number.isFinite(Number(v)) ? d : Number(v);
  return {
    retryAfterH: Math.max(0, num(cfg.retryAfterH, RETRY_AFTER_H)),
    maxAttemptsPerOffer: Math.max(
      1,
      Math.floor(num(cfg.maxAttemptsPerOffer, MAX_ATTEMPTS_PER_OFFER)),
    ),
  };
}

function regionMessage(lock) {
  const where = lock.country ? "in " + lock.country : "in this account's region";
  return "Not available " + where + (lock.reason === "epic"
    ? " (Epic refused this account)"
    : " (Epic refused another " + lock.country + " account)");
}

// The one entry point the claimer calls. Returns:
//   { attempted, status, error?, orderId? }
// attempted=false means the caller should fall back to the Telegram tap.
// opts.blocked is the fleet's offerId -> refused-countries map
// (utils/epicRegion.blockedCountries); without it only this account's own
// refusals lock a giveaway.
async function attemptAutoClaim(acc, freebie, accessToken, opts = {}) {
  // local: this server is running another claim (manual or Claim all), as
  // opposed to the Mac bridge answering busy.
  if (claimRunning) return { attempted: false, status: "busy", local: true, error: "A claim is already running" };
  claimRunning = true;
  try { return await runClaim(acc, freebie, accessToken, opts); }
  finally { claimRunning = false; }
}
async function runClaim(acc, freebie, accessToken, opts) {
  const window = offerState(freebie);
  if (window !== "live") return { attempted: false, status: window, error: "This giveaway is " + window };
  if (acc.sold) return { attempted: false, status: "sold" };
  if (acc.status === "needs_login") return { attempted: false, status: "needs_login" };
  // Region locks are final, so they are checked before the 429 pause and the
  // retry gates: Epic will refuse this checkout whatever the timing.
  const lock = region.regionBlock(acc, freebie, opts.blocked);
  if (lock) {
    return { attempted: false, status: "region_blocked", country: lock.country, reason: lock.reason, error: regionMessage(lock) };
  }
  const route = claimRoutes.forAccount(acc.accountId);
  if (route && (!WORKER_URL || !WORKER_TOKEN)) return {attempted: false, status: 'worker_unavailable', error: 'Account routes require the phone worker'};
  const backoff = route ? route.backoff : rateBackoff;
  const retryAt = backoff.until();
  if (retryAt) return {attempted:false,status:"rate_limited",...(route?{routeLimited:true,proxyRoute:route.id}:{}),retryAt:new Date(retryAt).toISOString(),error:"Epic is limiting checkouts (HTTP 429), so this route is paused"};
  const cfg = settings.getEpicAutoClaim();
  if (!cfg.enabled && !opts.manual) {
    return { attempted: false, status: "disabled" };
  }
  // Per-account cool-down. Any prior attempt on any offer counts — Epic
  // rate-limits by account, so we don't want to hammer one account on a
  // heavy giveaway week.
  const cooldownMs = Math.max(0, cfg.perAccountCooldownH) * 3600000;
  const lastAt = acc.lastAutoClaimAt ? new Date(acc.lastAutoClaimAt).getTime() : 0;
  if (!opts.manual && cooldownMs && lastAt && Date.now() - lastAt < cooldownMs) {
    return { attempted: false, status: "cooldown" };
  }
  // Per-(account, offer) gate: a pair that already went through is done; a
  // failed one is retried once retryAfterH has passed since its last try,
  // up to maxAttemptsPerOffer tries in all.
  const prior = attemptsForOffer(acc, freebie.offerId);
  if (prior.length) {
    if (prior.some((e) => FINAL_STATUSES.has(e.status))) {
      return { attempted: false, status: "already_tried" };
    }
    const policy = retryPolicy(cfg);
    if (!opts.manual && prior.length >= policy.maxAttemptsPerOffer) {
      return { attempted: false, status: "retries_exhausted" };
    }
    const lastTryAt = Math.max(
      ...prior.map((e) => new Date(e.at).getTime() || 0),
    );
    if (!opts.manual && Date.now() - lastTryAt < policy.retryAfterH * 3600000) {
      return { attempted: false, status: "retry_wait" };
    }
  }
  // Fleet daily cap — one confirmed OR failed attempt burns one slot.
  if (cfg.dailyCap && todayCount() >= cfg.dailyCap) {
    return { attempted: false, status: "daily_cap" };
  }
  // Space checkouts out. This answers at once rather than waiting here, so
  // the one-claim-at-a-time lock is never held through the gap: the
  // scheduler and Claim all wait and retry, the Claim button says when.
  if (Date.now() < state.nextCheckoutAt) {
    return {
      attempted: false,
      status: "spacing",
      retryAt: new Date(state.nextCheckoutAt).toISOString(),
      error: "Waiting between Epic checkouts",
    };
  }

  try {
    const library = await epic.getLibraryRecords(accessToken);
    if (library.some(g => g.namespace === freebie.namespace)) return { attempted: false, status: "already_owned" };
  } catch {
    return { attempted: false, status: "library_unavailable" };
  }

  const solverKey = cfg.captchaKey ? decrypt(cfg.captchaKey) : "";
  const solveCaptcha = solverKey
    ? () =>
        captchaSolver.solveHCaptcha({
          provider: cfg.captchaProvider || "",
          apiKey: solverKey,
        })
    : null;

  // Check again after the library request, which can span a giveaway deadline.
  const currentWindow = offerState(freebie);
  if (currentWindow !== "live") return { attempted: false, status: currentWindow };
  const attemptDay = todayKey();
  bumpDayCount();
  let result;
  const workerStarted = Date.now();
  try {
    if (WORKER_URL && WORKER_TOKEN) {
      result = await callWorker({
        accessToken,
        namespace: freebie.namespace,
        offerId: freebie.offerId,
        capSolverKey: solverKey,
        jobId: acc.accountId.slice(0, 6) + "-" + Date.now(),
        accountKey: acc.accountId,
        displayName: acc.displayName,
        ...(route ? {proxyRoute: route.id} : {}),
      });
    } else {
      result = await epic.autoClaimFreebie(
        accessToken,
        freebie.namespace,
        freebie.offerId,
        { solveCaptcha },
      );
    }
  } catch (err) {
    result = { status: WORKER_URL && ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EHOSTUNREACH", "ENOTFOUND", "EPIPE"].includes(err.code) ? "worker_unavailable" : "error", error: err.message || String(err) };
  }
  const workerMs = Date.now() - workerStarted;
  const workerStatus = result.status;
  const retryAfterSeconds = Number(result.retryAfterSeconds);
  // A busy or unreachable worker never opened Epic's checkout.
  if (!["busy", "worker_unavailable"].includes(result.status) && !result.fromRouteCache) {
    state.nextCheckoutAt = Date.now() + checkoutGapMs();
  }
  if (EPIC_ANSWERED.has(result.status)) {
    try { backoff.settle(); } catch {}
  }
  if (result.status === "rate_limited") {
    try {
      result.retryAt = new Date(backoff.block(result.retryAfterSeconds,
        result.fromRouteCache ? {source: 'route_cache'} : {})).toISOString();
      if (route) Object.assign(result, {routeLimited: true, proxyRoute: route.id});
    }
    catch { result.error = "Epic rate limited claims; could not persist cooldown, check server storage"; }
  }
  // The Mac never opened a checkout, so there is no order to look for in the
  // library (that check is six reads over ~12 s per refused account).
  const verificationStarted = Date.now();
  if (!["busy", "worker_unavailable"].includes(result.status) && !result.fromRouteCache) {
    result = await verifyClaimResult(result, freebie.namespace, () => epic.getLibraryRecords(accessToken));
  }
  claimMetrics.record({workerStatus, status: result.status, workerMs,
    verificationMs: Date.now() - verificationStarted, retryAfterSeconds,
    verified: result.verified});
  if (["busy", "worker_unavailable", "rate_limited"].includes(result.status)) {
    state.dayCounts[attemptDay] = Math.max(0, (state.dayCounts[attemptDay] || 0) - 1);
    return { attempted: false, ...result };
  }
  // A region refusal is reported before any order is submitted, so it gives
  // the cap slot back. It is still logged: that entry is what locks the pair
  // (and the account's country) for this giveaway from now on.
  if (result.status === region.REFUSED) {
    state.dayCounts[attemptDay] = Math.max(0, (state.dayCounts[attemptDay] || 0) - 1);
  }
  // A cached access token can work after the browser revoked its refresh grant.
  try {
    await accountAccessToken(acc, { forceRefresh: true });
  } catch (err) {
    if (err.epicCode === "invalid_grant") {
      acc.status = "needs_login";
      acc.lastError = err.message;
      result.tokenNeedsLogin = true;
    } else result.tokenVerificationPending = true;
  }
  const summary = {
    at: new Date(),
    accountId: acc.accountId,
    label: acc.label || acc.displayName || acc.accountId,
    offerId: freebie.offerId,
    title: freebie.title,
    status: result.status,
    orderId: result.orderId || "",
    error: result.error || "",
  };
  rememberOutcome(summary);
  await recordAccountOutcome(acc, freebie.offerId, result.status, {
    orderId: result.orderId,
    error: result.error,
  });
  return { attempted: true, ...result };
}

function getStatus() {
  const cfg = settings.getEpicAutoClaim();
  return {
    enabled: cfg.enabled,
    captchaProvider: cfg.captchaProvider || captchaSolver.detectProvider(""),
    captchaKeyConfigured: !!cfg.captchaKey,
    perAccountCooldownH: cfg.perAccountCooldownH,
    dailyCap: cfg.dailyCap,
    ...retryPolicy(cfg),
    todayCount: todayCount(),
    rateLimitedUntil: !claimRoutes.enabled && rateBackoff.until() ? new Date(rateBackoff.until()).toISOString() : null,
    rateLimit: claimRoutes.enabled ? {source: 'per_account_route'} : rateBackoff.describe(),
    checkoutGapMin: checkoutGapMs() / 60000,
    nextCheckoutAt: state.nextCheckoutAt > Date.now() ? new Date(state.nextCheckoutAt).toISOString() : null,
    recent: state.recent.slice(0, 20),
  };
}

// Test-only reset. Not exported by default — use for isolation in tests.
function _reset() {
  state.dayCounts = {};
  state.recent = [];
  state.startedAt = null;
  state.nextCheckoutAt = 0;
}

module.exports = {
  attemptAutoClaim,
  getStatus,
  workerReady,
  _reset,
};
