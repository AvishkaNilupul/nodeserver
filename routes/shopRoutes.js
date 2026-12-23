const express = require("express");

const { requireAdmin, requireSuperadmin } = require("../middleware/auth");
const DropSet = require("../models/DropSet");
const DropLog = require("../models/DropLog");
const BotAccount = require("../models/BotAccount");
const Purchase = require("../models/Purchase");
const { decrypt } = require("../utils/secretBox");
const { getBalance, adjustBalance } = require("../utils/admins");
const { sendTelegram } = require("../utils/telegram");
const BalanceLog = require("../models/BalanceLog");
const accountState = require("../utils/twitchAccountState");
const {
  AVAILABLE_DROP,
  reserveSetOnAccount,
  releaseAccountsForTag,
  releaseSetForAccounts,
} = require("../utils/dropReservation");

const router = express.Router();

// Bundle items are keyed by the stored, indexed `itemKey` (a normalised
// name|game that the scanner and the startup backfill always populate). We
// match on it directly so these aggregations use the itemKey index instead of
// scanning the whole DropLog collection on every shop request.

function isSuper(req) {
  return req.session?.admin?.role === "superadmin";
}

// Group DropLog by account for a set of item keys, returning every account that
// holds ALL of `keys` together with the per-item copy counts. This stays inside
// DropLog (driven by the itemKey index) and does NOT join botaccounts — the
// sellable/sold/password filtering is done in a second, _id-indexed query so we
// avoid the expensive per-row $lookup + $strLenCP scan the old pipeline did.
async function holdingsForKeys(keys, accountIds = null) {
  if (!keys.length) return [];
  const total = keys.length;
  const guard = require("../utils/soldGameGuard");
  const reuseContext = await guard.stockReuseContext({ itemKey: { $in: keys }, ...AVAILABLE_DROP,
    ...(accountIds ? { account: { $in: accountIds } } : {}) }, { items: keys.map((itemKey) => ({ itemKey })) });
  // Drops already connected/redeemed OR reserved for a set (per-game sold)
  // cannot be delivered again, so they never count as sellable stock.
  const rows = await DropLog.aggregate([
    {
      $match: {
        ...guard.reuseStockMatch(reuseContext),
        itemKey: { $in: keys },
        ...AVAILABLE_DROP,
        ...(accountIds ? { account: { $in: accountIds } } : {}),
      },
    },
    {
      $group: {
        _id: { account: "$account", k: "$itemKey" },
        count: { $sum: "$count" },
      },
    },
    {
      $group: {
        _id: "$_id.account",
        have: { $sum: 1 },
        minCount: { $min: "$count" },
        items: { $push: { k: "$_id.k", count: "$count" } },
      },
    },
    { $match: { have: total } },
  ]);
  if (reuseContext) Object.defineProperty(rows, "reuseContext", { value: reuseContext });
  return rows;
}

function normalizeAccountScope(setOrLogins) {
  const raw = Array.isArray(setOrLogins)
    ? setOrLogins
    : (setOrLogins && setOrLogins.accountScopeLogins) || [];
  return [
    ...new Set(
      raw
        .map((login) =>
          String(login || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ];
}

function normalizeAccountScopeIds(setOrIds) {
  const raw = Array.isArray(setOrIds)
    ? setOrIds
    : (setOrIds && setOrIds.accountScopeIds) || [];
  return [
    ...new Set(
      raw
        .map((id) => String(id || "").trim())
        .filter((id) => /^[a-f0-9]{24}$/i.test(id)),
    ),
  ];
}

async function accountIdsForScope(set) {
  const ids = normalizeAccountScopeIds(set);
  if (ids.length) {
    const accounts = await BotAccount.find(
      { _id: { $in: ids } },
      { _id: 1 },
    ).lean();
    return accounts.map((account) => account._id);
  }
  const scope = normalizeAccountScope(set);
  if (!scope.length) return null;
  const patterns = scope.map(
    (login) =>
      new RegExp("^" + login.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + "$", "i"),
  );
  const accounts = await BotAccount.find(
    { login: { $in: patterns } },
    { _id: 1 },
  ).lean();
  return accounts.map((account) => account._id);
}

// How much still-connectable content each account carries, by account id.
// The buyer receives the WHOLE account and can click "Connect" on any drop
// that isn't already redeemed — so every unconnected drop is something they
// can take, whether or not it belongs to the set they paid for and whether or
// not it's reserved for a different buyer. This total is the yardstick for
// "how much does delivering this account give away / expose", used to prefer
// the leanest matching account. One grouped aggregation on the (indexed)
// account field; connected drops are excluded because they can't be taken.
async function connectableLoadForAccounts(ids) {
  const map = new Map();
  if (!ids.length) return map;
  const rows = await DropLog.aggregate([
    { $match: { account: { $in: ids }, connected: { $ne: true } } },
    {
      $group: {
        _id: "$account",
        copies: { $sum: "$count" },
        drops: { $sum: 1 },
        // Drops already reserved (soldAt set) belong to OTHER sales — at the
        // moment we're choosing an account, this set isn't reserved on it yet,
        // so any reserved drop here is one a different buyer paid for. Handing
        // over this account's credentials lets our buyer Connect (steal) them.
        reservedToOthers: {
          $sum: { $cond: [{ $ne: ["$soldAt", null] }, 1, 0] },
        },
      },
    },
  ]);
  // Rank worst-harm-first: (1) fewest drops reserved to OTHER buyers — those are
  // broken deliveries, the severe harm; then (2) fewest connectable drops — the
  // give-away of unsold extras; copies as the final tiebreak. The weights keep
  // the tiers from crossing over (a single reserved-to-others drop outranks any
  // amount of unsold give-away).
  for (const r of rows) {
    map.set(
      String(r._id),
      (r.reservedToOthers || 0) * 1e12 + (r.drops || 0) * 1e6 + (r.copies || 0),
    );
  }
  return map;
}

// Of a list of candidate account ids, return the subset that is deliverable
// (has a stored password). One indexed query on _id. NOTE: reservation is now
// per drop (DropLog.soldAt), applied in the holdings aggregations above — an
// account is NOT gated here by BotAccount.soldAt, so its other games stay
// sellable while one game is reserved.
async function sellableAccountMap(ids) {
  if (!ids.length) return new Map();
  const accs = await BotAccount.find(
    { _id: { $in: ids } },
    { login: 1, credPassword: 1, hasPassword: 1, lastScanStatus: 1, clientSecret: 1 },
  ).lean();
  // An account in a renter's bot stack belongs to that renter (rented out, a
  // rent-farm window, or theirs) — never sellable, even when its old operator
  // record kept a password and unreserved drops (utils/rentedAccounts.js).
  const renters = require("../utils/rentedAccounts");
  const rented = await renters.rentedIndex();
  const map = new Map();
  for (const a of accs) {
    if (renters.isRented(rented, a)) continue;
    // Accounts without a stored password can't be delivered, so they're
    // excluded from the sellable pool. Same for a dead Twitch token: the
    // credentials likely changed, so the delivered login may not work — and a
    // suspended account has nothing behind the login at all.
    if (
      a.credPassword &&
      String(a.credPassword).length > 0 &&
      !accountState.isUnusableScanStatus(a.lastScanStatus)
    ) {
      map.set(String(a._id), a);
    }
  }
  return map;
}

// Accounts that hold EVERY item in the set and have not been sold yet. Each
// such account is one sellable unit (the buyer receives the whole account).
// Sorted so the account that can deliver the most copies comes first.
async function availableAccountsForSet(set) {
  // A no-claim set (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §6) is stocked by
  // the no-claim farm's UNCLAIMED drops; an archive account only holds claimed
  // copies, which are worthless to its buyer — so none can deliver it.
  if (set && set.stockSource === "noclaim") return [];
  const keys = (set.items || []).map((i) => i.itemKey).filter(Boolean);
  if (!keys.length) return [];
  // Each item can promise an exact copy count (item.qty); only accounts that
  // hold at least that many of every item are deliverable.
  const needByKey = new Map(
    (set.items || [])
      .filter((i) => i.itemKey)
      .map((i) => [i.itemKey, Math.max(1, Number(i.qty) || 1)]),
  );
  const accountIds = await accountIdsForScope(set);
  if (accountIds && !accountIds.length) return [];
  const rows = await holdingsForKeys(keys, accountIds);
  if (!rows.length) return [];
  const accMap = await sellableAccountMap(rows.map((r) => r._id));
  const out = [];
  for (const r of rows) {
    const acc = accMap.get(String(r._id));
    if (!acc) continue;
    const enough = (r.items || []).every(
      (it) => (it.count || 0) >= (needByKey.get(it.k) || 1),
    );
    if (!enough) continue;
    out.push({
      accountId: r._id,
      login: acc.login,
      hasPassword: acc.hasPassword,
      lastScanStatus: acc.lastScanStatus,
      minCount: r.minCount,
      items: r.items,
    });
  }
  // Prefer the LEANEST matching account. The buyer is handed full account
  // credentials and can Connect any unconnected drop on it, so shipping a
  // loaded "everything" account for a single-game bundle both gives away far
  // more than advertised (e.g. 6x each of a 3-drop set plus ~200 unrelated
  // rewards) and lets the buyer claim drops already reserved for OTHER buyers.
  // So rank by how little connectable content the account carries beyond what
  // is needed, then by fewest spare copies of the set's own items, then login.
  // (Was the reverse — most spare copies first — which deliberately picked the
  // fattest account and caused exactly that over-delivery.)
  //
  // One sale per game per account (utils/soldGameGuard.js): an account whose
  // drops of this game are already committed to another set — sold, or on
  // another listing — is not stock for this one, even though this set's own
  // drops on it read as free. The first buyer's game link takes them all.
  const taken = await require("../utils/soldGameGuard").sameGameTakenAccounts(
    out.map((o) => o.accountId),
    set,
    { reuseContext: rows.reuseContext },
  );
  if (taken.size) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (taken.has(String(out[i].accountId))) out.splice(i, 1);
    }
  }
  const load = await connectableLoadForAccounts(out.map((o) => o.accountId));
  for (const o of out) o.connectableLoad = load.get(String(o.accountId)) || 0;
  out.sort(
    (a, b) =>
      a.connectableLoad - b.connectableLoad ||
      a.minCount - b.minCount ||
      String(a.login || "").localeCompare(String(b.login || "")),
  );
  // One Twitch account can have two BotAccount records (utils/accountTwins.js).
  // Offer it once — the best-ranked record — and not at all when its other
  // record's copy of these drops is already reserved, sold or claimed.
  const twins = require("../utils/accountTwins");
  const gone = await twins.goneKeysFor(out.map((o) => o.login), keys);
  return twins
    .onePerLogin(out)
    .filter((o) => !twins.hitsAny(gone.get(twins.loginKey(o.login)), keys));
}

function stockForSetFromHoldings(set, holdings) {
  // No-claim sets never count archive holdings as stock (see above).
  if (set && set.stockSource === "noclaim") return { stock: 0, topItems: [] };
  const keys = (set.items || []).map((i) => i.itemKey).filter(Boolean);
  if (!keys.length) return { stock: 0, topItems: [] };
  const needByKey = new Map(
    (set.items || [])
      .filter((i) => i.itemKey)
      .map((i) => [i.itemKey, Math.max(1, Number(i.qty) || 1)]),
  );
  const scope = new Set(normalizeAccountScope(set));
  const scopeIds = new Set(normalizeAccountScopeIds(set));
  let stock = 0;
  let bestMin = -1;
  let bestMap = null;
  // One Twitch account counts once, however many records it has, and a twin
  // whose drops are gone on its other record does not count at all
  // (utils/accountTwins.js; stockForSets attaches `goneKeys`).
  const counted = new Set();
  for (const row of holdings) {
    if (scopeIds.size && !scopeIds.has(String(row.accountId || ""))) {
      continue;
    }
    if (
      !scopeIds.size &&
      scope.size &&
      !scope.has(
        String(row.login || "")
          .trim()
          .toLowerCase(),
      )
    ) {
      continue;
    }
    const login = String(row.login || "")
      .trim()
      .toLowerCase();
    if (login && counted.has(login)) continue;
    if (row.goneKeys && keys.some((key) => row.goneKeys.has(key))) continue;
    const counts = row.counts;
    let ok = true;
    let min = Infinity;
    for (const key of keys) {
      const count = counts.get(key) || 0;
      if (count < (needByKey.get(key) || 1)) {
        ok = false;
        break;
      }
      if (count < min) min = count;
    }
    if (!ok) continue;
    if (login) counted.add(login);
    stock += 1;
    if (min > bestMin) {
      bestMin = min;
      bestMap = counts;
    }
  }
  return {
    stock,
    topItems: bestMap
      ? keys.map((key) => ({ k: key, count: bestMap.get(key) || 0 }))
      : [],
  };
}

// Compute stock + delivery preview for MANY sets in a single DropLog
// aggregation + a single botaccounts query, instead of one aggregation per set
// (the old N+1 that made the Shop page slow). Returns a Map<setId, {stock,
// topItems}> where topItems are the per-item copy counts of the account that
// would be delivered next.
async function stockForSets(sets) {
  const result = new Map();
  // Union of every key across all listed sets -> one indexed aggregation.
  const allKeys = [
    ...new Set(
      sets.flatMap((s) =>
        (s.items || []).map((i) => i.itemKey).filter(Boolean),
      ),
    ),
  ];
  if (!allKeys.length) {
    for (const s of sets) result.set(String(s._id), { stock: 0, topItems: [] });
    return result;
  }
  const guard = require("../utils/soldGameGuard");
  const reuseContext = await guard.stockReuseContext({ itemKey: { $in: allKeys }, ...AVAILABLE_DROP },
    { items: allKeys.map((itemKey) => ({ itemKey })) });
  // account -> [{k,count}] across the union of keys (accounts holding ANY key).
  const rows = await DropLog.aggregate([
    { $match: { itemKey: { $in: allKeys }, ...AVAILABLE_DROP, ...guard.reuseStockMatch(reuseContext) } },
    {
      $group: {
        _id: { account: "$account", k: "$itemKey" },
        count: { $sum: "$count" },
      },
    },
    {
      $group: {
        _id: "$_id.account",
        items: { $push: { k: "$_id.k", count: "$count" } },
      },
    },
  ]);
  const accMap = await sellableAccountMap(rows.map((r) => r._id));
  // Keep only sellable accounts; build id -> Map(key->count).
  const holdings = [];
  for (const r of rows) {
    const account = accMap.get(String(r._id));
    if (!account) continue;
    const m = new Map();
    for (const it of r.items) m.set(it.k, it.count || 0);
    holdings.push({
      accountId: String(r._id),
      login: account.login || "",
      counts: m,
    });
  }
  // Twins whose drops are gone on their other record (utils/accountTwins.js).
  const twins = require("../utils/accountTwins");
  const gone = await twins.goneKeysFor(holdings.map((h) => h.login), allKeys);
  for (const h of holdings) {
    const g = gone.get(twins.loginKey(h.login));
    if (g) h.goneKeys = g;
  }
  // For each set, count sellable accounts that hold all its keys and remember
  // the one with the most spare copies for the ×N preview.
  for (const set of sets) {
    result.set(String(set._id), stockForSetFromHoldings(set, holdings));
  }
  return result;
}

// Short-lived cache for the listings payload. Browsing the Shop is read-heavy
// and stock only changes on buy/refund (or a scan), so a few seconds of
// staleness is fine — and the buy path re-validates stock atomically anyway.
let listingsCache = { at: 0, data: null };
const LISTINGS_TTL_MS = 15000;
function invalidateListingsCache() {
  listingsCache = { at: 0, data: null };
}

// Per-item copy counts for the account that would be delivered next (the top
// candidate). Lets the shop preview how many copies of each item the buyer
// will actually receive.
function countsFromRow(row) {
  const map = new Map();
  for (const it of (row && row.items) || []) map.set(it.k, it.count || 0);
  return map;
}

// Same as countsFromRow but for the {k,count}[] shape returned by stockForSets.
function countsFromItems(items) {
  const map = new Map();
  for (const it of items || []) map.set(it.k, it.count || 0);
  return map;
}

function listingView(set, stock, countsByKey = null) {
  const items = set.items || [];
  return {
    id: String(set._id),
    name: set.name,
    note: set.note || "",
    price: Number(set.price) || 0,
    itemCount: items.length,
    items: items.map((i) => ({
      itemKey: i.itemKey,
      name: i.name,
      game: i.game,
      image: i.image,
      qty: Math.max(1, Number(i.qty) || 1),
      count: countsByKey ? countsByKey.get(i.itemKey) || 0 : null,
    })),
    stock,
  };
}

function purchaseView(p, { withCreds = false, account = null } = {}) {
  const base = {
    id: String(p._id),
    setId: p.setId,
    setName: p.setName,
    price: p.price,
    items: p.items || [],
    accountLogin: p.accountLogin,
    buyerUsername: p.buyerUsername,
    buyerAdminId: p.buyerAdminId,
    createdAt: p.createdAt,
    refundedAt: p.refundedAt || null,
  };
  if (withCreds && account) {
    base.credentials = {
      login: account.login || account.credUsername || "",
      username: account.credUsername || account.login || "",
      password: decrypt(account.credPassword) || "",
      email: decrypt(account.credEmail) || "",
    };
  }
  return base;
}

// ------------------------------------------------------------------
// Current admin's wallet (balance) + role flag for the Shop header.
// ------------------------------------------------------------------
router.get("/shop/me", requireAdmin, (req, res) => {
  res.json({
    success: true,
    balance: getBalance(req.session.admin.id),
    role: req.session.admin.role,
    username: req.session.admin.username,
  });
});

// ------------------------------------------------------------------
// Listed bundles available to buy, with live stock.
// ------------------------------------------------------------------
router.get("/shop/listings", requireAdmin, async (req, res) => {
  try {
    if (listingsCache.data && Date.now() - listingsCache.at < LISTINGS_TTL_MS) {
      return res.json({ success: true, listings: listingsCache.data });
    }
    const sets = await DropSet.find({
      listed: true,
      price: { $gt: 0 },
      // No-claim sets sell on marketplaces only, never in this balance Shop.
      stockSource: { $ne: "noclaim" },
    })
      .sort({ updatedAt: -1 })
      .lean();
    // One DropLog aggregation + one botaccounts query for ALL bundles, instead
    // of an aggregation per bundle.
    const stockMap = await stockForSets(sets);
    const listings = sets.map((set) => {
      const s = stockMap.get(String(set._id)) || { stock: 0, topItems: [] };
      return listingView(set, s.stock, countsFromItems(s.topItems));
    });
    listingsCache = { at: Date.now(), data: listings };
    res.json({ success: true, listings });
  } catch (err) {
    console.error("shop listings error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// One listing's details + stock.
router.get("/shop/listings/:id", requireAdmin, async (req, res) => {
  try {
    const set = await DropSet.findById(req.params.id).lean();
    // A no-claim set is never a Shop listing, whatever its `listed` flag says.
    if (!set || !set.listed || set.stockSource === "noclaim") {
      return res
        .status(404)
        .json({ success: false, message: "Listing not found" });
    }
    const accounts = await availableAccountsForSet(set);
    res.json({
      success: true,
      listing: listingView(set, accounts.length, countsFromRow(accounts[0])),
    });
  } catch (err) {
    console.error("shop listing detail error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ------------------------------------------------------------------
// Buy a bundle: claim one in-stock account, debit balance, record the sale.
// ------------------------------------------------------------------
router.post("/shop/listings/:id/buy", requireAdmin, async (req, res) => {
  const buyerId = req.session.admin.id;
  const buyerUsername = req.session.admin.username;
  try {
    const set = await DropSet.findById(req.params.id).lean();
    // Same as the detail route: a no-claim set cannot be bought here.
    if (!set || !set.listed || set.stockSource === "noclaim") {
      return res
        .status(404)
        .json({ success: false, message: "Listing not found" });
    }
    const price = Number(set.price) || 0;
    if (price <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "This bundle is not priced yet" });
    }
    if (getBalance(buyerId) < price) {
      return res.status(402).json({
        success: false,
        message: "Insufficient balance. Ask a superadmin to top you up.",
      });
    }

    // Atomically claim the first account that still holds the whole bundle.
    // Reservation is per drop now: this commits only THIS set's drops on the
    // account (leaving its other games sellable) and guarantees two buyers can
    // never be handed the same drops.
    const candidates = await availableAccountsForSet(set);
    let account = null;
    let claimedCounts = null;
    for (const c of candidates) {
      const ok = await reserveSetOnAccount(c.accountId, set, {
        soldToAdminId: buyerId,
        soldToUsername: buyerUsername,
        soldSetId: String(set._id),
        // A Shop order is a buyer paying, so it counts as demand.
        realSale: true,
        marketplace: "shop",
      });
      if (ok) {
        account = await BotAccount.findById(c.accountId);
        if (!account) continue;
        claimedCounts = countsFromRow(c);
        break;
      }
    }
    if (!account) {
      return res.status(409).json({
        success: false,
        message: "Out of stock — no account currently holds this whole bundle",
      });
    }

    // Debit the buyer. If this fails (e.g. a concurrent purchase drained the
    // balance), release this set's drops so they stay sellable.
    let balanceAfter;
    try {
      balanceAfter = await adjustBalance(buyerId, -price);
    } catch (e) {
      await releaseAccountsForTag([account._id], buyerUsername);
      return res
        .status(402)
        .json({ success: false, message: e.message || "Payment failed" });
    }

    // Record the sale. If this somehow fails, refund and release.
    let purchase;
    try {
      purchase = await Purchase.create({
        setId: String(set._id),
        setName: set.name,
        price,
        items: (set.items || []).map((i) => ({
          itemKey: i.itemKey,
          name: i.name,
          game: i.game,
          image: i.image,
          count: (claimedCounts && claimedCounts.get(i.itemKey)) || 1,
        })),
        buyerAdminId: buyerId,
        buyerUsername,
        account: account._id,
        accountLogin: account.login || account.credUsername || "",
        balanceAfter,
      });
    } catch (e) {
      await adjustBalance(buyerId, price, { allowNegative: true });
      await releaseAccountsForTag([account._id], buyerUsername);
      console.error("shop purchase record error:", e.message);
      return res
        .status(500)
        .json({ success: false, message: "Could not complete purchase" });
    }

    await BotAccount.updateOne(
      { _id: account._id },
      { $set: { soldPurchaseId: String(purchase._id) } },
    );
    // Stock changed: drop the cached listings so the next load is accurate.
    invalidateListingsCache();

    // Tell the operators a seller just drew stock (best-effort, never blocks).
    sendTelegram(
      "🛒 SHOP PURCHASE\n\n" +
        buyerUsername +
        " bought " +
        set.name +
        "\n$" +
        price.toFixed(2) +
        " · balance left $" +
        Number(balanceAfter).toFixed(2) +
        "\nAccount: " +
        (account.login || account.credUsername || "?"),
    ).catch((e) => console.error("shop purchase notify error:", e.message));

    // Audit the spend (best-effort; never blocks the sale).
    BalanceLog.create({
      adminId: buyerId,
      username: buyerUsername,
      kind: "purchase",
      delta: -price,
      balanceAfter,
      note: set.name,
      byAdminId: buyerId,
      byUsername: buyerUsername,
      purchaseId: String(purchase._id),
      setId: String(set._id),
    }).catch((e) => console.error("balance log error:", e.message));

    res.json({
      success: true,
      balance: balanceAfter,
      purchase: purchaseView(purchase, { withCreds: true, account }),
    });
  } catch (err) {
    console.error("shop buy error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ------------------------------------------------------------------
// Purchase history. Regular admins see their own; superadmin may see all.
// ------------------------------------------------------------------
router.get("/shop/purchases", requireAdmin, async (req, res) => {
  try {
    const all = isSuper(req) && String(req.query.all || "") === "1";
    const q = all ? {} : { buyerAdminId: req.session.admin.id };
    // Pagination so the history doesn't grow into an unbounded payload.
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const page = Math.max(Number(req.query.page) || 1, 1);
    const [purchases, total] = await Promise.all([
      Purchase.find(q)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Purchase.countDocuments(q),
    ]);
    res.json({
      success: true,
      purchases: purchases.map((p) => purchaseView(p)),
      page,
      limit,
      total,
      hasMore: page * limit < total,
    });
  } catch (err) {
    console.error("shop purchases error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// ------------------------------------------------------------------
// Refund / unsell (superadmin only): return the delivered account to the
// sellable pool and credit the buyer back. The purchase stays on record,
// stamped as refunded.
// ------------------------------------------------------------------
router.post(
  "/shop/purchases/:id/refund",
  requireSuperadmin,
  async (req, res) => {
    try {
      const p = await Purchase.findById(req.params.id);
      if (!p) {
        return res
          .status(404)
          .json({ success: false, message: "Purchase not found" });
      }
      if (p.refundedAt) {
        return res
          .status(409)
          .json({ success: false, message: "Already refunded" });
      }
      // Release this set's drops back to the pool (leaving any other games the
      // buyer holds on the same account reserved).
      await releaseSetForAccounts([p.account], p.setId);
      // Credit the buyer back (allowNegative is irrelevant for a credit).
      let balanceAfter = null;
      try {
        balanceAfter = await adjustBalance(p.buyerAdminId, p.price, {
          allowNegative: true,
        });
      } catch (e) {
        console.error("refund credit error:", e.message);
      }
      p.refundedAt = new Date();
      p.refundedBy = req.session.admin.id;
      await p.save();
      // The account is back in the pool: invalidate the cached listings.
      invalidateListingsCache();

      BalanceLog.create({
        adminId: p.buyerAdminId,
        username: p.buyerUsername,
        kind: "refund",
        delta: p.price,
        balanceAfter: balanceAfter == null ? 0 : balanceAfter,
        note: "Refund: " + p.setName,
        byAdminId: req.session.admin.id,
        byUsername: req.session.admin.username,
        purchaseId: String(p._id),
        setId: p.setId,
      }).catch((e) => console.error("balance log error:", e.message));

      res.json({ success: true, balanceAfter });
    } catch (err) {
      console.error("shop refund error:", err.message);
      res.status(500).json({ success: false, message: "Server error" });
    }
  },
);

// One purchase WITH the delivered account's credentials. Only the buyer (or a
// superadmin) may reveal them.
router.get("/shop/purchases/:id", requireAdmin, async (req, res) => {
  try {
    const p = await Purchase.findById(req.params.id).lean();
    if (!p) {
      return res
        .status(404)
        .json({ success: false, message: "Purchase not found" });
    }
    if (p.buyerAdminId !== req.session.admin.id && !isSuper(req)) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    const account = await BotAccount.findById(p.account).lean();
    res.json({
      success: true,
      purchase: purchaseView(p, { withCreds: !!account, account }),
    });
  } catch (err) {
    console.error("shop purchase detail error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;
// Also used by the marketplace publisher to pick an account that can fulfil a
// whole bundle (Gameflip auto-delivery), and by the bulk-order system to
// reserve N accounts for one buyer.
module.exports.availableAccountsForSet = availableAccountsForSet;
// Live stock across many sets in one aggregation — reused by the bulk-order set
// picker so it can show how many units each set can currently fill.
module.exports.stockForSets = stockForSets;
module.exports.normalizeAccountScope = normalizeAccountScope;
module.exports.normalizeAccountScopeIds = normalizeAccountScopeIds;
module.exports.stockForSetFromHoldings = stockForSetFromHoldings;
