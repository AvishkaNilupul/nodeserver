const { closeRecycledCycles } = require("../utils/noclaimLedgerCycle");
const express = require("express");

const { requireSuperadmin } = require("../middleware/auth");
const AvailableAccount = require("../models/AvailableAccount");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const MarketplaceListing = require("../models/MarketplaceListing");
const UnclaimedAccount = require("../models/UnclaimedAccount");
const dropScanner = require("../utils/dropScanner");
const hosts = require("../utils/botHosts");
const fleetIntegrity = require("../utils/fleetIntegrity");
const { isStockNote } = require("../utils/poolStock");
const settings = require("../utils/settings");
const twitchInventory = require("../utils/twitchInventory");
const { normGame } = require("../utils/gameLabel");
const { recordPoolUsage } = require("../utils/poolUsageLog");
const { recordAutoFarmEvent } = require("../utils/autoFarmEventLog");
const { spentAccountEligibility, isFarmSpentNote } = require("../utils/spentAccountEligibility");
const { MARKET_CLAIM_TAGS } = require("../utils/marketClaimTags");

const router = express.Router();
const DAY_MS = 86400000;
const RECYCLE_BATCH = 20;
// Only these persisted scan statuses prove the buyer took the account over. A
// transient "already being scanned" / "Account not found" / timeout / network
// "error" must NEVER brand a healthy account — the continuous scanner runs
// against these same logins, so a scan collision is expected, not a dead token.
const DEAD_TOKEN_STATUSES = new Set(["token_invalid", "suspended"]);

// The standalone no-claim bots farm pool accounts directly (no BotAccount row),
// so a no-claim-spent account has nothing to rescan with except its own token.
// The fresh check goes out from the no-claim farm's own host (.env
// NOCLAIM_HOST_ID), the egress these accounts farmed on. It was hard-wired to
// the Pi until 2026-12-17; the farm left the Pi long before, and the Pi is gone
// (owner: "the Pi cannot work").
function resolveNoclaimScanHost() {
  const id = require("../utils/noclaimHost").HOST_ID;
  const host = hosts.resolveHost(id);
  if (!host) {
    const e = new Error('No-claim host "' + id + '" is not configured.');
    e.status = 503;
    throw e;
  }
  return host;
}

function deliveredAt(drop) {
  return drop.soldAt || drop.awardedAt || drop.firstSeenAt || drop.updatedAt || drop.lastSeenAt || null;
}

function liveStock(rows, headerIds, ledgers, reservations) {
  const logins = new Set(uniqueLower(reservations));
  const ids = new Set(uniqueLower(headerIds));
  const add = (login, id) => {
    for (const key of uniqueLower(String(login || "").split(/[\s,]+/))) logins.add(key);
    if (id) ids.add(String(id).trim().toLowerCase());
  };
  for (const row of rows) {
    // Claim-at-sale offers stay active across many deliveries. Their history
    // cannot cancel an independent header, vault unit or ledger reservation.
    add(row.accountLogin, row.accountId);
    for (const unit of row.units || []) {
      if (!unit.deliveredAt) add(unit.login, unit.accountId);
    }
  }
  for (const ledger of ledgers) add(ledger.loginLower || ledger.login, ledger.poolAccountId);
  return { logins, ids };
}

// One document per login carrying the drop facts the eligibility rule needs.
// `logins` scopes the scan to a handful of accounts for the recycle path; left
// out, it rolls up the whole archive.
//
// Bucket to one row per (login, game, buyer, connected, sold) FIRST, then roll
// the buckets up per login. A single-stage $addToSet carried each drop's four
// timestamps inside the set element, so almost nothing deduplicated and the
// group shipped back roughly one object per drop — which is what made this page
// take over a minute against Atlas (the bound here is bytes returned, not query
// time).
function dropRollupPipeline(logins) {
  const buyerLower = { $toLower: { $ifNull: ["$soldToUsername", ""] } };
  const deliveryDate = {
    $ifNull: [
      "$soldAt",
      {
        $ifNull: [
          "$awardedAt",
          { $ifNull: ["$firstSeenAt", "$updatedAt"] },
        ],
      },
    ],
  };
  return [
    ...(logins ? [{ $match: { login: { $in: logins } } }] : []),
    {
      $group: {
        _id: {
          login: { $toLower: "$login" },
          game: { $ifNull: ["$game", ""] },
          buyer: buyerLower,
          connected: { $eq: ["$connected", true] },
          sold: { $ne: [{ $ifNull: ["$soldAt", null] }, null] },
        },
        n: { $sum: 1 },
        newestAt: { $max: deliveryDate },
        buyerLabel: { $first: { $ifNull: ["$soldToUsername", ""] } },
      },
    },
    {
      // A reservation tag means "attached to a live listing", not "sold to
      // someone" — so only a buyer-tagged reservation counts as delivered.
      $set: { realSale: { $and: ["$_id.sold", { $not: [{ $in: ["$_id.buyer", MARKET_CLAIM_TAGS] }] }] } },
    },
    { $set: { delivered: { $or: ["$_id.connected", "$realSale"] } } },
    {
      $group: {
        _id: "$_id.login",
        available: {
          $sum: { $cond: [{ $and: [{ $not: ["$_id.connected"] }, { $not: ["$_id.sold"] }] }, "$n", 0] },
        },
        delivered: { $sum: { $cond: ["$delivered", "$n", 0] } },
        soldUnconnected: {
          $sum: { $cond: [{ $and: [{ $not: ["$_id.connected"] }, "$realSale"] }, "$n", 0] },
        },
        newestDeliveredAt: { $max: { $cond: ["$delivered", "$newestAt", null] } },
        soldDetails: {
          $push: {
            $cond: [
              { $and: ["$delivered", { $ne: ["$_id.game", ""] }] },
              {
                game: "$_id.game",
                connected: "$_id.connected",
                soldToUsername: "$buyerLabel",
                soldAt: "$newestAt",
              },
              null,
            ],
          },
        },
      },
    },
    // A login with nothing delivered can never be a spent account, and the two
    // gates that could still have used its counts are unreachable without a
    // delivery: `soldUnconnected` is a subset of `delivered`, and a row that
    // reaches the `available` gate at all got here through `soldGames`, which
    // only the farm engines (which bypass that gate) and a past recycle (which
    // is rejected earlier) ever stamp. Dropping them here is what turns a
    // 4590-row transfer into an 870-row one.
    { $match: { delivered: { $gt: 0 } } },
  ];
}

function uniqueLower(values) {
  return [...new Set(values.map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))];
}

// Every record that can hold a live sale: the marketplace listing rows and the
// unclaimed engine's ledger. Always read fresh — for a farm-spent account this
// is the ONLY thing standing between still-purchasable stock and the farmer
// taking it back, so it must never come from a cached snapshot.
async function loadLiveStock() {
  const stock = await Promise.all([
    MarketplaceListing.find(
      { status: "active" },
      { accountLogin: 1, accountId: 1, "units.login": 1, "units.accountId": 1, "units.deliveredAt": 1 },
    ).lean(),
    // A direct account attachment survives until sold, even with no login.
    MarketplaceListing.distinct("accountId", { status: { $ne: "sold" }, accountId: { $gt: "" } }),
    UnclaimedAccount.find(
      { cycleClosedAt: null, $or: [
        { status: { $in: ["listed", "manual"] } },
        // Owner claims switch to sold BEFORE delivery.
        { status: "sold", manualListing: { $gt: "" }, manualDeliveredAt: null },
      ] },
      { loginLower: 1, login: 1, poolAccountId: 1 },
    ).lean(),
    // The archive rollup drops reservation-only logins. A farm handoff
    // can still have one of these holds, even without any delivered drops.
    DropLog.distinct("login", { soldAt: { $ne: null }, soldToUsername: { $in: MARKET_CLAIM_TAGS } }),
  ]);
  return liveStock(...stock);
}

// BotAccount.login is stored in the account's own casing (661 of 4692 on prod
// carry capitals), so an $in against lowercase logins would silently miss them
// — and a missed bot row reads as "not deployed", which is exactly the way this
// page must never be wrong. The lowercase compare therefore happens server-side.
function loadBots(loginsLower) {
  return BotAccount.aggregate([
    { $match: { login: { $ne: "" } } },
    { $set: { loginLower: { $toLower: "$login" } } },
    { $match: { loginLower: { $in: loginsLower } } },
    { $project: { login: 1, configFile: 1, lastScanStatus: 1, lastScanAt: 1 } },
  ]);
}

// Keep tokens out of the list snapshot. Only the scoped recycle gather needs
// them to check deployment and perform the standalone rescan.
const POOL_FIELDS = {
  username: 1,
  usernameLower: 1,
  status: 1,
  claimedAt: 1,
  claimedNote: 1,
  soldGames: 1,
  lastCheckStatus: 1,
  listed: 1,
  // A hand sale needs operator review. The recycle click clears this flag.
  manualSold: 1,
};

// Pass `logins` to gather just those accounts — the recycle paths do, so a
// write never pays for a full-archive scan (and gets a fresher read than the
// bulk snapshot could give it). Without it, every spent account is gathered.
//
// The shape matters: the old version pulled ALL 3235 pool rows and ALL 4692 bot
// rows and matched DropLog against a 4801-name $in, to end up rendering ~800
// rows. Now the archive rollup names its own candidates first and only those
// rows are fetched.
async function gatherSpentAccounts(options = {}) {
  const scope = Array.isArray(options.logins) ? uniqueLower(options.logins) : null;
  const poolFields = options.autoHistory === true ? { ...POOL_FIELDS, lastRecycledAt: 1 } : POOL_FIELDS;
  let pool;
  let dropRows;
  let botRows;
  let stock;
  let candidates;

  if (scope) {
    if (!scope.length) return [];
    // Pool first, only to learn each account's own casing: 210 archive logins
    // carry capitals and DropLog.login stores them exactly as the pool does.
    pool = await AvailableAccount.find(
      { status: { $in: ["claimed", "available"] }, usernameLower: { $in: scope } },
      { ...poolFields, clientSecret: 1 },
    ).lean();
    const variants = [...new Set([...scope, ...pool.map((row) => row.username).filter(Boolean)])];
    candidates = scope;
    [dropRows, botRows, stock] = await Promise.all([
      DropLog.aggregate(dropRollupPipeline(variants)),
      loadBots(scope),
      loadLiveStock(),
    ]);
  } else {
    let soldGameLogins;
    [dropRows, soldGameLogins, stock] = await Promise.all([
      DropLog.aggregate(dropRollupPipeline(null)),
      // The other half of the final filter: a farm engine can stamp soldGames on
      // an account that never entered the drop archive at all.
      AvailableAccount.distinct("usernameLower", { "soldGames.0": { $exists: true } }),
      loadLiveStock(),
    ]);
    candidates = uniqueLower([...dropRows.map((row) => row._id), ...soldGameLogins]);
    if (!candidates.length) return [];
    [pool, botRows] = await Promise.all([
      AvailableAccount.find(
        { status: { $in: ["claimed", "available"] }, usernameLower: { $in: candidates } },
        poolFields,
      ).lean(),
      loadBots(candidates),
    ]);
  }

  const dropAggBy = new Map(dropRows.map((row) => [row._id, row]));
  const botsBy = new Map();
  for (const bot of botRows) {
    const key = String(bot.login || "").toLowerCase();
    if (!botsBy.has(key)) botsBy.set(key, []);
    botsBy.get(key).push(bot);
  }
  const poolKeys = new Set(pool.map((account) => String(account.usernameLower || account.username || "").toLowerCase()));
  const accounts = [
    ...pool,
    ...botRows
      .filter((bot) => !poolKeys.has(String(bot.login || "").toLowerCase()))
      .filter((bot, index, rows) => rows.findIndex((other) => String(other.login || "").toLowerCase() === String(bot.login || "").toLowerCase()) === index)
      .map((bot) => ({ username: bot.login, usernameLower: String(bot.login || "").toLowerCase(), status: "needs_pool_import", claimedNote: "", soldGames: [], lastCheckStatus: bot.lastScanStatus || "", listed: false, manualSold: false, _id: null })),
  ];
  const cooldownDays = Number(settings.getAutoFarm().recycleCooldownDays) || 14;
  const now = Date.now();

  return accounts.map((account) => {
    const key = String(account.usernameLower || account.username || "").toLowerCase();
    const agg = dropAggBy.get(key) || {};
    const delivered = (agg.soldDetails || []).filter(Boolean);
    const available = Number(agg.available) || 0;
    const deliveredCount = Number(agg.delivered) || 0;
    const soldUnconnectedCount = Number(agg.soldUnconnected) || 0;
    const detailByGame = new Map();
    for (const drop of delivered.filter((item) => item.game)) {
      const gameKey = normGame(drop.game);
      const buyer = drop.connected && !drop.soldToUsername ? "connected" : (drop.soldToUsername || "manual");
      const detailKey = gameKey + "|" + buyer;
      const existing = detailByGame.get(detailKey);
      const at = deliveredAt(drop);
      if (!existing || (at && new Date(at) > new Date(existing.soldAt || 0))) {
        detailByGame.set(detailKey, { game: drop.game, gameKey, buyer, soldAt: at, connected: drop.connected === true });
      }
    }
    const soldDetails = [...detailByGame.values()];
    const newestDeliveredAt = agg.newestDeliveredAt || null;
    const bots = botsBy.get(key) || [];
    const deployed = bots.some((bot) => !!bot.configFile);
    const bot = bots.slice().sort((a, b) => {
      const aScore = (a.configFile ? 4 : 0) + (a.lastScanStatus === "ok" ? 2 : 0) + (a.lastScanAt ? 1 : 0);
      const bScore = (b.configFile ? 4 : 0) + (b.lastScanStatus === "ok" ? 2 : 0) + (b.lastScanAt ? 1 : 0);
      return bScore - aScore;
    })[0] || null;
    // On sale by ANY of the three records that can hold it: a marketplace
    // listing row, the unclaimed engine's live ledger, or the engine-owned
    // `listed` flag on the pool row itself. Farm-spent accounts skip the
    // DropLog stock gate, so this is the only thing standing between a
    // still-purchasable account and the farmer taking it back.
    // Listings can name either the pool row or a managed BotAccount.
    const onSale = account.listed === true || isStockNote(account.claimedNote) ||
      stock.logins.has(key) || stock.ids.has(String(account._id)) ||
      bots.some((b) => stock.ids.has(String(b._id)));
    const facts = {
      claimedNote: account.claimedNote,
      farmSpent: isFarmSpentNote(account.claimedNote),
      availableDrops: available,
      deliveredDrops: deliveredCount,
      soldUnconnectedDrops: soldUnconnectedCount,
      onActiveListing: onSale,
      deployed,
      manualSold: account.manualSold === true,
      newestDeliveredAt,
      cooldownDays,
      now,
    };
    const eligibility = spentAccountEligibility(facts);
    if (account.status !== "claimed" && eligibility.recyclable) {
      eligibility.recyclable = false;
      eligibility.reason = account.status === "needs_pool_import"
        ? "needs pool import — out of scope v1"
        : "already available in the pool";
    }
    // A farm-spent account never had a BotAccount — the standalone no-claim
    // bots farm pool rows directly — so recycle verifies its stored token
    // against Twitch instead. Demanding a BotAccount here contradicted that
    // path and is what kept those accounts un-recyclable in practice.
    if (!bot && !facts.farmSpent && eligibility.recyclable) {
      eligibility.recyclable = false;
      eligibility.reason = "no BotAccount available for a fresh rescan";
    }
    // An already-dead token can never pass the recycle-time rescan, so don't
    // dangle it as "ready" — the operator would click and just get branded.
    const resolvedStatus = (bot && bot.lastScanStatus) || account.lastCheckStatus || "";
    if (eligibility.recyclable && DEAD_TOKEN_STATUSES.has(resolvedStatus)) {
      eligibility.recyclable = false;
      eligibility.reason = "token " + resolvedStatus + " — reclaimed by buyer, cannot recycle";
    }
    const cooldownAt = newestDeliveredAt ? new Date(new Date(newestDeliveredAt).getTime() + cooldownDays * DAY_MS) : null;
    const daysLeft = cooldownAt ? Math.max(0, Math.ceil((cooldownAt.getTime() - now) / DAY_MS)) : null;
    return {
      id: account._id,
      username: account.username,
      status: account.status,
      soldGames: Array.isArray(account.soldGames) ? account.soldGames : [],
      soldDetails,
      cooldownDays,
      cooldownPassed: eligibility.cooldownPassed,
      daysLeft,
      recyclable: eligibility.recyclable,
      reason: eligibility.reason,
      deployed,
      listed: onSale,
      rented: /^rented to/i.test(String(account.claimedNote || "")),
      manualSold: account.manualSold === true,
      inBotConfig: /^deployed to /i.test(String(account.claimedNote || "")),
      lastCheckStatus: (bot && bot.lastScanStatus) || account.lastCheckStatus || "",
      lastScanAt: (bot && bot.lastScanAt) || null,
      botId: bot ? bot._id : null,
      outOfScope: !account._id,
      // Only a blocker when there is no stored token to fall back on.
      needsBotRescan: !bot && !facts.farmSpent,
      _pool: account._id ? account : null,
      _facts: facts,
    };
  }).filter((row) => row._facts.deliveredDrops > 0 || row.soldGames.length > 0);
}

function publicRow(row) {
  const { _pool, _facts, botId, ...safe } = row;
  return safe;
}

// A full gather is ~9s of Atlas transfer even after the narrowing, and this is
// a manual review queue whose contents only change when someone recycles or a
// farm engine stamps a pool row. So the list serves a short-lived snapshot and
// the page's Refresh button (?fresh=1) forces a new one; a recycle drops it.
// The write paths never read this — they run their own scoped, fresh gather.
const LIST_TTL_MS = 60000;
let snapshot = null; // { at, rows }
let inFlight = null;

function invalidateListSnapshot() {
  snapshot = null;
  require("../utils/recycleLifecycle").invalidate();
}

function listSnapshot(force) {
  if (!force && snapshot && Date.now() - snapshot.at < LIST_TTL_MS) return Promise.resolve(snapshot);
  // Concurrent callers (two tabs, or a reload mid-gather) share one gather
  // rather than each paying for their own.
  if (!inFlight) {
    inFlight = gatherSpentAccounts()
      .then((rows) => {
        snapshot = { at: Date.now(), rows };
        return snapshot;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

// Pure matcher: pick the row for a {login} or {id} body out of an existing
// gatherSpentAccounts() snapshot. No DB access, so a bulk request can match
// every requested account against ONE gather.
function matchRow(rows, body) {
  const id = body && body.id != null && String(body.id) !== "" ? String(body.id) : null;
  const loginLower = String((body && body.login) || "").trim().toLowerCase();
  if (!id && !loginLower) return null;
  return (
    rows.find((row) => {
      if (!row._pool) return false;
      return (
        (id && String(row._pool._id) === id) ||
        (loginLower && row._pool.usernameLower === loginLower)
      );
    }) || null
  );
}

// Bind the write to the identity and claim checked before the live rescan.
// A new tenant or listing must not lose the account during a bulk request.
function recycleFilter(pool) {
  return {
    _id: pool._id, status: "claimed", clientSecret: pool.clientSecret,
    claimedAt: pool.claimedAt ?? null, claimedNote: pool.claimedNote ?? null,
    manualSold: pool.manualSold ?? null, listed: { $ne: true },
  };
}

async function recycleRow(row, homes, options = {}) {
  const actor = options.actor || "spent-accounts";
  if (!row) {
    return { login: "", recycled: false, status: "not_found", reason: "spent account not found" };
  }
  const login = row.username;
  if (row.recyclable) {
    const secret = String(row._pool.clientSecret || "").trim();
    let reason;
    if (!secret) reason = "no stored token to check bot configs";
    else if (!homes) reason = "could not verify all bot configs — host or config unreadable, retry later";
    else if (homes.has(secret)) reason = "still in a bot config (including disabled or personal entries)";
    else if (homes.logins && homes.logins.has(String(login || "").toLowerCase())) {
      reason = "has a bot record on a host checked from server records";
    }
    // `code` lets a sweep stop at once: no account can pass while homes are unreadable.
    if (reason) return { login, recycled: false, status: "not_eligible", reason, ...(homes ? {} : { code: "bot_homes_unreadable" }) };
  }
  if (row.outOfScope || !row.botId) {
    // A no-claim-spent account has no BotAccount to rescan with, but its pool
    // row carries the token it farmed on — verify that token directly instead
    // of refusing it. Everything else (eligibility, guarded update) is shared.
    if (row._facts && row._facts.farmSpent && row._pool) {
      if (!row.recyclable) {
        return { login, recycled: false, status: "not_eligible", reason: row.reason || "not eligible" };
      }
      return recycleFarmSpentRow(row, options);
    }
    return { login, recycled: false, status: "out_of_scope", reason: "needs pool import — no BotAccount to rescan" };
  }
  if (!row.recyclable) {
    return { login, recycled: false, status: "not_eligible", reason: row.reason || "not eligible" };
  }
  let scanResult = null;
  try {
    scanResult = options.actor
      ? await dropScanner.scanAccountNow(row.botId, { actor: options.actor })
      : await dropScanner.scanAccountNow(row.botId);
  } catch {
    // Treated as "could not verify" below — never as a dead token.
  }
  const fresh = await BotAccount.findById(row.botId, { lastScanStatus: 1 }).lean();
  const status = fresh && fresh.lastScanStatus;
  // Recycle only on a positive, fresh "token still works" signal.
  const healthy = !!scanResult && scanResult.ok === true && status === "ok";
  if (options.beforeCommit) {
    // Auto mode only: a hold that appeared during the token check skips this
    // account (lease loss / switch off still throw and end the run).
    const stop = await options.beforeCommit(row);
    if (stop) return stop;
  }
  if (!healthy) {
    if (DEAD_TOKEN_STATUSES.has(status)) {
      // A scan actually reached Twitch and the token is gone/suspended — the
      // buyer reclaimed it. Brand it so it never resurfaces as recyclable.
      await AvailableAccount.updateOne(
        { _id: row._pool._id },
        { $set: { claimedNote: "sold — token reclaimed by buyer" } },
      );
      await recordPoolUsage(row._pool._id, { event: "sold", actor, note: "sold — token reclaimed by buyer" });
      return { login, recycled: false, status: "token_reclaimed", reason: "token reclaimed by buyer" };
    }
    // Transient (mid-scan collision, stale id, timeout, network error). Do NOT
    // brand a healthy account — surface the reason and let the operator retry.
    return {
      login,
      recycled: false,
      status: "rescan_unverified",
      reason: (scanResult && scanResult.error) || "rescan could not confirm the token — try again",
    };
  }
  // Merge with whatever the pool row already excluded (e.g. a no-claim-spent
  // stamp written by the no-claim remove flow) — the derived set alone would
  // drop games that were spent without a DropLog delivery record.
  const derived = [...new Set((row.soldDetails || []).map((detail) => detail.gameKey).filter(Boolean))];
  const prior = Array.isArray(row._pool && row._pool.soldGames) ? row._pool.soldGames : [];
  const soldGames = [...new Set([...prior, ...derived])];
  const update = await AvailableAccount.updateOne(
    recycleFilter(row._pool),
    {
      $set: {
        status: "available",
        claimedAt: null,
        claimedNote: "recycled — spent (never re-farm sold games)",
        soldGames,
        // `manualSold` means "sold, and no operator has reviewed it since" — it
        // is what keeps a sale from flowing back into supply on its own (every
        // claim path excludes it). This click IS the review, so clear it or the
        // account returns to a pool no engine will ever claim from. The sale
        // itself stays on record: soldGames, the pool-usage log and the no-claim
        // spent view all keep it.
        manualSold: false,
        lastRecycledAt: new Date(),
      },
      $inc: { recycleCount: 1 },
    },
  );
  if (!(update.modifiedCount || update.nModified)) {
    return { login, recycled: false, status: "not_eligible", reason: "pool row changed before recycle" };
  }
  const cycleClosure = await closeRecycledCycles(row._pool, actor);
  await recordPoolUsage(row._pool._id, { event: "recycled", actor, note: "recycled — sold games excluded" + (row.manualSold ? ", hand-sold flag cleared" : ""), game: "" });
  await recordAutoFarmEvent({ type: "recycled", count: 1, actor: options.actor || "spentAccountsTab", reason: options.actor ? "automatic recycle" : "manual recycle" });
  return { login, recycled: true, status: "recycled", soldGames, cycleClosure };
}

// Recycle a spent account handed over by one of the standalone farm engines
// (no-claim removal, unclaimed auto-list sale): verify the pool row's own token
// (fresh GQL from the no-claim host), then return it to the pool with the sold games
// excluded — the same end state the managed-bot path produces. A dead/reclaimed
// token is branded so it never resurfaces as recyclable; a transient Twitch
// error is NOT branded (fail closed, let the operator retry).
async function recycleFarmSpentRow(row, options = {}) {
  const actor = options.actor || "spent-accounts";
  const login = row.username;
  const clientSecret = row._pool.clientSecret;
  let healthy = false;
  let tokenDead = false;
  let error = "";
  try {
    const inv = await twitchInventory.fetchInventory(clientSecret, {
      host: resolveNoclaimScanHost(),
    });
    healthy = !!(inv && inv.twitchId);
  } catch (e) {
    if (e && e.code === "token_invalid") tokenDead = true;
    else error = (e && e.message) || String(e);
  }
  if (options.beforeCommit) {
    // Auto mode only: a hold that appeared during the token check skips this
    // account (lease loss / switch off still throw and end the run).
    const stop = await options.beforeCommit(row);
    if (stop) return stop;
  }
  if (tokenDead) {
    await AvailableAccount.updateOne(
      { _id: row._pool._id },
      { $set: { claimedNote: "sold — token reclaimed by buyer" } },
    );
    await recordPoolUsage(row._pool._id, {
      event: "sold",
      actor,
      note: "sold — token reclaimed by buyer",
    });
    return { login, recycled: false, status: "token_reclaimed", reason: "token reclaimed by buyer" };
  }
  if (!healthy) {
    return {
      login,
      recycled: false,
      status: "rescan_unverified",
      reason: error || "rescan could not confirm the token — try again",
    };
  }
  const soldGames = [...new Set((Array.isArray(row._pool.soldGames) ? row._pool.soldGames : []).filter(Boolean))];
  const update = await AvailableAccount.updateOne(
    recycleFilter(row._pool),
    {
      $set: {
        status: "available",
        claimedAt: null,
        claimedNote: "recycled — spent (never re-farm sold games)",
        soldGames,
        // See recycleRow: the operator's click is the review the flag waits for.
        manualSold: false,
        lastRecycledAt: new Date(),
      },
      $inc: { recycleCount: 1 },
    },
  );
  if (!(update.modifiedCount || update.nModified)) {
    return { login, recycled: false, status: "not_eligible", reason: "pool row changed before recycle" };
  }
  const cycleClosure = await closeRecycledCycles(row._pool, actor);
  await recordPoolUsage(row._pool._id, {
    event: "recycled",
    actor,
    note: "recycled — sold games excluded" + (row.manualSold ? ", hand-sold flag cleared" : ""),
    game: "",
  });
  await recordAutoFarmEvent({
    type: "recycled",
    count: 1,
    actor: options.actor || "spentAccountsTab",
    reason: options.actor ? "automatic recycle (farm-spent)" : "manual recycle (farm-spent)",
  });
  return { login, recycled: true, status: "recycled", soldGames, cycleClosure };
}

// Turn whatever the client sent — a login, a pool id, or a mix — into the set
// of lowercase logins the scoped gather needs. Only an id costs a lookup.
async function loginsForBodies(bodies) {
  const ids = bodies.map((body) => body && body.id).filter((id) => id != null && String(id) !== "");
  const byId = ids.length
    ? await AvailableAccount.find({ _id: { $in: ids } }, { usernameLower: 1 }).lean().catch(() => [])
    : [];
  return uniqueLower([
    ...bodies.map((body) => (body && body.login) || ""),
    ...byId.map((row) => row.usernameLower),
  ]);
}

// A renamed managed account can have a configFile under another login. Keep
// that blocker alongside the actual files, even if the mirror and files differ.
async function recycleHomes(rows) {
  const secrets = rows.filter((r) => r.recyclable).map((r) => r._pool.clientSecret).filter(Boolean);
  if (!secrets.length) return null;
  const [homes, deployed] = await Promise.all([
    fleetIntegrity.recycleHomes({ ledgerHosts: settings.getAutoFarm().recycleLedgerHosts }),
    BotAccount.distinct("clientSecret", { clientSecret: { $in: secrets }, configFile: { $gt: "" } }),
  ]);
  for (const secret of deployed) homes.add(secret.trim());
  return homes;
}

// The recycle paths gather ONLY the accounts they are about to touch. That is
// both far cheaper than a full-archive scan and strictly safer than reusing the
// list snapshot: every guard — on an active listing, still deployed, stock left
// to sell — is read at the moment of the write, not up to a minute earlier.
async function recycleBodies(bodies, options = {}) {
  const logins = await loginsForBodies(bodies);
  const rows = logins.length ? await gatherSpentAccounts({ logins }) : [];
  const homes = await recycleHomes(rows).catch(() => null);
  const results = [];
  const autoGuard = options.prepare ? await options.prepare(rows) : null;
  try {
    for (const body of bodies) {
      if (options.shouldStop && options.shouldStop()) break;
      const row = matchRow(rows, body);
      if (options.beforeEach) await options.beforeEach(row);
      const held = autoGuard && autoGuard(row);
      const result = held || (row
        ? await recycleRow(row, homes, options)
        : { login: String((body && body.login) || ""), recycled: false, status: "not_found", reason: "spent account not found" });
      results.push(result);
      if (options.onResult) await options.onResult(result);
    }
  } finally {
    if (results.some((result) => result.recycled)) invalidateListSnapshot();
  }
  return results;
}

// The existing session guard also protects these endpoints. JSON + an exact
// browser Origin check fences the run action against cross-site requests.
function requireRecyclerOrigin(req, res, next) {
  const origin = req.get("origin");
  const expected = req.protocol + "://" + req.get("host");
  if (!req.is("application/json") || origin !== expected || req.get("sec-fetch-site") === "cross-site") {
    // 400, not 403: the page's api() helper reads 401/403 as "logged out".
    return res.status(400).json({ success: false, message: "Same-origin JSON request required" });
  }
  next();
}
router.get("/spent-accounts/lifecycle", requireSuperadmin, async (req, res) => {
  try {
    res.json({ success: true, ...await require("../utils/recycleLifecycle").publicView() });
  } catch {
    res.status(500).json({ success: false, message: "Lifecycle counts unavailable" });
  }
});
// A run can take minutes (paced token checks), longer than the proxy waits for
// a response, so it starts in the background; the page polls /lifecycle.
router.post("/spent-accounts/auto-recycle/run", requireSuperadmin, requireRecyclerOrigin, async (req, res) => {
  try {
    const recycler = require("../utils/autoRecycler");
    const state = recycler.status();
    if (!state.enabled) return res.status(409).json({ success: false, message: "autoFarm.autoRecycle is off" });
    if (state.running) return res.status(409).json({ success: false, message: "A recycle run is already in progress" });
    recycler.tick().catch(() => {});
    res.status(202).json({ success: true, message: "Recycle run started", result: { status: "started" } });
  } catch {
    res.status(500).json({ success: false, message: "Auto-recycle run failed to start" });
  }
});

router.get("/spent-accounts/list", requireSuperadmin, async (req, res) => {
  try {
    const snapshot = await listSnapshot(req.query && String(req.query.fresh || "") === "1");
    res.json({
      success: true,
      accounts: snapshot.rows.map(publicRow),
      gatheredAt: new Date(snapshot.at).toISOString(),
      ageMs: Date.now() - snapshot.at,
      ttlMs: LIST_TTL_MS,
    });
  } catch (err) {
    console.error("spent-accounts list error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post("/spent-accounts/recycle", requireSuperadmin, async (req, res) => {
  try {
    const [result] = await recycleBodies([req.body || {}]);
    const code = result.status === "not_found" ? 404 : (!result.recycled && result.status === "not_eligible" ? 409 : 200);
    res.status(code).json({ success: result.recycled, result });
  } catch (err) {
    console.error("spent-accounts recycle error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post("/spent-accounts/recycle-bulk", requireSuperadmin, async (req, res) => {
  try {
    const values = Array.isArray(req.body) ? req.body : (req.body && (req.body.logins || req.body.accounts));
    const raw = Array.isArray(values) ? values : [];
    // Normalize to {login|id} bodies and drop duplicates so one account is never
    // rescanned twice in a single batch.
    const seen = new Set();
    const unique = [];
    for (const value of raw) {
      const body = typeof value === "string" ? { login: value } : (value || {});
      const hasId = body.id != null && String(body.id) !== "";
      const loginLower = String(body.login || "").trim().toLowerCase();
      if (!hasId && !loginLower) continue;
      const key = hasId ? "id:" + String(body.id) : "login:" + loginLower;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(body);
    }
    if (!unique.length) {
      return res.status(400).json({ success: false, message: "Provide an array of logins or account ids" });
    }
    const capped = unique.length > RECYCLE_BATCH;
    // ONE scoped gather for the whole batch.
    const results = await recycleBodies(unique.slice(0, RECYCLE_BATCH));
    res.json({ success: results.some((result) => result.recycled), results, capped });
  } catch (err) {
    console.error("spent-accounts recycle-bulk error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;
module.exports.gatherSpentAccounts = gatherSpentAccounts;
module.exports.dropRollupPipeline = dropRollupPipeline;
module.exports.matchRow = matchRow;
module.exports.publicRow = publicRow;
module.exports.invalidateListSnapshot = invalidateListSnapshot;

module.exports.recycleRow = recycleRow;
module.exports.recycleFarmSpentRow = recycleFarmSpentRow;

module.exports.recycleBodies = recycleBodies;
module.exports.listSnapshot = listSnapshot;
module.exports.RECYCLE_BATCH = RECYCLE_BATCH;

module.exports.requireRecyclerOrigin = requireRecyclerOrigin;
