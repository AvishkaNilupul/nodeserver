/* global AbortController, setInterval, clearInterval */
// The SOOP farm service: many accounts watched from one Node process, grouped
// into bots that survive a restart (docs/SOOP-FARM-CONTRACT.md §10).
//
// Started from server.js after the Mongo connection, like utils/autoFarmer.js.
// The watch sockets are in memory; accounts, bots, remembered campaigns,
// per-campaign progress, inventory and the activity log are durable.
// Bot operations live in ./soop/farmBots.js and are mixed in at the bottom.
const SoopAccount = require("../models/SoopAccount");
const SoopFarmTask = require("../models/SoopFarmTask");
const SoopInventoryItem = require("../models/SoopInventoryItem");
const TwitchWebCookie = require("../models/TwitchWebCookie");
const twitchOauth = require("./twitchOauthRefresher");
const { makeClient, parseCookieInput, splitCookieExports, sharedGeo } = require("./soopClient");
const { getTransport } = require("./soop/http");
const { createEgressRouter } = require("./soop/egressRoute");
const { createLanes, createMoveNotice } = require("./soop/egressLanes");
const { createCampaignStore } = require("./soop/campaignStore");
const { createActivityLog } = require("./soop/activity");
const { createInventoryService } = require("./soop/inventory");
const { createHealthService } = require("./soop/health");
const { createLoginAlert } = require("./soop/loginAlert");
const { createDropAlert } = require("./soop/dropAlert");
const { takes } = require("./soop/gameIdentity");
const { createAutoClaimer } = require("./soop/autoClaim");
const { createMetrics } = require("./soop/metrics");
const { isAuthError, plainMessage } = require("./soop/errors");
const { runSession, sleep, goalOf, channelMemo } = require("./soopWorker");
const { createEpochReader } = require("./soop/egressFailover");
const { encrypt, decrypt } = require("./secretBox");
const views = require("./soop/farmViews");

const ACCOUNT_FIELDS = "-cookies -check -progress";
// The watcher's timer (was 60 s). It ticks this often so the 30-s look around
// a campaign's start (WATCH_START_MS in ./soop/farmBots.js) is kept; a tick
// wakes nothing until the look is due, and the inventory totals it refreshes
// keep their one read a minute (TOTALS_MS there).
const RECONCILE_MS = 30000;
const SWITCH_LOOK_MS = 1000; // how often to look whether the egress switched
const RENEW_WORKERS = 2; // cookie renewals running at once
const RENEW_PACE_MS = 1500; // between two renewals of one worker
const RENEW_AGAIN_MS = 30 * 60000; // a session refused this soon after a renewal is left to the refresher
const RENEW_RETRIES = 2; // for a renewal whose sign-in never completed
const RENEW_RETRY_MS = 5 * 60000;
// The outcomes a second try can change: the round trip broke off on the way.
const RENEW_RETRY_REASONS = new Set(["soop_oauth_fail", "exception"]);
const PROGRESS_FLUSH_MS = 15000;
const IMPORT_PACE_MS = 1500;
const INVENTORY_AFTER_STEP_MS = 90000;
const BOOT_SWEEP_MS = 120000;
const SCAN_FAIL_COOLDOWN_MS = 30000;
// Sleep / wake (see _wake in ./soop/farmBots.js). A session that finds nothing
// to farm for this many looks ends itself; the watcher starts it again.
const PARK_AFTER_IDLE = 2;
// After sleeping on a campaign SOOP still lists as live (no channel on air, or
// a delisted one whose state cannot be known), wait this long before retrying.
const PARK_COOLDOWN_MS = 180000;
// The same, inside a campaign's start window (_startWindow in ./soop/farmBots.js):
// channels come on air in the first minutes, and three minutes is a late join.
const PARK_COOLDOWN_START_MS = 60000;
// The panel refreshes the campaign list in the background once it is this old.
const PAGE_SCAN_MS = 300000;
const PRIME_PACE_MS = 3000;
// How often the login alert looks for logins that stopped being able to farm.
const LOGIN_ALERT_MS = 60000;
// How often new campaigns are looked over for one a bot may be missing.
const LANE_NOTICE_MS = 30000;
const DROP_ALERT_MS = 5 * 60000;
// Automatic claiming (./soop/autoClaim.js). A reward is claimed right after the
// read that follows its step; SOOP hands one out a minute or two after the
// step, so a read that found nothing new looks again this much later, twice.
const INVENTORY_RETRY_MS = 5 * 60000;
const INVENTORY_RETRIES = 2;
// The sweep over every login: once after boot (behind the health sweep, which
// starts at two minutes and takes four seconds a login), then on this
// interval — and sooner again when the tunnel cut one short.
const CLAIM_SWEEP_BOOT_MS = 8 * 60000;
const CLAIM_SWEEP_MS = 3 * 3600 * 1000;
const CLAIM_SWEEP_RETRY_MS = 10 * 60000;
const CLAIM_VIEW_MS = 60000;
const SWITCH_MEMO_MS = 30000;

// Automatic claiming is on unless it is switched off: SOOP_AUTO_CLAIM=0 in the
// environment, or autoFarm.soopAutoClaim = false in the settings file (live,
// no restart). Anything unreadable leaves it on. Never throws.
const isOff = (v) => v === false || v === 0 || /^(0|false|off|no)$/i.test(String(v == null ? "" : v).trim());
let switchMemo = { at: 0, on: true };
function autoClaimSwitch() {
  if (isOff(process.env.SOOP_AUTO_CLAIM)) return false;
  if (Date.now() - switchMemo.at < SWITCH_MEMO_MS) return switchMemo.on;
  let on = true;
  try {
    on = !isOff(require("./settings").getAutoFarm().soopAutoClaim);
  } catch {
    on = true;
  }
  switchMemo = { at: Date.now(), on };
  return on;
}
// Tests: read the settings again on the next call.
autoClaimSwitch.forget = () => {
  switchMemo = { at: 0, on: true };
};

class SoopFarm {
  constructor() {
    // Logins in SOOP_PROXY_ALT_LOGINS get the alternate egress; everyone else
    // keeps makeClient's defaults (the SOOP_PROXY_URL transport), or the second
    // connection's when it was placed there (./soop/egressLanes.js).
    this.egressRouter = createEgressRouter();
    this.clientFactory = (cookies, o) =>
      makeClient(cookies, {
        ...o,
        ...this.lanes.optionsFor(o && o.id, this.sessions.has(o && o.id)),
        ...this.egressRouter.optionsFor(o && o.id),
      });
    this.clock = { now: Date.now, sleep };
    this.timings = {}; // worker timing overrides (tests)
    this.egressEpoch = createEpochReader(); // null unless SOOP_EGRESS_STATE_FILE is set
    this.autoInventory = true;
    this.autoClaimSwitch = autoClaimSwitch;
    this.autoClaimEnabled = autoClaimSwitch;
    this._build();
  }

  _build(opts = {}) {
    this.started = false;
    this.sessions = new Map(); // loginId -> { id, botId, ctrl, view, promise }
    this.clients = new Map(); // loginId -> client
    this.bots = new Map(); // botId -> bot record
    this.progress = new Map(); // loginId -> { [dropsIdx]: { minutes, max, goal, done, at } }
    this.dirty = new Map(); // "loginId dropsIdx" -> [loginId, dropsIdx]
    this.egressCountry = null;
    this.invTotals = null;
    this.invTotalsAt = 0;
    this.accountsCache = null;
    this.scanCursor = 0;
    this.scanFailure = null;
    this.seenEpoch = null; // see _followSwitch
    this.seenOverflowEpoch = null;
    this.lanes = opts.lanes || createLanes(); // one or two connections at a time
    this.laneNotice = opts.laneNotice || createMoveNotice();
    this.sleep = new Map(); // loginId -> { at, detail, dropsIdx, title, goal, coolUntil }
    this.primed = new Set(); // accounts whose mission counters were read once this boot
    this.primeChain = Promise.resolve();
    this.nextWatchAt = 0;
    this.waking = null; // the wake in flight, settled (see _watch in ./soop/farmBots.js)
    this.timers = [];
    this.invTimers = new Map();
    this.plainReads = Promise.resolve();
    // Per-id guard against the periodic refresher and a manual kick stacking
    // on the same account in flight. Members: SOOP loginId.
    this.renewalsInFlight = new Set();
    // Renewals waiting for their turn (see _maybeRenew): loginId -> { reason, tries }.
    this.renewQueue = new Map();
    this.renewWorkers = 0;
    this.renewRetryTimers = new Set();
    this.store = createCampaignStore(opts.store || {});
    this.activity = createActivityLog();
    this.inventory = createInventoryService({
      getClient: (id) => this.ensureClient(id),
      activity: this.activity,
    });
    this.health = createHealthService({
      getClient: (id) => this.ensureClient(id),
      activity: this.activity,
      onDead: (id, reason) => this._onDead(id, reason),
      // Instant renewal: a health check that just flipped a login to
      // not_logged_in / drops_rejected kicks renewAccount immediately when
      // the account has a Twitch jar linked. _maybeRenew is the gate that
      // decides whether we have the data to try at all.
      onRenewable: (id, reason) => this._maybeRenew(id, `health:${reason}`),
    });
    this.metrics = createMetrics();
    this.loginAlert = createLoginAlert({ activity: this.activity });
    this.dropAlert = createDropAlert({
      activity: this.activity,
      campaigns: () => this.store.all(),
      bots: () => [...this.bots.values()].filter((b) => b.active),
    });
    this.autoClaim = createAutoClaimer({
      inventory: this.inventory,
      activity: this.activity,
      enabled: () => this.autoClaimEnabled(),
      // SOOP answered a claim with "log in": the login check says whether it
      // is the login (the panel and the login alert then say so at once) or
      // that one reward.
      checkLogin: (id) => this.health.check(id),
      ...(opts.autoClaim || {}),
    });
    this.claimView = { at: 0, value: null };
  }

  // ---- lifecycle ----------------------------------------------------------

  setClientFactory(fn) {
    this.clientFactory = fn;
    this.clients.clear();
  }

  setClock(clock) {
    this.clock = { ...this.clock, ...clock };
  }

  async start() {
    if (this.started) return;
    this.started = true;
    const alt = this.egressRouter.describe();
    if (alt) {
      console.log(
        `[soop] ${alt.logins.length} login(s) leave through the alternate egress ${alt.via}: ${alt.logins.join(", ")}`,
      );
    }
    try {
      await this.store.load();
      await this._loadBots();
      await this._loadProgress();
    } catch (err) {
      console.error("[soop] startup load failed:", err.message);
    }
    this.metrics.start();
    this.health.start();
    this._every(RECONCILE_MS, () => this._reconcile());
    this.seenEpoch = this.egressEpoch();
    this.seenOverflowEpoch = this.lanes.epoch();
    if (this.lanes.enabled) this._every(LANE_NOTICE_MS, () => this.laneNotice.pass());
    this._every(SWITCH_LOOK_MS, () => this._followSwitch());
    this._every(PROGRESS_FLUSH_MS, () => this._flushProgress());
    this._every(LOGIN_ALERT_MS, () => this.loginAlert.pass());
    this._every(DROP_ALERT_MS, () => this.dropAlert.pass());
    this._every(this.timings.claimSweepMs ?? CLAIM_SWEEP_MS, () => this._claimSweep());
    // The health service only sweeps on its interval, and this process restarts
    // more often than that — so check every login once, shortly after boot.
    this.bootTimer = setTimeout(() => {
      this.checkAccounts([]).catch((err) => console.error("[soop] boot health sweep failed:", err.message));
    }, BOOT_SWEEP_MS);
    if (this.bootTimer.unref) this.bootTimer.unref();
    // A restart drops the timer that was about to sync an account after a
    // step, so whatever landed around it is picked up here.
    this._claimSweepIn(this.timings.claimSweepBootMs ?? CLAIM_SWEEP_BOOT_MS);
    await this._reconcile({ force: true });
    const active = [...this.bots.values()].filter((b) => b.active).length;
    console.log(`[soop] farm service ready (${active} active bot(s))`);
  }

  // Tests and the dev harness: stop everything and forget all state.
  async _reset(opts = {}) {
    for (const id of [...this.sessions.keys()]) await this._stopSession(id);
    for (const t of this.timers) clearInterval(t);
    for (const e of this.invTimers.values()) clearTimeout(e.timer);
    clearTimeout(this.bootTimer);
    clearTimeout(this.claimTimer);
    for (const t of this.renewRetryTimers) clearTimeout(t);
    // The claimer about to be replaced finishes what it is on and starts
    // nothing more: off stops it before its next call.
    this.autoClaimEnabled = () => false;
    await this.autoClaim.idle();
    // Never the real switch here: it reads the site's settings file.
    this.autoClaimEnabled = opts.autoClaimEnabled || (() => true);
    this.metrics.stop();
    this.health.stop();
    this.activity.stop();
    channelMemo.clear();
    this._build(opts);
  }

  // The farm moved to another egress (scripts/soop-egress-switch.js). Running
  // sessions see that for themselves; this wakes the accounts that went to
  // sleep because the old egress had failed, instead of after their cool-down.
  async _followSwitch() {
    const epoch = this.egressEpoch();
    const overflowEpoch = this.lanes.epoch();
    const main = this.seenEpoch != null && epoch != null && epoch !== this.seenEpoch;
    const overflow = this.seenOverflowEpoch != null && overflowEpoch != null && overflowEpoch !== this.seenOverflowEpoch;
    this.seenEpoch = epoch;
    this.seenOverflowEpoch = overflowEpoch;
    if (!main && !overflow) return;
    for (const z of this.sleep.values()) z.coolUntil = 0;
    const who = !this.lanes.enabled ? "every account is" : main && overflow ? "every account is" : main ? "the accounts on it are" : "the extra accounts are";
    this.activity.add({ level: "warn", kind: "session", msg: `The farm's ${main ? "" : "second "}connection switched — ${who} rejoining` });
    await this._watch(true);
  }

  _every(ms, fn) {
    const t = setInterval(() => {
      Promise.resolve()
        .then(fn)
        .catch((err) => console.error("[soop] background task failed:", err.message));
    }, ms);
    if (t.unref) t.unref();
    this.timers.push(t);
  }

  // ---- accounts -----------------------------------------------------------

  async _accounts({ fresh = false } = {}) {
    const c = this.accountsCache;
    if (!fresh && c && Date.now() - c.at < 2000) return c.rows;
    const rows = await SoopAccount.find({}).select(ACCOUNT_FIELDS).sort({ createdAt: 1 }).lean();
    this.accountsCache = { at: Date.now(), rows };
    return rows;
  }

  async _loadProgress() {
    const rows = await SoopAccount.find({}).select("loginId progress").lean();
    for (const r of rows) this.progress.set(r.loginId, { ...(r.progress || {}) });
  }

  async ensureClient(id) {
    const cached = this.clients.get(id);
    if (cached && !this.lanes.outdated(id, this.sessions.has(id))) return cached;
    const client = await this._loadClient(id);
    this.clients.set(id, client);
    return client;
  }

  async _loadClient(id) {
    const doc = await SoopAccount.findOne({ loginId: id }).select("loginId cookies").lean();
    if (!doc) throw new Error("unknown account " + id);
    const cookies = JSON.parse(decrypt(doc.cookies) || "null");
    if (!Array.isArray(cookies)) throw new Error("stored cookie for " + id + " cannot be read");
    return this.clientFactory(cookies, { id });
  }

  // One or many Cookie-Editor exports. Each is proven logged in before it is stored.
  async importAccounts(text) {
    const results = [];
    const createdIds = [];
    const parts = splitCookieExports(String(text || ""));
    for (let i = 0; i < parts.length; i++) {
      if (i) await this.clock.sleep(IMPORT_PACE_MS);
      try {
        const { created, ...r } = await this._importOne(parts[i]);
        if (created) createdIds.push(r.id);
        results.push({ ok: true, ...r });
      } catch (e) {
        results.push({ ok: false, id: null, nick: null, country: null, error: e.message });
      }
    }
    this.accountsCache = null;
    await this._reconcile({ force: true });
    // Only logins this import created: a re-import (a fresh cookie for a login
    // that already existed) never puts one in a bot, so a login the owner keeps
    // out of every bot stays out. Never fails the import: _autoJoin reports
    // its own trouble.
    await this._autoJoin(createdIds);
    return results;
  }

  async _importOne(text) {
    const cookies = parseCookieInput(text);
    const probe = this.clientFactory(cookies, { id: "import" });
    const info = await probe.privateInfo();
    if (!info.loggedIn) throw new Error("This export is logged out — export it again while signed in to SOOP");
    const id = String(info.loginId || "").trim();
    if (!id) throw new Error("SOOP did not return a login id for this cookie");
    if (info.country) this.egressCountry = info.country;
    // `before`: the row as it was ahead of this upsert, null when the upsert
    // created it. One atomic read, so two imports of the same new login cannot
    // both count it as new (loginId is unique).
    const before = await SoopAccount.findOneAndUpdate(
      { loginId: id },
      {
        $set: {
          nickname: info.nick || "",
          country: info.country || "",
          cookies: encrypt(JSON.stringify(cookies)),
          cookieAt: new Date(),
          status: "untested",
          lastError: "",
          deadAt: null,
        },
      },
      { upsert: true, returnDocument: "before" },
    )
      .select("_id")
      .lean();
    // Swap, never delete: a running session picks the new login up on its next loop.
    this.clients.set(id, this.clientFactory(cookies, { id }));
    if (!this.progress.has(id)) this.progress.set(id, {});
    this.activity.add({ kind: "account", accountId: id, msg: `Imported ${id}` });
    // `fresh`: a check of this login may be under way with the cookie just replaced.
    await this.health.check(id, { fresh: true }).catch(() => {});
    // A login that works again can claim what was waiting on it — which is
    // the reason to re-import one whose rewards were stuck. In the background:
    // the import does not wait for SOOP's inventory.
    // `force`: what an earlier login was refused is tried again with this one.
    if (this.autoInventory) this.autoClaim.account(id, { sync: true, force: true }).catch(() => {});
    return { id, nick: info.nick || null, country: info.country || null, created: !before };
  }

  async checkAccounts(ids) {
    let list = (ids || []).filter(Boolean);
    if (!list.length) {
      list = (await this._accounts({ fresh: true })).filter((a) => !a.sold).map((a) => a.loginId);
    }
    this.accountsCache = null;
    return this.health.checkMany(list);
  }

  async updateAccount(id, { sold, note } = {}) {
    const set = {};
    if (typeof sold === "boolean") set.sold = sold;
    if (typeof note === "string") set.note = note.slice(0, 500);
    if (!Object.keys(set).length) return false;
    const r = await SoopAccount.updateOne({ loginId: id }, { $set: set });
    this.accountsCache = null;
    if (!r.matchedCount) return false;
    if (set.sold === true) {
      await this._stopSession(id);
      this.activity.add({ kind: "account", accountId: id, msg: `${id} marked sold — farming stopped` });
    } else if (set.sold === false) {
      await this._reconcile({ force: true });
    }
    return true;
  }

  async deleteAccounts(ids) {
    const list = [...new Set((ids || []).filter(Boolean))];
    for (const id of list) {
      await this._stopSession(id);
      this.clients.delete(id);
      this.lanes.forget(id);
      this.progress.delete(id);
      for (const bot of this.bots.values()) {
        if (bot.accountIds.includes(id)) {
          bot.accountIds = bot.accountIds.filter((x) => x !== id);
          bot.doneIds = bot.doneIds.filter((x) => x !== id);
        }
      }
    }
    await SoopFarmTask.updateMany({}, { $pull: { accountIds: { $in: list }, doneIds: { $in: list } } });
    // Not the rows that hold a code: a code that was claimed is ours with or
    // without the account, and deleting the account is no reason to lose it.
    await SoopInventoryItem.deleteMany({ loginId: { $in: list }, hasCode: { $ne: true } });
    const r = await SoopAccount.deleteMany({ loginId: { $in: list } });
    this.accountsCache = null;
    return r.deletedCount || 0;
  }

  async _markDead(id, reason) {
    await SoopAccount.updateOne(
      { loginId: id },
      { $set: { status: views.DEAD, lastError: String(reason || "logged out").slice(0, 300), deadAt: new Date() } },
    );
    this.accountsCache = null;
    this.activity.add({ level: "error", kind: "auth", accountId: id, msg: `${id} is logged out — re-import its cookie` });
    // The health check's own hook does not run for this path (it only reports a
    // change of status, and the status has just been set here), so without this
    // the login waited for the refresher: ten every three hours, which left 15
    // of 25 logins out for almost five hours on 2026-12-22.
    this._maybeRenew(id, "session:auth");
  }

  // The health sweep found a dead login: stop burning a socket on it.
  _onDead(id) {
    this.accountsCache = null;
    this._stopSession(id).catch(() => {});
  }

  // A session got as far as watching, so the drops site accepts this login. If
  // the account row still says otherwise (a refusal that passed by itself),
  // check it now instead of leaving the panel and the alert wrong until the
  // next six-hourly sweep.
  async _provedWorking(id) {
    const doc = await SoopAccount.findOne({ loginId: id }).select("status").lean();
    if (!doc || doc.status === "ok") return;
    await this.health.check(id);
    this.accountsCache = null;
  }

  // ---- Twitch -> SOOP cookie auto-renew -----------------------------------

  // Gate for the reactive renewal hook (see createHealthService onRenewable):
  // only fire renewAccount for an account that has a Twitch jar linked and
  // is not retired. Fire-and-forget; renewAccount updates the row itself.
  _maybeRenew(id, reason) {
    SoopAccount.findOne({ loginId: id })
      .select("twitchLogin sold renewedAt")
      .lean()
      .then((doc) => {
        if (!doc || doc.sold) return;
        if (!doc.twitchLogin) return;
        // A session that is refused again right after a renewal has another
        // problem; renewing in a loop would only hammer Twitch. The refresher
        // still comes back to it.
        const last = doc.renewedAt ? new Date(doc.renewedAt).getTime() : 0;
        if (reason === "session:auth" && this.clock.now() - last < (this.timings.renewAgainMs ?? RENEW_AGAIN_MS)) return;
        this._queueRenew(id, reason);
      })
      .catch((err) => console.error(`[soop] _maybeRenew ${id}: ${err.message}`));
  }

  // A few at a time: SOOP can drop many logins in one second, and each renewal
  // is a Twitch sign-in from the same address.
  _queueRenew(id, reason, tries = 0) {
    if (this.renewQueue.has(id) || this.renewalsInFlight.has(id)) return;
    this.renewQueue.set(id, { reason, tries });
    if (this.renewWorkers < (this.timings.renewWorkers ?? RENEW_WORKERS)) this._renewWorker();
  }

  async _renewWorker() {
    const queue = this.renewQueue; // _reset builds a new one; this worker then ends
    this.renewWorkers += 1;
    try {
      while (queue === this.renewQueue && queue.size) {
        const [id, job] = queue.entries().next().value;
        queue.delete(id);
        const r = await this.renewAccount(id, { reason: job.reason }).catch((err) => ({ ok: false, reason: "exception", detail: err.message }));
        // Any other failure is an answer, and asking again would get the same one.
        if (!r.ok && RENEW_RETRY_REASONS.has(r.reason) && job.tries < RENEW_RETRIES && queue === this.renewQueue) {
          const t = setTimeout(() => {
            this.renewRetryTimers.delete(t);
            this._queueRenew(id, job.reason, job.tries + 1);
          }, this.timings.renewRetryMs ?? RENEW_RETRY_MS);
          if (t.unref) t.unref();
          this.renewRetryTimers.add(t);
        }
        if (queue.size) await this.clock.sleep(this.timings.renewPaceMs ?? RENEW_PACE_MS);
      }
    } finally {
      if (queue === this.renewQueue) this.renewWorkers -= 1;
    }
  }

  // Set / clear the Twitch login that drives auto-renew for one SOOP account.
  // Returns the stored value (lowercased, trimmed), or null when the account
  // id is unknown.
  async setTwitchLogin(id, twitchLogin) {
    const value = String(twitchLogin || "").trim().toLowerCase();
    const r = await SoopAccount.updateOne(
      { loginId: id },
      { $set: { twitchLogin: value } },
    );
    this.accountsCache = null;
    return r.matchedCount ? value : null;
  }

  // Replay SOOP's SNS OAuth hop via the Pi SOCKS tunnel (soop-socks.service),
  // using the stored Twitch web-cookie jar for this account's linked Twitch
  // login. The fresh SOOP cookie array replaces the stored one and the
  // in-memory client is swapped so a running session picks the renewed
  // credential up on its next loop. Errors are stamped onto renewError (never
  // thrown); the health probe runs after a successful swap so the login
  // alert's "accepted again" message fires.
  async renewAccount(id, { reason = "unspecified" } = {}) {
    if (!id) return { ok: false, reason: "bad_args" };
    if (this.renewalsInFlight.has(id)) return { ok: false, reason: "already_in_flight" };
    this.renewalsInFlight.add(id);
    try {
      await SoopAccount.updateOne(
        { loginId: id },
        { $set: { renewAttemptAt: new Date(), renewError: "" } },
      );

      const doc = await SoopAccount.findOne({ loginId: id })
        .select("twitchLogin sold")
        .lean();
      if (!doc) {
        await SoopAccount.updateOne({ loginId: id }, { $set: { renewError: "account not found" } });
        return { ok: false, reason: "no_account" };
      }
      if (doc.sold) return { ok: false, reason: "sold" };

      const twitchLogin = String(doc.twitchLogin || "").trim().toLowerCase();
      if (!twitchLogin) {
        await SoopAccount.updateOne({ loginId: id }, { $set: { renewError: "no twitchLogin linked" } });
        return { ok: false, reason: "no_twitch_login" };
      }

      const web = await TwitchWebCookie.findOne({ twitchLogin }).lean();
      if (!web || !web.cookies) {
        await SoopAccount.updateOne(
          { loginId: id },
          { $set: { renewError: `no TwitchWebCookie for ${twitchLogin}` } },
        );
        return { ok: false, reason: "no_web_cookies", twitchLogin };
      }

      let twitchCookies;
      try {
        twitchCookies = JSON.parse(decrypt(web.cookies));
      } catch (e) {
        await SoopAccount.updateOne(
          { loginId: id },
          { $set: { renewError: "web cookies decrypt/parse failed" } },
        );
        return { ok: false, reason: "cookie_decrypt_fail", detail: e.message };
      }

      console.log(`[soop] renew ${id} via twitchLogin=${twitchLogin} (${reason})`);
      const r = await twitchOauth.refreshSoopCookies({ soopId: id, twitchCookies });
      if (!r.ok) {
        await SoopAccount.updateOne(
          { loginId: id },
          { $set: { renewError: `${r.reason}: ${r.detail || ""}`.slice(0, 400) } },
        );
        console.warn(`[soop] renew ${id} failed: ${r.reason} ${r.detail || ""}`);
        return r;
      }

      await SoopAccount.updateOne(
        { loginId: id },
        {
          $set: {
            cookies: encrypt(JSON.stringify(r.cookies)),
            cookieAt: new Date(),
            status: "untested",
            deadAt: null,
            lastError: "",
            renewedAt: new Date(),
            renewError: "",
          },
        },
      );
      this.clients.set(id, this.clientFactory(r.cookies, { id }));
      this.accountsCache = null;
      this.activity.add({
        kind: "account",
        accountId: id,
        msg: `Renewed cookies for ${id} via Twitch (${reason})`,
      });
      await this.health.check(id, { fresh: true }).catch(() => {});
      console.log(`[soop] renew ${id} OK (${r.cookieCount} cookies in ${r.took_ms}ms)`);
      return { ok: true, cookieCount: r.cookieCount, took_ms: r.took_ms };
    } catch (e) {
      console.error(`[soop] renew ${id} crashed:`, e.message);
      try {
        await SoopAccount.updateOne(
          { loginId: id },
          { $set: { renewError: ("crash: " + e.message).slice(0, 400) } },
        );
      } catch {}
      return { ok: false, reason: "exception", detail: e.message };
    } finally {
      this.renewalsInFlight.delete(id);
    }
  }

  // ---- per-campaign progress ---------------------------------------------

  _progressApi(id) {
    return {
      get: (dropsIdx) => (this.progress.get(id) || {})[String(dropsIdx)] || null,
      set: (dropsIdx, patch) => {
        const all = this.progress.get(id) || {};
        all[String(dropsIdx)] = { ...(all[String(dropsIdx)] || {}), ...patch, at: new Date() };
        this.progress.set(id, all);
        this.dirty.set(id + " " + dropsIdx, [id, String(dropsIdx)]);
      },
    };
  }

  async _flushProgress() {
    const batch = [...this.dirty.values()];
    this.dirty.clear();
    const ops = batch
      .filter(([id, d]) => /^[\w-]+$/.test(d) && (this.progress.get(id) || {})[d])
      .map(([id, d]) => ({
        updateOne: {
          filter: { loginId: id },
          update: { $set: { ["progress." + d]: this.progress.get(id)[d] } },
        },
      }));
    if (ops.length) await SoopAccount.bulkWrite(ops, { ordered: false });
  }

  // ---- campaigns ----------------------------------------------------------

  // The list is the same for every account, so one login reads it for all.
  // Rotate the reader so a single dead login cannot blind the farm.
  async _scan() {
    const eligible = (await this._accounts()).filter(views.canFarm).map((a) => a.loginId);
    if (!eligible.length) throw new Error("Import a logged-in account first");
    const start = this.scanCursor++ % eligible.length;
    const order = [...eligible.slice(start), ...eligible.slice(0, start)].slice(0, 3);
    let lastErr;
    let partial = null;
    for (const id of order) {
      try {
        const rows = await (await this.ensureClient(id)).campaignsAll();
        // A list one login could not read whole is asked for again through the
        // next: a lost request is not SOOP's state, and the next scan is a
        // minute away. Of the short results, one that read the running list
        // is kept over one that did not.
        if (!rows.unread || !rows.unread.length) return rows;
        if (!partial || (partial.unread.includes("progress") && !rows.unread.includes("progress"))) partial = rows;
      } catch (e) {
        lastErr = e;
        if (isAuthError(e)) this.health.check(id).catch(() => {});
      }
    }
    if (partial) return partial;
    throw lastErr;
  }

  // The store does not cache a failed scan, so without this every idle session
  // would retry a broken egress on its own schedule.
  async listCampaigns(force = false) {
    const f = this.scanFailure;
    // A failure on the egress that was left says nothing about the new one.
    const epoch = this.egressEpoch();
    if (!force && f && f.epoch === epoch && this.clock.now() - f.at < SCAN_FAIL_COOLDOWN_MS) throw f.error;
    try {
      const list = await this.store.list({ scan: () => this._scan(), force });
      this.scanFailure = null;
      return list;
    } catch (error) {
      this.scanFailure = { at: this.clock.now(), error, epoch };
      throw error;
    }
  }

  // What a bot may farm: everything SOOP lists now, plus remembered campaigns
  // it has dropped from its list while their window is open. SOOP delists
  // events before and during broadcasts (Delta Force Day 1 vanished from the
  // list 17 hours before its start on 2026-10-08), and a bot that only read the
  // current list would sleep through them. A delisted campaign has no live
  // flag, so the worker simply tries its channels.
  async farmable() {
    await this.listCampaigns();
    const now = this.clock.now();
    const open = (c) => {
      const start = c.startAt ? new Date(c.startAt).getTime() : null;
      const end = c.endAt ? new Date(c.endAt).getTime() : null;
      return start != null && end != null && start - 120000 <= now && now <= end;
    };
    return this.store.all().filter((c) => c.filter !== "unlisted" || open(c));
  }

  async campaignsView({ force = false } = {}) {
    // A failed scan is reported through `scan`, next to whatever is remembered;
    // a farm with no account yet simply has nothing to list.
    // The panel never waits on SOOP when something is already remembered: it
    // gets that at once, and a stale list is refreshed in the background.
    let failure = null;
    const last = this.store.lastScan();
    const age = last && last.at ? this.clock.now() - new Date(last.at).getTime() : Infinity;
    if (force || !this.store.all().length) {
      await this.listCampaigns(force).catch((e) => (failure = e));
    } else if (age > PAGE_SCAN_MS) {
      this.listCampaigns().catch(() => {});
    }
    const all = this.store.all();
    const botIds = new Map();
    for (const bot of this.bots.values()) {
      if (!bot.active) continue;
      for (const c of all) {
        const hit =
          bot.mode === "campaign"
            ? String(c.dropsIdx) === String(bot.dropsIdx)
            : takes(bot, c);
        if (hit) botIds.set(c.dropsIdx, [...(botIds.get(c.dropsIdx) || []), bot.id]);
      }
    }
    return {
      campaigns: all.map((c) => ({ ...c, botIds: botIds.get(c.dropsIdx) || [] })),
      games: this.store.games(),
      scan: this._scanView(failure),
    };
  }

  // When the campaign list was last read, in words the panel can show as is.
  _scanView(failure = null) {
    const last = this.store.lastScan();
    const f = failure || (this.scanFailure && this.scanFailure.error) || null;
    if (!f) return last.ok ? last : { ...last, error: last.error ? "The campaign list could not be read" : null };
    return { ...last, ok: false, error: plainMessage(f) };
  }

  renameGame(gameNo, name) {
    return this.store.setGameName(String(gameNo), String(name).trim());
  }

  setTranslation(source, english) {
    return this.store.setTranslation(String(source), String(english).trim());
  }

  // ---- sessions -----------------------------------------------------------

  _startSession(id, bot) {
    if (this.sessions.has(id)) return false;
    const s = {
      id,
      botId: bot.id,
      ctrl: new AbortController(),
      view: {
        state: "starting", detail: "Starting", dropsIdx: null, title: null, channel: null,
        minutes: 0, goal: null, since: new Date(), lastEventAt: null, credited: null,
      },
    };
    const use = this._laneUse();
    s.lane = this.lanes.place(id, { main: use.main.watching, overflow: use.overflow.watching });
    this.sessions.set(id, s);
    this.sleep.delete(id);
    s.promise = this._run(s, bot).catch((err) => {
      console.error("[soop] session crashed:", id, err.message);
      if (this.sessions.get(id) === s) this.sessions.delete(id);
    });
    return true;
  }

  // Who is on which connection now, and how it goes there (./soop/egressLanes.js).
  _laneUse(dropsIdx = null) {
    const use = {
      main: { watching: 0, joined: 0, counted: 0 },
      overflow: { watching: 0, joined: 0, counted: 0 },
    };
    for (const { lane, view } of this.sessions.values()) {
      const u = use[lane] || use.main;
      u.watching += 1;
      if (view.state !== "farming") continue;
      u.joined += 1;
      if (view.credited === true && String(view.dropsIdx) === String(dropsIdx)) u.counted += 1;
    }
    return use;
  }

  // A watching account cannot get through, or is not counted. True when it was
  // moved to the other connection, with a client that leaves through it.
  async _laneTrouble(s, kind, dropsIdx) {
    if (!this.lanes.enabled || this.sessions.get(s.id) !== s) return false;
    const move = this.lanes.trouble(s.id, kind, this._laneUse(dropsIdx));
    if (!move) return false;
    s.lane = move.to; // at once: the next account in trouble counts this one there
    try {
      const client = await this._loadClient(s.id);
      if (this.sessions.get(s.id) !== s) return false;
      this.clients.set(s.id, client);
    } catch (err) {
      this.lanes.undo(s.id, move);
      s.lane = move.from;
      console.error("[soop] could not move", s.id, "to the other connection:", err.message);
      return false;
    }
    this.laneNotice.add(move);
    this.activity.add({
      level: "warn",
      kind: "session",
      accountId: s.id,
      botId: s.botId,
      dropsIdx,
      msg:
        `${s.id} moved from the ${move.fromDevice || "first connection"} to the ${move.toDevice || "second connection"}: ` +
        (kind === "flat" ? "SOOP was not counting its minutes" : "it could not keep a connection"),
    });
    return true;
  }

  async _run(s, bot) {
    let out;
    try {
      await this.ensureClient(s.id);
      out = await runSession({
        id: s.id,
        getClient: () => this.clients.get(s.id),
        plan: { mode: bot.mode, dropsIdx: bot.dropsIdx, gameNo: bot.gameNo, target: bot.target, codesOnly: bot.codesOnly, priorityGameNo: bot.priorityGameNo },
        campaigns: () => this.farmable(),
        resolveCampaign: (d) => this.store.get(d),
        progress: this._progressApi(s.id),
        onEvent: (ev) => this._onEvent(s, ev),
        signal: s.ctrl.signal,
        egressEpoch: () => (this.lanes.laneOf(s.id) === "overflow" ? `overflow:${this.lanes.epoch()}` : this.egressEpoch()),
        onTrouble: (kind, dropsIdx) => this._laneTrouble(s, kind, dropsIdx),
        clock: this.clock,
        timings: { parkAfterIdle: PARK_AFTER_IDLE, ...this.timings },
      });
    } catch (e) {
      out = { reason: "error", detail: e.message };
    }
    // Only the session that still owns the slot may clear it: a stopped session
    // that finishes late must not remove the one started after it (v1 bug).
    if (this.sessions.get(s.id) === s) this.sessions.delete(s.id);
    const detail = out.detail || s.endDetail || "";
    // Recorded before anything is awaited, so a wake that lands right after the
    // session ends cannot be overwritten by its sleep note.
    if (out.reason === "idle" && !this.sessions.has(s.id)) this._parked(s, detail);
    await this._flushProgress().catch(() => {});
    if (out.reason === "auth") {
      await this._markDead(s.id, detail);
    } else if (out.reason === "finished" || out.reason === "ended") {
      await this._accountDone(bot, s.id, out.reason, detail);
    } else if (out.reason === "error") {
      this.activity.add({ level: "error", kind: "session", accountId: s.id, botId: bot.id, msg: `${s.id} stopped on an error: ${detail}` });
    }
  }

  // Nothing to farm: the session is gone and so is everything held for the
  // account. The watcher (_wake) starts a new one when something goes live.
  _parked(s, detail) {
    const v = s.view;
    const camp = v.dropsIdx ? this.store.all().find((c) => String(c.dropsIdx) === String(v.dropsIdx)) : null;
    const hold = camp && (camp.live || camp.filter === "unlisted");
    // One reading of the clock, so the cool-down is exact (a tick between two
    // readings made "no cool-down" come out as 1 ms).
    const t = this.clock.now();
    let cool = 0;
    if (hold) {
      cool = this._startWindow(camp, t)
        ? this.timings.parkCooldownStartMs ?? PARK_COOLDOWN_START_MS
        : this.timings.parkCooldownMs ?? PARK_COOLDOWN_MS;
    }
    this.sleep.set(s.id, {
      at: new Date(t),
      detail: detail || "Nothing to farm right now",
      dropsIdx: v.dropsIdx,
      title: v.title,
      goal: v.goal,
      coolUntil: t + cool,
    });
    if (!this.sessions.has(s.id)) this.clients.delete(s.id);
    this.activity.add({ kind: "session", accountId: s.id, botId: s.botId, dropsIdx: v.dropsIdx, msg: `${s.id} went to sleep: ${detail || "nothing to farm"}` });
  }

  // One read of a sleeping account's mission counters per boot, so the panel
  // shows what it already has and finished accounts are not woken for nothing.
  _primeOnce(id) {
    if (this.primed.has(id)) return;
    this.primed.add(id);
    this.primeChain = this.primeChain.then(async () => {
      try {
        const api = this._progressApi(id);
        for (const m of await (await this.ensureClient(id)).missions()) {
          const prev = api.get(m.dropsIdx) || {};
          const minutes = Number(m.minutes) || 0;
          api.set(m.dropsIdx, { minutes, max: Math.max(Number(prev.max) || 0, minutes) });
        }
      } catch (e) {
        if (isAuthError(e)) this.health.check(id).catch(() => {});
      }
      if (!this.sessions.has(id)) this.clients.delete(id);
      await this.clock.sleep(this.timings.primePaceMs ?? PRIME_PACE_MS);
    });
  }

  _onEvent(s, ev) {
    if (this.sessions.get(s.id) !== s) return; // a replaced session's late events
    const v = s.view;
    v.lastEventAt = ev.at;
    const where = { accountId: s.id, botId: s.botId, dropsIdx: ev.dropsIdx || v.dropsIdx || null };
    if (ev.k === "state") {
      const changed = ev.state !== v.state || ev.detail !== v.detail;
      Object.assign(v, {
        state: ev.state,
        detail: ev.detail,
        dropsIdx: ev.dropsIdx ?? null,
        title: ev.title ?? null,
        channel: ev.state === "farming" || ev.state === "starting" ? ev.channel || null : null,
        // Minutes belong to a campaign: when the event carries none, show what
        // this account has on THAT campaign, never the previous one's count.
        minutes: ev.minutes ?? this._minutesOn(s.id, ev.dropsIdx),
        goal: ev.goal ?? null,
        credited: ev.credited ?? null,
      });
      if (changed) {
        this.activity.add({ ...where, level: ev.state === "backoff" || ev.error ? "warn" : "info", kind: "session", msg: `${s.id}: ${ev.detail}` });
      }
      if (ev.state === "farming" && !s.proved) {
        s.proved = true;
        this._provedWorking(s.id).catch(() => {});
      }
    } else if (ev.k === "step") {
      this.activity.add({ ...where, kind: "step", msg: `${s.id} reached the ${ev.step} min step of ${ev.title}` });
      this._inventorySoon(s.id);
    } else if (ev.k === "campaign-done") {
      this.activity.add({ ...where, kind: "done", msg: `${s.id} finished ${ev.title} (${ev.minutes}/${ev.goal} min)` });
      this._inventorySoon(s.id);
    } else if (ev.k === "switch") {
      this.activity.add({ ...where, kind: "switch", msg: `${s.id} left ${ev.from} for ${ev.title} — the priority game went live` });
    } else if (ev.k === "error") {
      v.state = "error";
      v.detail = ev.msg;
    } else if (ev.k === "end") {
      s.endDetail = ev.detail;
    }
  }

  _minutesOn(id, dropsIdx) {
    const p = dropsIdx ? (this.progress.get(id) || {})[String(dropsIdx)] : null;
    return p ? Number(p.minutes) || 0 : 0;
  }

  // A reward should have landed a little after a step: read that inventory and
  // claim what is new. When nothing new was there yet, or the read failed,
  // look again — twice at most.
  _inventorySoon(id, attempt = 0) {
    if (!this.autoInventory) return;
    const pending = this.invTimers.get(id);
    if (pending) {
      // Already waiting for the first look: this step is covered by it. Waiting
      // for a later look, a new step starts the chain over — its reward has
      // not been handed out yet, and that look could come too early for it.
      if (attempt > 0 || pending.attempt === 0) return;
      clearTimeout(pending.timer);
    }
    const wait = attempt
      ? this.timings.inventoryRetryMs ?? INVENTORY_RETRY_MS
      : this.timings.inventoryAfterStepMs ?? INVENTORY_AFTER_STEP_MS;
    const timer = setTimeout(() => {
      this.invTimers.delete(id);
      this._readAndClaim(id, { last: attempt >= INVENTORY_RETRIES })
        .then((again) => {
          if (again && attempt < INVENTORY_RETRIES && !this.invTimers.has(id)) this._inventorySoon(id, attempt + 1);
        })
        .catch(() => {});
    }, wait);
    if (timer.unref) timer.unref();
    this.invTimers.set(id, { timer, attempt });
  }

  // One account's inventory read, and its new codes claimed. Through the
  // claimer's queue, which works on one account at a time: every account of a
  // bot reaches a step in the same minute, and thirty inventories read at once
  // is a burst from one address. Switched off, the claimer does nothing at
  // all, so the plain read of before stays: once, one account after the
  // other — and not through the panel's batch, whose progress and list of
  // failures are those of the Sync somebody last asked for.
  // -> true when it is worth looking again.
  async _readAndClaim(id, { last = false } = {}) {
    if (!this.autoClaim.status().enabled) {
      const { inventory } = this;
      this.plainReads = this.plainReads.then(() => inventory.syncAccount(id)).catch(() => {});
      return false;
    }
    const out = await this.autoClaim.account(id, { sync: true });
    if (out.skipped || out.error === "auth") return false; // nothing a second look would change
    if (out.error) {
      // The last look, and its inventory still not read: the sweep reads it next.
      if (last && !out.synced) console.log(`[soop] ${id}: no look at its rewards after a step (${out.error}) - left to the next sweep`);
      return true; // the read may not have happened at all
    }
    return !out.added && !out.claimed && !out.read; // nothing new was there yet
  }

  // One line in the process log per sweep: the only trace of a sweep that had
  // nothing to do, and the first place to look when asked "is it claiming?".
  // A sweep the tunnel cut short is run again soon, not at the next interval.
  async _claimSweep() {
    const s = await this.autoClaim.sweep();
    console.log(
      `[soop] claim sweep: ${s.accounts} login(s) read, ${s.added} new item(s), ${s.claimed} claimed, ${s.read} read back, ${s.failed} refused` +
        (s.unread ? `, ${s.unread} got no answer` : "") +
        (s.stopped ? ` — stopped: ${s.stopped}` : ""),
    );
    this.claimView = { at: 0, value: this.claimView.value };
    if (s.stopped === "egress" || s.stopped === "error") this._claimSweepIn(this.timings.claimSweepRetryMs ?? CLAIM_SWEEP_RETRY_MS);
    return s;
  }

  _claimSweepIn(ms) {
    clearTimeout(this.claimTimer);
    this.claimTimer = setTimeout(() => {
      this._claimSweep().catch((err) => console.error("[soop] claim sweep failed:", err.message));
    }, ms);
    if (this.claimTimer.unref) this.claimTimer.unref();
  }

  // Codes waiting where nothing can claim them, for the alerts. Asked of the
  // database at most once a minute, however often the panel polls.
  async _claimsWaiting() {
    const c = this.claimView;
    if (c.value && this.clock.now() - c.at < CLAIM_VIEW_MS) return c.value;
    const value = await this.autoClaim.waiting().catch(() => c.value);
    this.claimView = { at: this.clock.now(), value };
    return value;
  }

  async _stopSession(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.view.state = "stopping";
    s.view.detail = "Stopping";
    s.ctrl.abort();
    // Waits are interruptible, so this is normally instant; an in-flight SOOP
    // request can take up to its timeout, and the slot is freed regardless.
    await Promise.race([s.promise, sleep(3000)]);
    if (this.sessions.get(id) === s) this.sessions.delete(id);
    return true;
  }

  // ---- state for the panel ------------------------------------------------

  _viewCtx(accounts) {
    const all = this.store.all();
    const camps = new Map(all.map((c) => [String(c.dropsIdx), c]));
    const titles = new Map(all.map((c) => [String(c.dropsIdx), c.title]));
    const games = new Map(this.store.games().map((g) => [String(g.gameNo), g.name]));
    return {
      sessions: this.sessions,
      accountsById: new Map(accounts.map((a) => [a.loginId, a])),
      progress: this.progress,
      campaignTitle: (d) => titles.get(String(d)) || null,
      campaignGoal: (d, target) => (camps.has(String(d)) ? goalOf(camps.get(String(d)), target) : null),
      gameName: (g) => games.get(String(g)) || "Game #" + g,
    };
  }

  // The §11 Bot shape for one bot (what create / update hand back).
  async _viewBot(bot) {
    return views.botView(bot, this._viewCtx(await this._accounts()));
  }

  async stateView() {
    const accounts = await this._accounts();
    const active = [...this.bots.values()].filter((b) => b.active);
    const botOf = (id) => (active.find((b) => b.accountIds.includes(id)) || {}).id;
    const ctx = this._viewCtx(accounts);
    const bots = [...this.bots.values()]
      .map((b) => views.botView(b, ctx))
      .sort((a, b) => b.active - a.active || new Date(b.startedAt || 0) - new Date(a.startedAt || 0));
    const geo = sharedGeo().peek();
    const egress = views.egressView(getTransport(), (geo && geo.cc) || this.egressCountry);
    const scan = this._scanView();
    const inv = this.inventory.status();
    const claims = await this._claimsWaiting();
    const use = this._laneUse();
    return {
      now: new Date(this.clock.now()).toISOString(),
      started: this.started,
      egress,
      egressAlt: this.egressRouter.describe(),
      egressLanes: this.lanes.describe({ main: use.main.watching, overflow: use.overflow.watching }),
      totals: views.totalsView(accounts, this.sessions, bots, (id) => !!botOf(id)),
      accounts: accounts.map((a) => {
        const z = this.sleep.get(a.loginId);
        return views.accountView(a, {
          session: this.sessions.get(a.loginId),
          botId: botOf(a.loginId),
          sleep: z || { detail: "Sleeping — checking what there is to farm" },
          minutes: z ? this._minutesOn(a.loginId, z.dropsIdx) : 0,
        });
      }),
      bots,
      alerts: views.alertsView({ egress, accounts, sessions: this.sessions, scan, inventoryTotals: this.invTotals, claims, now: this.clock.now() }),
      scan,
      inventory: { running: inv.running, done: inv.done, total: inv.total, lastAt: inv.lastAt },
      autoClaim: {
        ...this.autoClaim.status(),
        waiting: claims ? claims.stuck.rewards : 0,
        failing: claims ? claims.failed.rewards : 0,
        overdue: claims ? claims.overdue.rewards : 0,
      },
      metrics: this.metrics.view([...this.sessions.values()].filter((s) => s.view.state === "farming").length),
    };
  }
}

Object.assign(SoopFarm.prototype, require("./soop/farmBots"));

module.exports = new SoopFarm();
