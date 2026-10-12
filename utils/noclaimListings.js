// ---------------------------------------------------------------------------
// No-claim Shop listings — the ROW lifecycle
// (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §4).
//
// A listing the owner builds on Listings → Shop listings from No-claim farm
// items (DropSet.stockSource "noclaim") sells whole farm accounts with their
// drops still UNCLAIMED. utils/noclaimStock.js is the one claim layer — which
// account may be sold, and the ledger state that says so. This module owns the
// MarketplaceListing rows those accounts sit on:
//   * publishNoclaim — the per-market publish the route delegates to. Vault
//     markets (Gameflip, GGSel, Plati) get their accounts at publish time;
//     claim-at-sale markets (Eldorado, PlayerAuctions, G2G) advertise the free
//     stock and their fulfillers claim an account when a paid order lands.
//   * the delist and Gameflip hooks that settle, sell or release a row's units;
//   * removeUnit / removeForPoolAccount — taking one account off sale;
//   * runPass — the periodic pass: post-sale bookkeeping, quantity sales,
//     manual-sold removal, conflicts, unit health and top-up.
//
// The rule every path here keeps: an account whose credential may still be in
// a marketplace vault, or may already be with a buyer, is NEVER handed back to
// stock. A release only follows a removal the platform confirmed; when that
// cannot be proven the account stays committed — a unit of stock lost at worst
// — rather than risk selling one account to two buyers.
// ---------------------------------------------------------------------------
const fsp = require("fs/promises");
const MarketplaceListing = require("../models/MarketplaceListing");
const UnclaimedAccount = require("../models/UnclaimedAccount");
const DropSet = require("../models/DropSet");
const AvailableAccount = require("../models/AvailableAccount");
const mp = require("./marketplaces");
const settings = require("./settings");
const { logEvent } = require("./systemLog");
const ncs = require("./noclaimStock");
const noclaimHoldings = require("./noclaimHoldings");
const { digisellerDeliveryCode } = require("./digisellerFulfiller");
const { ggselDeliveryCode } = require("./ggselFulfiller");
const { gameflipGone } = require("./gameflipGone");

// Required lazily. gameflipFulfiller calls back into this module from its sold
// and retire paths, unclaimedAutoList from its manual-sold tick, and the engine
// drags half the codebase in at load — none of which the publish route needs
// just to require this file.
let _gf;
function gf() {
  if (!_gf) _gf = require("./gameflipFulfiller");
  return _gf;
}
let _ual;
function ual() {
  if (!_ual) _ual = require("./unclaimedAutoList");
  return _ual;
}

// GGSel / Plati sell out of a stock pile; Gameflip is one account per listing.
const QTY_MARKETS = ["ggsel", "digiseller"];
// Digiseller's content-add only commits the first ~17 lines of a big batch
// (verified live, see unclaimedAutoList.publishDigisellerProduct), so units go
// in chunks of 12 and every contentId is recorded in order — the only handle
// that can ever delete one unit again.
const DS_CHUNK = 12;
const TOPUP_MAX_PER_ROW = 5;
// Unit health: this many short reads, spanning at least this long, before an
// account whose drops look gone is taken off sale. One empty read is far more
// often a transient Twitch/Pi failure than a real expiry.
const STRIKES_TO_EXPIRE = 2;
const STRIKE_GAP_MS = 20 * 60 * 1000;
const HEALTH_CONCURRENCY = 2;
const FIRST_PASS_MS = 90 * 1000;
// lastError prefix of a delisted quantity row whose units were kept committed
// because the platform's stock could not be read (see releaseDownRow).
const HOLD_PREFIX = "no-claim hold: ";
// Ledger note prefix of an account whose credential sits in an offer we could
// not record (the platform took the publish, our row did not save). No path
// here ever releases such a ledger: only the owner, after delisting by hand.
const UNRECORDED_PREFIX = "unrecorded publish — ";
// The ledger note of an account whose Gameflip listing was paid for and then
// cancelled: closed like a sale, and nothing was sold. Everything that reads a
// "sold" ledger as a SALE tells the two apart by these words ("login was
// seen"): utils/autofarmStock.retirePending and unclaimedAutoList.spendAccount
// / handToRecycler (the owner's message, the spent view), utils/farmDemand (a
// refund is not demand). Reword it and they must follow — the tests on a real
// MongoDB (tests/noclaimGameflipPass.test.js) run the whole chain.
const BURNED_REASON = "gameflip sale cancelled after delivery — its login was seen";
// …and those words, as every such reader tests for them (a copy per file, so
// each file deploys and rolls back alone).
const RETIRED_UNSOLD = /login was seen/i;
// What a unit of such a listing carries in place of an order id: from the
// moment its refund is seen (not yet delivered-stamped: still to be booked) and
// for good afterwards. routes/marketplaceConsoleRoutes reads it too — a
// refunded unit is no delivery and no revenue.
const REFUNDED_ORDER = "gameflip-cancelled";
// The row a FAILED Gameflip publish left on the books for the listing it may
// have built: utils/gameflipFulfiller.trackFailedListing words its note so. A
// no-claim bot's account attached to one is HELD — the only hold of that farm
// that waits on Gameflip's word (failedPublishRow); the claim layer's release
// gate reads the same words (utils/noclaimStock.failedPublishBlock). Anywhere
// in the note, as a part of their own: other paths append to a row's note, and
// a mark lost that way would let a held account go.
const FAILED_PUBLISH_ROW = / — publish failed(?: |$)/;
// The ledger note of an account retired because a listed drop of it was found
// CLAIMED while its Gameflip listing had not sold (usedBeforeSold). Closed like
// a sale, at no price, and nothing was sold — the same words every reader of a
// "sold" ledger tells by (RETIRED_UNSOLD): whoever claimed that drop has the login.
const USED_REASON = "a listed drop was claimed before its gameflip listing sold — its login was seen";
// What such a row carries from the moment that is put on record, and for good:
// a mark at the end of its NOTE. It is what a booking finished later
// (finishRefunds) reads to close the ledger in the right words, and what keeps
// its listing coming down (spentRowsStep). In the note, as the failed-publish
// mark is, and for the same reason: nothing rewrites a row's note, while the
// sale watcher writes over `lastError` on its next look at a listing that is
// half down — and a mark lost there retired the account in a refund's words.
const USED_ROW_MARK = " — a listed drop was claimed before it sold";
const USED_ROW = / — a listed drop was claimed before it sold(?: |$)/;
// …and the reason the row shows for it (lastError): for the owner's eyes only,
// nothing decides on it.
const USED_STAMP = "a listed drop was claimed before this listing sold — taken down, its account retired";
// How many accounts may be retired in 24 hours because a listed drop was found
// claimed before the listing sold. It has happened twice in a month. A read
// that is wrong for EVERY account — Twitch changing what it answers has broken
// reads here before — would otherwise retire each unit on sale, list the
// chain's next account, and retire that one a pass later: the whole stock, an
// account every ten minutes. Past the limit nothing is retired and nothing is
// taken down, and the owner is told to look.
const USED_MAX_PER_DAY = 2;
// What a unit carries once it was booked as a SALE of its Gameflip listing: by
// the sale watcher's sold path ("gameflip-sale"), or — until 2026-10-12, when
// that rule ended for Gameflip (usedBeforeSold) — by the health step that found
// a listed drop claimed ("buyer-claimed"; such units can still be standing).
// Should that listing turn out refunded afterwards, the sale is taken off the
// books again (unbookGameflipSale).
const SALE_ORDERS = ["gameflip-sale", "buyer-claimed"];
// The ledger note of a sale of a Gameflip listing that HAD been booked and was
// then taken off the books (unbookGameflipSale) — a refund's words like the
// others (RETIRED_UNSOLD), and its own: a ledger that says this was a sale
// once, so what its farm wrote and said about that sale may still say "sale"
// and is put right until it does not (correctUnbooked), whichever pass, or
// process, gets to finish it. An account retired before any sale was booked
// (BURNED_REASON) has no such records.
const UNBOOKED_REASON = "gameflip sale refunded after it was booked — its login was seen";
// The owner's own hand sale of a held account (removeForPoolAccount books it
// with these words): the owner's word, never undone by anything here.
const HAND_SALE = /^sold by hand\b/i;
// A sold Gameflip row that still owes its chain a relist: the watcher's retry
// lane finds it by these words on a row that reads "sold"
// (utils/gameflipFulfiller.noteRelistFailure), so such a row keeps that status.
const RELIST_FAILED = /^auto-relist failed/;
// What the row of a refunded sale shows once it no longer reads "sold".
const REFUNDED_ROW_NOTE = "its sale was refunded on Gameflip — not a sale; the account stays retired";
// A sale's own clean-up — its farm's post-sale pass — writes what it knows of
// the sale into the pool row, the spent view and the owner's phone, and takes
// seconds over it (it edits bot configs). A sale un-booked under it would have
// the sale's words written AFTER their correction; a refund can wait for it.
const CLEANUP_SETTLE_MS = 5 * 60 * 1000;
// A "manual" ledger still unattached this long after its claim belongs to a
// publish that never finished (a crash or throw between claimForSet and
// attachListing) — nothing is still publishing it.
const ORPHAN_AFTER_MS = 30 * 60 * 1000;

let running = false;
let lastPass = null;
let timer = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// The kill switches (contract §0). Fail CLOSED: an unreadable accessor means
// no publishing and no pass — the safe way to be wrong next to live markets.
function shopSettings() {
  try {
    const s = settings.getNoclaimShopSettings();
    if (s && typeof s === "object") return s;
  } catch (e) {
    console.error("noclaimListings: no-claim shop settings unreadable:", e && e.message);
  }
  return {
    enabled: false,
    autoDeliver: false,
    topUp: false,
    healthPerPass: 0,
    passEveryMin: 10,
    sweepPerTick: 30,
  };
}

function lower(s) {
  return String(s || "").trim().toLowerCase();
}

// A message to the owner's phone. Only for a held account that now needs a
// human, or has waited too long: an event in the activity log is not "told".
// Best-effort, required lazily (as the fulfillers are), never awaited.
function tellOwner(text) {
  try {
    Promise.resolve(require("./telegram").sendTelegram(String(text || ""))).catch(() => {});
  } catch (e) {
    console.error("noclaimListings: owner notice failed:", e && e.message);
  }
}
// How to hand a pinned auto-farm account back, said the same way everywhere.
function releaseHowTo(ledger) {
  return 'POST /noclaim-stock/ledgers/' + String(ledger._id) + '/release with { "confirmGone": true }';
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function marketLabel(market) {
  return (ncs.MARKET_LABELS && ncs.MARKET_LABELS[market]) || market;
}

// Pool ids come from AvailableAccount._id; anything else would make an $in
// over _id throw a CastError and take the whole step down with it.
function isObjectIdLike(id) {
  return /^[a-f0-9]{24}$/i.test(String(id || ""));
}

function ms(d) {
  const t = d ? new Date(d).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

// A plain copy of one units[] entry, built field by field: spreading a
// Mongoose sub-document copies its internals, not its fields, and the delist
// route hands us a live document.
function plainUnit(u) {
  return {
    contentId: String((u && u.contentId) || ""),
    accountId: String((u && u.accountId) || ""),
    login: String((u && u.login) || ""),
    addedAt: (u && u.addedAt) || null,
    deliveredAt: (u && u.deliveredAt) || null,
    orderId: String((u && u.orderId) || ""),
  };
}

// The units still waiting for a buyer, oldest first — the FIFO order every
// quantity-sale attribution uses (stable when addedAt ties or is missing).
// Never a unit marked REFUNDED (refundUnits): its listing was paid for and then
// cancelled, so it waits for no buyer — and everything here that hands an
// account back, takes a unit off sale or replaces one starts from this list.
function undeliveredUnits(row) {
  return ((row && row.units) || [])
    .map(plainUnit)
    .filter((u) => u.login && !u.deliveredAt && u.orderId !== REFUNDED_ORDER)
    .sort((a, b) => ms(a.addedAt) - ms(b.addedAt));
}

// The units of a row whose Gameflip listing was seen CANCELLED and whose
// account is not booked as retired yet. The mark is the row's own record of
// the refund — written before anything else is tried (markRefundSeen), so no
// restart, failed write or later answer from Gameflip (expired, 404) can lose
// it — and it stays until the booking lands (finishRefunds).
function refundUnits(row) {
  return ((row && row.units) || [])
    .map(plainUnit)
    .filter((u) => u.login && !u.deliveredAt && u.orderId === REFUNDED_ORDER);
}

// The units of a row that were booked as a SALE of its listing (SALE_ORDERS).
function saleUnits(row) {
  return ((row && row.units) || [])
    .map(plainUnit)
    .filter((u) => u.login && u.deliveredAt && SALE_ORDERS.includes(u.orderId));
}

async function freshRow(row) {
  if (!row || !row._id) return null;
  return MarketplaceListing.findById(row._id).lean().catch(() => null);
}

// The no-claim ledger per lowercased login. There is one per account by
// construction (noclaimStock deletes a racing duplicate); should two ever
// exist, the one a listing can act on — "manual", then "sold" — wins.
async function ledgersForLogins(logins) {
  const keys = [...new Set((logins || []).map(lower).filter(Boolean))];
  const map = new Map();
  if (!keys.length) return map;
  const rows = await UnclaimedAccount.find({
    source: "noclaim",
    loginLower: { $in: keys },
  }).lean();
  const rank = (l) => (l.status === "manual" ? 0 : l.status === "sold" ? 1 : 2);
  for (const l of rows) {
    const k = lower(l.loginLower || l.login);
    const cur = map.get(k);
    if (!cur || rank(l) < rank(cur)) map.set(k, l);
  }
  return map;
}

// The ledgers (a ledgersForLogins map) committed to THIS row: "manual" and
// pointing at it, at nothing yet — a claim whose publish had not attached; the
// login sitting on the row is what ties it here, since a claim refuses any
// login already on an active listing — or at a row that is no longer active (a
// rebuild or publish whose attachListing did not land). A pointer at another
// ACTIVE row is someone else's commitment and never ours — and so is one at
// the row a failed publish left (failedPublishRow): that account is HELD for
// that row's listing until Gameflip says it is gone, and a word about THIS
// row's listing says nothing about it. When neither can be checked only an
// exact match counts.
async function ownedLedgers(ledgers, rowId, { strict = false } = {}) {
  const id = String(rowId);
  const manual = [...ledgers.values()].filter((l) => l && l.status === "manual");
  const ptrs = [
    ...new Set(manual.map((l) => String(l.manualListing || "")).filter((p) => p && p !== id)),
  ];
  let active = null;
  if (!ptrs.length) {
    active = new Set();
  } else {
    try {
      const rows = await MarketplaceListing.find(
        { _id: { $in: ptrs } },
        { status: 1, marketplace: 1, externalId: 1, note: 1 },
      ).lean();
      active = new Set(
        rows.filter((r) => r.status === "active" || failedPublishRow(r)).map((r) => String(r._id)),
      );
    } catch {
      active = null;
    }
  }
  const owned = new Map();
  for (const [k, l] of ledgers) {
    if (!l || l.status !== "manual" || isUnrecorded(l)) continue;
    const p = String(l.manualListing || "");
    // strict: only an exact pointer. An empty or stale pointer proves
    // ownership only while the row was live — once it is off sale its logins
    // no longer block new claims, so another publish may hold that ledger now.
    if (strict ? p === id : !p || p === id || (active && !active.has(p))) owned.set(k, l);
  }
  return owned;
}

function isUnrecorded(ledger) {
  return String((ledger && ledger.note) || "").startsWith(UNRECORDED_PREFIX);
}

function isAutofarm(ledger) {
  return String((ledger && ledger.farm) || "") === "autofarm";
}

// The off-sale Gameflip row of a listing that a failed publish may have left
// behind — one whose listing can be named, and so asked about.
function failedPublishRow(row) {
  return (
    !!row &&
    row.marketplace === "gameflip" &&
    row.status !== "active" &&
    !!row.externalId &&
    FAILED_PUBLISH_ROW.test(String(row.note || ""))
  );
}

// A row whose unit was retired because a listed drop of its account was found
// claimed before the listing sold (usedBeforeSold; USED_ROW_MARK).
function usedRow(row) {
  return USED_ROW.test(String((row && row.note) || ""));
}

// Pin claims whose credentials went into an offer no row of ours records, so
// that neither a delist nor the orphan sweep can ever hand them back.
async function markUnrecorded(ids, market, externalId) {
  const list = (ids || []).filter(Boolean).map(String);
  if (!list.length) return;
  await UnclaimedAccount.updateMany(
    { _id: { $in: list }, status: "manual" },
    {
      $set: {
        note:
          UNRECORDED_PREFIX + marketLabel(market) + " " + String(externalId || "?") +
          " holds this account but no listing row records it — delist it by hand, then release",
      },
    },
  ).catch((e) =>
    console.error("noclaimListings: could not pin " + list.length + " unrecorded claim(s):", e.message),
  );
}

// `opts.listingGone`: the caller has the market's own word that the listing
// these accounts were held for is gone. An auto-farm account is released on
// nothing less, and so is a no-claim bot's account held after a failed
// Gameflip publish — noclaimStock.releaseClaim asks the market itself otherwise.
async function releaseIds(ids, reason, opts = {}) {
  const list = (ids || []).filter(Boolean).map(String);
  if (!list.length) return 0;
  try {
    return Number(await ncs.releaseClaim(list, opts && opts.listingGone ? { reason, listingGone: true } : { reason })) || 0;
  } catch (e) {
    console.error("noclaimListings: release failed (" + reason + "):", e.message);
    return 0;
  }
}

async function markSoldIds(ids, opts) {
  const list = (ids || []).filter(Boolean).map(String);
  if (!list.length) return 0;
  try {
    return Number(await ncs.markSold(list, opts)) || 0;
  } catch (e) {
    console.error("noclaimListings: markSold failed:", e.message);
    return 0;
  }
}

async function attachIds(ids, listingId) {
  const list = (ids || []).filter(Boolean).map(String);
  if (!list.length) return 0;
  try {
    return Number(await ncs.attachListing(list, String(listingId))) || 0;
  } catch (e) {
    // The ledgers stay "manual" with manualListing "" — still committed, and
    // the conflict step re-attaches them on the next pass.
    console.error("noclaimListings: attachListing failed:", e.message);
    return 0;
  }
}

async function readStock(market, externalId) {
  try {
    let s = null;
    if (market === "digiseller") s = await mp.digisellerProductStock(externalId);
    else if (market === "ggsel") s = await mp.ggselOfferStock(externalId);
    if (s == null) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

async function mapLimit(items, n, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

// Did a failed vault write possibly land? A 4xx is the platform saying no, and
// an error raised before any request (missing keys, nothing to send) never
// reached it. A 5xx, a timeout or a dropped connection may have been applied —
// GGSel answers 504 for writes it went on to apply — so those count as "maybe
// in the vault": treating the credential as fed costs a unit of stock at
// worst, where handing it back could sell the account twice.
function writeMaybeLanded(e) {
  const st = Number(e && e.status) || 0;
  if (st >= 400 && st < 500) return false;
  if (st >= 500) return true;
  return /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNABORTED|socket hang up|network/i.test(
    String((e && e.message) || ""),
  );
}

// Rows the DELETE route is taking down right now: row id -> { at, wasActive }.
// beforeDelist sets it, afterDelist clears it. While set, nothing else may add
// stock to the row, rebuild it or replace its Gameflip unit — the route's
// platform delist and its save run outside the row lock, and a top-up or a
// rebuild landing in that gap put a delisted offer back on sale (GGSel's
// finalize re-activates any paused offer that has stock). A TTL, because a
// refused delist never reaches afterDelist and the row is still live.
// `wasActive` is what afterDelist trusts to decide ownership.
const delisting = new Map();
const DELISTING_TTL_MS = 5 * 60 * 1000;

function delistingState(row) {
  const st = delisting.get(String((row && row._id) || ""));
  if (!st) return null;
  if (Date.now() - st.at >= DELISTING_TTL_MS) {
    delisting.delete(String(row._id));
    return null;
  }
  return st;
}

// One edit at a time per set+market. The pass, a delist click and the
// engine's manual-sold tick can all reach the same row, and GGSel's
// "delist + republish" rebuild run twice over one snapshot publishes two
// replacement offers (the engine's withSetMarketLock exists for exactly this).
// Keyed by set+market, not row id, so a rebuild's replacement row shares the
// lock with the row it replaces. In-process only, like the pass flag.
const rowLocks = new Map();
async function withRowLock(row, fn) {
  const key = String((row && row.set) || "") + ":" + String((row && row.marketplace) || "");
  const prev = rowLocks.get(key) || Promise.resolve();
  let release;
  const mine = prev.then(() => new Promise((r) => (release = r)));
  rowLocks.set(key, mine);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (rowLocks.get(key) === mine) rowLocks.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Vault feeding
// ---------------------------------------------------------------------------

// Take down an offer no row of ours records (a publish that failed half way).
// True only when the platform accepted it or says it is already off sale.
async function takeDownUnsaved(market, externalId) {
  try {
    if (market === "digiseller") await mp.digisellerDelist(externalId);
    else if (market === "ggsel") await mp.ggselDelist(externalId);
    else return false;
    return true;
  } catch (e) {
    return !!mp.delistOutcome((e && e.message) || String(e));
  }
}

// Feed claimed accounts to a Plati product in chunks. Returns
// { fed: [{ claim, contentId }], unfed: [claim], error }. A chunk whose write
// may have landed counts as fed (with no contentId when the platform named
// none); what was never sent is unfed and safe to hand back.
async function feedDigiseller(externalId, claims) {
  const fed = [];
  let next = 0;
  let error = "";
  while (next < claims.length) {
    const slice = claims.slice(next, next + DS_CHUNK);
    next += slice.length;
    let ids;
    try {
      const added = await mp.digisellerAddContent(
        externalId,
        slice.map((c) => digisellerDeliveryCode(c.login, c.password)),
      );
      ids = (added && added.contentIds) || [];
    } catch (e) {
      error = (e && e.message) || String(e);
      if (writeMaybeLanded(e)) {
        for (const c of slice) fed.push({ claim: c, contentId: "" });
      } else {
        next -= slice.length;
      }
      break;
    }
    slice.forEach((c, i) => fed.push({ claim: c, contentId: ids[i] ? String(ids[i]) : "" }));
    if (ids.length !== slice.length) {
      error =
        "digiseller content add returned " + ids.length + " ids for " + slice.length +
        " lines (product " + externalId + ")";
      break;
    }
  }
  return { fed, unfed: claims.slice(next), error };
}

async function feedGgsel(externalId, claims) {
  const all = claims.map((c) => ({ claim: c, contentId: "" }));
  try {
    await mp.ggselAddProducts(
      externalId,
      claims.map((c) => ggselDeliveryCode(c.login, c.password, { unclaimed: c.farm === "autofarm" })),
    );
    return { fed: all, unfed: [], error: "" };
  } catch (e) {
    const error = (e && e.message) || String(e);
    return writeMaybeLanded(e)
      ? { fed: all, unfed: [], error }
      : { fed: [], unfed: claims.slice(), error };
  }
}

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

// The per-market result the publish route stores in results[name]:
// { success:true, id, externalId, url, note } or { success:false, message }.
// ctx = { set, body, title, description, priceUsd, gridImage, coverPath, cat, pubGame }.
async function publishNoclaim(name, ctx = {}) {
  const c = ctx || {};
  if (!shopSettings().enabled) {
    return { success: false, message: "No-claim listings are switched off" };
  }
  if (!ncs.deliveryEnabled()) {
    return { success: false, message: "No-claim auto-delivery is switched off" };
  }
  if (!ncs.SUPPORTED_MARKETS.includes(name)) {
    return { success: false, message: ncs.unsupportedMessage(name) };
  }
  if (!ncs.isNoclaimSet(c.set)) {
    return { success: false, message: "Not a no-claim listing — it has no no-claim stock to deliver" };
  }
  const p = {
    // Bulk packs (docs/bulk-packs/PACKS-2.md): the row is BORN linked to its
    // bulk offer with its pack size, so there is no moment in which a pack
    // listing reads as an ordinary one. Only these two fields pass through.
    rowExtra: bulkRowExtra(c.rowExtra),
    set: c.set,
    body: c.body || {},
    title: c.title,
    description: c.description,
    priceUsd: c.priceUsd,
    cover: c.gridImage || c.coverPath || "",
    cat: c.cat || {},
    pubGame: c.pubGame,
  };
  try {
    if (name === "gameflip") return await publishGameflip(p);
    if (QTY_MARKETS.includes(name)) return await publishVault(name, p);
    return await publishClaimAtSale(name, p);
  } catch (e) {
    console.error("no-claim publish to " + name + " failed:", e && e.message);
    return { success: false, message: (e && e.message) || String(e) };
  }
}

// Gameflip has no quantity: one live listing per account, relisted by the
// fulfiller after each sale until `qty` have sold. Its no-claim branch claims,
// publishes and releases on failure itself.
async function publishGameflip({ set, body, title, description, priceUsd, cover }) {
  const qty = Math.max(1, parseInt((body.gameflip || {}).qty, 10) || 1);
  let doc;
  try {
    doc = await gf().publishAutoDelivery({
      set,
      title,
      description,
      priceUsd,
      imagePath: cover,
      qtyRemaining: qty - 1,
      origin: "manual",
      noclaim: true,
    });
  } catch (e) {
    return { success: false, message: (e && e.message) || String(e) };
  }
  return {
    success: true,
    id: String(doc._id),
    externalId: doc.externalId,
    url: doc.url || "",
    note: "no-claim auto-delivery: 1 live, " + (qty - 1) + " queued",
  };
}

// GGSel / Plati: the accounts are claimed now and their credentials go into
// the platform's own vault, which hands one to each buyer.
async function publishVault(name, { set, body, title, description, priceUsd, cover, cat }) {
  const opts = (name === "ggsel" ? body.ggsel : body.digiseller) || {};
  const qty = Math.max(1, parseInt(opts.quantity, 10) || 1);
  const ggCategory = name === "ggsel" ? String(opts.categoryId || cat.categoryId || "") : "";
  const dsCategories = name === "digiseller" ? opts.categories || cat.categories : null;
  // Refused before the claim: a publish that cannot happen must not spend
  // live inventory reads and ledger commits first.
  if (name === "ggsel" && !ggCategory) {
    return { success: false, message: "Pick a GGSel category first" };
  }
  if (name === "digiseller" && !(Array.isArray(dsCategories) && dsCategories.length)) {
    return { success: false, message: "Pick a Plati catalog category first" };
  }
  const claimed = (await ncs.claimForSet(set, qty, { market: name, mode: "fed" })) || [];
  if (!claimed.length) {
    let stale = 0;
    try {
      stale = Math.max(0, Number((await ncs.stockForSet(set)).stale) || 0);
    } catch {
      stale = 0;
    }
    return {
      success: false,
      message:
        "Out of stock — no free no-claim account holds this whole bundle right now (" +
        stale + " stale snapshot(s) — try Refresh stock)",
    };
  }
  const ids = claimed.map((x) => x.ledgerId);
  let r;
  try {
    if (name === "ggsel") {
      r = await mp.ggselPublish({
        title,
        description,
        priceUsd,
        priceRub: opts.priceRub,
        categoryId: ggCategory,
        delivery: "auto",
        instructions: opts.instructions,
        coverImagePath: cover || undefined,
        // An auto-farm account's drops are unclaimed: its buyer connects,
        // then claims. A no-claim account's code is what it always was.
        products: claimed.map((x) => ggselDeliveryCode(x.login, x.password, { unclaimed: x.farm === "autofarm" })),
      });
      await mp.ggselEnableAutoselling(r.externalId).catch(() => {});
    } else {
      r = await mp.digisellerPublish({ title, description, priceUsd, categories: dsCategories });
    }
  } catch (e) {
    await releaseIds(ids, name + " publish failed");
    return { success: false, message: (e && e.message) || String(e) };
  }
  let fed = claimed.map((x) => ({ claim: x, contentId: "" }));
  if (name === "digiseller") {
    const feed = await feedDigiseller(r.externalId, claimed);
    if (feed.error) {
      // The product must come down before any claim goes back; a half-fed
      // product left live would sell accounts that are back on the shelf.
      const down = await takeDownUnsaved("digiseller", r.externalId);
      if (down || !feed.fed.length) {
        await releaseIds(ids, "plati content upload failed");
        return { success: false, message: feed.error };
      }
      await releaseIds(feed.unfed.map((x) => x.ledgerId), "plati content upload failed");
      await markUnrecorded(feed.fed.map((f) => f.claim.ledgerId), "digiseller", r.externalId);
      console.error(
        "noclaimListings: plati product " + r.externalId + " is half-fed and could not be taken down: " +
          feed.fed.length + " account(s) kept committed",
      );
      logEvent({
        category: "noclaim_shop",
        action: "publish_orphan",
        actor: "noclaimListings",
        severity: "error",
        subject: "Plati " + r.externalId,
        count: feed.fed.length,
        detail:
          "content upload failed half way and the product could not be taken down — " +
          "delist it by hand (" + feed.error + ")",
      });
      return {
        success: false,
        message:
          "Plati product " + r.externalId + " got part of its stock before the upload failed and " +
          "could not be taken down — delist it by hand: " + r.externalId + " (" + feed.error + ")",
      };
    }
    fed = feed.fed;
    if (cover) {
      await mp.digisellerUploadImage(r.externalId, cover).catch((e) =>
        console.error("noclaim plati image upload failed:", e.message),
      );
    }
  }
  let row;
  try {
    row = await MarketplaceListing.create({
      marketplace: name,
      externalId: r.externalId,
      // GGSel rows only: the category the offer was filed under. GGSel cannot
      // drop a single product, so taking one unit off republishes the offer
      // (rebuildGgsel) and needs the owner's category back. The field is
      // another market's category node elsewhere; nothing reads it off a GGSel row.
      externalNode: ggCategory,
      url: r.url || "",
      title,
      description,
      price: r.price || priceUsd,
      status: "active",
      autoDeliver: false,
      qtyTarget: qty,
      qtyRemaining: 0,
      // The settle baseline is what we FED, never a read taken now: GGSel
      // attaches products in the background and can still answer 0 (or a
      // partial count) right after the publish, and a sale made before the
      // first settle would then vanish into the baseline — leaving FIFO one
      // unit behind for good, so a delist or rebuild hands a sold account back.
      // The guardian's rule (remaining + fed), for the same reason.
      lastStock: fed.length,
      note: "no-claim auto-delivery: " + claimed.length + " account(s)",
      ...ncs.rowFields(
        set,
        name,
        fed.map((f) => ({ login: f.claim.login, contentId: f.contentId })),
      ),
    });
  } catch (e) {
    await markUnrecorded(ids, name, r.externalId);
    return orphanedPublish(name, r.externalId, e, claimed.length);
  }
  await attachIds(ids, String(row._id));
  if (name === "ggsel") {
    try {
      await ual().finalizeGgselOffer(r.externalId, row._id);
    } catch (e) {
      console.error("noclaimListings ggsel finalize failed:", e.message);
    }
  }
  return {
    success: true,
    id: String(row._id),
    externalId: r.externalId,
    url: r.url || "",
    note: (r.note ? r.note + " " : "") + row.note,
  };
}

// The platform has the offer but we could not record it. Nothing is released:
// on a vault market the credentials are live inside it, and on a claim-at-sale
// market an order against it would reach no row — either way the owner must
// take it down by hand, so say so as loudly as possible.
function orphanedPublish(name, rawId, err, accounts) {
  const msg = (err && err.message) || String(err);
  const externalId = String(rawId || "(the platform returned no id)");
  console.error(
    "noclaimListings: " + name + " offer " + externalId +
      " is LIVE but its row could not be saved: " + msg,
  );
  logEvent({
    category: "noclaim_shop",
    action: "publish_orphan",
    actor: "noclaimListings",
    severity: "error",
    subject: marketLabel(name) + " " + externalId,
    count: accounts || 0,
    detail: "published but the listing row could not be saved — delist it by hand (" + msg + ")",
  });
  return {
    success: false,
    message:
      "published on " + marketLabel(name) + " but the row could not be saved — delist it by hand: " +
      externalId,
  };
}

// Eldorado / PlayerAuctions / G2G: nothing is claimed now. The offer
// advertises what the farm can really hand over (capped), and the market's
// fulfiller claims one account per unit when a paid order lands.
function bulkRowExtra(x) {
  if (!x || typeof x !== "object") return {};
  const out = {};
  if (x.bulkOfferId) out.bulkOfferId = x.bulkOfferId;
  const n = Math.floor(Number(x.bulkPackSize));
  if (Number.isFinite(n) && n >= 2) out.bulkPackSize = n;
  return out.bulkOfferId && out.bulkPackSize ? out : {};
}

async function publishClaimAtSale(
  name,
  { set, body, title, description, priceUsd, cover, cat, pubGame, rowExtra },
) {
  const st = await ncs.stockForSet(set);
  const free = Math.max(0, Math.floor(Number(st && st.free) || 0));
  if (!free) {
    return {
      success: false,
      message: "Out of stock — no free no-claim account holds this whole bundle right now",
    };
  }
  const raw =
    name === "eldorado"
      ? (body.eldorado || {}).quantity
      : name === "playerauctions"
        ? (body.playerauctions || {}).quantity
        : (body.g2g || {}).qty;
  const requested = Math.max(1, parseInt(raw, 10) || 1);
  // This offer's SHARE of the free stock, counting itself as one more sharer
  // (the same split every stock sync applies): advertising min(requested,
  // free) while the set's other claim-at-sale offers already advertise their
  // shares would put more units on sale than exist until the next sync, and a
  // paid order past the real stock comes up short.
  let share = 0;
  try {
    share = Math.max(
      0,
      Math.floor(
        Number(
          await ncs.stockForListing({ noclaimStock: true, marketplace: name, set: set._id }),
        ) || 0,
      ),
    );
  } catch (e) {
    return { success: false, message: "Could not count the no-claim stock right now: " + e.message };
  }
  if (!share) {
    return {
      success: false,
      message:
        "All " + free + " free account(s) for this bundle are already advertised by your other " +
        "no-claim listings — delist one first, or wait for more stock",
    };
  }
  const quantity = Math.max(1, Math.min(requested, share, ncs.ADVERTISE_MAX));
  // A minimum order above what is advertised would be refused (or unsellable)
  // once the quantity is capped to the free stock.
  const minOf = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(quantity, Math.max(1, n)) : undefined;
  };
  let r;
  let externalId;
  let price = priceUsd;
  if (name === "eldorado") {
    const el = body.eldorado || {};
    r = await mp.eldoradoPublish({
      title,
      description,
      priceUsd,
      quantity,
      minQuantity: minOf(el.minQuantity),
      game: el.game || pubGame,
      coverImagePath: cover,
      deliveryTime: el.deliveryTime,
      // Eldorado refuses an offer whose quantity-discount tier is above its
      // quantity ("Invalid discount quantity of: 10 … less or equal to 5"), and
      // the quantity was just capped to the free stock: only the tiers a buyer
      // could reach are sent.
      volumeDiscounts: Array.isArray(el.volumeDiscounts)
        ? el.volumeDiscounts.filter((t) => t && Number(t.quantity) > 1 && Number(t.quantity) <= quantity)
        : el.volumeDiscounts,
    });
    externalId = r.externalId;
    price = r.price || priceUsd;
  } else if (name === "playerauctions") {
    const pa = body.playerauctions || {};
    price = Math.max(mp.PA_MIN_PRICE, Number(priceUsd) || 0);
    r = await mp.playerauctionsPublish({
      game: pa.game || pubGame,
      title,
      description,
      // A no-claim set's drops are still unclaimed: connect first, then claim.
      instruction:
        pa.instruction ||
        require("./playerauctionsCopy").bundleInstruction({ unclaimed: true }),
      priceUsd: price,
      itemsPerUnit: (set.items || []).length || 1,
      totalUnit: quantity,
      minUnitPerOrder: 1,
      deliveryGuarantee: mp.PA_DELIVERY.min20,
      coverImagePath: cover,
    });
    // playerauctionsPublish answers { offerId, id, url } — no externalId.
    externalId = r.offerId;
  } else {
    const g = body.g2g || {};
    // Same all-or-nothing rule as the route: the owner's own pick supplies
    // service, brand, product and attributes together, or none of them do.
    const picked = !!g.brandId;
    r = await mp.g2gPublish({
      serviceId: picked ? g.serviceId : cat.serviceId,
      brandId: picked ? g.brandId : cat.brandId,
      productId: picked ? g.productId : undefined,
      title,
      description,
      priceUsd,
      qty: quantity,
      minQty: minOf(g.minQty),
      currency: g.currency,
      offerAttributes: picked ? g.offerAttributes : undefined,
      deliveryMethodIds: picked ? g.deliveryMethodIds : undefined,
    });
    externalId = r.externalId;
    price = r.price || priceUsd;
  }
  let row;
  try {
    row = await MarketplaceListing.create({
      marketplace: name,
      externalId: String(externalId || ""),
      url: r.url || "",
      title,
      description,
      price,
      status: "active",
      qtyTarget: quantity,
      autoDeliver: false,
      note:
        (r.note ? r.note + " " : "") +
        "no-claim auto-delivery: an account is claimed when an order lands (" + quantity +
        " advertised)",
      ...ncs.rowFields(set, name, []),
      ...(rowExtra || {}),
    });
  } catch (e) {
    return orphanedPublish(name, externalId, e, 0);
  }
  return {
    success: true,
    id: String(row._id),
    externalId: String(externalId),
    url: r.url || "",
    note: row.note,
  };
}

// ---------------------------------------------------------------------------
// Quantity sales (GGSel / Plati)
// ---------------------------------------------------------------------------

// Plati and GGSel hand units out of the pile themselves and never say which;
// the pile is just smaller than we left it. Each unit of the drop is
// attributed FIFO — the oldest undelivered unit — exactly like the engine's
// quantity-sale detection. Returns { sold, read }; `read` is false when the
// stock could not be read, which is different from "nothing sold".
async function settleCore(row) {
  const cur = await freshRow(row);
  if (!cur || !cur.noclaimStock || !QTY_MARKETS.includes(cur.marketplace)) {
    return { sold: 0, read: false };
  }
  const stock = await readStock(cur.marketplace, cur.externalId);
  if (stock == null) return { sold: 0, read: false };
  const prev = cur.lastStock == null ? null : Number(cur.lastStock);
  // No baseline recorded (a write that failed): what our books say is still
  // in the vault is the right one. Adopting today's read instead would swallow
  // every sale since the last settle.
  const last = prev == null || !Number.isFinite(prev) ? undeliveredUnits(cur).length : prev;
  const dropped = last - stock;
  // Compare-and-set on the baseline: of two settlers that read the same drop
  // (the pass and a delist, or two processes) only the one that moves
  // lastStock attributes it, so no sale is counted twice.
  const w = await MarketplaceListing.updateOne(
    { _id: cur._id, lastStock: cur.lastStock == null ? null : cur.lastStock },
    { $set: { lastStock: stock } },
  ).catch(() => null);
  if (dropped <= 0 || !w || !w.modifiedCount) return { sold: 0, read: true };
  const now = new Date();
  let sold = 0;
  for (const u of undeliveredUnits(cur)) {
    if (sold >= dropped) break;
    // The stamp is the claim on the victim: only a unit still undelivered in
    // the database can be the one this drop sold.
    const s = await MarketplaceListing.updateOne(
      { _id: cur._id, units: { $elemMatch: { login: u.login, deliveredAt: null } } },
      { $set: { "units.$.deliveredAt": now, "units.$.orderId": "qty-sale" } },
    ).catch(() => null);
    if (!s || !s.modifiedCount) continue;
    sold++;
    const ledger = (await ledgersForLogins([u.login])).get(lower(u.login));
    if (ledger) {
      await markSoldIds([ledger._id], {
        market: cur.marketplace,
        priceUsd: Number(cur.price) || 0,
        reason: cur.marketplace + " sale",
      });
    } else {
      console.error(
        "noclaimListings: sold unit " + u.login + " on " + cur.externalId + " has no ledger",
      );
    }
  }
  if (sold < dropped) {
    console.error(
      "noclaimListings: " + cur.marketplace + " " + cur.externalId + " stock fell by " + dropped +
        " but only " + sold + " unit(s) were on the books",
    );
  }
  return { sold, read: true };
}

async function settleQuantitySales(row) {
  if (!row || !row._id) return 0;
  const r = await withRowLock(row, () => settleCore(row));
  return r.sold;
}

// ---------------------------------------------------------------------------
// Delist + Gameflip hooks
// ---------------------------------------------------------------------------

// When beforeDelist last READ the platform's stock, per row id, so the
// matching afterDelist knows whether the pre-delist settle can be trusted. A
// read older than this is not "just before the delist" any more.
const preDelistReads = new Map();
const PRE_DELIST_TRUST_MS = 10 * 60 * 1000;

async function beforeDelist(row) {
  if (!row || !row._id || !row.noclaimStock) return { sold: 0 };
  delisting.set(String(row._id), { at: Date.now(), wasActive: row.status === "active" });
  if (!QTY_MARKETS.includes(row.marketplace)) return { sold: 0 };
  try {
    const r = await withRowLock(row, () => settleCore(row));
    if (r.read) preDelistReads.set(String(row._id), Date.now());
    else preDelistReads.delete(String(row._id));
    return { sold: r.sold };
  } catch (e) {
    console.error("noclaimListings beforeDelist settle failed:", e && e.message);
    return { sold: 0 };
  }
}

// A vault row that is off sale for good: hand its undelivered units back.
// Quantity rows are settled once more first — a paused GGSel offer and a
// disabled Plati product still report their stock, and this closes the window
// between beforeDelist and the platform delist. When the stock could not be
// read before OR after, a unit sold since the last settle looks exactly like
// an unsold one, so the units are HELD (lastError says why) and the pass
// retries the release once the platform answers.
async function releaseDownRow(row, { readBefore = false, strict = false, listingGone = false } = {}) {
  let cur = row;
  let sold = 0;
  if (QTY_MARKETS.includes(cur.marketplace)) {
    const s = await settleCore(cur);
    sold = s.sold;
    cur = (await freshRow(cur)) || cur;
    if (!s.read && !readBefore) {
      const held = undeliveredUnits(cur).length;
      if (held) {
        await MarketplaceListing.updateOne(
          { _id: cur._id },
          {
            $set: {
              lastError:
                HOLD_PREFIX + held + " account(s) kept committed — " + marketLabel(cur.marketplace) +
                " stock could not be read to tell sold units from unsold; the no-claim pass releases " +
                "them once it can",
            },
          },
        ).catch(() => {});
      }
      return { released: 0, sold, held };
    }
  }
  const pending = undeliveredUnits(cur);
  let released = 0;
  if (pending.length) {
    const owned = await ownedLedgers(
      await ledgersForLogins(pending.map((u) => u.login)),
      cur._id,
      { strict },
    );
    const ids = pending.map((u) => owned.get(lower(u.login))).filter(Boolean).map((l) => l._id);
    released = await releaseIds(ids, "listing delisted", { listingGone });
  }
  if (String(cur.lastError || "").startsWith(HOLD_PREFIX)) {
    await MarketplaceListing.updateOne({ _id: cur._id }, { $set: { lastError: "" } }).catch(() => {});
  }
  return { released, sold, held: 0 };
}

// Called by the delist route after the platform delist. `outcome` is the
// route's verdict: "sold" (the platform said it already sold), "gone", or ""
// (delisted). `gone`: the route has the market's own word that the listing no
// longer exists there (its verified Gameflip take-down) — what an auto-farm
// account's hand-back waits for. Returns { released, sold, held }.
async function afterDelist(row, { outcome = "", gone = false } = {}) {
  const out = { released: 0, sold: 0, held: 0 };
  if (!row || !row._id || !row.noclaimStock) return out;
  const readAt = preDelistReads.get(String(row._id)) || 0;
  const readBefore = Date.now() - readAt < PRE_DELIST_TRUST_MS;
  preDelistReads.delete(String(row._id));
  // Was the row live when the owner clicked Delist? Unknown (no beforeDelist)
  // or already off sale → only ledgers pointing exactly at this row are its.
  const st = delistingState(row);
  const strict = !(st && st.wasActive);
  try {
    await withRowLock(row, async () => {
      const cur = (await freshRow(row)) || row;
      if (outcome === "sold" && cur.marketplace === "gameflip") {
        // Gameflip's "sold" names the one account the listing carried.
        out.sold = (await onGameflipSold(cur, { priceUsd: cur.price })).sold;
      } else if (ncs.VAULT_MARKETS.includes(cur.marketplace)) {
        // On GGSel / Plati the stock count, not the delist call's wording, says
        // how many units sold, so every outcome settles and hands back the rest.
        // Claim-at-sale rows only ever carry delivered units — nothing to return.
        const r = await releaseDownRow(cur, { readBefore, strict, listingGone: gone === true });
        out.released = r.released;
        out.sold = r.sold;
        out.held = r.held;
      }
      logEvent({
        category: "noclaim_shop",
        action: "delisted",
        actor: "noclaimListings",
        subject: marketLabel(cur.marketplace) + " " + (cur.externalId || ""),
        subjectId: cur._id,
        count: out.released,
        detail:
          "no-claim listing delisted" + (outcome ? " (" + outcome + ")" : "") + ": " + out.released +
          " account(s) released, " + out.sold + " sold" + (out.held ? ", " + out.held + " held" : ""),
      });
    });
  } finally {
    delisting.delete(String(row._id));
  }
  return out;
}

// gameflipFulfiller's sold path: the listing's one account went to a buyer.
async function onGameflipSold(row, { priceUsd = 0 } = {}) {
  const out = { sold: 0 };
  if (!row || !row._id || !row.noclaimStock) return out;
  const cur = (await freshRow(row)) || row;
  // The live unit — or, on a retry after the stamp landed, the unit this very
  // sale already stamped, so a failed markSold is finished instead of skipped.
  const unit =
    undeliveredUnits(cur)[0] ||
    ((cur.units || []).map(plainUnit).find((u) => u.login && u.orderId === "gameflip-sale") || null);
  if (!unit) return out;
  const ledger = (await ledgersForLogins([unit.login])).get(lower(unit.login));
  // The ledger first: it is what every release decision reads, so a stamp that
  // then fails leaves a sold account that can never be handed back.
  if (ledger) {
    out.sold = await markSoldIds([ledger._id], {
      market: "gameflip",
      priceUsd: Number(priceUsd) || Number(cur.price) || 0,
      reason: "gameflip sale",
    });
  } else {
    console.error("noclaimListings: gameflip sale of " + unit.login + " has no ledger");
  }
  if (!unit.deliveredAt) {
    await MarketplaceListing.updateOne(
      { _id: cur._id, units: { $elemMatch: { login: unit.login, deliveredAt: null } } },
      { $set: { "units.$.deliveredAt": new Date(), "units.$.orderId": "gameflip-sale" } },
    ).catch((e) => console.error("noclaimListings gameflip sale stamp failed:", e.message));
  }
  return out;
}

// A Gameflip listing that reads CANCELLED was paid for and then refunded: its
// buyer has seen the login, so "the listing never sold" is not "nobody has the
// account" — released, it would be sold to a second buyer while the first
// still has its password. Whichever farm it came from, the account is retired
// instead, and nothing of the row is ever handed back.
//
// (That reading of "cancelled" has never been seen at work: Gameflip's docs
// list it as a listing status, and of 1,278 Gameflip rows of ours none had
// read it by 2026-10-12. Where Gameflip really records a refund is the ORDER —
// it reads "rescinded" while its listing stays "sold" for good — and that is
// read by refundWatchStep. Both end in the same mark and the same booking.)
//
// Step one, and the durable one: the row itself is told. Every unit still
// waiting for a buyer is marked REFUNDED, after which no path here counts it
// as waiting (undeliveredUnits) — whatever becomes of the row or its listing
// afterwards — and the booking is retried until it lands (finishRefunds).
// THROWS when the mark cannot be written: nothing durable says "refunded"
// then, and the caller must not treat the row as settled.
//
// A unit ALREADY BOOKED AS A SALE of this listing (SALE_ORDERS) is the
// refund's as well: whoever that sale was booked for is the buyer Gameflip has
// now refunded. Its sale stamp comes off with the same mark, in one write:
// from here it reads "refund seen, still to be booked" like any other, and the
// booking takes the sale off the books (bookRefunds).
async function markRefundSeen(cur) {
  for (const u of undeliveredUnits(cur)) {
    await MarketplaceListing.updateOne(
      { _id: cur._id, units: { $elemMatch: { login: u.login, deliveredAt: null } } },
      { $set: { "units.$.orderId": REFUNDED_ORDER } },
    );
  }
  await markSalesRefunded(cur);
}

// The second half of it, and all of it for a listing that SOLD in our books
// and was refunded afterwards (refundWatchStep): every unit booked as a sale of
// this listing reads "refund seen, still to be booked". Returns how many units
// were marked; throws when a mark cannot be written.
async function markSalesRefunded(cur) {
  let n = 0;
  for (const u of saleUnits(cur)) {
    const r = await MarketplaceListing.updateOne(
      { _id: cur._id, units: { $elemMatch: { login: u.login, orderId: u.orderId, deliveredAt: { $ne: null } } } },
      { $set: { "units.$.orderId": REFUNDED_ORDER, "units.$.deliveredAt": null } },
    );
    if (r && r.modifiedCount) n++;
  }
  return n;
}

// Step two: close the ledger of every unit marked refunded (burnGameflipUnit),
// and with it the unit. Exactly the ledgers a release would have handed back
// are retired, no others (the rule of ownedLedgers — read strictly here: a
// read that fails throws, and nothing is decided on it). A unit whose ledger
// is not this row's to close has nothing to book and is closed as it is:
//   - already a buyer's or a hand sale's ("sold" / "removed"): settled;
//   - anything else — no ledger of ours, a ledger that is free or auto-listed,
//     one committed to another LIVE listing, one pinned for the owner — is an
//     account whose login was seen and which this cannot keep off sale. That
//     is said, once (noteRefundStray): never guessed at, never silent.
// A ledger that is ALREADY "sold" was closed before the refund was seen:
//   - as a refund's, as the owner's own hand sale, or as the sale of some
//     other listing: settled, and not this one's to undo;
//   - as THIS listing's sale, it is the sale Gameflip has refunded, and it is
//     taken off the books (unbookGameflipSale): never released, only no
//     longer a sale. And then — in the same pass or, whatever stopped it, in
//     any later one — everything else that was written about that sale is put
//     right (correctUnbooked). The unit is closed only when all of it is: until
//     then it stays "refund seen, still to be booked" and is found again.
// Returns { burned, stuck }: `burned` counts the ledgers closed as retired or
// turned from a sale into that; `stuck` are the units STILL to book, because
// their ledger write did not land (it is still "manual", or still a sale), its
// sale's own clean-up may be in the middle of writing, or a record of the sale
// could not be corrected (`why` says which; `booked` = the account itself is
// closed already, only its sale is still on some book).
// `unmarked`: the caller has Gameflip's own "cancelled" for this row right now,
// so every unit still waiting for a buyer — and every unit booked as a sale of
// it — is a refund's, marked or not.
async function bookRefunds(row, { unmarked = false } = {}) {
  const out = { burned: 0, stuck: [] };
  const pending = refundUnits(row).concat(unmarked ? undeliveredUnits(row) : [], unmarked ? saleUnits(row) : []);
  if (!pending.length) return out;
  const rowId = String(row._id);
  const ledgers = await ledgersForLogins(pending.map((u) => u.login));
  for (const u of pending) {
    const ledger = ledgers.get(lower(u.login)) || null;
    let stray = "";
    let unbooked = null; // { ledger, was }: a sale taken off the books, every record of it right
    if (!ledger) {
      stray = "no ledger of ours records it";
    } else if (ledger.status === "manual") {
      const ptr = String(ledger.manualListing || "");
      if (isUnrecorded(ledger)) {
        stray = "its claim is pinned for you: " + String(ledger.note || "").slice(0, 120);
      } else if (ptr && ptr !== rowId) {
        // A pointer at a row that is off sale is stale, and the account this
        // row's all the same; at a live one it is that listing's. (A pointer
        // that is not an id at all names no row.)
        let other = null;
        try {
          other = await MarketplaceListing.findById(ptr, { status: 1, marketplace: 1, externalId: 1 }).lean();
        } catch (e) {
          if (!(e && e.name === "CastError")) throw e;
        }
        if (other && other.status === "active") {
          stray =
            "it is committed to another live listing (" + marketLabel(other.marketplace) + " " +
            String(other.externalId || ptr) + ")";
        }
      }
      if (!stray) {
        const n = await burnGameflipUnit(row, ledger, retireReasonFor(row));
        out.burned += n;
        if (n) continue; // its unit was closed with it
        let status = "manual"; // unreadable = not known settled
        try {
          const now = await UnclaimedAccount.findById(ledger._id).lean();
          status = now ? String(now.status || "") : "gone";
        } catch {
          /* stays "manual" */
        }
        if (status === "manual") {
          out.stuck.push({ unit: u, ledger });
          continue;
        }
      }
    } else if (ledger.status === "sold") {
      const wait = (led, why) => out.stuck.push({ unit: u, ledger: led, why, booked: true });
      const running = "its sale's own clean-up may still be running — tried again in a few minutes";
      let led = ledger;
      let was = null;
      if (saleOfRow(led, rowId)) {
        if (cleanupMayBeRunning(led)) {
          wait(led, running);
          continue;
        }
        const r = await unbookGameflipSale(row, led);
        if (!r.settled) {
          wait(led, "its sale could not be taken off the books");
          continue;
        }
        if (r.converted) out.burned += 1;
        was = r.was;
        led = r.ledger;
      }
      if (unbookedSaleOfRow(led, rowId)) {
        // Read again since the write above: a clean-up that began in that
        // instant writes the sale's words AFTER anything corrected here.
        if (cleanupMayBeRunning(led)) {
          wait(led, running);
          continue;
        }
        const why = await correctUnbooked(row, led, was);
        if (why) {
          wait(led, why);
          continue;
        }
        unbooked = { ledger: led, was };
      }
    } else if (ledger.status !== "removed") {
      stray = "its ledger says \"" + ledger.status + "\", which is stock";
    }
    const closed = await closeRefundUnit(row, u);
    // Said by whoever closes the unit, so once — and only after every record
    // of the sale is right.
    if (unbooked && closed) noteUnbooked(row, unbooked.ledger, unbooked.was);
    if (stray) noteRefundStray(row, u, ledger, stray);
  }
  return out;
}

// Close a unit whose refund is booked: it reads "refunded", and delivered to
// nobody. Returns true for the call whose write closed it (of two, one).
async function closeRefundUnit(row, u) {
  let closed = false;
  const a = await MarketplaceListing.updateOne(
    { _id: row._id, units: { $elemMatch: { login: u.login, deliveredAt: null, orderId: REFUNDED_ORDER } } },
    { $set: { "units.$.deliveredAt": new Date() } },
  ).catch(() => null);
  if (a && a.modifiedCount) closed = true;
  // A sale unit settled without its mark (the mark could not be written):
  // the listing was refunded all the same, so the unit is no delivery.
  if (u.deliveredAt && SALE_ORDERS.includes(u.orderId)) {
    const b = await MarketplaceListing.updateOne(
      { _id: row._id, units: { $elemMatch: { login: u.login, orderId: u.orderId } } },
      { $set: { "units.$.orderId": REFUNDED_ORDER } },
    ).catch(() => null);
    if (b && b.modifiedCount) closed = true;
  }
  return closed;
}

// The words a marked unit's account is retired with: a listing Gameflip called
// cancelled (the refund), unless the row says its unit was marked because a
// listed drop was claimed before the listing sold (usedRow).
function retireReasonFor(row) {
  return usedRow(row) ? USED_REASON : BURNED_REASON;
}

// Is this "sold" ledger the sale of THIS row's Gameflip listing — and one that
// may be undone? Never a ledger closed over a refund already, never the
// owner's own hand sale, never a sale that is not this listing's.
function saleOfRow(ledger, rowId) {
  const note = String((ledger && ledger.note) || "");
  return (
    !!ledger &&
    ledger.status === "sold" &&
    String(ledger.manualListing || "") === String(rowId) &&
    lower(ledger.soldMarket || ledger.market) === "gameflip" &&
    !RETIRED_UNSOLD.test(note) &&
    !HAND_SALE.test(note)
  );
}

// May the post-sale pass of this sold ledger's own farm be at work on it right
// now (CLEANUP_SETTLE_MS)? A no-claim bot's: its lease was taken a moment ago
// (noclaimStock.spendPending stamps manualSpentAt before it starts). An
// auto-farm account's: a look at it began a moment ago and has not finished
// (utils/autofarmStock.retirePending stamps lastCheckedAt first, manualSpentAt
// last).
function cleanupMayBeRunning(ledger, now = Date.now()) {
  const fresh = (d) => !!d && now - ms(d) < CLEANUP_SETTLE_MS;
  if (String((ledger && ledger.farm) || "") === "autofarm") return !ledger.manualSpentAt && fresh(ledger.lastCheckedAt);
  return fresh(ledger && ledger.manualSpentAt);
}

// Was this "sold" ledger a sale of THIS row's listing that has been taken off
// the books (UNBOOKED_REASON)? Then what was written about that sale elsewhere
// may still be owed its correction (correctUnbooked).
function unbookedSaleOfRow(ledger, rowId) {
  return (
    !!ledger &&
    ledger.status === "sold" &&
    String(ledger.manualListing || "") === String(rowId) &&
    String(ledger.note || "") === UNBOOKED_REASON
  );
}

// A sale of this row's listing that was booked — and then Gameflip refunded
// its buyer. The account is where a sold one is and stays there (that buyer
// has seen the login); only the SALE comes off the books, and this is the
// first and the deciding step of it: the ledger, by the claim layer's own
// write (noclaimStock.refundSale) — a refund's words in its note
// (UNBOOKED_REASON), no price. From that moment no counter, list or demand
// model that reads the ledger takes it for a sale. Everything else that was
// written about the sale follows it (correctUnbooked).
// Returns { settled, converted, was, ledger }: `settled` false = the ledger
// still reads as a sale (the write did not land) and the caller comes back;
// `converted` = this very call took it off the books (of two callers, one),
// with what it had said (`was`); `ledger` = as it reads now.
async function unbookGameflipSale(row, ledger) {
  const [mine] = await ncs.refundSale([ledger._id], { reason: UNBOOKED_REASON, listingId: String(row._id) });
  // Whatever that call reported — a write can land and its answer be lost —
  // the ledger itself says whether the sale is off the books.
  const now = await UnclaimedAccount.findById(ledger._id).lean();
  if (!now) return { settled: true, converted: false, was: null, ledger: null }; // no ledger: nothing left to un-book
  return {
    settled: now.status === "sold" && RETIRED_UNSOLD.test(String(now.note || "")),
    converted: !!mine,
    was: mine ? mine.was : null,
    ledger: now,
  };
}

// Everything BESIDE the ledger that says "sale" of a sale taken off the books,
// put right. Each part corrects only what still says so, so this is simply
// called again — by the next pass, or by another process after a restart —
// until none of it does:
//   1. what its farm's clean-up wrote and said: a no-claim bot's spent view
//      and pool note (unclaimedAutoList.correctRefundedSale), an auto-farm
//      account's once-only marker, its message and its pool note
//      (autofarmStock.correctRefundedSale);
//   2. what the sale watcher recorded for the demand models and the price
//      evidence, and the row that still reads "sold" (withdrawRowSale).
// Returns "" when every record is right, else why not — and the caller keeps
// the unit open. A build whose other files cannot do their part (deployed
// half-way) is one of those reasons, and is said like the others: a sale that
// is off one book and still on the next is never called finished.
async function correctUnbooked(row, ledger, was) {
  const said = was || { note: "", priceUsd: Math.max(0, Number(row.price) || 0), market: "gameflip" };
  try {
    let r;
    if (isAutofarm(ledger)) {
      const afs = require("./autofarmStock");
      if (typeof afs.correctRefundedSale !== "function") return "this build's auto-farm clean-up cannot correct a refunded sale";
      r = await afs.correctRefundedSale(ledger, UNBOOKED_REASON, { was: said });
    } else {
      if (typeof ual().correctRefundedSale !== "function") return "this build's no-claim clean-up cannot correct a refunded sale";
      r = await ual().correctRefundedSale(ledger, UNBOOKED_REASON, { label: "manual no-claim listing" });
    }
    // An answer without its list of what failed is an older build's: it logs a
    // failed write and reports nothing, so nothing here could know.
    if (!r || !Array.isArray(r.errors)) return "this build's clean-up does not say whether its records were corrected";
    if (r.errors.length) return "a record of its sale could not be corrected (" + String(r.errors[0]).slice(0, 160) + ")";
    await withdrawRowSale(row);
  } catch (e) {
    return "a record of its sale could not be corrected (" + String((e && e.message) || e).slice(0, 160) + ")";
  }
  return "";
}

// What the sale watcher wrote when it booked a sale of this row's listing —
// besides the ledger — for a sale that Gameflip has refunded:
//   - the sale signal the demand models and the price evidence count
//     (saleLearning.recordListingSale) is counted nowhere any more;
//   - the row no longer reads "sold". Everything that reads a sold ROW as a
//     sale — the price evidence, the price tracker's ledger and through it the
//     demand model, the health page, the auto-farm's "the last unit of this
//     bundle sold, list another" — would otherwise count it once its signal is
//     gone, and date it to this write. It reads "removed", as the row of a
//     listing Gameflip calls cancelled does. NOT while the row still owes its
//     chain a relist the watcher is retrying (RELIST_FAILED: that lane reads
//     "sold" rows only): it is left as it is, and whoever calls this next
//     finds it once the relist has landed or was given up.
// Both only change what still says "sale", so it is called as often as a
// caller likes. THROWS when a write fails or this build cannot do it.
async function withdrawRowSale(row) {
  const learning = require("./saleLearning");
  if (typeof learning.forgetListingSale !== "function") {
    throw new Error("this build's sale learning cannot withdraw a sale signal");
  }
  await learning.forgetListingSale(row);
  // With the reason, when the row has nothing else to say; else only the status
  // (why a chain was stopped is not written over).
  const a = await MarketplaceListing.updateOne(
    { _id: row._id, status: "sold", lastError: { $in: ["", null] } },
    { $set: { status: "removed", lastError: REFUNDED_ROW_NOTE } },
  );
  if (a && a.modifiedCount) return;
  await MarketplaceListing.updateOne(
    { _id: row._id, status: "sold", $nor: [{ qtyRemaining: { $gt: 0 }, lastError: RELIST_FAILED }] },
    { $set: { status: "removed" } },
  );
}

// A booked sale is off the books, every record of it right, and its unit has
// just been closed: on record, and — for a no-claim bot's account whose sale
// its clean-up had announced (manualSpentAt: the lease that clean-up takes) —
// said to the owner, once. (An auto-farm account's own correction has said it,
// by its once-only marker. A sale no clean-up had got to is said by that
// clean-up when it comes, as "RETIRED, not sold".)
function noteUnbooked(row, ledger, was) {
  const login = ledger.login || ledger.loginLower || "";
  const said = was || { note: "", priceUsd: Math.max(0, Number(row.price) || 0) };
  logEvent({
    category: "noclaim_shop",
    action: "sale_refunded",
    actor: "noclaimListings",
    severity: "warn",
    subject: login,
    game: ledger.game || "",
    count: 1,
    detail:
      "its Gameflip listing " + String(row.externalId || "?") + " had been booked as a sale (" + (said.note || "a sale") +
      (said.priceUsd ? ", $" + Number(said.priceUsd).toFixed(2) : "") + "); Gameflip has since refunded its buyer: " +
      "the sale is off the books, the account stays retired",
  });
  if (isAutofarm(ledger) || !ledger.manualSpentAt) return;
  try {
    ual().sayRefundedSale(ledger, UNBOOKED_REASON, { label: "manual no-claim listing", was: said });
  } catch (e) {
    console.error("noclaimListings: the refund of " + login + "'s sale could not be said:", e && e.message);
  }
}

// An account whose login a refunded buyer has seen, and which bookRefunds
// cannot retire because it is not this listing's. Nothing here keeps it off
// sale, so the owner is told — once a unit (in memory).
const refundStrayTold = new Set(); // "rowId|login"
function noteRefundStray(row, unit, ledger, why) {
  const key = String(row._id) + "|" + lower(unit.login);
  if (refundStrayTold.has(key)) return;
  refundStrayTold.add(key);
  logEvent({
    category: "noclaim_shop",
    action: "refund_stray",
    actor: "noclaimListings",
    severity: "error",
    subject: unit.login,
    game: (ledger && ledger.game) || "",
    count: 1,
    detail:
      "its Gameflip listing " + String(row.externalId || "?") + " was paid for and then cancelled — its login " +
      "has been seen — but the account is not that listing's to retire: " + why,
  });
  tellOwner(
    "⚠️ A refunded Gameflip sale left an account that could not be retired\n\n" + unit.login +
      ": its Gameflip listing " + String(row.externalId || "?") + " was paid for and then cancelled — the buyer " +
      "has seen its login — but " + why + ".\nNothing here keeps that account from being sold again: take it " +
      "off sale by hand. Said once.",
  );
}

// A refund that is SEEN and not booked yet, per listing row: when it was first
// found waiting, and whether the owner has been told. One clock and one
// message a row, whoever finds it waiting — the watcher's hook (whose mark may
// not even have been written: writes refused, nothing on record) or the pass
// (finishRefunds). Waiting is the safe side and usually one minute long; one
// that lasts is said, once: the account earns nothing anywhere and may still
// be farming a login somebody has seen.
const REFUND_TELL_AFTER_MS = 30 * 60 * 1000;
const refundWaiting = new Map(); // row id -> { since, told }
function noteRefundWaiting(row, { login = "", game = "", farm = null, why = "", booked = false } = {}) {
  const id = String(row._id);
  const w = refundWaiting.get(id) || { since: Date.now(), told: false };
  refundWaiting.set(id, w);
  if (w.told || Date.now() - w.since < REFUND_TELL_AFTER_MS) return;
  w.told = true;
  const who = login || row.accountLogin || "its account";
  const reason = String(why || "").slice(0, 160);
  const ext = String(row.externalId || "?");
  // A sale that was BOOKED and then refunded: its account is closed already
  // and can be sold nowhere — what waits is the sale coming off the books, or
  // off a record beside them. A different thing to look at, said differently.
  if (booked) {
    logEvent({
      category: "noclaim_shop",
      action: "refund_not_booked",
      actor: "noclaimListings",
      severity: "error",
      subject: who,
      game,
      count: 1,
      detail:
        "the sale of its Gameflip listing " + ext + " was refunded, but it is still on the books as a sale — the " +
        "account itself is closed, never sold again" + (reason ? ": " + reason : ""),
    });
    tellOwner(
      "⚠️ A refunded Gameflip sale is still on the books as a sale\n\n" + who + (game ? " (" + game + ")" : "") +
        ": the sale of its Gameflip listing " + ext + " was refunded, but for " +
        Math.round((Date.now() - w.since) / 60000) + " min it could not be taken off the books" +
        (reason ? " (" + reason + ")" : "") + ".\nThe account itself is safe — it is closed and never sold again — " +
        "but until this clears it still counts as a sale somewhere. It is tried again by itself; if this does " +
        "not clear, it needs a look. Said once.",
    );
    return;
  }
  // The same mark, and the same wait, for an account retired because a listed
  // drop of it was claimed before its listing sold (usedBeforeSold): said as
  // what it is.
  const used = usedRow(row);
  logEvent({
    category: "noclaim_shop",
    action: "refund_not_booked",
    actor: "noclaimListings",
    severity: "error",
    subject: who,
    game,
    count: 1,
    detail:
      (used
        ? "a listed drop of it was claimed before its Gameflip listing " + ext + " sold, but the "
        : "its Gameflip listing " + ext + " was paid for and then cancelled, but the ") +
      "account could not be booked as retired — it stays committed (sold nowhere), never released" +
      (reason ? ": " + reason : ""),
  });
  tellOwner(
    (used ? "⚠️ A used account is still not booked as retired\n\n" : "⚠️ A refunded Gameflip sale is still not booked\n\n") +
      who + (game ? " (" + game + ")" : "") +
      (used
        ? ": a listed drop of it was claimed before its Gameflip listing " + ext + " sold — somebody has its login — "
        : ": its Gameflip listing " + ext + " was paid for and then cancelled — the buyer has seen its login — ") +
      "but for " + Math.round((Date.now() - w.since) / 60000) + " min the account could not " +
      "be booked as retired" + (reason ? " (" + reason + ")" : "") + ".\nIt stays committed, so it is sold " +
      "nowhere, and nothing hands it back" + (farm === "" ? " — but it is still in its bot" : "") +
      ". It is tried again by itself; if this does not clear, it needs a look. Said once.",
  );
}

// gameflipFulfiller's CANCELLED path, called while the row is still on sale in
// our books — the reverse of every release, and for the reverse reason. A
// ledger closed early can sell nothing twice; a row retired before its refund
// is on record is one whose account a later, ordinary retirement would hand
// back. So the watcher retires the row only when this has not thrown and
// `pending` is 0; until then the row stays as it is and the watcher is back in
// a minute. Never releases anything.
async function onGameflipCancelled(row) {
  if (!row || !row._id || !row.noclaimStock) return { burned: 0, pending: 0 };
  try {
    const out = await bookCancelled(row);
    if (out.pending) noteRefundWaiting(row, out.waiting);
    else refundWaiting.delete(String(row._id));
    return { burned: out.burned, pending: out.pending };
  } catch (e) {
    noteRefundWaiting(row, { why: (e && e.message) || String(e) });
    throw e;
  }
}

async function bookCancelled(row) {
  const out = { burned: 0, pending: 0, waiting: {} };
  // Read here, and strictly — a read that fails throws (not booked), and the
  // caller's copy of the row is never what a refund is decided on.
  let cur = await MarketplaceListing.findById(row._id).lean();
  if (!cur) return out;
  // The mark and the booking do not wait for each other: a ledger is closed
  // even when its unit could not be marked (it is what every release reads),
  // and a unit is marked even when its ledger will not close (it is what the
  // retry, and every later retirement of the row, goes by).
  let unmarked = null;
  try {
    await markRefundSeen(cur);
    cur = (await MarketplaceListing.findById(row._id).lean()) || cur;
  } catch (e) {
    unmarked = e;
  }
  const r = await bookRefunds(cur, { unmarked: true });
  out.burned = r.burned;
  out.pending = r.stuck.length;
  // Neither on record nor booked: nothing durable says "refunded" — the
  // caller must keep the row exactly as it is and come back.
  if (unmarked && out.pending) throw unmarked;
  if (out.pending) out.waiting = waitingOf(r.stuck[0]);
  return out;
}

// What noteRefundWaiting says about a unit bookRefunds left stuck.
function waitingOf(stuck) {
  const ledger = (stuck && stuck.ledger) || {};
  return {
    login: (stuck && stuck.unit && stuck.unit.login) || "",
    game: ledger.game || "",
    farm: String(ledger.farm || ""),
    why: (stuck && stuck.why) || "its ledger could not be written",
    booked: !!(stuck && stuck.booked),
  };
}

// gameflipFulfiller's retire path (404 / expired / cancelled): the listing
// never sold, so its account goes back — "manual" only; a sold ledger is never
// released, and neither is a unit whose refund was seen (undeliveredUnits).
// `gone`: Gameflip answered 404 for it (an auto-farm account is handed back on
// nothing less; one retired as expired stays held, and the pass's limbo step
// settles it). `burned`: it was retired as cancelled — the one retirement that
// hands nothing back. The watcher has booked that already (onGameflipCancelled,
// before it retired the row), so there is normally nothing left to do here; a
// caller that retires first is served all the same, and what does not land now
// is finished by the pass (finishRefunds).
async function onGameflipRetired(row, { reason = "", gone = false, burned = false } = {}) {
  const out = { released: 0 };
  if (!row || !row._id || !row.noclaimStock) return out;
  // A row this process has seen CANCELLED and could not even mark (writes were
  // refused: nothing is on record) is a refund's all the same, whatever
  // Gameflip says about the listing now.
  if (burned || refundWaiting.has(String(row._id))) {
    out.burned = (await onGameflipCancelled(row)).burned;
    return out;
  }
  const cur = (await freshRow(row)) || row;
  const pending = undeliveredUnits(cur);
  if (!pending.length) return out;
  const owned = await ownedLedgers(await ledgersForLogins(pending.map((u) => u.login)), cur._id);
  const mine = pending.map((u) => owned.get(lower(u.login))).filter(Boolean);
  const ids = mine.map((l) => l._id);
  out.released = await releaseIds(ids, reason || "gameflip listing retired", { listingGone: gone === true });
  return out;
}

// ---------------------------------------------------------------------------
// Unit removal
// ---------------------------------------------------------------------------

// Take ONE undelivered unit off a vault row. Returns { ok, removed, error? }:
// ok:false means the account may still be on sale (nothing may be released);
// removed:false with ok:true means there was nothing of ours to take off. The
// removed unit's ledger is the CALLER's to decide (release / removed / sold).
async function removeUnit(row, login, { reason = "" } = {}) {
  if (!row || !row._id) return { ok: true, removed: false };
  return withRowLock(row, () => removeUnitLocked(row, login, String(reason || "")));
}

async function removeUnitLocked(row, login, reason) {
  const l = lower(login);
  if (!l) return { ok: true, removed: false };
  let cur = await freshRow(row);
  if (!cur || cur.status !== "active") return { ok: true, removed: false };
  // The owner is delisting this row right now: its delist settles and hands
  // back every unit itself, and a rebuild or replacement here would put it
  // back on sale. ok:false so no caller releases anything; the next pass
  // finds the row gone and acts on the ledger then.
  if (delistingState(cur)) return { ok: false, removed: false, error: "listing is being delisted" };
  if (cur.marketplace === "gameflip") return removeGameflipUnit(cur, l, reason);
  if (!QTY_MARKETS.includes(cur.marketplace)) return { ok: true, removed: false };
  // Settle first: a unit the platform already sold must be stamped sold
  // before anything decides it was not.
  await settleCore(cur).catch((e) =>
    console.error("noclaimListings pre-removal settle failed:", e.message),
  );
  cur = (await freshRow(cur)) || cur;
  if (cur.status !== "active") return { ok: true, removed: false };
  const pending = undeliveredUnits(cur);
  const unit = pending.find((u) => lower(u.login) === l);
  if (!unit) return { ok: true, removed: false };
  const keep = pending.filter((u) => u !== unit);
  if (cur.marketplace === "digiseller") return removeDigisellerUnit(cur, unit, keep, reason);
  if (!keep.length) {
    const d = await ual().delistRowVerified(cur, reason || "last unit removed");
    if (!d || !d.ok) return { ok: false, removed: false, error: (d && d.error) || "delist failed" };
    return { ok: true, removed: true };
  }
  return rebuildGgsel(cur, keep, reason);
}

// Gameflip's own word on a listing: its status; "gone" when Gameflip no longer
// has it (a deleted listing 404s — a SOLD one stays readable for good); "" when
// it would not say. Gone is Gameflip's own 404 and nothing else
// (utils/gameflipGone): an error that merely SAYS "not found", or a 404 from
// something in between, is no answer about the listing — and everything that
// reads "gone" here hands an account back.
async function gameflipState(externalId) {
  try {
    return String((await mp.gameflipListingStatus(externalId)) || "") || "unknown";
  } catch (e) {
    return gameflipGone(e) ? "gone" : "";
  }
}

// Statuses of a Gameflip listing that is ours to bin: on sale, off sale with
// the login still attached (a take-down that stopped half way), or expired
// there (dead for every buyer, the login still in it). Never one a buyer is in
// the middle of ("sale_pending") or was ("cancelled": paid, then refunded —
// its login has been seen).
const GF_BINNABLE = ["onsale", "draft", "ready", "expired"];

// Take a Gameflip listing down and answer with GAMEFLIP's word on it afterwards,
// never ours. Under its limiter Gameflip answers a status patch with 200 and
// changes nothing, and a delete can fail after the listing went to draft — a
// draft keeps the login. { state, status }:
//   "gone"        Gameflip no longer has it — the only answer an account may
//                 be handed back on;
//   "sold"        a buyer has it;
//   "there"       it still exists (`status` says how): in a state that is not
//                 ours to bin, or the take-down did not take;
//   "unreadable"  Gameflip would not say.
async function gameflipTakeDown(externalId) {
  const before = await gameflipState(externalId);
  if (!before) return { state: "unreadable", status: "" };
  if (before === "gone" || before === "sold") return { state: before, status: before };
  if (!GF_BINNABLE.includes(before)) return { state: "there", status: before };
  try {
    // From the status just read: off sale first only when it IS on sale (a
    // draft that refuses the off-sale patch would otherwise never reach its
    // delete), then the delete, then the listing read back. `confirmed` is
    // that read-back answering Gameflip's own 404 — the proof itself, so the
    // listing is not asked about a second time (a second read the limiter
    // refuses would leave a row "on sale" over a listing that is deleted, and
    // the chain's next unit unpublished).
    const ended = await mp.gameflipEndListing(externalId, { status: before });
    if (ended && ended.confirmed === true) return { state: "gone", status: "gone" };
  } catch {
    /* whatever it threw, Gameflip's own answer is the verdict */
  }
  // No proof from the end call (it threw, or is an older one that reports
  // without reading back): the verdict is a fresh read.
  const after = await gameflipState(externalId);
  if (!after) return { state: "unreadable", status: "" };
  if (after === "gone" || after === "sold") return { state: after, status: after };
  return { state: "there", status: after };
}

// A Gameflip no-claim row IS its unit: take the listing down, then publish a
// successor so the chain still owes the same number of units (the removed one
// never sold). The successor claims a free account; the removed one is still
// "manual" at that point, so it can never be picked again.
//
// "Down" is Gameflip's word, never ours. Under its limiter Gameflip answers a
// status patch with 200 and changes nothing, and a delete can fail after the
// listing went to draft — a draft keeps the login. So the row is only marked
// delisted, and `removed` only reported (which is what lets a caller hand the
// account back), once Gameflip no longer HAS the listing. Anything else is
// ok:false: nothing is released, and the next pass comes back to it.
async function removeGameflipUnit(cur, l, reason) {
  if (!undeliveredUnits(cur).some((u) => lower(u.login) === l)) return { ok: true, removed: false };
  return takeDownGameflipRow(cur, reason);
}

// The take-down itself, by the same rules, whatever the row's unit is — also
// for a row with nothing left to sell (takeDownSpent).
async function takeDownGameflipRow(cur, reason) {
  const down = await gameflipTakeDown(cur.externalId);
  // Sold — before the take-down or in the middle of it. The row is still
  // active, so the sale belongs to the fulfiller's sold path, which finds it on
  // its next look and does everything a sale needs exactly once (the ledger,
  // the sale signal, the owner's message, the next unit of the chain). Booking
  // it here as well is how one sale published two successors.
  if (down.state === "sold") return { ok: true, removed: false, sold: true };
  if (down.state === "unreadable") {
    return { ok: false, removed: false, error: "gameflip status unreadable — not taking it down now" };
  }
  if (down.state !== "gone") {
    return {
      ok: false,
      removed: false,
      // What Gameflip calls it now, for a caller that tells "would not come
      // down" from "not ours to take down" (a buyer on it, or cancelled).
      status: down.status,
      error: GF_BINNABLE.includes(down.status)
        ? "gameflip listing is " + down.status + " after the take-down — tried again next pass"
        : "gameflip listing is " + down.status + " — not taking it down now",
    };
  }
  // Gone on Gameflip. Now the books — and only the caller whose write flips
  // the row owns what follows (the successor, the hand-back).
  const w = await MarketplaceListing.updateOne(
    { _id: cur._id, status: "active" },
    { $set: { status: "delisted", lastError: reason || "" } },
  ).catch(() => null);
  if (!w || !w.modifiedCount) return { ok: true, removed: false };
  let successor = null;
  try {
    successor = await gf().relistNoclaimSuccessor(cur);
  } catch (e) {
    console.error("noclaimListings gameflip successor failed for " + cur.externalId + ":", e.message);
  }
  return { ok: true, removed: true, gone: true, successor: successor || null };
}

async function removeDigisellerUnit(cur, unit, keep, reason) {
  if (!unit.contentId) {
    return {
      ok: false,
      removed: false,
      error:
        "no Plati content id recorded for " + unit.login + " — pull it by hand from product " +
        cur.externalId,
    };
  }
  try {
    await mp.digisellerRemoveContent(cur.externalId, unit.contentId);
  } catch (e) {
    return { ok: false, removed: false, error: (e && e.message) || String(e) };
  }
  await MarketplaceListing.updateOne(
    { _id: cur._id },
    { $pull: { units: { login: unit.login, deliveredAt: null } } },
  ).catch((e) => console.error("noclaimListings unit pull failed:", e.message));
  // The deleted line leaves the platform's count too: fold it into the
  // baseline, or the next settle reads our own removal as a sale.
  await MarketplaceListing.updateOne(
    { _id: cur._id, lastStock: { $gt: 0 } },
    { $inc: { lastStock: -1 } },
  ).catch(() => {});
  if (!keep.length) {
    await ual()
      .delistRowVerified(cur, reason || "last unit removed")
      .catch((e) => console.error("noclaimListings plati delist failed:", e.message));
  }
  return { ok: true, removed: true };
}

async function ggselCategoryFor(row, set) {
  if (row && row.externalNode) return String(row.externalNode);
  const game =
    (set && (set.coverGame || (set.items && set.items[0] && set.items[0].game))) || "";
  let id = "";
  if (game) {
    try {
      id = String((await mp.ggselResolveCategoryId(game)) || "");
    } catch {
      id = "";
    }
  }
  if (!id) {
    try {
      id = String(settings.getAutoFarm().ggselCategoryId || "");
    } catch {
      id = "";
    }
  }
  return id;
}

// GGSel cannot delete one product, so removing a unit republishes the offer
// with the units that stay. The old offer comes down FIRST, and only the
// caller whose delist actually flipped it may publish the replacement — the
// engine's rebuild order. Publishing first would leave two live offers holding
// the same credentials whenever the old one then refused to come down.
async function rebuildGgsel(cur, keep, reason) {
  const set = await DropSet.findById(cur.set).lean().catch(() => null);
  const owned = await ownedLedgers(await ledgersForLogins(keep.map((u) => u.login)), cur._id);
  const usable = [];
  const orphaned = [];
  for (const u of keep) {
    const ledger = owned.get(lower(u.login));
    // Not committed to this row (a conflict): left out of the new offer, and
    // its ledger is not ours to touch.
    if (!ledger) continue;
    let cred = null;
    try {
      cred = await ual().credentialForLedger(ledger);
    } catch {
      cred = null;
    }
    if (cred && cred.password) {
      usable.push({ unit: u, ledger, login: cred.login || u.login, password: cred.password });
    } else {
      orphaned.push(ledger._id);
    }
  }
  // What the offer sells for NOW, in roubles: republishing from the USD price
  // at today's rate would quietly reprice an owner's manual listing.
  let priceRub = null;
  try {
    priceRub = await mp.ggselOfferPrice(cur.externalId);
  } catch {
    priceRub = null;
  }
  const categoryId = await ggselCategoryFor(cur, set);
  const down = await ual().delistRowVerified(
    cur,
    "rebuilt after unit removal" + (reason ? " — " + reason : ""),
  );
  if (!down || !down.ok) {
    return { ok: false, removed: false, error: (down && down.error) || "delist failed" };
  }
  if (!down.changed) return { ok: true, removed: false };
  // From here the old offer is paused: every credential left in it is off sale.
  if (orphaned.length) await releaseIds(orphaned, "ggsel rebuild — no password to republish");
  if (!usable.length) return { ok: true, removed: true };
  const fail = async (msg) => {
    await releaseIds(usable.map((x) => x.ledger._id), "ggsel rebuild failed");
    logEvent({
      category: "noclaim_shop",
      action: "rebuild_failed",
      actor: "noclaimListings",
      severity: "warn",
      subject: "GGSel " + cur.externalId,
      count: usable.length,
      detail:
        "no-claim GGSel offer could not be republished after a unit removal — its accounts " +
        "were released: " + msg,
    });
    return { ok: true, removed: true, error: "ggsel rebuild failed: " + msg };
  };
  if (!categoryId) return fail("no GGSel category to republish into");
  let img = "";
  if (set) {
    try {
      img = await require("./setImage").buildSetGridImage(set);
    } catch {
      img = "";
    }
  }
  let r;
  try {
    r = await mp.ggselPublish({
      title: cur.title || "",
      description: cur.description || "",
      priceUsd: Number(cur.price) || 0,
      priceRub: priceRub || undefined,
      categoryId,
      delivery: "auto",
      coverImagePath: img || undefined,
      products: usable.map((x) =>
        ggselDeliveryCode(x.login, x.password, { unclaimed: !!(x.ledger && x.ledger.farm === "autofarm") }),
      ),
    });
  } catch (e) {
    if (img) await fsp.unlink(img).catch(() => {});
    return fail((e && e.message) || String(e));
  }
  if (img) await fsp.unlink(img).catch(() => {});
  await mp.ggselEnableAutoselling(r.externalId).catch(() => {});
  let fresh;
  try {
    fresh = await MarketplaceListing.create({
      set: cur.set,
      marketplace: "ggsel",
      externalId: r.externalId,
      externalNode: categoryId,
      url: r.url || "",
      title: cur.title || "",
      description: cur.description || "",
      price: Number(cur.price) || 0,
      status: "active",
      origin: cur.origin || "manual",
      noclaimStock: true,
      autoDeliver: false,
      accountId: "",
      accountLogin: "",
      requiredDrops: (cur.requiredDrops || []).map((d) => ({
        name: String((d && d.name) || ""),
        qty: Number(d && d.qty) || 1,
      })),
      qtyTarget: Number(cur.qtyTarget) || 0,
      qtyRemaining: 0,
      // Baseline = what was fed into the new offer (see publishVault).
      lastStock: usable.length,
      note: cur.note || "",
      // Original addedAt kept, so FIFO attribution survives the rebuild.
      units: usable.map((x) => ({
        contentId: "",
        accountId: "",
        login: x.unit.login,
        addedAt: x.unit.addedAt || new Date(),
        deliveredAt: null,
        orderId: "",
      })),
    });
  } catch (e) {
    await markUnrecorded(usable.map((x) => x.ledger._id), "ggsel", r.externalId);
    const o = orphanedPublish("ggsel", r.externalId, e, usable.length);
    return { ok: true, removed: true, error: o.message };
  }
  await attachIds(usable.map((x) => x.ledger._id), String(fresh._id));
  try {
    await ual().finalizeGgselOffer(r.externalId, fresh._id);
  } catch (e) {
    console.error("noclaimListings ggsel finalize failed:", e.message);
  }
  return { ok: true, removed: true, replacement: fresh };
}

// Every ACTIVE no-claim row with this login among its units (delivered or not).
async function activeRowsWithLogin(login) {
  const l = lower(login);
  if (!l) return [];
  return MarketplaceListing.find({
    noclaimStock: true,
    status: "active",
    "units.login": new RegExp("^" + escapeRe(l) + "$", "i"),
  }).lean();
}

// Every ACTIVE no-claim row still offering this login.
async function activeRowsCarrying(login) {
  const l = lower(login);
  return (await activeRowsWithLogin(l)).filter((r) =>
    undeliveredUnits(r).some((u) => lower(u.login) === l),
  );
}

// May a HELD auto-farm account be booked as sold by hand? Only once the
// listing it was held for is known gone. A row that is no longer active says
// nothing about that: Gameflip answers a take-down with 200 under its limiter
// and changes nothing, so a "delisted" row can sit over a listing a buyer can
// still pay for — with a login whose new owner the tick has just named. While
// the ledger is "manual" the pass's limbo step keeps working on that listing;
// booked, nothing would. "" = yes; else why not yet.
// `goneRows`: row ids whose listing this very call saw the market call gone.
async function handSaleBlocked(ledger, goneRows) {
  if (lower(ledger.market) !== "gameflip") return "";
  const p = String(ledger.manualListing || "");
  if (goneRows && goneRows.has(p)) return "";
  if (!p) {
    // Attached to no row. Fine when the listing carrying its login was found
    // (by the login) and seen gone just now; otherwise nobody knows of one.
    return goneRows && goneRows.size
      ? ""
      : "it is attached to no listing row: check Gameflip for a listing carrying it and delete it";
  }
  let row = null;
  try {
    row = await MarketplaceListing.findById(p, { status: 1, marketplace: 1, externalId: 1 }).lean();
  } catch (e) {
    // A pointer that is not an id at all is "no such row" (below).
    if (!(e && e.name === "CastError")) return "its listing row could not be read";
  }
  if (!row) return "its listing row is missing: check Gameflip for a listing carrying it and delete it";
  // A row that is not a Gameflip listing: nothing there holds its login.
  if (lower(row.marketplace) !== "gameflip" || !row.externalId) return "";
  const st = await gameflipState(row.externalId);
  if (st === "gone") return "";
  if (!st) return "Gameflip would not say whether its listing is gone";
  return st === "sold"
    ? "its Gameflip listing SOLD there (booked as that sale by the maintenance pass)"
    : "its Gameflip listing still exists (" + st + ") — it is taken down first";
}

// Has the owner ticked this ledger's pool account sold by hand? THROWS when
// that cannot be read (the caller then leaves the account as it is).
async function tickedSold(ledger) {
  const id = String((ledger && ledger.poolAccountId) || "");
  if (!isObjectIdLike(id)) return false;
  const pool = await AvailableAccount.findById(id, { manualSold: 1 }).lean();
  return !!pool && pool.manualSold === true;
}

// The same question for a NO-CLAIM BOT's account, in the one hold of that farm
// that waits on Gameflip: on the row a failed publish left behind
// (failedPublishRow). Parked "removed" by the Sold tick it leaves "manual", and
// the limbo step — the only thing still asking Gameflip about that listing —
// never looks at it again, while the listing may be a draft that would not
// delete, or on sale after all with the login a hand buyer now has. "" = it may
// be parked (not such a hold, or Gameflip says the listing is gone).
async function failedPublishSaleBlocked(ledger) {
  const p = String(ledger.manualListing || "");
  if (!p) return "";
  let row = null;
  try {
    row = await MarketplaceListing.findById(p, { status: 1, marketplace: 1, externalId: 1, note: 1 }).lean();
  } catch (e) {
    // A pointer that is not an id at all names no row: not such a hold.
    if (!(e && e.name === "CastError")) return "its listing row could not be read";
  }
  if (!failedPublishRow(row)) return "";
  const st = await gameflipState(row.externalId);
  if (st === "gone") return "";
  if (!st) return "Gameflip would not say whether the listing its failed publish left is gone";
  return st === "sold"
    ? "the listing its failed publish left SOLD on Gameflip (booked as that sale by the maintenance pass)"
    : "the listing its failed publish left still exists on Gameflip (" + st + ") — it is taken down first";
}

// The owner ticked this pool account manual-sold: every account of it on a
// no-claim listing comes off sale, and its ledger becomes "removed" — NOT
// released (it was sold by hand; it keeps farming). A ledger whose removal
// failed stays "manual" so the next pass tries again.
async function removeForPoolAccount(poolAccountId, { actor = "" } = {}) {
  const out = { units: 0, rows: 0, ledgers: 0, errors: [] };
  const id = String(poolAccountId || "").trim();
  if (!id) return out;
  const ledgers = await UnclaimedAccount.find({
    source: "noclaim",
    status: "manual",
    poolAccountId: id,
  }).lean();
  const touched = new Set();
  for (const ledger of ledgers) {
    const login = ledger.login || ledger.loginLower || "";
    // A claim whose publish is still in flight has no row to take it off yet;
    // parking it "removed" now would let that publish go live with a sold
    // account. The pass's manual-sold step retries it once the row exists.
    if (
      !String(ledger.manualListing || "") &&
      Date.now() - ms(ledger.manualAt) < ORPHAN_AFTER_MS
    ) {
      out.deferred = (out.deferred || 0) + 1;
      continue;
    }
    try {
      let failed = "";
      const goneRows = new Set(); // rows whose listing the market itself said is gone
      for (const row of await activeRowsCarrying(login)) {
        const r = await removeUnit(row, login, { reason: "manual sold" });
        if (!r.ok) {
          failed = r.error || "removal failed";
          continue;
        }
        if (r.removed) {
          out.units++;
          touched.add(String(row._id));
          if (r.gone) goneRows.add(String(row._id));
        }
      }
      if (failed) {
        out.errors.push(login + ": " + failed);
        continue;
      }
      // An AUTO-FARM account sold by hand is a sale like any other: its own
      // clean-up (utils/autofarmStock.retirePending) takes it out of its bot
      // and marks its pool row spent. Parked "removed" it would keep a
      // pending note for good, and keep farming if it was not parked yet.
      if (String(ledger.farm || "") === "autofarm" && !isUnrecorded(ledger)) {
        // Booked, its ledger leaves "manual" and no step looks at the listing
        // it was held for again — so the market's word on that listing first.
        const blocked = await handSaleBlocked(ledger, goneRows);
        if (blocked) {
          out.errors.push(login + ": not booked as sold by hand yet — " + blocked);
          continue;
        }
        const n = await markSoldIds([ledger._id], { market: ledger.market || "", priceUsd: 0, reason: "sold by hand" });
        if (n) {
          out.ledgers++;
          logEvent({
            category: "noclaim_shop",
            action: "manual_sold_removed",
            actor: actor || "noclaimListings",
            subject: login,
            game: ledger.game || "",
            count: 1,
            detail: "auto-farm account sold by hand: taken off its listing and booked as sold",
          });
        }
        continue;
      }
      // A no-claim bot's account held after a failed publish: the same word
      // from Gameflip first, for the same reason (failedPublishSaleBlocked).
      // Never a pinned claim — that one is a human's, and nothing takes its
      // listing down by itself (an auto-farm account that gets here is one).
      if (!isUnrecorded(ledger)) {
        const blocked = await failedPublishSaleBlocked(ledger);
        if (blocked) {
          out.errors.push(login + ": not taken off as sold by hand yet — " + blocked);
          continue;
        }
      }
      const w = await UnclaimedAccount.updateOne(
        { _id: ledger._id, status: "manual" },
        {
          $set: {
            status: "removed",
            // An unrecorded-offer pin keeps its "delist by hand" note.
            note: isUnrecorded(ledger) ? ledger.note : "manual sold — removed from manual listing",
            lastCheckedAt: new Date(),
          },
        },
      );
      if (!w || !w.modifiedCount) continue;
      out.ledgers++;
      try {
        await ual().markOwnerUnlisted(ledger);
      } catch (e) {
        console.error("noclaimListings markOwnerUnlisted failed:", e.message);
      }
      logEvent({
        category: "noclaim_shop",
        action: "manual_sold_removed",
        actor: actor || "noclaimListings",
        subject: login,
        game: ledger.game || "",
        count: 1,
        detail: "manual-sold account taken off its no-claim listing — kept farming",
      });
    } catch (e) {
      out.errors.push(login + ": " + ((e && e.message) || String(e)));
      console.error("noclaimListings manual-sold removal failed:", e && e.message);
    }
  }
  out.rows = touched.size;
  return out;
}

// ---------------------------------------------------------------------------
// Lifecycle pass
// ---------------------------------------------------------------------------

// Strike rule for unit health (pure): { expire, strikes, firstAt }.
function healthStrike(ledger, now = Date.now()) {
  const t = Number(now);
  const nowMs = Number.isFinite(t) ? t : Date.now();
  const prev = Math.max(0, Math.floor(Number(ledger && ledger.emptyReads) || 0));
  const strikes = prev + 1;
  let first = ledger && ledger.firstEmptyAt ? new Date(ledger.firstEmptyAt) : null;
  if (!first || Number.isNaN(first.getTime())) first = new Date(nowMs);
  return {
    expire: strikes >= STRIKES_TO_EXPIRE && nowMs - first.getTime() >= STRIKE_GAP_MS,
    strikes,
    firstAt: first,
  };
}

// login -> Set(active row ids) over EVERY active listing, with the same two
// fields utils/listedLogins reads (accountLogin tokens + units[].login).
async function loginRowIndex() {
  const rows = await MarketplaceListing.find(
    { status: "active" },
    { accountLogin: 1, "units.login": 1 },
  ).lean();
  const byLogin = new Map();
  const activeIds = new Set();
  const add = (login, id) => {
    const l = lower(login);
    if (!l) return;
    if (!byLogin.has(l)) byLogin.set(l, new Set());
    byLogin.get(l).add(id);
  };
  for (const r of rows) {
    const id = String(r._id);
    activeIds.add(id);
    for (const t of String(r.accountLogin || "").split(/[,\s]+/)) add(t, id);
    for (const u of r.units || []) add(u && u.login, id);
  }
  return { byLogin, activeIds };
}

async function activeVaultRows() {
  return MarketplaceListing.find({
    noclaimStock: true,
    status: "active",
    marketplace: { $in: ncs.VAULT_MARKETS },
  }).lean();
}

// Step "orphans": a "manual" ledger with no listing, claimed over 30 minutes
// ago, belongs to a publish that died between claimForSet and attachListing.
// If an active no-claim row carries the login, that row is its home. If none
// does, it is NEVER released here: whether the platform already holds the
// credential is exactly the thing nobody recorded (a crash mid-publish, a row
// save that failed after Gameflip accepted the listing), and handing it back
// could sell it twice. It is pinned as unrecorded and the owner is told — a
// held account costs one unit of stock, a double sale costs a buyer.
// "sold" is never touched.
async function orphansStep(tally, errors) {
  const ledgers = await UnclaimedAccount.find({
    source: "noclaim",
    status: "manual",
    manualListing: { $in: ["", null] },
    manualAt: { $lt: new Date(Date.now() - ORPHAN_AFTER_MS) },
  }).lean();
  for (const ledger of ledgers) {
    if (isUnrecorded(ledger)) continue;
    const login = ledger.login || ledger.loginLower || "";
    try {
      const l = lower(login);
      const rows = await activeRowsWithLogin(l);
      const home =
        rows.find((r) => undeliveredUnits(r).some((u) => lower(u.login) === l)) || rows[0];
      if (home) {
        if (await attachIds([ledger._id], String(home._id))) tally.attached++;
        continue;
      }
      await markUnrecorded([ledger._id], ledger.market, "(offer unknown)");
      tally.pinned = (tally.pinned || 0) + 1;
      logEvent({
        category: "noclaim_shop",
        action: "orphan_pinned",
        actor: "noclaimListings",
        severity: "error",
        subject: login,
        game: ledger.game || "",
        count: 1,
        detail:
          "a no-claim claim for " + marketLabel(ledger.market) + " never reached a listing row — " +
          "check " + marketLabel(ledger.market) + " for an offer carrying this account, delist it, " +
          "then release it (POST /noclaim-stock/ledgers/" + String(ledger._id) + "/release" +
          // An auto-farm account is handed back on nothing less than the
          // owner's word that no listing carries it (the route asks for it).
          (String(ledger.farm || "") === "autofarm" ? ' with { "confirmGone": true })' : ")"),
      });
      // An auto-farm account is sold whole on every market it is free on, so
      // one pinned here earns nothing anywhere until somebody looks: said out
      // loud, once (a pinned claim is never looked at again by this pass).
      if (String(ledger.farm || "") === "autofarm") {
        tellOwner(
          "⚠️ An auto-farm account is HELD and needs you\n\n" + login + (ledger.game ? " (" + ledger.game + ")" : "") +
            " was held for a " + marketLabel(ledger.market) + " listing, but no listing row records it — its " +
            "publish never finished.\nCheck " + marketLabel(ledger.market) + " for a listing carrying this " +
            "account and delete it, then release it:\n" + releaseHowTo(ledger) +
            "\nUntil then it is not sold anywhere.",
        );
      }
    } catch (e) {
      errors.push("orphan " + login + ": " + ((e && e.message) || String(e)));
    }
  }
}

// Step 4: an undelivered unit must be backed by a "manual" ledger committed to
// its row, and its login must be on no other active listing. Anything else is
// taken off this row; only a ledger that was ours is then released. Stale
// pointers are re-attached for the whole row BEFORE anything is removed, so a
// GGSel rebuild triggered by one conflict never drops a healthy unit whose
// pointer had simply not been fixed yet.
async function conflictsStep(tally, errors) {
  const vault = await activeVaultRows();
  if (!vault.length) return;
  const index = await loginRowIndex();
  const ledgers = await ledgersForLogins(
    vault.flatMap((r) => undeliveredUnits(r).map((u) => u.login)),
  );
  for (const row of vault) {
    const rowId = String(row._id);
    const conflicts = [];
    for (const u of undeliveredUnits(row)) {
      try {
        const l = lower(u.login);
        const ledger = ledgers.get(l);
        const elsewhere = [...(index.byLogin.get(l) || [])].some((id) => id !== rowId);
        const ptr = ledger ? String(ledger.manualListing || "") : "";
        // A pointer at a row that is no longer active is stale, not foreign:
        // a GGSel rebuild (or a publish) whose attachListing did not land.
        const ours =
          !!ledger &&
          ledger.status === "manual" &&
          !isUnrecorded(ledger) &&
          (!ptr || ptr === rowId || !index.activeIds.has(ptr));
        if (ours && !elsewhere) {
          if (ptr !== rowId && (await attachIds([ledger._id], rowId))) tally.reattached++;
          continue;
        }
        const why = !ledger
          ? "no ledger"
          : elsewhere
            ? "login on another active listing"
            : "ledger " + ledger.status + (ptr ? " for listing " + ptr : "");
        conflicts.push({ u, ledger, ours, why });
      } catch (e) {
        errors.push("conflict " + u.login + ": " + ((e && e.message) || String(e)));
      }
    }
    // A GGSel removal republishes the offer; later removals in this row must
    // act on the replacement, not on the row it replaced.
    let target = row;
    for (const { u, ledger, ours, why } of conflicts) {
      try {
        const r = await removeUnit(target, u.login, { reason: "conflict: " + why });
        if (r.replacement) target = r.replacement;
        if (!r.ok) {
          errors.push("conflict " + u.login + ": " + (r.error || "removal failed"));
          continue;
        }
        if (!r.removed) continue;
        tally.removed++;
        if (ours) await releaseIds([ledger._id], "conflict — " + why, { listingGone: !!r.gone });
        logEvent({
          category: "noclaim_shop",
          action: "conflict_removed",
          actor: "noclaimListings",
          subject: u.login,
          count: 1,
          detail: marketLabel(row.marketplace) + " " + row.externalId + ": unit taken off (" + why + ")",
        });
      } catch (e) {
        errors.push("conflict " + u.login + ": " + ((e && e.message) || String(e)));
      }
    }
  }
}

// Step 5 for one committed account: one live read decides between still
// good, sold (a buyer claimed an advertised drop), or a strike toward expiry.
async function checkUnitHealth(ledger, row, set, tally, errors) {
  const now = new Date();
  const l = lower(ledger.login || ledger.loginLower);
  const mine = ((row.units || []).map(plainUnit)).filter((u) => lower(u.login) === l);
  // Its listing was refunded and that is still to be booked (finishRefunds):
  // not a unit to re-check — and whatever its buyer claimed while he had the
  // login is no sale to count.
  if (mine.some((u) => !u.deliveredAt && u.orderId === REFUNDED_ORDER)) {
    await UnclaimedAccount.updateOne(
      { _id: ledger._id, status: "manual" },
      { $set: { lastCheckedAt: now } },
    ).catch(() => {});
    return;
  }
  const unit = mine.find((u) => !u.deliveredAt);
  if (!unit) {
    // Its unit already went to a buyer but the ledger missed the news (a
    // failed markSold) — finish it. Otherwise the row no longer carries it
    // and the conflict step owns it; just rotate it out of the queue.
    if (mine.some((u) => u.deliveredAt)) {
      tally.sold += await markSoldIds([ledger._id], {
        market: row.marketplace,
        priceUsd: Number(row.price) || 0,
        reason: row.marketplace + " sale",
      });
    } else {
      await UnclaimedAccount.updateOne(
        { _id: ledger._id, status: "manual" },
        { $set: { lastCheckedAt: now } },
      ).catch(() => {});
    }
    return;
  }
  const pool = isObjectIdLike(ledger.poolAccountId)
    ? await AvailableAccount.findById(ledger.poolAccountId, { clientSecret: 1 }).lean().catch(() => null)
    : null;
  let res = null;
  if (pool && pool.clientSecret) {
    try {
      res = await ual().inventoryForCandidate({
        source: "noclaim",
        login: ledger.login || "",
        clientSecret: pool.clientSecret,
        twitchId: ledger.twitchId || "",
        game: ledger.game || "",
        botId: ledger.botId || "",
        container: ledger.container || "",
        // An auto-farm account is read by the auto-farm rule: only the finished
        // drops its campaign will not let a bot claim are what the unit holds.
        farm: ledger.farm || "",
      });
    } catch {
      res = null;
    }
  }
  if (!res) {
    // A failed read proves nothing either way: no strike, no sale, no
    // removal. Only the check time moves, so an account that cannot be read
    // goes to the back of the queue instead of eating the budget every pass.
    tally.failed++;
    await UnclaimedAccount.updateOne(
      { _id: ledger._id, status: "manual" },
      { $set: { lastCheckedAt: now } },
    ).catch(() => {});
    return;
  }
  tally.checked++;
  try {
    await noclaimHoldings.recordRead(l, {
      sellable: res.sellable || [],
      login: res.login || ledger.login,
    });
  } catch {
    /* the snapshot refresh is best-effort */
  }
  // Our farm never claims, so an advertised drop now claimed means someone
  // holding the credentials claimed it: the buyer. Matched by NAME, the wide
  // net — missing a claim would let the expiry path below hand back an
  // account a buyer holds.
  const names = new Set((set.items || []).map((i) => lower(i && i.name)).filter(Boolean));
  const claimedNow = ((res.inv && res.inv.inProgress) || []).some(
    (d) => d && d.claimed && names.has(lower(d.name)),
  );
  if (claimedNow) {
    // The live read above takes seconds. Has the sale watcher seen this unit's
    // listing REFUNDED meanwhile? Then whatever its buyer claimed is the
    // refund's to book (finishRefunds), not a sale at the listing's price.
    const latest = await freshRow(row);
    if (latest && (latest.units || []).some((u) => u && lower(u.login) === l && u.orderId === REFUNDED_ORDER)) return;
    // On Gameflip a claimed drop is not a sale to book here (usedBeforeSold):
    // the listing comes down, and only Gameflip's own "sold" makes it a sale.
    // And since that takes an account out of stock for good, the claim has to
    // be of what is ON SALE — the match above is by name, the wide net; this
    // one asks more (usedItems). What it does not accept is left to the two
    // ordinary answers below: still good, or a strike toward expiry.
    if (row.marketplace === "gameflip") {
      if (usedItems(set, res, ledger).length) {
        await usedBeforeSold(ledger, latest || row, unit, tally, errors);
        return;
      }
    } else {
      await bookClaimedSale(ledger, row, unit, now, tally);
      return;
    }
  }
  if (ncs.covers(ncs.heldCounts(res.sellable || []), ncs.requiredFromSet(set))) {
    tally.ok++;
    await UnclaimedAccount.updateOne(
      { _id: ledger._id, status: "manual" },
      { $set: { lastCheckedAt: now, emptyReads: 0, firstEmptyAt: null } },
    ).catch(() => {});
    return;
  }
  const strike = healthStrike(ledger, now.getTime());
  await UnclaimedAccount.updateOne(
    { _id: ledger._id, status: "manual" },
    { $set: { lastCheckedAt: now, emptyReads: strike.strikes, firstEmptyAt: strike.firstAt } },
  ).catch(() => {});
  if (!strike.expire) {
    tally.strikes++;
    return;
  }
  const r = await removeUnit(row, unit.login, { reason: "drops expired" });
  if (!r.ok) {
    errors.push("expire " + unit.login + ": " + (r.error || "removal failed"));
    return;
  }
  if (!r.removed) return;
  tally.expired++;
  await releaseIds([ledger._id], "drops expired", { listingGone: !!r.gone });
  logEvent({
    category: "noclaim_shop",
    action: "expired",
    actor: "noclaimListings",
    subject: unit.login,
    game: ledger.game || "",
    count: 1,
    detail: "no longer holds the bundle — taken off " + marketLabel(row.marketplace) + " and released",
  });
}

// Which items of the bundle on sale somebody has CLAIMED on this account since
// it was committed to its listing — the reading a retirement asks for
// (usedBeforeSold takes an account out of stock for good, on one read). Pure.
// `res` is the live read (inventoryForCandidate: { inv: { inProgress, drops },
// sellable }). An item counts only when all of this holds:
//   - fewer copies of it are still held unclaimed than the bundle promises. An
//     account that holds every copy has had nothing of it used: item names
//     recur across campaigns, and a same-named drop claimed in another one is
//     not this one (seen on prod 2026-09-11);
//   - a drop of that name shows as claimed in a campaign still in progress;
//   - and that claim is not PROVEN older than the commitment. The account's
//     rewards say when each was last awarded: when every reward of that name
//     was awarded before the account was committed (manualAt), the claimed
//     drop is from its earlier life — accounts moved here from claiming bots
//     carry dozens — and the listed copies have simply lapsed, which is the
//     expiry rule's case and takes two reads. No reward of that name on record
//     proves nothing, and the item counts.
// (A bundle claimed WHOLE leaves no campaign in progress and shows only among
// the rewards: not seen here, as it never was — the expiry rule takes it.)
function usedItems(set, res, ledger) {
  const inv = (res && res.inv) || {};
  const held = ncs.heldCounts((res && res.sellable) || []);
  const required = ncs.requiredFromSet(set);
  const since = ms(ledger && ledger.manualAt);
  const out = [];
  const seen = new Set();
  for (const it of (set && set.items) || []) {
    const name = lower(it && it.name);
    const key = lower(it && it.itemKey) || ncs.itemKeyOf(it && it.name, it && it.game);
    if (!name || seen.has(key)) continue;
    seen.add(key);
    if ((held.get(key) || 0) >= (required.get(key) || 0)) continue;
    if (!(inv.inProgress || []).some((d) => d && d.claimed && lower(d.name) === name)) continue;
    const awards = (inv.drops || []).filter((d) => d && lower(d.name) === name && d.awardedAt).map((d) => ms(d.awardedAt));
    if (since && awards.length && awards.every((t) => t > 0 && t < since)) continue;
    out.push(name);
  }
  return out;
}

// On a QUANTITY market (GGSel / Plati) a listed drop found claimed is the
// buyer's: the platform hands a unit out of the pile itself and names nobody,
// so a claimed drop is how a sale shows on its account. Booked at the row's
// price.
async function bookClaimedSale(ledger, row, unit, now, tally) {
  const booked = await markSoldIds([ledger._id], {
    market: row.marketplace,
    priceUsd: Number(row.price) || 0,
    reason: "buyer claimed a listed drop",
  });
  tally.sold += booked;
  // (A refund seen in the instant since the caller's look: its mark is never
  // written over, and the claim layer leaves a refunded ledger as it is.)
  await MarketplaceListing.updateOne(
    { _id: row._id, units: { $elemMatch: { login: unit.login, deliveredAt: null, orderId: { $ne: REFUNDED_ORDER } } } },
    { $set: { "units.$.deliveredAt": now, "units.$.orderId": "buyer-claimed" } },
  ).catch(() => {});
  if (!booked) return;
  logEvent({
    category: "noclaim_shop",
    action: "buyer_claimed",
    actor: "noclaimListings",
    subject: unit.login,
    game: ledger.game || "",
    count: 1,
    detail: "a listed drop was claimed — " + marketLabel(row.marketplace) + " unit counted sold",
  });
}

// A listed drop of a unit on a GAMEFLIP listing was found claimed while that
// listing has not sold in our books. On the quantity markets that is the
// buyer; on Gameflip, as a rule, it is not. A Gameflip sale shows within the
// minute — an order settles 60 seconds after it is placed, and the sale
// watcher flips the row on its next look — long before a buyer has logged in
// and claimed anything. Read on 2026-10-12: neither of the two units ever
// booked this way had a Gameflip order at all, and both listings stayed on
// sale for days, carrying the login of an account somebody else was using.
//
// So Gameflip is asked first, and it decides:
//   - SOLD: this listing's buyer after all. The sale is the watcher's to book,
//     once, with everything a sale needs — nothing is done here;
//   - a buyer paying this very minute, or a listing Gameflip calls cancelled:
//     settled within a look or two (sold, back on sale, or the watcher's own
//     refund path) — nothing is done here, and the next pass looks again;
//   - it would not say, or calls the listing something this does not know:
//     nothing is done, and it is said (the listing is up);
//   - on sale, off sale with the login still in it, or gone:
//     nobody bought it there, and somebody has the login. The account is
//     RETIRED, never sold at the listing's price and never handed back:
//       1. on record first, on the row itself (the refund's own mark, and why:
//          USED_STAMP) — from that write on nothing releases it, a restart
//          loses nothing, and the booking is finished by finishRefunds if it
//          does not land here;
//       2. the ledger is closed like a sale, at no price (USED_REASON);
//       3. the listing is taken down, verified, and the chain lists its next
//          unit (takeDownSpent — tried again every pass until Gameflip no
//          longer has it: spentRowsStep).
// Bounded twice, because this takes stock away for good and puts the chain's
// next account on sale: one unit a pass, and USED_MAX_PER_DAY a day — past
// that nothing is retired or taken down and the owner is told to look.
async function usedBeforeSold(ledger, row, unit, tally, errors) {
  const login = unit.login;
  // ONE of these a pass: it asks Gameflip — on the limiter the sale watcher
  // lives on — and may take a listing down. Reserved before anything is
  // awaited, so two reads that finish together cannot both go on; the others
  // are found again by the next pass.
  if (tally.usedAsked) return;
  tally.usedAsked = true;
  // Whatever becomes of this one, it is not the first read of the next pass:
  // a unit that cannot be settled yet (a buyer still paying, Gameflip not
  // answering) must not keep the ones behind it from being looked at.
  const later = () =>
    UnclaimedAccount.updateOne({ _id: ledger._id, status: "manual" }, { $set: { lastCheckedAt: new Date() } }).catch(() => {});
  const st = await gameflipState(row.externalId);
  if (!st) {
    errors.push(
      "claimed " + login + ": a listed drop was claimed, but Gameflip would not say whether its listing sold — " +
        "nothing booked, asked again next pass",
    );
    await later();
    return;
  }
  if (st === "sold" || st === "sale_pending" || st === "cancelled") {
    await later();
    return;
  }
  // Unsold is what Gameflip calls unsold — on sale, off sale with the login in
  // it, or gone — never a status this does not know: an account is not retired
  // on a word nobody has read before.
  if (st !== "gone" && !GF_BINNABLE.includes(st)) {
    errors.push(
      "claimed " + login + ": a listed drop was claimed, and Gameflip calls its listing \"" + st + "\" — " +
        "nothing booked, asked again next pass",
    );
    await later();
    return;
  }
  // …and a few a day (USED_MAX_PER_DAY). Counted off the ledgers themselves, so
  // a restart forgets nothing; a count that cannot be made is not a "none".
  let today = 0;
  try {
    today = (
      await UnclaimedAccount.find(
        { source: "noclaim", status: "sold", note: USED_REASON, soldAt: { $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
        { _id: 1 },
      ).lean()
    ).length;
  } catch (e) {
    errors.push(
      "claimed " + login + ": a listed drop was claimed, but today's retirements could not be counted — " +
        "nothing booked, asked again next pass",
    );
    await later();
    return;
  }
  if (today >= USED_MAX_PER_DAY) {
    errors.push(
      "claimed " + login + ": a listed drop was claimed before its listing sold, but " + today + " account(s) were " +
        "already retired for that in the last 24 h — NOT retired, its listing left as it is: it needs a look",
    );
    noteUsedHeld(row, login, ledger, today);
    await later();
    return;
  }
  // The unit's mark and the row's (USED_ROW_MARK) in ONE write: a unit marked
  // without its row saying why would be booked in a refund's words.
  const note = String(row.note || "");
  const marked = await MarketplaceListing.updateOne(
    {
      _id: row._id,
      status: "active",
      units: { $elemMatch: { login: unit.login, deliveredAt: null, orderId: { $ne: REFUNDED_ORDER } } },
    },
    {
      $set: {
        "units.$.orderId": REFUNDED_ORDER,
        note: usedRow(row) ? note : note + USED_ROW_MARK,
        lastError: USED_STAMP,
      },
    },
  ).catch(() => null);
  if (!marked || !marked.modifiedCount) {
    // Not on record — its row is no longer on sale in our books (the watcher,
    // or the owner, is settling it this instant) or the write failed. Nothing
    // is booked on top of that: a ledger closed here over a row the watcher has
    // just called SOLD would turn a real sale into a retirement.
    errors.push("claimed " + login + ": a listed drop was claimed, but that could not be put on record — tried again next pass");
    await later();
    return;
  }
  tally.used = (tally.used || 0) + 1;
  logEvent({
    category: "noclaim_shop",
    action: "used_before_sold",
    actor: "noclaimListings",
    severity: "warn",
    subject: login,
    game: ledger.game || "",
    count: 1,
    detail:
      "a listed drop was claimed while its Gameflip listing " + String(row.externalId || "?") + " was still unsold (" + st +
      ") — somebody has the login: the account is retired and the listing taken down, not booked as a sale",
  });
  const cur = (await freshRow(row)) || row;
  await burnGameflipUnit(cur, ledger, USED_REASON);
  const down = await takeDownSpent(cur);
  if (!down.ok) errors.push("claimed " + login + ": " + (down.error || "its listing could not be taken down — tried again next pass"));
  if (down.removed) tally.takenDown = (tally.takenDown || 0) + 1;
}

// More accounts found "used" in a day than is normal, and one held back for it
// (USED_MAX_PER_DAY). Either the reads are wrong — then retiring would burn the
// stock — or they are right, and a used account is on sale: only a look tells.
// Said at most once a day (in memory: a restart may say it once more).
let usedHeldToldAt = 0;
function noteUsedHeld(row, login, ledger, today) {
  if (Date.now() - usedHeldToldAt < 24 * 60 * 60 * 1000) return;
  usedHeldToldAt = Date.now();
  logEvent({
    category: "noclaim_shop",
    action: "used_held",
    actor: "noclaimListings",
    severity: "error",
    subject: login,
    game: (ledger && ledger.game) || "",
    count: 1,
    detail:
      "a listed drop was claimed while its Gameflip listing " + String(row.externalId || "?") + " is unsold, but " + today +
      " account(s) were already retired for that in the last 24 h — not retired, the listing left up",
  });
  tellOwner(
    "⚠️ Accounts are being found USED faster than is normal — nothing more is retired\n\n" + login +
      (ledger && ledger.game ? " (" + ledger.game + ")" : "") + ": a listed drop of it was claimed while its Gameflip listing " +
      String(row.externalId || "?") + " is still unsold. " + today + " account(s) were already retired for that in the " +
      "last 24 hours (it used to happen about twice a month), so this one was NOT retired and its listing was NOT " +
      "taken down.\nIf the reads are wrong, retiring would burn through the stock; if they are right, a used account " +
      "is on sale. Look at that account's inventory and at the listing — and if it really is used, tick it Sold " +
      "on the No-claim page: that takes it off its listing and keeps it out of stock. Said at most once a day.",
  );
}

// Take down the Gameflip listing of an ACTIVE row that has nothing left to
// sell — its one unit is closed (retired, or booked) — under the row's lock,
// by the one verified take-down. { ok, removed, sold?, error? } as removeUnit
// answers; `removed` = Gameflip no longer has it, the row is delisted and the
// chain's next unit was asked for.
async function takeDownSpent(row) {
  if (!row || !row._id) return { ok: true, removed: false };
  return withRowLock(row, async () => {
    const cur = await freshRow(row);
    if (!cur || cur.status !== "active" || cur.marketplace !== "gameflip" || !cur.noclaimStock) {
      return { ok: true, removed: false };
    }
    // The owner is delisting it right now: that delist settles the row itself.
    if (delistingState(cur)) return { ok: false, removed: false, error: "listing is being delisted" };
    // Something IS waiting for a buyer here after all: not this path's.
    if (undeliveredUnits(cur).length) return { ok: true, removed: false };
    const why = usedRow(cur) ? USED_STAMP : "nothing left to sell on it — taken down";
    return takeDownGameflipRow(cur, why);
  });
}

// Step: an ACTIVE Gameflip no-claim row with nothing left to sell. Its one
// unit is closed — retired because a listed drop was claimed before it sold
// (usedBeforeSold) and the take-down did not take at the time, or booked while
// the listing stayed up — and the listing still offers that account's login to
// anyone. It comes down: ONE verified take-down a pass (Gameflip's limiter is
// harsh, and while it is tripped nobody's sales are seen), the row tried
// longest ago first. Gameflip's word decides, as everywhere: sold is the
// watcher's, gone delists the row and lists the chain's next unit, anything
// else is asked again next pass — and one that will not come down is said out
// loud, once (noteSpentStillUp).
// Never a row whose unit closed a moment ago: a listing that sold, or that
// Gameflip called cancelled, has its row settled by the sale watcher within a
// look or two, and is not this step's. Database only until a row is due.
const SPENT_SETTLE_MS = 3 * 60 * 1000;
const spentTriedAt = new Map(); // row id -> ms of its last try (in memory: a restart simply tries again)
async function spentRowsStep(tally, errors) {
  const rows = await MarketplaceListing.find({ noclaimStock: true, status: "active", marketplace: "gameflip" }).lean();
  const now = Date.now();
  const due = rows
    .filter(
      (r) =>
        (r.units || []).some((u) => u && u.login) &&
        !undeliveredUnits(r).length &&
        // A refund still to be booked on a listing Gameflip called cancelled
        // is the sale watcher's row (nobody can buy that listing); one marked
        // because its account was USED may well still be on sale.
        (!refundUnits(r).length || usedRow(r)) &&
        now - ms(r.updatedAt) >= SPENT_SETTLE_MS &&
        !delistingState(r),
    )
    .sort(
      (a, b) =>
        (spentTriedAt.get(String(a._id)) || 0) - (spentTriedAt.get(String(b._id)) || 0) ||
        String(a._id).localeCompare(String(b._id)),
    );
  for (const id of [...spentTriedAt.keys()]) {
    if (!due.some((r) => String(r._id) === id)) spentTriedAt.delete(id);
  }
  tally.due = due.length;
  const row = due[0]; // one take-down a pass
  if (!row) return;
  spentTriedAt.set(String(row._id), now);
  const r = await takeDownSpent(row);
  if (r.removed) {
    tally.removed++;
    spentStillUp.delete(String(row._id));
    return;
  }
  if (r.sold || r.ok) return; // sold: the watcher's — or no longer this step's
  // A buyer is on it this minute, or Gameflip calls it cancelled: nobody else
  // can buy it, and its row is the sale watcher's to settle. Not a listing
  // that "will not come down".
  if (r.status && !GF_BINNABLE.includes(r.status)) return;
  errors.push("spent " + (row.externalId || row._id) + ": " + (r.error || "its listing could not be taken down — tried again next pass"));
  noteSpentStillUp(row, r.error || "its listing could not be taken down");
}

// A listing that has nothing left to sell and will not come down. A line in
// the pass's errors is all that said so — while a buyer can still pay for an
// account that is retired, or somebody else's already. Said out loud once a
// row (in memory), after it has failed for SPENT_TELL_AFTER_MS.
const SPENT_TELL_AFTER_MS = 30 * 60 * 1000;
const spentStillUp = new Map(); // row id -> { since, told }
function noteSpentStillUp(row, why) {
  const id = String(row._id);
  const w = spentStillUp.get(id) || { since: Date.now(), told: false };
  spentStillUp.set(id, w);
  if (w.told || Date.now() - w.since < SPENT_TELL_AFTER_MS) return;
  w.told = true;
  const who = row.accountLogin || "its account";
  logEvent({
    category: "noclaim_shop",
    action: "spent_listing_still_up",
    actor: "noclaimListings",
    severity: "error",
    subject: who,
    count: 1,
    detail: "Gameflip listing " + String(row.externalId || "?") + " has nothing left to sell and could not be taken down: " + why,
  });
  tellOwner(
    "⚠️ A Gameflip listing with nothing left to sell is still UP\n\n" + who + ": listing " + String(row.externalId || "?") +
      " — its account is already retired or booked, but the listing could not be taken down (" + String(why).slice(0, 160) +
      ").\nA buyer can still pay for it. It is tried again every pass; if you can, delete that listing on Gameflip " +
      "by hand. Said once.",
  );
}

// Step: an AUTO-FARM account sitting in a market's hands comes off sale a day
// before the drops it was listed for leave it. The health step only notices
// once they are GONE, and a buyer can pay in between — for an account whose
// whole worth is those drops. The date is the ledger's own (farmGoneAt, read
// off the claim's live inventory): nobody else's snapshot row has to exist.
// Runs whatever the vault switch says — a unit that is already out there must
// still come back in time. Database only until a unit is due, and then ONE
// take-down a pass, whatever becomes of it: Gameflip's limiter is harsh, and
// while it is tripped nobody's sales are seen. The unit tried longest ago goes
// first (farmDownTriedAt), the soonest to expire among those never tried: one
// that will not come down — a buyer in the middle of paying, a delete Gameflip
// keeps refusing — must not keep the units behind it on sale past their day.
async function autofarmExpiryStep(tally, errors) {
  const vault = await activeVaultRows();
  if (!vault.length) return;
  const byId = new Map(vault.map((r) => [String(r._id), r]));
  const afs = require("./autofarmStock");
  const lead = typeof afs.vaultLeadMs === "function" ? Number(await afs.vaultLeadMs()) : NaN;
  const leadMs = Number.isFinite(lead) && lead > 0 ? lead : 24 * 60 * 60 * 1000;
  const now = Date.now();
  const ledgers = await UnclaimedAccount.find({
    source: "noclaim",
    farm: "autofarm",
    status: "manual",
    manualListing: { $in: [...byId.keys()] },
    farmGoneAt: { $ne: null },
  }).lean();
  const due = [];
  for (const ledger of ledgers) {
    const gone = ms(ledger.farmGoneAt);
    if (!(gone > 0) || gone - now > leadMs) continue; // not within the lead yet
    if (isUnrecorded(ledger)) continue; // pinned: only a human releases it
    const row = byId.get(String(ledger.manualListing));
    if (!row) continue;
    const l = lower(ledger.login || ledger.loginLower);
    const unit = undeliveredUnits(row).find((u) => lower(u.login) === l);
    if (!unit) continue; // sold, or not on the row: other steps own it
    due.push({ ledger, row, unit, gone });
  }
  if (!due.length) return;
  tally.due += due.length;
  due.sort(
    (a, b) =>
      ms(a.ledger.farmDownTriedAt) - ms(b.ledger.farmDownTriedAt) ||
      a.gone - b.gone ||
      String(a.ledger._id).localeCompare(String(b.ledger._id)),
  );
  const { ledger, row, unit, gone } = due[0]; // one take-down a pass
  try {
    // Stamped before the try: whatever becomes of it, the next pass starts
    // with another unit.
    await UnclaimedAccount.updateOne(
      { _id: ledger._id, status: "manual" },
      { $set: { farmDownTriedAt: new Date() } },
    ).catch(() => {});
    const reason = "drops leave within " + Math.max(1, Math.round(leadMs / (60 * 60 * 1000))) + " h";
    const r = await removeUnit(row, unit.login, { reason });
    if (!r.ok) {
      errors.push("expiry " + unit.login + ": " + (r.error || "removal failed"));
      await noteStillOnSale(ledger, row, gone, r.error || "removal failed");
    }
    if (r.ok && r.removed) {
      tally.removed++;
      await releaseIds([ledger._id], reason, { listingGone: !!r.gone });
      logEvent({
        category: "noclaim_shop",
        action: "autofarm_unit_expiring",
        actor: "noclaimListings",
        subject: unit.login,
        game: ledger.game || "",
        count: 1,
        detail:
          "its drops leave " + new Date(gone).toISOString().slice(0, 16).replace("T", " ") + "Z — taken off " +
          marketLabel(row.marketplace) + " and handed back before a buyer could pay for them",
      });
    }
  } catch (e) {
    errors.push("expiry " + unit.login + ": " + ((e && e.message) || String(e)));
  }
}

// A held unit that is STILL ON SALE with its drops about to leave (or gone),
// because its take-down keeps failing. A line in the pass's errors is all that
// said so — and a buyer can pay for an account whose whole worth is those
// drops. Said out loud once, in the last EXPIRY_TELL_WITHIN_MS before they
// leave and any time after.
const EXPIRY_TELL_WITHIN_MS = 6 * 60 * 60 * 1000;
async function noteStillOnSale(ledger, row, goneMs, why) {
  const now = Date.now();
  if (ledger.farmToldAt || goneMs - now > EXPIRY_TELL_WITHIN_MS) return;
  // The stamp first, and only the pass that lands it speaks.
  const w = await UnclaimedAccount.updateOne(
    { _id: ledger._id, status: "manual", farmToldAt: null },
    { $set: { farmToldAt: new Date(now) } },
  ).catch(() => null);
  if (!w || !w.modifiedCount) return;
  const login = ledger.login || ledger.loginLower || "";
  const hours = Math.max(1, Math.round(Math.abs(goneMs - now) / (60 * 60 * 1000)));
  const when = goneMs > now ? "its drops leave in about " + hours + " h" : "its drops left about " + hours + " h ago";
  logEvent({
    category: "noclaim_shop",
    action: "autofarm_unit_still_on_sale",
    actor: "noclaimListings",
    severity: "error",
    subject: login,
    game: ledger.game || "",
    count: 1,
    detail: "still on sale on Gameflip (" + String(row.externalId || "?") + ") and " + when + ": " + why,
  });
  tellOwner(
    "⚠️ A held auto-farm account is still ON SALE on Gameflip — " + when + "\n\n" + login +
      (ledger.game ? " (" + ledger.game + ")" : "") + ": listing " + String(row.externalId || "?") +
      " could not be taken down — " + why + ".\nA buyer can still pay for it. It is tried again every " +
      "pass; if you can, take that listing down on Gameflip by hand. Said once.",
  );
}

// A Gameflip sale nobody booked: the row came down in our books before the
// sale was seen, and the fulfiller's sold path only watches active rows. The
// unit, the row and the ledger — and, when this is what puts the sale on the
// books, the sale signal that path writes for every sale it sees (the demand
// model counts those; utils/autofarmStock only leaves a marker for Gameflip).
// `burned`: the listing was paid for and then cancelled. Nobody bought it,
// but its buyer has seen the login, so the account leaves stock and farming as
// a sold one does (the ledger) — while the row is NOT called sold and nothing
// is learned from it: a refund is not demand.
// Returns how many ledgers were marked sold.
async function bookGameflipSale(row, ledger, { reason = "gameflip sale", burned = false } = {}) {
  const login = ledger.login || ledger.loginLower || "";
  const price = burned ? 0 : Number(row.price) || 0;
  const stampUnit = () =>
    MarketplaceListing.updateOne(
      { _id: row._id, units: { $elemMatch: { login: { $in: [login, lower(login)] }, deliveredAt: null } } },
      { $set: { "units.$.deliveredAt": new Date(), "units.$.orderId": burned ? REFUNDED_ORDER : "gameflip-sale" } },
    ).catch(() => {});
  if (burned) {
    // The LEDGER first, and the unit's stamp only once that has landed. The
    // ledger is what every release reads; and a unit stamped over a ledger
    // that then failed to close would look settled — no unit left to book on
    // the next try (bookRefunds) — with its account still committed.
    const closed = await markSoldIds([ledger._id], { market: "gameflip", priceUsd: 0, reason });
    if (closed) await stampUnit();
    return closed;
  }
  await stampUnit();
  // Only the write that flips the row is the one that learns from the sale: a
  // row already "sold" was seen by the sale watcher, which has recorded it.
  const flipped = await MarketplaceListing.updateOne(
    { _id: row._id, status: { $ne: "sold" } },
    { $set: { status: "sold" } },
  ).catch(() => null);
  const n = await markSoldIds([ledger._id], { market: "gameflip", priceUsd: price, reason });
  if (flipped && flipped.modifiedCount && price > 0) {
    try {
      const set = await DropSet.findById(row.set).lean();
      if (set) {
        // With the login, as the sale watcher's own record has it: demand is
        // counted per account, and a signal with none is nobody's sale.
        await require("./saleLearning").recordListingSale({
          listing: row,
          set,
          units: 1,
          priceUsd: price,
          logins: [login],
        });
      }
    } catch (e) {
      console.error("noclaimListings: sale learning for " + (row.externalId || row._id) + " failed:", e && e.message);
    }
  }
  return n;
}

// Step: a HELD account whose listing row is no longer on sale but which was
// not handed back — the market would not confirm the listing gone, or (an
// auto-farm account) its bot removal was under way when the unit ended. One a
// pass, the one looked at longest ago: ask the market again, finish the
// take-down if the listing is still there and ours to bin, book the sale if it
// sold. Until then the account stays held, which is the safe side.
//
// An AUTO-FARM account is held on every vault unit, so any of its rows that is
// off sale is this step's. A NO-CLAIM BOT's account is held in one case only:
// on the row a failed Gameflip publish left for the listing it may have built
// (failedPublishRow). Every other commitment of that farm is ended by whoever
// takes its unit down, as it always was, and is never looked at here.
async function autofarmLimboStep(tally, errors) {
  // Every committed account attached to a row. Read whole and narrowed here,
  // not with a limit: a limit lets the ones that are not this step's — on
  // sale, pinned for a human, a no-claim bot's ordinary unit — fill the
  // window and starve the rest.
  const all = await UnclaimedAccount.find({
    source: "noclaim",
    status: "manual",
    manualListing: { $nin: ["", null] },
  }).lean();
  const held = all.filter((l) => !isUnrecorded(l)); // pinned: only a human releases it
  if (!held.length) return;
  const pointers = [...new Set(held.map((l) => String(l.manualListing)))];
  const readRows = (ids) =>
    ids.length
      ? MarketplaceListing.find(
          { _id: { $in: ids } },
          {
            status: 1, marketplace: 1, externalId: 1, price: 1, set: 1, title: 1, units: 1, accountLogin: 1,
            updatedAt: 1, note: 1, noclaimStock: 1,
          },
        ).lean()
      : [];
  let rows = [];
  try {
    try {
      rows = await readRows(pointers);
    } catch (e) {
      // A pointer that is not an id at all makes the whole read throw: read
      // the well-formed ones — the other reads as "no such row" below.
      if (!(e && e.name === "CastError")) throw e;
      rows = await readRows(pointers.filter(isObjectIdLike));
    }
  } catch (e) {
    errors.push("limbo: the listing rows could not be read: " + ((e && e.message) || String(e)));
    return;
  }
  const rowOf = new Map(rows.map((r) => [String(r._id), r]));
  const due = held
    .filter((l) => {
      const r = rowOf.get(String(l.manualListing));
      // A no-claim bot's account: only on the row its failed publish left.
      if (!isAutofarm(l)) return failedPublishRow(r);
      return !r || r.status !== "active"; // on sale: the other steps own it
    })
    .sort((a, b) => ms(a.lastCheckedAt) - ms(b.lastCheckedAt) || String(a._id).localeCompare(String(b._id)));
  const ledger = due[0]; // one a pass
  if (!ledger) return;
  const login = ledger.login || ledger.loginLower || "";
  try {
    await UnclaimedAccount.updateOne({ _id: ledger._id, status: "manual" }, { $set: { lastCheckedAt: new Date() } }).catch(() => {});
    let row = rowOf.get(String(ledger.manualListing)) || null;
    if (!row) {
      // Missing from the batch: read it by itself before anything is decided
      // on its absence. A pointer that is not an id at all is "no such row";
      // any other failed read proves nothing, and the ledger waits.
      try {
        row = await MarketplaceListing.findById(ledger.manualListing).lean();
      } catch (e) {
        if (!(e && e.name === "CastError")) {
          errors.push("limbo " + login + ": its listing row could not be read");
          return;
        }
      }
      if (row && row.status === "active") return;
    }
    if (!row || row.marketplace !== "gameflip" || !row.externalId) {
      // Nothing left that says WHICH listing held its login, so nobody can
      // ask the market about it: never released from here. Pinned, like a
      // claim whose publish was never recorded, and the owner is told.
      await markUnrecorded([ledger._id], ledger.market, "(listing row missing)");
      tally.pinned = (tally.pinned || 0) + 1;
      logEvent({
        category: "noclaim_shop",
        action: "orphan_pinned",
        actor: "noclaimListings",
        severity: "error",
        subject: login,
        game: ledger.game || "",
        count: 1,
        detail:
          "a held auto-farm account's listing row is missing — check " + marketLabel(ledger.market) +
          " for a listing carrying this account, delete it, then release it (" + releaseHowTo(ledger) + ")",
      });
      tellOwner(
        "⚠️ An auto-farm account is HELD and needs you\n\n" + login + (ledger.game ? " (" + ledger.game + ")" : "") +
          " was held for a " + marketLabel(ledger.market) + " listing whose row is missing from our books, so " +
          "nobody can ask " + marketLabel(ledger.market) + " about it.\nCheck " + marketLabel(ledger.market) +
          " for a listing carrying this account and delete it, then release it:\n" + releaseHowTo(ledger) +
          "\nUntil then it is not sold anywhere.",
      );
      return;
    }
    // Its refund was seen and is still to be booked — which finishRefunds does,
    // every pass. Never asked about here: Gameflip dropping that listing since
    // must not hand back an account whose login was seen.
    if (refundUnits(row).some((u) => lower(u.login) === lower(login))) return;
    // Our own books already say a buyer has it (the sale watcher flipped the
    // row; the ledger write failed): the sale is finished here. Never a
    // release, whatever the market answers about the listing now.
    if (row.status === "sold") {
      tally.sold += await bookGameflipSale(row, ledger);
      return;
    }
    // "" once the account's fate is settled this pass; else why it still waits.
    let waiting = "";
    const down = await gameflipTakeDown(row.externalId);
    if (down.state === "unreadable") {
      errors.push("limbo " + login + ": gameflip status unreadable");
      waiting = "Gameflip would not answer about its listing";
    } else if (down.state === "gone") {
      // A no-claim bot's account the owner has ticked SOLD since: somebody owns
      // it, so it is not handed back. The listing being gone is all the tick's
      // own step was waiting for (failedPublishSaleBlocked): it parks the
      // account as the hand sale it is on the next pass. (An auto-farm
      // account's release gate refuses a ticked one itself.)
      if (!isAutofarm(ledger) && (await tickedSold(ledger))) return;
      const n = await releaseIds([ledger._id], "its listing is gone", { listingGone: true });
      tally.released += n;
      if (!n) {
        // Gone on Gameflip, and still not handed back: the release gate says why.
        try {
          waiting =
            String((await require("./autofarmStock").releaseBlocked(ledger, { listingGone: true })) || "") ||
            "its release did not go through";
        } catch {
          waiting = "its release did not go through";
        }
        waiting = "its listing is gone, but " + waiting;
      }
    } else if (down.state === "sold") {
      // A sale nobody booked: the row came down in our books first.
      tally.sold += await bookGameflipSale(row, ledger);
    } else if (down.status === "cancelled") {
      // Paid, then refunded: the buyer has seen this login. It is never sold
      // again — its ledger is closed like a sale's, at no price, so the
      // account leaves farming and stock exactly as a sold one does.
      // Put on RECORD first, the way the sale watcher does it (the row's unit
      // is marked): should the closing write not land, the refund is then
      // finished by finishRefunds on every pass and said out loud if it keeps
      // failing — and nothing hands the account back meanwhile, not even
      // Gameflip dropping that listing later. A row that no longer carries the
      // unit has nothing to mark: its ledger is closed directly.
      const onRow = row.noclaimStock === true && undeliveredUnits(row).some((u) => lower(u.login) === lower(login));
      const n = onRow ? (await onGameflipCancelled(row)).burned : await burnGameflipUnit(row, ledger);
      tally.burned = (tally.burned || 0) + n;
    } else {
      // Still there, and the take-down did not take (or a buyer is in the
      // middle of paying): the next pass asks again.
      tally.retried++;
      waiting = "Gameflip still has its listing (" + down.status + ")";
    }
    if (waiting) await noteLimboWait(ledger, row, waiting);
  } catch (e) {
    errors.push("limbo " + login + ": " + ((e && e.message) || String(e)));
  }
}

// A held account that the limbo step could not settle this pass. Waiting is the
// safe side and usually short — Gameflip's limiter lets go, a buyer finishes
// paying, the park pass proves the account out of its bot. One that has waited
// LIMBO_TELL_AFTER_MS is said out loud, once: it is earning nothing anywhere,
// and nothing else would ever mention it.
const LIMBO_TELL_AFTER_MS = 3 * 60 * 60 * 1000;
async function noteLimboWait(ledger, row, why) {
  const now = Date.now();
  const fleet = !isAutofarm(ledger);
  // A no-claim bot's account has waited since its claim: its publish failed
  // seconds after it. Its ledger keeps the limbo stamps of an earlier hold (a
  // claim of that farm resets none of them), so it is never given one, and
  // "told" is a stamp newer than this claim.
  const since = fleet ? ms(ledger.manualAt) : ms(ledger.farmLimboAt);
  if (!since) {
    if (fleet) return;
    await UnclaimedAccount.updateOne(
      { _id: ledger._id, status: "manual" },
      { $set: { farmLimboAt: new Date(now) } },
    ).catch(() => {});
    return;
  }
  const told = fleet ? ms(ledger.farmToldAt) >= since : !!ledger.farmToldAt;
  if (told || now - since < LIMBO_TELL_AFTER_MS) return;
  // The stamp first, and only the pass that lands it speaks.
  const w = await UnclaimedAccount.updateOne(
    { _id: ledger._id, status: "manual", farmToldAt: ledger.farmToldAt || null },
    { $set: { farmToldAt: new Date(now) } },
  ).catch(() => null);
  if (!w || !w.modifiedCount) return;
  const login = ledger.login || ledger.loginLower || "";
  const hours = Math.max(1, Math.round((now - since) / (60 * 60 * 1000)));
  logEvent({
    category: "noclaim_shop",
    action: fleet ? "held_unit_waiting" : "autofarm_unit_waiting",
    actor: "noclaimListings",
    severity: "warn",
    subject: login,
    game: ledger.game || "",
    count: 1,
    detail: fleet
      ? "held for " + hours + " h since its Gameflip publish failed, and not handed back: " + why
      : "held, off sale in our books for " + hours + " h and not handed back: " + why,
  });
  tellOwner(
    fleet
      ? "⚠️ A held no-claim account has been waiting " + hours + " h\n\n" + login +
          (ledger.game ? " (" + ledger.game + ")" : "") + ": its Gameflip publish failed and left listing " +
          String(row.externalId || "?") + " behind, and the account is not back in stock — " + why +
          ".\nIt stays held (sold nowhere else) and is tried again in its turn — one held account a pass. " +
          "If this does not clear by itself, look at that listing on Gameflip. Said once."
      : "⚠️ A held auto-farm account has been waiting " + hours + " h\n\n" + login +
          (ledger.game ? " (" + ledger.game + ")" : "") + ": its Gameflip listing " + String(row.externalId || "?") +
          " is off sale in our books, but the account is not back in stock — " + why +
          ".\nIt stays held (sold nowhere else) and is tried again in its turn — one held account a pass. " +
          "If this does not clear by itself, look at that listing on Gameflip. Said once.",
  );
}

// A Gameflip listing that was paid for and then cancelled: its buyer has seen
// the login. The account is never sold again — its ledger is closed like a
// sale's, at no price, so it leaves stock and farming exactly as a sold one
// does — and the row is not called sold. The clean-up that follows is its own
// farm's, and each says "retired, not sold" and counts no sale: an auto-farm
// account's utils/autofarmStock.retirePending, a no-claim bot's
// noclaimStock.spendPending -> unclaimedAutoList.spendAccount.
// Returns how many ledgers were closed.
async function burnGameflipUnit(row, ledger, reason = BURNED_REASON) {
  // Tied to the row whose listing was cancelled before it is closed: a claim
  // whose attach never landed is still this row's unit, and a no-claim bot's
  // "sold" ledger that points at no listing is one its post-sale pass never
  // looks at (spendPending). A ledger is attached only while it is "manual",
  // so this comes first; should it not land, the ledger is closed all the
  // same — never released — and that farm's own net (unclaimedAutoList
  // .retireSoldFromBots) takes the account out of its bot an hour later.
  if (String(ledger.manualListing || "") !== String(row._id)) {
    await attachIds([ledger._id], String(row._id));
  }
  const n = await bookGameflipSale(row, ledger, { reason, burned: true });
  if (n) {
    logEvent({
      category: "noclaim_shop",
      action: "unit_burned",
      actor: "noclaimListings",
      severity: "warn",
      subject: ledger.login || ledger.loginLower || "",
      game: ledger.game || "",
      count: 1,
      detail:
        reason === USED_REASON
          ? "a listed drop was claimed before its Gameflip listing " + String(row.externalId || "?") + " sold — " +
            "somebody has the login, so the account is retired instead of staying on sale"
          : "its Gameflip listing " + String(row.externalId || "?") + " was paid for and then cancelled — the buyer saw " +
            "the login, so the account is retired instead of going back to stock",
    });
  }
  return n;
}

// Step: Gameflip's REFUNDS, read where Gameflip records them. A refund never
// shows on the listing — it stays "sold" for good — only on the order, which
// reads "rescinded" (utils/marketplaces.gameflipRefundedOrders, with what was
// measured). So nothing else here can ever see one: the row is "sold", the
// watcher has stopped reading it, and the sale stays on the books — the
// ledger, the owner's counters, the demand model that sizes the fleet — for an
// account whose buyer got the money back.
//
// About once an hour (never more often: one read, on the limiter the sale
// watcher lives on) every refunded order is matched against our no-claim
// Gameflip rows. Gameflip's word that a listing's order was refunded is what
// everything below goes by, and each part changes only what still says
// "sale", so the same list read again an hour on changes nothing more:
//   1. a unit BOOKED as that listing's sale is marked refunded — the durable
//      mark every other refund uses. The very next step (finishRefunds) takes
//      the sale off the books; nothing is ever released: its buyer has seen
//      the login. Not a sale booked within the last REFUND_SETTLE_MS: the
//      watcher may still be relisting the chain's next unit off that row, and
//      it is found by the next read. A unit still waiting for a buyer in our
//      books is left for the watcher to book first, and found an hour on;
//   2. a unit CLOSED as refunded whose ledger still reads as that listing's
//      sale is opened again (reopenUnsettled), and booked by the next step;
//   3. a row with nothing left to book that still reads "sold" — its unit was
//      retired before a buyer paid, or its ledger never heard of the sale —
//      has that sale withdrawn (withdrawRowSale). Also what finishes a row
//      that owed its chain a relist when its sale came off the books.
//
// OFF unless autoFarm.gameflipRefundWatch is exactly true (unreadable settings
// = off); autoFarm.gameflipRefundWatchMinutes (10..1440, default 60) paces it.
// The clock is in memory, so a restart asks once more — but never in a
// process's first REFUND_WATCH_BOOT_MS: one that keeps restarting must not be
// a read each time. Stamped BEFORE the read, so a read that fails — the
// limiter's 429 above all — is not repeated before the next hour either.
const REFUND_WATCH_MINUTES = 60;
const REFUND_WATCH_BOOT_MS = 10 * 60 * 1000;
// How long after a sale was booked the watcher may still be busy with its row
// (the relist of the chain's next unit; utils/autofarmOffers allows the same).
const REFUND_SETTLE_MS = 30 * 60 * 1000;
let refundWatchAt = 0;
let bootedAt = Date.now();
function refundWatchEveryMs() {
  try {
    const af = settings.getAutoFarm() || {};
    if (af.gameflipRefundWatch !== true) return 0;
    const n = Number(af.gameflipRefundWatchMinutes);
    const minutes = Number.isFinite(n) && n >= 10 ? Math.min(1440, Math.floor(n)) : REFUND_WATCH_MINUTES;
    return minutes * 60 * 1000;
  } catch {
    return 0;
  }
}
async function refundWatchStep(tally, errors) {
  const everyMs = refundWatchEveryMs();
  if (!everyMs || typeof mp.gameflipRefundedOrders !== "function") return;
  const now = Date.now();
  if (now - bootedAt < REFUND_WATCH_BOOT_MS) return;
  if (refundWatchAt && now - refundWatchAt < everyMs) return;
  refundWatchAt = now;
  tally.asked = true;
  const res = (await mp.gameflipRefundedOrders()) || {};
  const orders = Array.isArray(res.orders) ? res.orders : [];
  tally.orders = orders.length;
  // (`read`: how many it looked at — it keeps only refunds made after the
  // order settled, so fewer kept than read is no sign of anything missed.)
  const read = Number.isFinite(Number(res.read)) ? Number(res.read) : orders.length;
  if (Number(res.found) > read) {
    errors.push(
      "gameflip refund watch: Gameflip has " + Number(res.found) + " refunded orders, " + read +
        " were read — the rest were not looked at",
    );
  }
  const ids = [...new Set(orders.map((o) => String((o && o.listingId) || "")).filter(Boolean))];
  if (!ids.length) return;
  const rows = await MarketplaceListing.find({
    noclaimStock: true,
    marketplace: "gameflip",
    externalId: { $in: ids },
  }).lean();
  for (const row of rows) {
    try {
      const sales = saleUnits(row);
      if (sales.length) {
        if (sales.every((u) => now - ms(u.deliveredAt) >= REFUND_SETTLE_MS)) tally.seen += await markSalesRefunded(row);
        continue;
      }
      const reopened = await reopenUnsettled(row);
      if (reopened) {
        tally.reopened += reopened;
        continue;
      }
      // A booking still open is finishRefunds': it withdraws the sale itself.
      if (refundUnits(row).length) continue;
      if (row.status === "sold" && now - ms(row.updatedAt) >= REFUND_SETTLE_MS) await withdrawRowSale(row);
    } catch (e) {
      errors.push("gameflip refund watch " + (row.externalId || row._id) + ": " + ((e && e.message) || String(e)));
    }
  }
}

// A unit of a refunded listing that was CLOSED as refunded while its ledger
// still reads as the sale of that very listing: the sale is on the books, and
// nothing looks at a closed unit again. That is what a build that cannot take
// a sale off the books leaves behind — this file alone rolled back to one
// between a refund's mark and its booking closes the unit as "a buyer's
// already". Called only for a listing Gameflip itself lists as refunded: the
// unit is opened again, and the booking does the rest. Returns how many.
async function reopenUnsettled(row) {
  const closed = (row.units || [])
    .map(plainUnit)
    .filter((u) => u.login && u.deliveredAt && u.orderId === REFUNDED_ORDER);
  if (!closed.length) return 0;
  const ledgers = await ledgersForLogins(closed.map((u) => u.login));
  let n = 0;
  for (const u of closed) {
    if (!saleOfRow(ledgers.get(lower(u.login)) || null, row._id)) continue;
    const r = await MarketplaceListing.updateOne(
      { _id: row._id, units: { $elemMatch: { login: u.login, orderId: REFUNDED_ORDER, deliveredAt: { $ne: null } } } },
      { $set: { "units.$.deliveredAt": null } },
    );
    if (r && r.modifiedCount) n++;
  }
  return n;
}

// Step: a refund that was SEEN and is not booked yet — a unit still marked
// refunded on its row (refundUnits), whatever that row's status. The watcher
// books a refund before it retires the row and comes back every minute while
// it cannot; this is the same for every row it no longer looks at (retired
// since by an ordinary answer — the listing expired, or is gone — delisted by
// hand, or retired first by an older watcher), and it is what makes the mark
// enough: no account whose refund was seen stays committed and farming for
// good, and none is ever handed back. Database only.
async function finishRefunds(tally, errors) {
  const rows = await MarketplaceListing.find({
    noclaimStock: true,
    marketplace: "gameflip",
    units: { $elemMatch: { orderId: REFUNDED_ORDER, deliveredAt: null } },
  }).lean();
  for (const row of rows) {
    let r;
    try {
      r = await bookRefunds(row);
    } catch (e) {
      // A read that failed: nothing was decided — and it is waiting all the same.
      const why = (e && e.message) || String(e);
      const units = refundUnits(row);
      tally.waiting += units.length;
      errors.push("refund " + (row.externalId || row._id) + ": " + why);
      noteRefundWaiting(row, { login: (units[0] && units[0].login) || "", why });
      continue;
    }
    tally.booked += r.burned;
    if (!r.stuck.length) {
      refundWaiting.delete(String(row._id));
      continue;
    }
    tally.waiting += r.stuck.length;
    for (const x of r.stuck) {
      errors.push("refund " + x.unit.login + ": " + (x.why || "could not be booked as retired — still committed, tried again next pass"));
    }
    noteRefundWaiting(row, waitingOf(r.stuck[0]));
  }
  // …and a row this process has seen cancelled with NOTHING on record yet (not
  // even its mark could be written), which the watcher has stopped looking at
  // since — retired meanwhile on a 404 or an "expired". No query finds that
  // one; what is still known of it is this process's own (refundWaiting).
  const marked = new Set(rows.map((r) => String(r._id)));
  for (const id of [...refundWaiting.keys()]) {
    if (marked.has(id)) continue;
    let row = null;
    try {
      row = await MarketplaceListing.findById(id).lean();
    } catch {
      continue; // asked again next pass
    }
    if (!row) {
      refundWaiting.delete(id);
      continue;
    }
    if (row.status === "active") continue; // the watcher's: it is back every minute
    try {
      const out = await bookCancelled(row);
      tally.booked += out.burned;
      if (!out.pending) {
        refundWaiting.delete(id);
        continue;
      }
      tally.waiting += out.pending;
      noteRefundWaiting(row, out.waiting);
    } catch (e) {
      const why = (e && e.message) || String(e);
      tally.waiting++;
      errors.push("refund " + (row.externalId || row._id) + ": " + why);
      noteRefundWaiting(row, { why });
    }
  }
}

async function healthStep(budget, tally, errors) {
  if (!budget) return;
  const vault = await activeVaultRows();
  if (!vault.length) return;
  const byId = new Map(vault.map((r) => [String(r._id), r]));
  const ledgers = await UnclaimedAccount.find({
    source: "noclaim",
    status: "manual",
    manualListing: { $in: [...byId.keys()] },
  })
    .sort({ lastCheckedAt: 1, _id: 1 })
    .limit(budget)
    .lean();
  const sets = new Map();
  await mapLimit(ledgers, HEALTH_CONCURRENCY, async (ledger) => {
    try {
      const row = byId.get(String(ledger.manualListing));
      if (!row) return;
      const key = String(row.set);
      if (!sets.has(key)) sets.set(key, DropSet.findById(row.set).lean().catch(() => null));
      const set = await sets.get(key);
      if (!set) return;
      await checkUnitHealth(ledger, row, set, tally, errors);
    } catch (e) {
      errors.push("health " + (ledger.login || ledger._id) + ": " + ((e && e.message) || String(e)));
    }
  });
}

// Step 6 for one row: refill a GGSel / Plati row back to its qtyTarget.
async function topUpRow(row) {
  return withRowLock(row, async () => {
    const cur = await freshRow(row);
    if (!cur || cur.status !== "active" || !cur.noclaimStock || !QTY_MARKETS.includes(cur.marketplace)) {
      return 0;
    }
    if (delistingState(cur)) return 0;
    // Plati or GGSel switched off (or the Plati seller blocked): never claim
    // accounts onto an offer that is not to take new stock.
    const takes =
      cur.marketplace === "digiseller"
        ? mp.digisellerTakesNewStock
        : cur.marketplace === "ggsel"
          ? mp.ggselTakesNewStock
          : null;
    if (typeof takes === "function" && !takes()) return 0;
    const want = Math.min(
      TOPUP_MAX_PER_ROW,
      (Number(cur.qtyTarget) || 0) - undeliveredUnits(cur).length,
    );
    if (want <= 0) return 0;
    const set = await DropSet.findById(cur.set).lean().catch(() => null);
    if (!set || !ncs.isNoclaimSet(set)) return 0;
    const rowId = String(cur._id);
    const claimed =
      (await ncs.claimForSet(set, want, {
        market: cur.marketplace,
        listingId: rowId,
        mode: "fed",
      })) || [];
    if (!claimed.length) return 0;
    // The claim takes live reads; the owner may have delisted the row in the
    // meantime. Feeding (and finalizing) a row that is off sale would put a
    // paused offer back on sale with stock we then hand back.
    const still = await freshRow(cur);
    if (!still || still.status !== "active" || delistingState(cur)) {
      await releaseIds(claimed.map((x) => x.ledgerId), "top-up cancelled — listing went off sale");
      return 0;
    }
    let feed;
    if (cur.marketplace === "digiseller") {
      feed = await feedDigiseller(cur.externalId, claimed);
    } else {
      // Products attach only to an autoselling offer; a no-op when it is on.
      await mp.ggselEnableAutoselling(cur.externalId).catch(() => {});
      feed = await feedGgsel(cur.externalId, claimed);
    }
    if (feed.unfed.length) {
      await releaseIds(feed.unfed.map((x) => x.ledgerId), cur.marketplace + " top-up failed");
    }
    if (feed.error) {
      console.error(
        "noclaimListings top-up of " + cur.marketplace + " " + cur.externalId + ": " + feed.error,
      );
    }
    if (!feed.fed.length) return 0;
    const now = new Date();
    const units = feed.fed.map((f) => ({
      contentId: String(f.contentId || ""),
      accountId: "",
      login: f.claim.login,
      addedAt: now,
      deliveredAt: null,
      orderId: "",
    }));
    await MarketplaceListing.updateOne({ _id: cur._id }, { $push: { units: { $each: units } } });
    // Ours, not a buyer's: fold the fed units into the baseline so the next
    // settle measures sales from the topped-up level (the guardian's rule).
    await MarketplaceListing.updateOne(
      { _id: cur._id, lastStock: { $ne: null } },
      { $inc: { lastStock: units.length } },
    ).catch(() => {});
    await attachIds(feed.fed.map((f) => f.claim.ledgerId), rowId);
    // Finalize re-activates a paused offer that has stock — only ever on a row
    // that is still live.
    const live = await freshRow(cur);
    if (cur.marketplace === "ggsel" && live && live.status === "active" && !delistingState(cur)) {
      try {
        await ual().finalizeGgselOffer(cur.externalId, cur._id);
      } catch (e) {
        console.error("noclaimListings ggsel finalize failed:", e.message);
      }
    }
    return units.length;
  });
}

// Switched off, the pass does nothing: no listing is published, read, topped
// up or taken down, and no account is handed back. ONE thing does not wait for
// the switch — a refund that was SEEN and is not booked yet (finishRefunds).
// It is the database only, it releases nothing, and until it is on the books
// that account stays committed and may still be farming a login somebody has
// seen; the switch can stay off for days. (Once closed, a no-claim bot's
// account is taken out of its bot by the net under every sale — unclaimedAutoList
// .retireSoldFromBots, on the engine's own pass, which this switch does not
// stop. An auto-farm account's clean-up is a step of the pass itself and waits
// for the switch, as every sale's does.) The answer keeps its old shape,
// `{ skipped: "disabled" }`, and says more only when there was a refund to book.
async function passWhileOff() {
  const out = { skipped: "disabled" };
  running = true;
  try {
    const refunds = { booked: 0, waiting: 0 };
    const errors = [];
    try {
      await finishRefunds(refunds, errors);
    } catch (e) {
      errors.push("refunds: " + ((e && e.message) || String(e)));
      console.error("noclaimListings pass step refunds failed (switched off):", e && e.message);
    }
    if (refunds.booked || refunds.waiting || errors.length) {
      out.refunds = refunds;
      out.errors = errors;
    }
  } finally {
    running = false;
  }
  return out;
}

// The lifecycle pass. Each step is isolated: one failing never stops the
// steps after it. `sweep` also runs a holdings sweep at the end.
async function runPass({ sweep = false } = {}) {
  if (running) return { skipped: "running", lastPass };
  const cfg = shopSettings();
  if (!cfg.enabled) return passWhileOff();
  running = true;
  const startedAt = Date.now();
  const out = {
    spend: null,
    autofarm: null,
    offers: null,
    settled: 0,
    heldReleased: 0,
    manualSold: { units: 0, ledgers: 0 },
    orphans: { attached: 0, pinned: 0 },
    conflicts: { removed: 0, reattached: 0 },
    health: { checked: 0, ok: 0, sold: 0, strikes: 0, expired: 0, failed: 0 },
    expiring: { due: 0, removed: 0 },
    limbo: { released: 0, sold: 0, retried: 0 },
    spent: { due: 0, removed: 0 },
    refundWatch: { asked: false, orders: 0, seen: 0, reopened: 0 },
    refunds: { booked: 0, waiting: 0 },
    toppedUp: 0,
    sweep: null,
    errors: [],
  };
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      out.errors.push(name + ": " + ((e && e.message) || String(e)));
      console.error("noclaimListings pass step " + name + " failed:", e && e.message);
    }
  };
  try {
    // 0a. Gameflip's refunded orders, about once an hour and only when
    // switched on (refundWatchStep): a sale that was refunded is marked…
    await step("gameflip-refund-watch", () => refundWatchStep(out.refundWatch, out.errors));
    // 0. …and a refund that was seen and is not booked yet is booked
    // (finishRefunds). First: the steps below then find a closed ledger, and
    // step 1 takes a no-claim bot's account out of its bot in the same pass.
    await step("refunds", () => finishRefunds(out.refunds, out.errors));
    // 1. Post-sale bookkeeping (bot removal + pool stamps) for sold accounts.
    await step("spend", async () => {
      out.spend = await ncs.spendPending({ limit: 10 });
    });
    // 1b. The same for sold AUTO-FARM accounts (utils/autofarmStock): they sit
    // in auto-farm bot configs, which the step above cannot see. It reads the
    // bot hosts only when a sale is waiting.
    await step("autofarm-retire", async () => {
      out.autofarm = await require("./autofarmStock").retirePending({ limit: 10 });
      for (const e of (out.autofarm && out.autofarm.errors) || []) out.errors.push("autofarm " + e);
    });
    // 2. Quantity sales on every live GGSel / Plati row, then any delisted
    // row whose release was held because its stock could not be read.
    await step("settle", async () => {
      const rows = await MarketplaceListing.find({
        noclaimStock: true,
        status: "active",
        marketplace: { $in: QTY_MARKETS },
      }).lean();
      for (const row of rows) {
        try {
          out.settled += await settleQuantitySales(row);
        } catch (e) {
          out.errors.push("settle " + row.externalId + ": " + ((e && e.message) || String(e)));
        }
      }
      const held = await MarketplaceListing.find({
        noclaimStock: true,
        status: { $ne: "active" },
        marketplace: { $in: QTY_MARKETS },
        lastError: new RegExp("^" + escapeRe(HOLD_PREFIX)),
      }).lean();
      for (const row of held) {
        try {
          const r = await withRowLock(row, () => releaseDownRow(row, { readBefore: false }));
          out.heldReleased += r.released;
          out.settled += r.sold;
        } catch (e) {
          out.errors.push("held " + row.externalId + ": " + ((e && e.message) || String(e)));
        }
      }
    });
    // 3. Accounts the owner ticked manual-sold come off every listing.
    await step("manual-sold", async () => {
      const manual = await UnclaimedAccount.find(
        { source: "noclaim", status: "manual" },
        { poolAccountId: 1 },
      ).lean();
      const poolIds = [...new Set(manual.map((l) => String(l.poolAccountId || "")))].filter(
        isObjectIdLike,
      );
      if (!poolIds.length) return;
      const marked = await AvailableAccount.find(
        { _id: { $in: poolIds }, manualSold: true },
        { _id: 1 },
      ).lean();
      for (const p of marked) {
        const r = await removeForPoolAccount(String(p._id), { actor: "noclaimListings" });
        out.manualSold.units += r.units;
        out.manualSold.ledgers += r.ledgers;
        for (const e of r.errors) out.errors.push("manual-sold " + e);
      }
    });
    // Claims whose publish never finished: re-homed, or handed back.
    await step("orphans", () => orphansStep(out.orphans, out.errors));
    // 4. Units whose ledger or login disagrees with the row.
    await step("conflicts", () => conflictsStep(out.conflicts, out.errors));
    // 4b. Auto-farm accounts held for a vault unit come off a day before the
    // drops they were listed for leave them.
    await step("autofarm-expiry", () => autofarmExpiryStep(out.expiring, out.errors));
    // 4c. …and one that came off a listing but could not be handed back yet
    // is asked about again — as is a no-claim bot's account held after a
    // failed Gameflip publish, until the listing that publish left is gone.
    await step("autofarm-limbo", () => autofarmLimboStep(out.limbo, out.errors));
    // 4d. An auto-farm account HELD for a vault unit leaves its bot the way a
    // sold one does (1b), before any buyer has its login — nothing to do
    // unless one is held. AFTER the two steps above, so a hold they have just
    // ended (a unit handed back, the listing a failed publish left behind
    // found gone) is not taken out of its bot for nothing.
    await step("autofarm-park", async () => {
      const afs = require("./autofarmStock");
      if (typeof afs.parkHeld !== "function") return;
      out.autofarmParked = await afs.parkHeld({ limit: 10 });
      for (const e of (out.autofarmParked && out.autofarmParked.errors) || []) out.errors.push("autofarm park " + e);
    });
    // 5. Live re-checks of committed vault units.
    const healthBudget = Math.max(0, Math.min(100, Math.floor(Number(cfg.healthPerPass) || 0)));
    await step("health", () => healthStep(healthBudget, out.health, out.errors));
    // 5b. A Gameflip listing whose unit is closed and which is still up comes
    // down (after the health step: it retries what that step could not finish).
    // Not in a pass whose health step has just tried a take-down of its own
    // (usedBeforeSold): two in a row is how Gameflip's limiter is tripped, and
    // while it is, nobody's sales are seen. That row is this step's next pass.
    if (!out.health.used) await step("spent-listings", () => spentRowsStep(out.spent, out.errors));
    // 6. Refill GGSel / Plati rows back to their quantity.
    if (cfg.topUp) {
      await step("top-up", async () => {
        const rows = await MarketplaceListing.find({
          noclaimStock: true,
          status: "active",
          marketplace: { $in: QTY_MARKETS },
        }).lean();
        for (const row of rows) {
          if (undeliveredUnits(row).length >= (Number(row.qtyTarget) || 0)) continue;
          try {
            out.toppedUp += await topUpRow(row);
          } catch (e) {
            out.errors.push("top-up " + row.externalId + ": " + ((e && e.message) || String(e)));
          }
        }
      });
    }
    // 6b. Unclaimed auto-farm stock that no offer sells yet goes on sale
    // (utils/autofarmOffers; database only until there is something to list).
    // Last of the lifecycle steps: a publish takes seconds, the rest must not
    // wait for it.
    await step("autofarm-offers", async () => {
      out.offers = await require("./autofarmOffers").runPass();
      for (const e of (out.offers && out.offers.errors) || []) out.errors.push("autofarm offer " + e);
    });
    // 7. Gameflip chains whose successor failed are gameflipFulfiller's own
    // stalled-lane retry — nothing to do here.
    // 8. Optional holdings sweep.
    if (sweep) {
      await step("sweep", async () => {
        out.sweep = await noclaimHoldings.sweepOnce({ budget: cfg.sweepPerTick });
      });
    }
  } finally {
    running = false;
  }
  out.tookMs = Date.now() - startedAt;
  lastPass = { at: new Date(startedAt), ...out };
  return out;
}

function passEveryMs() {
  const m = Math.floor(Number(shopSettings().passEveryMin) || 10);
  return Math.min(120, Math.max(2, m)) * 60 * 1000;
}

function start() {
  if (timer) return;
  timer = true;
  try {
    noclaimHoldings.start();
  } catch (e) {
    console.error("noclaimListings: holdings sweep did not start:", e.message);
  }
  const schedule = (delay) => {
    const t = setTimeout(tick, delay);
    if (t.unref) t.unref();
  };
  const tick = async () => {
    try {
      await runPass();
    } catch (e) {
      console.error("noclaimListings pass error:", e && e.message);
    } finally {
      schedule(passEveryMs());
    }
  };
  schedule(FIRST_PASS_MS);
}

function status() {
  return { running, lastPass };
}

module.exports = {
  publishNoclaim,
  beforeDelist,
  afterDelist,
  onGameflipSold,
  onGameflipCancelled,
  onGameflipRetired,
  settleQuantitySales,
  removeUnit,
  removeForPoolAccount,
  // The verified Gameflip take-down, for the Delist route.
  gameflipTakeDown,
  runPass,
  start,
  status,
  // pure, exported for tests
  undeliveredUnits,
  healthStrike,
  writeMaybeLanded,
  usedItems,
  BURNED_REASON,
  UNBOOKED_REASON,
  USED_REASON,
  USED_STAMP,
  USED_ROW_MARK,
  REFUNDED_ROW_NOTE,
  // tests only: the in-memory clocks of the pass (`booted`: when this process
  // came up, for the refund watch's first read; long ago unless given)
  resetClocks: ({ booted = 0 } = {}) => {
    refundWatchAt = 0;
    bootedAt = booted;
    usedHeldToldAt = 0;
    spentTriedAt.clear();
    spentStillUp.clear();
    refundWaiting.clear();
    refundStrayTold.clear();
  },
};
