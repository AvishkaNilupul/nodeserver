// Eldorado.gg auto-delivery.
//
// Eldorado has NO credential vault for the Twitch Drops category — its native
// "automatic delivery" is a Roblox in-game trading bot and can never hand over
// a Twitch login (verified 2026-09-06; see docs/ELDORADO-INTEGRATION-PLAN.md).
// So delivery is what the top seller in the category does: the moment an order
// is paid, post the credential into the order's chat and mark it delivered.
// That seller's median delivery time is 35 seconds, which is the bar.
//
// An Eldorado offer is ONE listing whose quantity is the number of accounts
// behind it, so a single order can buy several units at once. The reserved
// accounts are tracked as `units` on the MarketplaceListing row, and each unit
// is stamped with the order that consumed it — which is what makes delivering
// the same order twice impossible.
const crypto = require("crypto");
const MarketplaceListing = require("../models/MarketplaceListing");
const BotAccount = require("../models/BotAccount");
const { availableAccountsForSet } = require("../routes/shopRoutes");
const { loginsOnActiveListings, notListed } = require("./listedLogins");
const { decrypt } = require("./secretBox");
const { TWITCH_CODE_TIP } = require("./twitchLoginTip");
const {
  reserveSetOnAccount,
  releaseAccountsForTag,
  releaseSetForAccounts,
} = require("./dropReservation");
const { getAutoFarm, getAccountListingSettings } = require("./settings");
const mp = require("./marketplaces");
const { needsPurchaseTerms, withPurchaseTerms } = require("./eldoradoPurchaseTerms");
const UnclaimedAccount = require("../models/UnclaimedAccount");
const farmService = require("./eldoradoFarmService");
const { packSizeOf, accountsForUnits, packsFor, packMismatch } = require("./bulkPacks/packMath");

// Distinct from the Shop / Gameflip / GGSel / Digiseller tags so the same
// account can never be handed out twice across platforms.
const ELD_CLAIM_TAG = "eldorado";

// Bulk packs v2 (docs/bulk-packs/PACKS-2.md §1-§2). A bulk pack row is ONE
// item priced as a whole pack: Eldorado counts PACKS (the offer's quantity,
// the order's purchaseQuantity), and we hand over and reserve ACCOUNTS. The
// conversion goes through utils/bulkPacks/packMath and nowhere else. Every
// other row is not a pack, and both helpers hand its own count back untouched,
// so an ordinary listing takes exactly the path it took before packs existed.
//
// Accounts one order of `qty` units takes off this row.
function accountsForOrder(listing, qty) {
  return packSizeOf(listing) > 1 ? accountsForUnits(listing, qty) : qty;
}

// What this row may advertise with `freeAccounts` accounts left on it: whole
// packs on a bulk pack row — a partial pack can never sell — else the count.
function advertisedFor(listing, freeAccounts) {
  const n = packSizeOf(listing);
  return n > 1 ? packsFor(freeAccounts, n) : freeAccounts;
}

// The one-time claim guide, factored out so a multi-account order can send it
// ONCE instead of once per account (see eldoradoAccountsMessage).
function eldoradoClaimGuide() {
  return (
    "HOW TO RECEIVE YOUR CLAIMED DROPS\n" +
    "1. Log in to this Twitch account. " + TWITCH_CODE_TIP + "\n" +
    "2. View your items at https://www.twitch.tv/drops/inventory\n" +
    "3. " + require("./twitchLinkTip").CLAIMED_DROPS_TIP + "\n" +
    "No Claim Now step is needed for these already-claimed items.\n\n" +
    "KEEP IT LINKED\n" +
    "If the event is still running, our farm may collect more items. Leave " +
    "it linked and check the inventory for new drops.\n\n" +
    "Please do not change the password or email. Link your game account soon " +
    "because rewards remain available only for a limited time.\n\n" +
    "Any problem, message me here first. Thank you!"
  );
}

// The guide for UNCLAIMED stock (the no-claim farm, and auto-farm accounts sold
// the same way). Those drops were watched to 100% and never claimed, so they
// are not under "Received": they wait at the top of the inventory page, and
// since 2026-10-05 Twitch lets them be claimed only once the account is
// connected to the buyer's own game account (twitchdev/issues #1216). The
// claimed guide above does not apply: these drops still need Claim Now.
// No "our farm keeps collecting" here: a sold no-claim account leaves its bot
// minutes after the hand-over.
function eldoradoUnclaimedGuide() {
  return (
    "HOW TO CLAIM\n" +
    "1. Log in to this Twitch account. " + TWITCH_CODE_TIP + "\n" +
    "2. Open https://www.twitch.tv/drops/inventory\n" +
    "3. Your drops are waiting at the top of the page, all at 100%. First " +
    'press "Connect" there and sign in with YOUR OWN game account — Twitch ' +
    "only lets a connected account claim.\n" +
    require("./twitchLinkTip").TWITCH_LINK_TIP + "\n" +
    '4. Then press "Claim Now" on each drop.\n\n' +
    "CLAIM TODAY\n" +
    "Twitch removes unclaimed drops about 7 days after their event ends, and " +
    "that clock is already running — so please connect and claim them as soon " +
    "as you receive the account.\n\n" +
    "Please do not change the account's password or email.\n\n" +
    "Any problem, message me here first. Your feedback " +
    "helps our small shop. Thank you!"
  );
}

// `unclaimed` picks the guide: true for stock whose drops are still unclaimed.
function guideFor(opts) {
  return opts && opts.unclaimed ? eldoradoUnclaimedGuide() : eldoradoClaimGuide();
}

function eldoradoDeliveryCode(login, password, opts = {}) {
  return (
    "TWITCH DROP ACCOUNT\n\n" +
    "Username: " + login + "\n" +
    "Password: " + password + "\n\n" +
    guideFor(opts)
  );
}

// Assemble the buyer-facing delivery message.
//
// A SINGLE-account order gets the full card above, byte-for-byte unchanged. A
// MULTI-account order lists the credentials and then appends the ~1 KB claim
// guide EXACTLY ONCE, instead of repeating the whole card per account. Repeating
// it is what broke order 5e668ef3 on 2026-09-15: 15 accounts x the full guide was
// a ~15 KB message, and Eldorado's TalkJS chat rejects a body that size with HTTP
// 400 — so the send threw every 60-second tick and the paid order never delivered
// until it was sent by hand. `creds` is [{login, password}]; only those two
// fields are read, so callers pass their richer row objects directly.
function eldoradoAccountsMessage(creds, qty, opts = {}) {
  const list = Array.isArray(creds) ? creds : [];
  if (!list.length) return "";
  if (list.length === 1) {
    return eldoradoDeliveryCode(list[0].login, list[0].password, opts);
  }
  const total = list.length;
  const blocks = list.map(
    (c, i) =>
      "=== ACCOUNT " + (i + 1) + " of " + total + " ===\n" +
      "Username: " + c.login + "\n" +
      "Password: " + c.password,
  );
  return blocks.join("\n\n") + "\n\n" + guideFor(opts);
}

// Atomically reserve up to `max` unsold accounts that each hold the whole
// bundle. Mirrors the Digiseller claimer, including the cross-marketplace
// exclusion: the buyer receives the whole account, so an account already
// attached to any other live listing would ship that listing's drops too.
// `claimTag` is which shop the reservation belongs to. It is a parameter and
// not a constant because other fulfillers reuse this exact claim path: a
// second copy would drift, and a drifted copy of THIS function oversells an
// account. The tag must be one of utils/marketClaimTags, or the drop archive
// reads a merely-reserved account as really sold.
async function claimAccountsForSet(set, max, { claimTag = ELD_CLAIM_TAG, candidateFilter } = {}) {
  const want = Math.max(1, parseInt(max, 10) || 1);
  const available = notListed(
    await availableAccountsForSet(set),
    await loginsOnActiveListings(),
  );
  // G2G can narrow candidates to its current disclosure predicate. Other
  // marketplaces retain the exact existing selection path by default.
  const candidates = candidateFilter ? await candidateFilter(available) : available;
  if (!Array.isArray(candidates)) throw new Error("Archive candidate filter did not return accounts");
  const claimed = [];
  // One Twitch account once per claim, however many BotAccount records it has
  // (utils/accountTwins.js): order c8650c3c was sent marolw93x7w twice.
  // availableAccountsForSet already offers one record per login; this is the
  // last check, on the login actually read back for delivery.
  const loginsTaken = new Set();
  for (const c of candidates) {
    if (claimed.length >= want) break;
    if (loginsTaken.has(String(c.login || "").trim().toLowerCase())) continue;
    const ok = await reserveSetOnAccount(c.accountId, set, {
      soldToUsername: claimTag,
      soldSetId: String(set._id),
    });
    if (!ok) continue;
    const account = await BotAccount.findById(c.accountId, {
      login: 1,
      credUsername: 1,
      credPassword: 1,
    }).lean();
    const login = account ? account.login || account.credUsername || "" : "";
    const password = account ? decrypt(account.credPassword) : "";
    const key = String(login).trim().toLowerCase();
    // A unit with no readable password is not deliverable, so never let it
    // stand behind the offer's quantity — and a login already in this claim
    // would hand the same account over twice.
    if (!login || !password || loginsTaken.has(key)) {
      // Scoped to THIS set (docs/bulk-packs/CONTRACT.md I1): a tag-wide release
      // would also free the account's other drops reserved — or already SOLD —
      // under the same marketplace tag for a different set.
      await releaseSetForAccounts([c.accountId], String(set._id), claimTag);
      continue;
    }
    loginsTaken.add(key);
    claimed.push({ accountId: String(c.accountId), login, password });
  }
  return claimed;
}

async function releaseAccounts(accountIds, claimTag = ELD_CLAIM_TAG) {
  await releaseAccountsForTag(accountIds, claimTag);
}


// --- Stock source 2: the no-claim farm BY GAME (retired) -----------------
// A row with `unclaimedGame` used to pick "an Overwatch account" out of the
// no-claim ledger when an order landed. That path saw only LEDGERED accounts
// (most of the farm has no ledger row, so its offers sat hidden), never booked
// what a sale was worth, and needed a coverage gate of its own that once
// shipped on stale data. Every no-claim offer now sells through a no-claim SET
// instead — the `noclaimStock` branch of deliverOrder, through
// utils/noclaimStock: the whole farm, a live read of the set, fail closed, the
// sale stamped (owner, 2026-09-28: "move every offer to that path").
//
// What is left of this path only FINISHES an order a previous attempt already
// took accounts for. It never claims a new account, and a by-game row counts 0
// stock, so every market's stock sync keeps such an offer off sale.
const BY_GAME_RETIRED =
  "by-game offers are retired — move this offer to a no-claim set " +
  "(Listings → Shop listings) to sell it";

function unclaimedGameFilter(game) {
  // The ledger holds both "Overwatch" and "overwatch" (and callers may pass
  // "Overwatch 2"), so match on a loose, anchored prefix rather than equality.
  const base = String(game || "").trim().replace(/\s*2$/, "");
  return new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

// The accounts a previous attempt already took for this order, and nothing
// more. `shortfall.detail` says why the rest cannot come from here.
async function claimUnclaimedForGame(
  game,
  want,
  { orderId, dryRun, shortfall, market = "eldorado" },
) {
  const n = Math.max(1, parseInt(want, 10) || 1);

  // RESUME WHATEVER A PREVIOUS ATTEMPT ALREADY TOOK FOR THIS ORDER.
  //
  // The old claim was atomic and PERMANENT: it flipped the ledger row to
  // status "sold" and stamped this order's id into `note`. But the record that
  // links those accounts back to the order lives in MarketplaceListing.units,
  // and that is written only AFTER the credential has been sent. So a send that
  // threw — a TalkJS 5xx, a timeout, an order row with no conversation id —
  // left the accounts sold, no unit row, and nothing at all tying the two
  // together. Eldorado order e69b19d3 retried 25 times, and every failing
  // attempt spent more of the no-claim ledger.
  //
  // The note is the anchor. Reading it back re-sends the SAME accounts to the
  // same buyer — the one thing a retired path still owes an order it started.
  const resumed = [];
  if (orderId && !dryRun) {
    const { credentialForLedger } = require("./unclaimedAutoList");
    const prior = await UnclaimedAccount.find({
      status: "sold",
      market,
      note: market + " order " + String(orderId),
    })
      .limit(n)
      .lean();
    for (const row of prior) {
      const cred = await credentialForLedger(row);
      // An account we cannot read a password for is no use to the buyer, but it
      // is still spent — it drops out and the order is held, never topped up
      // with a replacement.
      if (!cred.login || !cred.password) continue;
      resumed.push({
        ledgerId: String(row._id),
        login: cred.login,
        password: cred.password,
      });
    }
  }
  if (resumed.length < n && shortfall) shortfall.detail = BY_GAME_RETIRED;
  return resumed.slice(0, n);
}

function undeliveredUnits(listing) {
  return (listing.units || []).filter((u) => !u.deliveredAt && u.accountId);
}

async function eligibleReservedUnits(listing, units = undeliveredUnits(listing)) {
  if (listing.bulkOfferId) return units;
  const free = units.filter((unit) => !unit.orderId);
  return require("./dropReservation").liveUnits(free, listing.set);
}

// Reserve more accounts behind an existing Eldorado offer and push the new
// stock count to Eldorado. Returns how many units were added.
async function restockListing(listing, set, want) {
  const claimed = await claimAccountsForSet(set, want);
  if (!claimed.length) return 0;
  listing.units = (listing.units || []).concat(
    claimed.map((c) => ({
      contentId: "",
      accountId: c.accountId,
      login: c.login,
      addedAt: new Date(),
      deliveredAt: null,
      orderId: "",
    })),
  );
  await listing.save();
  try {
    const free = await eligibleReservedUnits(listing);
    await mp.eldoradoSetQuantity(listing.externalId, free.length);
  } catch (e) {
    console.error("eldorado restock quantity:", e.message);
  }
  return claimed.length;
}

// LONG ACCOUNT-LISTING DELIVERIES: one chat message per unit.
//
// An account listing renders its offer's whole deliveryTemplate once per unit,
// and the lot used to go out as ONE message that grows with every unit bought.
// The chat (TalkJS) has a ceiling nobody documents: a 14,952-character delivery
// was refused with HTTP 400 on 2026-09-15 and that order sat paid and
// undelivered for hours. The largest message it has accepted from us is about
// 2,400 characters (a 16-account order) and its own editor stops at 10,000. On
// 2026-10-11 a whole shelf of the two code bundles on sale measured 4,638 and
// 7,186 characters, with about 55 more per unit for every code they gain.
//
// So a multi-unit order whose single message would be longer than this goes out
// as one message per unit, each under the "=== ACCOUNT i of N ===" header the
// single message already uses. An order at or under it — and every one-unit
// order, whatever its length — is sent exactly as it always was.
//
// The figure is deliberately UNDER the largest message the chat has taken, not
// between that and the editor's limit: a single message of a size nobody has
// seen delivered may fail the way 09-15 did, silently, while a split one is
// made of messages no longer than one unit each. Splitting sooner costs nothing.
//
// Live setting, no restart: autoFarm.eldoradoLongDeliveryChars. Unset is this
// default; a whole number from 1 to ELD_LONG_DELIVERY_MAX is the new limit; 0
// (or false) sends every order as one message again. An order that has already
// started going out per unit finishes per unit whatever the setting says by
// then (see unitMessagesFor).
const ELD_LONG_DELIVERY_CHARS = 2000;
// Nothing above the chat editor's own limit can be the right setting: 14,952
// is known to be refused. A larger value is read as this.
const ELD_LONG_DELIVERY_MAX = 10000;

// Pause between two unit messages, so one buyer's chat never takes a burst.
const ELD_UNIT_MESSAGE_GAP_MS = 400;

// A long delivery that has made no progress for this many attempts in a row
// pages the operator ("long delivery stuck" is in ALERT_REASONS). Short of it a
// failed send is a blip the next 60-second tick is expected to get past.
const ELD_LONG_DELIVERY_STUCK_AFTER = 3;

// How long one attempt waits, once, for the ledger stamps of the units it sent
// (see deliverOrder). They are bookkeeping about units the buyer already holds:
// a ledger write that hangs must not hold up a paid order.
const ELD_UNIT_STAMP_WAIT_MS = 5000;

function longDeliveryChars() {
  const raw = (getAutoFarm() || {}).eldoradoLongDeliveryChars;
  // Off is said on purpose, in exactly these three ways.
  if (raw === 0 || raw === false || raw === "0") return 0;
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  // Anything else that is not a number of at least 1 — a blank, a fraction, a
  // word, a list — is the default, never "off": off is the unsafe side.
  if (!Number.isFinite(n) || n < 1) return ELD_LONG_DELIVERY_CHARS;
  return Math.min(ELD_LONG_DELIVERY_MAX, Math.floor(n));
}

// What this process has seen the chat ACCEPT of a long delivery that is still
// under way: orderId -> { sent: Set(sha1 of the message), stalled }.
//
// A long delivery that stops half way starts again from the top on the next
// tick: the claim resumes the same units, so the same messages are rebuilt.
// Each carries the idempotencyKey eldoradoSendOrderMessage derives from the
// order id and a hash of the body, and TalkJS's REST documentation says only
// the first message with a key is processed, for 24 hours. But the send goes to
// the chat widget's own endpoint, where that is inferred, not documented — a
// repeated key comes back 2xx there, which is all we have ever observed. So
// within one process a message the chat accepted is simply not posted again,
// whatever the key does. It is left to the key only when this memory is gone —
// a restart, or the bound below — and then each accepted message is posted once
// more. A message whose TEXT changed (the owner edited the offer or a row) is a
// new message to the chat and to us, and is posted again under its new key.
//
// `stalled` counts the attempts in a row that got no new message accepted.
//
// Bounded, because an order that never finishes here (cancelled, or completed
// by hand) would otherwise stay until the next restart; the oldest goes first.
const longDeliveryProgress = new Map();
const LONG_DELIVERY_PROGRESS_MAX = 200;

// Trimmed first, as eldoradoSendOrderMessage trims before it hashes the body
// for its key: the two must call the same text the same message.
function messageDigest(text) {
  return crypto.createHash("sha1").update(String(text || "").trim()).digest("hex");
}

// The unit messages of a long delivery, or null for an order that goes out as
// the single message it always did.
//
// The units are put in ledger-id order first. A unit message carries its place
// ("ACCOUNT 3 of 8"), so a retry has to number the same units the same way, or
// the chat takes the renumbered ones for new messages and the buyer gets them
// twice. suppliedStock.claimForListing hands a first claim back in
// (createdAt, _id) order and a resumed one in (soldAt, _id) order; the two
// differ whenever a row with a later id carries an earlier createdAt. The
// ledger id never moves.
//
// An order this process has already started sending per unit stays per unit,
// whatever the limit or the text has become since: going back to one message
// would put the units the buyer already holds in front of them again, on the
// path that neither counts its failures nor pages.
function unitMessagesFor(orderId, picked, blocks, message, unitName = "ACCOUNT") {
  const total = blocks.length;
  if (total < 2) return null;
  if (!longDeliveryProgress.has(orderId)) {
    const limit = longDeliveryChars();
    if (!limit || String(message || "").length <= limit) return null;
  }
  const units = picked
    .map((p, i) => ({ id: String(p.ledgerId || ""), login: p.login, block: blocks[i] }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    ledgerIds: units.map((u) => u.id),
    logins: units.map((u) => u.login),
    blank: units.findIndex((u) => !String(u.block || "").trim()),
    messages: units.map(
      (u, i) => "=== " + unitName + " " + (i + 1) + " of " + total + " ===\n\n" + u.block,
    ),
  };
}

// Post the unit messages in order, leaving out what this process has already
// seen the chat accept. `onAccepted(i)` is called, and not waited for, as each
// message lands. Returns { posted } once every message is in the buyer's chat,
// or { error } saying where it stopped. On an error, returned or thrown, the
// caller marks the ORDER as nothing: the units stay claimed under the order id,
// and the next tick carries on from the first message not known to be there.
async function sendUnitMessages(order, messages, gapMs, onAccepted) {
  const orderId = String(order.id || "");
  let progress = longDeliveryProgress.get(orderId);
  if (!progress) {
    if (longDeliveryProgress.size >= LONG_DELIVERY_PROGRESS_MAX) {
      longDeliveryProgress.delete(longDeliveryProgress.keys().next().value);
    }
    progress = { sent: new Set(), stalled: 0 };
    longDeliveryProgress.set(orderId, progress);
  }
  let posted = 0;
  for (let i = 0; i < messages.length; i++) {
    const digest = messageDigest(messages[i]);
    if (progress.sent.has(digest)) continue;
    if (posted && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
    try {
      await mp.eldoradoSendOrderMessage(order, messages[i]);
    } catch (e) {
      // A chat Eldorado has not minted yet is "not deliverable YET", not a
      // failure: it appears when the buyer first opens the order, and the next
      // tick after that delivers. Thrown on exactly as a single message throws
      // it — counted nowhere, paged by nothing.
      if (!order.talkJsConversationId) {
        if (!progress.sent.size) longDeliveryProgress.delete(orderId);
        throw e;
      }
      progress.stalled = posted ? 0 : progress.stalled + 1;
      // What THIS process saw accepted of the messages as they read now. The
      // buyer may hold more than it knows of (sent before a restart, or under
      // a text since edited), never less — hence "at least".
      const known = messages.filter((m) => progress.sent.has(messageDigest(m))).length;
      const stuck = progress.stalled >= ELD_LONG_DELIVERY_STUCK_AFTER;
      return {
        error:
          (stuck ? "long delivery stuck" : "long delivery interrupted") +
          " at message " + (i + 1) + " of " + messages.length + " (" +
          (known
            ? "at least " + known + " of " + messages.length + " are in the buyer's chat"
            : "this process has not seen any of them accepted") +
          (stuck ? "; " + progress.stalled + " attempts in a row got no further" : "") +
          "): " + e.message +
          " — the order is not marked delivered, the next tick tries again",
      };
    }
    progress.sent.add(digest);
    posted += 1;
    if (onAccepted) onAccepted(i);
  }
  return { posted };
}

// Wait for `promises` to settle, but no longer than `ms`. The timer is a wait
// in the middle of a delivery, so unlike this file's background ticks it is
// NOT unref'd: a process with nothing else pending must stay up for it.
function settledWithin(promises, ms) {
  if (!promises.length) return Promise.resolve();
  let timer;
  return Promise.race([
    Promise.all(promises),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Accounts a set listing's order has claimed and not finished handing over:
// orderId -> [{ accountId, login, password }]. In memory only: a restart in the
// middle of a failing hand-over claims again, as every attempt did before.
const setClaims = new Map();

// Eldorado is limiting our requests. Nothing is wrong with the order, the offer
// or the session; the same call works again shortly.
function rateLimited(e) {
  return Number((e && (e.status || (e.response && e.response.status))) || 0) === 429;
}

// Whether an offer id is one of the Epic account listings. A failed lookup
// answers false, so the order falls back to the "no listing row" page.
async function isEpicAccountOffer(offerId) {
  const id = String(offerId || "");
  if (!id) return false;
  try {
    const EpicListing = require("../models/EpicListing");
    return !!(await EpicListing.exists({ market: "eldorado", externalId: id }));
  } catch {
    return false;
  }
}

// Deliver one paid order. Returns a short result describing what happened so
// the tick can log it without re-deriving anything. `unitGapMs` is the pause
// between the unit messages of a long account-listing delivery; only a test
// passes it.
async function deliverOrder(order, { dryRun, unitGapMs }) {
  const orderId = String(order.id || "");
  const offerId = String(order.offerId || "");
  const qty = Math.max(1, parseInt(order.purchaseQuantity, 10) || 1);

  const listing = await MarketplaceListing.findOne({
    marketplace: "eldorado",
    externalId: offerId,
  });
  if (!listing) {
    // An Epic Games account offer (utils/epicSales.js) has no listing row on
    // purpose: Eldorado hands the account over itself from the entries stored
    // on the offer, and the Epic sale sync records the sale. Nothing to send.
    if (await isEpicAccountOffer(offerId)) {
      return { orderId, skipped: "Epic account offer, delivered by Eldorado itself" };
    }
    // Same for a Steam account offer (utils/steamSales.js, docs/STEAM-SALES.md).
    if (await require("./steamSales").isSteamOffer(offerId).catch(() => false)) {
      return { orderId, skipped: "Steam account offer, delivered by Eldorado itself" };
    }
    if (offerId && await require("../models/NexonListing").exists({ externalId: offerId })) {
      return { orderId, skipped: "Nexon account offer, delivered by Eldorado itself" };
    }
    if (await require('../models/LeagueListing').exists({externalId: String(offerId)})) {
      return { orderId, skipped: 'League account offer, delivered by Eldorado itself' };
    }
    return { orderId, skipped: "no listing row for offer " + offerId };
  }

  // Already handled: some unit carries this order id.
  if ((listing.units || []).some((u) => u.orderId === orderId)) {
    return { orderId, skipped: "already delivered" };
  }

  // A bulk pack row must know its pack size (docs/bulk-packs/PACKS-2.md §1):
  // without it this order would be read as single accounts and a pack buyer
  // short-changed. Refuse and page ("bulk pack short") — deliver it by hand.
  const packProblem = packMismatch(listing);
  if (packProblem) {
    return {
      orderId,
      error:
        "bulk pack short: " + packProblem + " — nothing was sent; deliver it by hand",
    };
  }

  // FUNPAY RESALE (utils/funpayResale.js). This row's stock is bought on FunPay
  // when the order lands, so it has no set, no units before its first sale and no
  // ledger: it is routed here, above the account-listing branch and far above the
  // "manual-delivery listing" skip and the reserved-units tail, either of which
  // would read it as unshippable. The engine never throws, keeps its own state per
  // order (it buys at most once per ordered unit) and pages by itself. Guarded on
  // the field and required lazily, so every other row takes byte for byte the
  // paths it took before this existed.
  if (listing.funpaySource) {
    return require("./funpayResale").deliverEldoradoOrder({ order, listing, qty, dryRun });
  }

  // ACCOUNT LISTINGS (docs/ACCOUNT-LISTINGS-CONTRACT.md B5). The stock is the
  // exact list of accounts the owner pasted onto the offer, claimed one ledger
  // row per unit — no DropSet, no DropLog row, no reservation. The whole branch
  // is guarded on `accountOffer` and requires the module inside itself, so a row
  // without the field takes byte-for-byte the paths it took before this existed.
  //
  // It sits ABOVE the unclaimedGame branch on purpose: a row that somehow
  // carried both must hand over the owner's OWN accounts and never a farmed one
  // off the no-claim ledger. It must also never reach the reserved-units tail
  // further down, which filters on `u.accountId` — a supplied unit deliberately
  // has none, so that tail would read this row as having zero stock.
  if (listing.accountOffer) {
    const supplied = require("./suppliedStock");
    const gate = getAccountListingSettings();
    if (!gate.enabled || !gate.autoDeliver) {
      return { orderId, skipped: "account-listing auto-delivery is off" };
    }
    const AccountOffer = require("../models/AccountOffer");
    const offer = await AccountOffer.findById(listing.accountOffer).lean();
    if (!offer) return { orderId, error: "listing's AccountOffer is missing" };
    if (offer.autoDeliver === false) {
      return {
        orderId,
        skipped: 'auto-delivery is off for offer "' + offer.title + '"',
      };
    }

    const picked = await supplied.claimForListing(listing, qty, {
      orderId,
      market: "eldorado",
      dryRun,
    });
    if (picked.length < qty) {
      // Deliberately NOT released. claimForListing resumes by orderId, so what
      // this attempt took stays held for THIS buyer and the retry re-sends the
      // same accounts; putting them back would offer them to a second buyer
      // while a paid order is still short. "out of stock" matches ALERT_REASONS,
      // so a human hears about it.
      return {
        orderId,
        error:
          "out of stock: only " + picked.length + " of " + qty +
          ' account(s) left on offer "' + offer.title + '"',
      };
    }

    const blocks = [];
    for (const p of picked) {
      blocks.push(await supplied.deliveryText(p, offer));
    }
    const unitName = require("./codeShop/owBundle").isCodeOffer(offer) ? "CODE BUNDLE" : "ACCOUNT";
    const message =
      qty > 1
        ? blocks
            .map((b, i) => "=== " + unitName + " " + (i + 1) + " of " + qty + " ===\n\n" + b)
            .join("\n\n")
        : blocks[0];
    if (!String(message || "").trim()) {
      // Never send an empty message and then mark the order delivered. This
      // file already shipped "Username: undefined" to a paying buyer once; an
      // empty render is the same failure with nothing at all in it.
      return { orderId, error: "delivery text rendered empty for this offer" };
    }

    // A long multi-unit delivery goes out as one message per unit (see
    // ELD_LONG_DELIVERY_CHARS). `perUnit` is null for every other order, which
    // is then sent, marked and recorded exactly as before this existed.
    const perUnit = unitMessagesFor(orderId, picked, blocks, message, unitName);
    if (perUnit && perUnit.blank >= 0) {
      // In the single message a unit that rendered empty hides behind the other
      // units. Here it would be a message holding nothing but its header: the
      // empty render above, one unit at a time. Refused before this attempt
      // sends anything.
      return {
        orderId,
        error:
          "delivery text rendered empty for unit " + (perUnit.blank + 1) + " of " +
          qty + " on this offer — this attempt sent nothing",
      };
    }
    if (dryRun) {
      if (perUnit) {
        return {
          orderId,
          dryRun: true,
          source: "offer:" + offer.title,
          wouldSend:
            qty + " account(s) [" + perUnit.logins.join(", ") + "], " +
            message.length + " chars as " + perUnit.messages.length +
            " messages, one per unit (longest " +
            Math.max(...perUnit.messages.map((m) => m.length)) + " chars)",
          preview: perUnit.messages.join("\n\n"),
          // Lengths only: a caller that must not print the text can print these.
          messages: perUnit.messages.map((m) => m.length),
        };
      }
      return {
        orderId,
        dryRun: true,
        source: "offer:" + offer.title,
        wouldSend:
          qty + " account(s) [" + picked.map((p) => p.login).join(", ") + "], " +
          message.length + " chars",
        preview: message,
      };
    }

    // Send, mark the order, then burn the ledger. A send that throws leaves the
    // rows claimed under this order id and the resume inside claimForListing
    // hands the SAME accounts back next tick instead of spending more stock —
    // the e69b19d3 lesson, designed in from the start here. A long delivery
    // keeps that order: every unit message first, and only then the two below.
    if (perUnit) {
      // The buyer holds a unit from the moment its message lands, whatever
      // becomes of the rest of the order, so its ledger row says so at once.
      // deliveredAt is the ledger's hard stop against a row ever going back on
      // the shelf (suppliedStock.releaseClaim), and the durable record of which
      // units of a half-sent order are already out. That record is a floor: a
      // unit whose stamp failed, or that was sent by hand, is out without one.
      // It does not move the row out of the resume, which reads by order id
      // and status. Best-effort and never waited for between two messages: the
      // order is still marked, and its sale recorded, by the lines below and
      // nowhere else.
      const stamps = [];
      let sent;
      try {
        sent = await sendUnitMessages(
          order,
          perUnit.messages,
          unitGapMs == null ? ELD_UNIT_MESSAGE_GAP_MS : unitGapMs,
          (i) => {
            stamps.push(
              supplied
                .markDelivered([perUnit.ledgerIds[i]], { orderId, market: "eldorado" })
                .catch((e) =>
                  console.error("eldorado long delivery unit stamp:", e.message),
                ),
            );
          },
        );
      } finally {
        await settledWithin(stamps, ELD_UNIT_STAMP_WAIT_MS);
      }
      if (sent.error) return { orderId, error: sent.error };
      console.log(
        "eldorado long delivery " + orderId + ": " + message.length +
          " chars sent as " + perUnit.messages.length + " messages (" +
          sent.posted + " posted now)",
      );
    } else {
      await mp.eldoradoSendOrderMessage(order, message);
    }
    await mp.eldoradoMarkDelivered(orderId);
    // Whatever this process remembered of the order as a long delivery is
    // done with.
    longDeliveryProgress.delete(orderId);
    await supplied.markDelivered(
      picked.map((p) => p.ledgerId),
      { orderId, market: "eldorado" },
    );
    if (unitName === "CODE BUNDLE") {
      require("./codeShop/receipts").afterDelivery({
        market: "eldorado", orderId, order, listing, messageCount: perUnit ? perUnit.messages.length : 1,
      });
    }
    listing.units = (listing.units || []).concat(
      picked.map((p) => ({
        contentId: p.ledgerId,
        accountId: "",
        login: p.login,
        addedAt: new Date(),
        deliveredAt: new Date(),
        orderId,
      })),
    );
    listing.markModified("units");
    await listing.save();

    // Push the new count now instead of waiting up to 15 minutes for the stock
    // sync: an offer still advertising a unit the ledger no longer holds is a
    // paid order the bot cannot ship. A count we could not READ is left alone —
    // zero takes the offer off sale, and a failed read is not an empty shelf.
    let left = null;
    try {
      left = await supplied.stockFor(listing);
    } catch (e) {
      console.error("eldorado supplied stock recount:", e.message);
    }
    if (typeof left === "number" && left > 0) {
      await mp
        .eldoradoSetQuantity(offerId, left)
        .catch((e) => console.error("eldorado post-delivery quantity:", e.message));
    } else if (left === 0) {
      await mp
        .eldoradoDelist(offerId)
        .catch((e) => console.error("eldorado pause (list empty):", e.message));
      listing.autoPaused = true;
      listing.lastError = "paused: the account list is empty";
      await listing.save();
    }
    return { orderId, delivered: qty, source: "offer:" + offer.title };
  }

  // NO-CLAIM SHOP LISTINGS (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §8b). The
  // owner's hand-made listing over a no-claim DropSet: the accounts are claimed
  // out of the no-claim farm when the order lands, through utils/noclaimStock —
  // the ONE claim layer, which also refuses any account on another listing.
  // Everything after the claim is the unclaimedGame branch below, send for send.
  //
  // It sits ABOVE the unclaimedGame branch and far above the autoClaimSet one on
  // purpose: the row carries `set` (the no-claim set), and the set path ships
  // CLAIMED Drop Archive accounts, which are worthless to a no-claim buyer.
  // Required lazily so a row without the flag never loads the no-claim layer.
  if (listing.noclaimStock) {
    const ncs = require("./noclaimStock");
    if (!ncs.deliveryEnabled()) {
      return { orderId, skipped: "no-claim listing auto-delivery is off" };
    }
    const DropSet = require("../models/DropSet");
    const set = await DropSet.findById(listing.set).lean();
    // A bulk pack row sells whole packs: `qty` packs are qty × N accounts
    // (docs/bulk-packs/PACKS-2.md §2). Every other row: `qty` itself.
    const want = accountsForOrder(listing, qty);
    // mode "sold" + this order's id is the resume anchor: a retry after a send
    // that threw gets back the SAME accounts this order already took, never a
    // fresh set (the e69b19d3 lesson). `dryRun` must reach the claim, or a dry
    // run would sell the ledger for an order it never sends.
    const picked = set
      ? await ncs.claimForSet(set, want, {
          market: "eldorado",
          listingId: String(listing._id),
          orderId,
          mode: "sold",
          dryRun,
        })
      : [];
    if (picked.length < want) {
      // Hold the order rather than ship a short account, and release nothing:
      // what was taken stays sold to THIS order and the next tick resumes it.
      // A bulk pack short of a whole pack is the same paid-and-stuck order,
      // named so it pages as one (FIXES-1 L5).
      //
      // And nobody else may buy it: the offer said there was stock and there
      // was not, so it comes off sale now and every holder is re-read before
      // the stock sync may count it again (holdShortOffer).
      if (!dryRun && set) await holdShortOffer(listing, set, orderId, picked.missed);
      const advertised =
        (listing.requiredDrops || []).length || ((set && set.items) || []).length;
      return {
        orderId,
        error:
          (listing.bulkOfferId ? "bulk pack short: " : "") +
          "only " + picked.length + " of " + want + " account(s) could be claimed" +
          " — no free no-claim account holds all " + advertised +
          " advertised item(s)" +
          (set ? "" : " (the listing's no-claim set is missing)"),
      };
    }
    const message = eldoradoAccountsMessage(picked, want, { unclaimed: true });
    if (dryRun) {
      return {
        orderId,
        dryRun: true,
        source: "noclaim-set:" + String(listing.set),
        wouldSend:
          want + " account(s) [" + picked.map((p) => p.login).join(", ") + "], " +
          message.length + " chars",
        preview: message,
      };
    }
    await mp.eldoradoSendOrderMessage(order, message);
    await mp.eldoradoMarkDelivered(orderId);
    listing.units = (listing.units || []).concat(
      picked.map((p) => ({
        contentId: p.ledgerId,
        accountId: "",
        login: p.login,
        addedAt: new Date(),
        deliveredAt: new Date(),
        orderId,
      })),
    );
    listing.markModified("units");
    await listing.save();
    // The sale stamp, only once the buyer has the account. The ledger has been
    // "sold" to this order since the claim; this records the price. It is
    // bookkeeping, not delivery, so a failure is logged and never turns an
    // order the buyer already has into a failed one.
    try {
      await ncs.markSold(
        picked.map((p) => p.ledgerId),
        {
          market: "eldorado",
          priceUsd: noclaimAccountPriceUsd(order, qty, listing),
          orderId,
          reason: "eldorado order " + orderId,
        },
      );
    } catch (e) {
      console.error("eldorado no-claim markSold " + orderId + ":", e.message);
    }
    return { orderId, delivered: want, source: "noclaim-set:" + String(listing.set) };
  }

  // A by-game offer (retired — see claimUnclaimedForGame). Only an order a
  // previous attempt already took accounts for is finished here; anything else
  // is held for a hand-over, and the operator is paged ("no sellable").
  if (listing.unclaimedGame) {
    const shortfall = {};
    const picked = await claimUnclaimedForGame(listing.unclaimedGame, qty, {
      orderId,
      dryRun,
      shortfall,
    });
    if (picked.length < qty) {
      return {
        orderId,
        error:
          "no sellable stock on this by-game " + listing.unclaimedGame + " offer" +
          (picked.length ? " (" + picked.length + " of " + qty + " account(s) already taken for this order)" : "") +
          " — " + (shortfall.detail || BY_GAME_RETIRED),
      };
    }
    const message = eldoradoAccountsMessage(picked, qty, { unclaimed: true });
    if (dryRun) {
      return {
        orderId,
        dryRun: true,
        source: "unclaimed:" + listing.unclaimedGame,
        wouldSend:
          qty + " account(s) [" + picked.map((p) => p.login).join(", ") + "], " +
          message.length + " chars",
        preview: message,
      };
    }
    await mp.eldoradoSendOrderMessage(order, message);
    await mp.eldoradoMarkDelivered(orderId);
    listing.units = (listing.units || []).concat(
      picked.map((p) => ({
        contentId: p.ledgerId,
        accountId: "",
        login: p.login,
        addedAt: new Date(),
        deliveredAt: new Date(),
        orderId,
      })),
    );
    listing.markModified("units");
    await listing.save();
    // What each account sold for — the by-game claim stamped the sale with no
    // money, so the ledger's revenue for these offers was mostly $0 (owner,
    // 2026-09-28). Bookkeeping only: a failure never fails a delivered order.
    try {
      await UnclaimedAccount.updateMany(
        { _id: { $in: picked.map((p) => p.ledgerId) }, status: "sold", soldPriceUsd: { $in: [0, null] } },
        { $set: { soldPriceUsd: eldoradoUnitPriceUsd(order, qty, listing.price), soldMarket: "eldorado" } },
      );
    } catch (e) {
      console.error("eldorado by-game sale price " + orderId + ":", e.message);
    }
    return { orderId, delivered: qty, source: "unclaimed:" + listing.unclaimedGame };
  }

  // A row with neither a stock source nor any reserved unit is not an
  // auto-delivery listing at all — it is a service (e.g. "Automatic farming,
  // 120 days") or an offer the operator fulfils by hand. Skip it quietly rather
  // than erroring every tick for an order the bot was never meant to deliver.
  // A bulk pack row (docs/bulk-packs/FIXES-1.md L5) is never that: with every
  // unit pulled it is a paid order short of stock, so it falls to the units
  // tail below, which pages.
  if (!listing.autoClaimSet && !(listing.units || []).length && !listing.bulkOfferId) {
    return {
      orderId,
      skipped: "manual-delivery listing (no unclaimedGame and no reserved units)",
    };
  }

  // Bundle listings whose stock is the Drop Archive (NOT the no-claim farm):
  // claim accounts that hold this listing's exact set at delivery time.
  if (listing.autoClaimSet && listing.set) {
    const DropSet = require("../models/DropSet");
    const set = await DropSet.findById(listing.set).lean();
    if (!set) return { orderId, error: "listing's DropSet is missing" };
    if (dryRun) {
      const { availableAccountsForSet } = require("../routes/shopRoutes");
      const avail = await availableAccountsForSet(set).catch(() => []);
      return {
        orderId,
        dryRun: true,
        source: "dropset:" + set.name,
        wouldSend: qty + " of " + avail.length + " available account(s)",
      };
    }
    // A claimed drop cannot be connected to the buyer's game account — it has
    // already gone to whoever the farm account was linked to. Shipping one is
    // selling nothing. This is the reason Overwatch / Rainbow Six / Call of Duty
    // have their own no-claim farm, but the invariant holds for every game, so
    // it is enforced here rather than by game name.
    const unclaimedOnly = async (cands) => {
      const DropLog = require("../models/DropLog");
      const names = (set.items || []).map((i) => i.name).filter(Boolean);
      const out = [];
      for (const c of cands) {
        const logs = await DropLog.find(
          { login: c.login, name: { $in: names } },
          { claimed: 1 },
        ).lean();
        if (logs.some((l) => l.claimed)) continue;
        out.push(c);
      }
      return out;
    };

    // This claim is not tied to the order, so an attempt that fails after it
    // leaves the accounts reserved and the next one reserves others. An order
    // whose chat does not exist yet cannot be sent to, so nothing is claimed for
    // it: same error, raised before the claim instead of after it.
    if (!order.talkJsConversationId) {
      throw new Error("Eldorado chat: order has no talkJsConversationId");
    }

    // An attempt that already claimed for this order may have sent the message
    // and failed only on marking it delivered: hand the SAME accounts over again
    // (the chat drops the repeated text), never a second set.
    const claimed =
      setClaims.get(orderId) || (await unclaimedOnly(await claimAccountsForSet(set, qty)));
    if (claimed.length < qty) {
      // Scoped to this set, never tag-wide (see claimAccountsForSet).
      await releaseSetForAccounts(
        claimed.map((c) => c.accountId),
        String(set._id),
        ELD_CLAIM_TAG,
      ).catch(() => {});
      return {
        orderId,
        error:
          "only " + claimed.length + " of " + qty +
          " accounts still held the full set UNCLAIMED at delivery time",
      };
    }
    setClaims.set(orderId, claimed);
    const message = eldoradoAccountsMessage(claimed, qty);
    await mp.eldoradoSendOrderMessage(order, message);
    await mp.eldoradoMarkDelivered(orderId);
    setClaims.delete(orderId);
    listing.units = (listing.units || []).concat(
      claimed.map((c) => ({
        contentId: "",
        accountId: c.accountId,
        login: c.login,
        addedAt: new Date(),
        deliveredAt: new Date(),
        orderId,
      })),
    );
    listing.markModified("units");
    await listing.save();
    return { orderId, delivered: qty, source: "dropset:" + set.name };
  }

  // A bulk pack row hands over whole packs: `qty` packs are qty × N accounts
  // (docs/bulk-packs/PACKS-2.md §2). Every other row: `qty` itself.
  const need = accountsForOrder(listing, qty);
  // A pre-reserved unit is never re-claimed, so its drops can have expired on
  // Twitch since it went on the shelf (utils/dropReservation.js). Never ship
  // one: it stays on the row, and too few good units is the "not enough
  // reserved stock" error below, which pages (ALERT_REASONS). Bulk pack rows
  // keep their own health loop and whole-pack rules.
  const allFree = undeliveredUnits(listing);
  const free = await eligibleReservedUnits(listing, allFree);
  if (free.length < allFree.length) {
    console.warn(
      "eldorado deliver " + orderId + ": skipping " +
        (allFree.length - free.length) +
        " ineligible reserved unit(s)",
    );
  }
  if (free.length < need) {
    return {
      orderId,
      error:
        // A bulk pack row short of free units is a PAID order that cannot ship
        // (docs/bulk-packs/FIXES-1.md L5): the prefix is in ALERT_REASONS.
        (listing.bulkOfferId ? "bulk pack short: " : "") +
        "not enough reserved stock (" +
        free.length +
        " of " +
        need +
        ") — " +
        "restock the offer, then this order will deliver on the next tick",
    };
  }
  const use = free.slice(0, need);

  // Re-read each account's password at delivery time rather than trusting a
  // cached copy, so a rotated credential is never shipped stale.
  const creds = [];
  for (const u of use) {
    const acct = await BotAccount.findById(u.accountId, {
      login: 1,
      credUsername: 1,
      credPassword: 1,
    }).lean();
    const login = acct ? acct.login || acct.credUsername || "" : "";
    const password = acct ? decrypt(acct.credPassword) : "";
    if (!login || !password) {
      return {
        orderId,
        error: "unit " + u.accountId + " has no readable credential",
      };
    }
    creds.push({ login, password });
  }
  const message = eldoradoAccountsMessage(creds, need);

  if (dryRun) {
    return {
      orderId,
      dryRun: true,
      wouldSend: need + " account(s), " + message.length + " chars",
    };
  }

  // Order matters: the credential must actually reach the buyer before the
  // order is marked delivered, and the units are only burned once both have
  // succeeded. A send that throws leaves the order untouched for a retry.
  await mp.eldoradoSendOrderMessage(order, message);
  await mp.eldoradoMarkDelivered(orderId);

  const now = new Date();
  for (const u of use) {
    const target = listing.units.find(
      (x) => x.accountId === u.accountId && !x.deliveredAt,
    );
    if (target) {
      target.deliveredAt = now;
      target.orderId = orderId;
    }
  }
  listing.markModified("units");
  await listing.save();

  // Whole packs on a bulk pack row (a partial pack can never sell), the free
  // account count on every other row.
  // Expired units are not stock: never advertise one (dropReservation).
  let quantityPushed = true;
  try {
    const left = await eligibleReservedUnits(listing);
    await mp.eldoradoSetQuantity(offerId, advertisedFor(listing, left.length));
  } catch (e) {
    quantityPushed = false;
    console.error("eldorado post-delivery quantity:", e.message);
  }

  // The last unit of a reserved-units row is the end of that row. Eldorado
  // CLOSES an offer when its quantity reaches 0, and nothing restocks a units
  // row (refillMarkets never tops an Eldorado share up), so the row can never
  // sell again — yet it stayed "active": counted as live stock everywhere, and
  // the eldorado.offers health check flagged every one as "we say active,
  // Eldorado does not" until somebody reconciled it by hand. The auto-lister
  // already retired such rows the same way (eldoradoShareMissing), but only for
  // a task still running and only on its next sweep; a hand-made row or one
  // whose task had ended stayed active forever. Retired here, the moment it
  // happens, with the same status the auto-lister uses, so its replacement
  // logic ("a sold row still referenced by the task means a replacement is
  // owed") is unchanged. A bulk pack row is left to its bulk loop, which owns
  // that state. Bookkeeping after a delivered order: a failure is logged and
  // never turns a sale the buyer already has into a failed one.
  if (!listing.bulkOfferId && undeliveredUnits(listing).length === 0) {
    // The quantity push is what closes the offer. If it failed, the offer may
    // still be Active at its old quantity, so pause it first — the same pause
    // eldoradoShareMissing makes before it retires a sold-out share.
    if (!quantityPushed) {
      await mp
        .eldoradoDelist(offerId)
        .catch((e) => console.error("eldorado sold-out pause " + orderId + ":", e.message));
    }
    await MarketplaceListing.updateOne(
      { _id: listing._id, status: "active" },
      {
        $set: {
          status: "sold",
          lastError:
            "sold out — every unit delivered (last: order " + orderId +
            "); Eldorado closes the offer at quantity 0",
        },
      },
    ).catch((e) =>
      console.error("eldorado sold-out retire " + orderId + ":", e.message),
    );
  }

  return { orderId, delivered: need };
}

// What ONE unit of an order sold for, for the no-claim sale ledger
// (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §8b): the order's own total over the
// units it bought, else the listing's price. Nothing here read `totalPrice`
// before (docs/ELDORADO-INTEGRATION-PLAN.md lists it on the order row), so its
// shape is not pinned: a bare number and an {amount, currency} object are both
// accepted, and anything else — or a currency that is not USD — falls back to
// the listing price rather than record a guess.
function eldoradoUnitPriceUsd(order, qty, listingPrice) {
  const tp = order && order.totalPrice;
  let paid = NaN;
  if (typeof tp === "number" || typeof tp === "string") paid = Number(tp);
  else if (tp && typeof tp === "object" && (!tp.currency || /^usd$/i.test(tp.currency))) {
    paid = Number(tp.amount);
  }
  const n = Math.max(1, parseInt(qty, 10) || 1);
  if (Number.isFinite(paid) && paid > 0) return Math.round((paid / n) * 100) / 100;
  const own = Number(listingPrice);
  return Number.isFinite(own) && own > 0 ? own : 0;
}

// What each ACCOUNT of a no-claim order sold for — the ledger holds one row per
// account. An ordinary row is eldoradoUnitPriceUsd exactly as before. On a bulk
// pack row (docs/bulk-packs/PACKS-2.md) one unit is a pack of N accounts: the
// order's total is spread over all of its accounts, and the fallback — the
// row's price, which is one PACK's price — over the pack's N, so a pack sale
// never books N times its money.
function noclaimAccountPriceUsd(order, qty, listing) {
  const n = packSizeOf(listing);
  if (n < 2) return eldoradoUnitPriceUsd(order, qty, listing.price);
  const pack = Number(listing.price);
  const each = Number.isFinite(pack) && pack > 0 ? Math.round((pack / n) * 100) / 100 : 0;
  return eldoradoUnitPriceUsd(order, accountsForUnits(listing, qty), each);
}


// A legacy reserved shelf can lose rewards or acquire a conflicting hold
// between orders. Only reduce an active offer with proven ineligible units.
async function capReservedStock(row, dryRun, readOffer = mp.eldoradoOffer) {
  const units = undeliveredUnits(row);
  const eligible = (await eligibleReservedUnits(row, units)).length;
  if (eligible === units.length) return null;
  const offer = await readOffer(row.externalId);
  if (offer?.offerState !== "Active") return null;
  if (eligible && !(Number(offer.quantity) > eligible)) return null;

  const action = eligible ? offer.quantity + " -> " + eligible : "pause (no eligible reserved stock)";
  if (!dryRun) {
    // A paid order may already have reduced the public quantity while its
    // local unit still looks free. Let delivery finish before publishing a cap.
    const paid = await mp.eldoradoPaidOrders();
    if (paid.length >= 50 || paid.some((o) => o.offerId === row.externalId)) return null;
    const current = { _id: row._id, status: "active", externalId: row.externalId, updatedAt: row.updatedAt };
    if (!(await MarketplaceListing.exists(current))) return null;
    const latest = await mp.eldoradoOffer(row.externalId);
    if (latest?.offerState !== "Active" || Number(latest.quantity) !== Number(offer.quantity)) return null;
    if (eligible) {
      await mp.eldoradoSetQuantity(row.externalId, eligible);
    } else {
      await mp.eldoradoDelist(row.externalId);
      await MarketplaceListing.updateOne(current, {
        $set: { autoPaused: true, lastError: "paused: no eligible reserved account for this offer" },
      });
    }
  }
  return { title: row.title, action };
}

// Reconcile claim-at-sale quantities and cap ordinary reserved offers when
// one of their accounts is no longer eligible for delivery.
//
// Advertised stock drifts on its own: accounts get sold on other marketplaces,
// attached to other listings, or lose their drops. A listing that keeps selling
// past that point takes money for something the fulfiller then cannot hand over
// — which is exactly how one Overwatch order sat undelivered, retrying every
// tick, while the buyer waited.
//
// How it reads Eldorado. It used to read every row's offer one by one with no
// pause: about 350 requests in a burst every 15 minutes. Eldorado answered 429
// in about two passes out of three (61 on 2026-12-25), the rest of that pass was
// skipped in silence, and the order check beside it lost its turn about 70 times
// a day. Now one pass reads the seller's own offer list (9 pages for 419 offers)
// and uses it for one thing only: to leave alone an offer that already matches.
// Anything that looks different is read on its own first, so every change is
// still decided on a fresh read, exactly as before.
//
// Single reads are spaced, and capped per pass, so that a list that cannot be
// read (every row then needs its own read) never becomes that burst again. A
// pass that stops early, at the cap or at a 429, says so in stockSync.next and
// the following pass starts from there, so no row is always the one left out.
const STOCK_LIST_GAP_MS = 400;
const STOCK_READ_GAP_MS = 1000;
const STOCK_READS_PER_PASS = 100;
const stockSync = {
  next: null, // row id the next pass starts at, null = the top
  limited: false, // the last pass ended on a 429
  unreadable: new Set(), // offers already logged as unreadable (once per process)
};

// Would this row change anything on an offer in the state the list shows? The
// same tests the loop below makes on the fresh read, in the same order.
function stockNeedsLook(row, offer, real, bulkLive) {
  if (offer.offerState === "Closed" && row.noclaimStock && !row.bulkOfferId) {
    return real > 0 || !row.autoPaused;
  }
  if (real <= 0) return offer.offerState === "Active";
  if (offer.offerState === "Paused" && row.autoPaused && bulkLive) return true;
  return offer.quantity !== real;
}

async function syncBundleStock({ dryRun = false, readGapMs = STOCK_READ_GAP_MS } = {}) {
  const MarketplaceListing = require("../models/MarketplaceListing");
  const DropSet = require("../models/DropSet");
  const primary = String((getAutoFarm() || {}).tarkovBundleOfferId || "").trim();
  const { availableAccountsForSet } = require("../routes/shopRoutes");
  const listedElsewhere = await loginsOnActiveListings();
  // Every clause pins status "active": a delisted, sold or removed row is not
  // ours to put stock behind. The autoClaimSet clause once had no status, and
  // both halves of this loop then brought delisted offers back on sale. A
  // quantity push re-opens an offer Eldorado CLOSED when its last unit sold:
  // offer 00ec3522, delisted since 2026-09-07, went back Active on 2026-09-28
  // on "0 -> 1". The resume branch re-opened 48a19c2e, a row delisted while
  // this sync had it paused, whenever its set gained an account. A pause of
  // our own keeps status "active" (autoPaused), so it still resumes here.
  const rows = await MarketplaceListing.find({
    marketplace: "eldorado",
    $or: [
      { autoClaimSet: true, status: "active" },
      { unclaimedGame: { $nin: ["", null] }, status: "active" },
      // Account listings. Without this clause an offer-backed row is invisible
      // here, so its advertised quantity would stay at whatever it was
      // published with while the owner's list drained underneath it — and the
      // "pause when dry" half of the feature would simply never happen.
      { accountOffer: { $ne: null }, status: "active" },
      // No-claim Shop listings (contract §8b): claimed at sale out of the
      // no-claim farm, whose stock moves with no order placed here.
      { noclaimStock: true, status: "active" },
      {
        status: "active", set: { $ne: null }, bulkOfferId: null, funpaySource: null,
        units: { $elemMatch: { accountId: { $gt: "" }, deliveredAt: null } },
      },
    ],
  });
  const changes = [];
  const from = stockSync.next ? rows.findIndex((r) => String(r._id) === stockSync.next) : -1;
  const ordered = from > 0 ? rows.slice(from).concat(rows.slice(0, from)) : rows;
  stockSync.next = null;
  stockSync.limited = false;
  if (!ordered.length) return changes;

  let listed = new Map();
  try {
    for (const o of await listOwnOffers(STOCK_LIST_GAP_MS)) listed.set(String(o.id), o);
  } catch (e) {
    listed = new Map();
    console.error("eldorado stock sync: could not read the offer list:", e.message);
    if (rateLimited(e)) {
      stockSync.next = String(ordered[0]._id);
      stockSync.limited = true;
      return changes;
    }
  }

  let reads = 0;
  let readsBefore = 0;
  const readOffer = (id) => {
    reads += 1;
    return mp.eldoradoOffer(id);
  };
  // A failed call to Eldorado. A 429 ends the pass; anything else is this
  // row's own problem and the next pass tries it again.
  const failed = (what, row, e) => {
    if (rateLimited(e)) stockSync.limited = true;
    console.error("eldorado stock sync: " + what + " " + row.externalId + ":", e.message);
  };

  for (let at = 0; at < ordered.length; at++) {
    const row = ordered[at];
    if (stockSync.limited || reads >= STOCK_READS_PER_PASS) {
      stockSync.next = String(row._id);
      console.log(
        "eldorado stock sync: stopped after " + at + " of " + ordered.length + " listings (" +
          (stockSync.limited ? "Eldorado is limiting requests" : "read limit") +
          "), carrying on from there next",
      );
      break;
    }
    // The pause after a row that was read comes here, before this row's stock is
    // counted: a wait between the count and the read would let a sale slip in.
    if (reads > readsBefore && readGapMs > 0) await keepAliveSleep(readGapMs);
    readsBefore = reads;
    let real;
    if (row.noclaimStock) {
      // Asked FIRST: a no-claim row carries `set` too, and the set branch below
      // would count CLAIMED Drop Archive stock for it. noclaimStock already
      // splits the shelf across every claim-at-sale row of the set, and THROWS
      // on a failed read — which is not an empty shelf, so skip the row this
      // pass rather than pause a live offer on a Mongo hiccup.
      let n = null;
      try {
        n = await require("./noclaimStock").stockForListing(row);
      } catch (e) {
        console.error("eldorado no-claim stock count:", e.message);
        continue;
      }
      if (typeof n !== "number" || !Number.isFinite(n)) continue;
      real = n;
    } else if (row.accountOffer) {
      // Ask the ledger exactly what the delivery path will ask it. A read that
      // FAILS must not answer 0: zero is what pauses a live offer, and a Mongo
      // hiccup is not an empty shelf. Skip the row and re-count next pass.
      let n = null;
      try {
        n = await require("./suppliedStock").stockFor(row);
      } catch (e) {
        console.error("eldorado supplied stock count:", e.message);
        continue;
      }
      if (typeof n !== "number" || !Number.isFinite(n)) continue;
      real = n;
    } else if (row.unclaimedGame) {
      // A by-game offer has nothing it may sell (retired): 0 takes it off sale.
      real = 0;
    } else if (!row.autoClaimSet) {
      try {
        const change = await capReservedStock(row, dryRun, readOffer);
        if (change) changes.push(change);
      } catch (e) {
        failed("reserved stock", row, e);
      }
      continue;
    } else {
      const set = await DropSet.findById(row.set).lean();
      if (!set) continue;
      real = notListed(
        await availableAccountsForSet(set).catch(() => []),
        listedElsewhere,
      ).length;
    }
    // A bulk pack row (docs/bulk-packs/FIXES-1.md R3-3, R3-4): below its
    // offer's minimum order nothing can be bought, so it counts as empty and is
    // paused like one; and a bulk offer that is not "live" (owner pause, closed,
    // held) is never resumed from here. A failed read changes nothing this pass.
    //
    // A v2 pack row (bulkPackSize >= 2, docs/bulk-packs/PACKS-2.md §2) is sold
    // one PACK per unit: it advertises the whole packs its accounts fill, and
    // 0 packs pauses it exactly like an empty shelf. That replaces the minimum
    // rule above for such a row.
    let bulkLive = true;
    if (row.bulkOfferId) {
      let bulk = null;
      try {
        bulk = await require("../models/BulkOffer")
          .findById(row.bulkOfferId, { minQty: 1, state: 1 })
          .lean();
      } catch (e) {
        console.error("eldorado bulk offer read:", e.message);
        continue;
      }
      // A pack title the row cannot honour — or a bulk row with no pack size —
      // is never on sale (packMath.packMismatch; delivery refuses it too).
      if (packMismatch(row)) real = 0;
      else if (packSizeOf(row) > 1) real = advertisedFor(row, real);
      else if (bulk && real < (Number(bulk.minQty) || 0)) real = 0;
      if (bulk && bulk.state !== "live") bulkLive = false;
    }
    const seen = listed.get(String(row.externalId));
    if (seen && !stockNeedsLook(row, seen, real, bulkLive)) continue;
    let offer = null;
    try {
      offer = await readOffer(row.externalId);
    } catch (e) {
      // An offer Eldorado no longer has fails the same way on every pass.
      if (rateLimited(e) || !stockSync.unreadable.has(row.externalId)) failed("read of", row, e);
      if (!rateLimited(e)) stockSync.unreadable.add(row.externalId);
      continue;
    }
    if (!offer) continue;

    // A returning event can restock an old exact set before rotation runs.
    // Leave inactive sibling offers alone, including Closed offers that
    // Eldorado would reopen on a quantity edit. Never skip a live stock check.
    if (primary && real > 0 && row.noclaimStock && !row.bulkOfferId &&
        (offer.offerState === "Closed" || offer.offerState === "Paused")) {
      try {
        const { isTarkov } = require("./tarkovBundle");
        const set = await DropSet.findById(row.set, { "items.game": 1 }).lean();
        if (!set?.items?.length) continue;
        if (set.items.every((it) => isTarkov(it.game))) {
          if (String(row.externalId) !== primary || (offer.offerState === "Paused" && !row.autoPaused)) continue;
          if (!row.title || row.title !== offer.offerTitle || !(offer.pricePerUnit?.amount > 0)) continue;
          const rot = require("./noclaimOfferRotation");
          const patch = rot.tarkovStockPatch(offer, real);
          changes.push({ title: row.title, action: "resume (" + real + " back in stock)" });
          if (!dryRun) {
            // Restore the exact share before putting a paused bundle back on sale.
            const updated = Number(offer.quantity) === real && offer.offerState === "Paused"
              ? offer
              : await mp.eldoradoUpdateOffer(primary, patch);
            rot.verifyTarkovStock(offer, updated, real);
            if (updated.offerTitle !== row.title) continue;
            await mp.eldoradoRelist(primary);
            const live = await mp.eldoradoOffer(primary);
            rot.verifyTarkovStock({ ...offer, offerState: "Active" }, live, real);
            row.autoPaused = false;
            row.lastError = "";
            row.qtyTarget = real;
            await row.save();
          }
          continue;
        }
      } catch (e) {
        failed("paused set check of", row, e);
        continue;
      }
    }

    // A no-claim claim-at-sale offer that buyers emptied: Eldorado CLOSES an
    // offer at quantity 0, and neither branch below looks at a Closed one, so
    // it stayed off sale for good (R6 c847f2c2, 2026-10-19..22). The row is
    // "active" and the farm keeps refilling its set, so:
    //  - stock back -> reopen it (edit carries the quantity, then resume);
    //  - still empty -> mark it paused-for-stock like the branch below, so the
    //    offer rotation can move it to a bundle the farm holds, and the
    //    listing reconcile leaves it alone instead of booking it sold.
    if (row.noclaimStock && !row.bulkOfferId && offer.offerState === "Closed") {
      if (real > 0) {
        changes.push({ title: row.title, action: "reopen (sold out, " + real + " back in stock)" });
        if (!dryRun) {
          try {
            const updated = await mp.eldoradoUpdateOffer(row.externalId, { quantity: real });
            if (updated?.description) row.description = updated.description;
            await mp.eldoradoRelist(row.externalId);
            row.autoPaused = false;
            row.lastError = "";
            row.qtyTarget = real;
            await row.save();
          } catch (e) {
            failed("reopen of sold-out", row, e);
          }
        }
      } else if (!row.autoPaused) {
        changes.push({ title: row.title, action: "sold out — left for the offer rotation" });
        if (!dryRun) {
          row.autoPaused = true;
          row.lastError = "paused: no claimable stock";
          await row.save();
        }
      }
      continue;
    }
    if (real <= 0 && offer.offerState === "Active") {
      changes.push({ title: row.title, action: "pause (no claimable stock)" });
      if (!dryRun) {
        // The row says "paused" only once the offer is: a pause that failed
        // leaves the offer on sale, and the next pass must find it that way.
        try {
          await mp.eldoradoDelist(row.externalId);
        } catch (e) {
          failed("pause of", row, e);
          continue;
        }
        row.autoPaused = true;
        row.lastError = "paused: no claimable stock";
        await row.save();
      }
      continue;
    }
    // Only resume what WE paused — never override a deliberate pause.
    if (real > 0 && offer.offerState === "Paused" && row.autoPaused && bulkLive) {
      changes.push({ title: row.title, action: "resume (" + real + " back in stock)" });
      if (!dryRun) {
        // Cleared only once the offer is back on sale. Cleared after a failed
        // resume, it read as the owner's own pause and was never resumed again.
        try {
          await mp.eldoradoRelist(row.externalId);
        } catch (e) {
          failed("resume of", row, e);
          continue;
        }
        row.autoPaused = false;
        row.lastError = "";
        await row.save();
      }
    }
    if (real > 0 && offer.quantity !== real) {
      changes.push({ title: row.title, action: offer.quantity + " -> " + real });
      if (!dryRun) {
        await mp
          .eldoradoSetQuantity(row.externalId, real)
          .catch((e) => failed("quantity of", row, e));
      }
    }
  }
  // The same list catches items created in the seller dashboard and stock
  // that returned via the quantity-only endpoint. No extra reads in the
  // steady state. Give order delivery, stock and rate-limit recovery priority.
  if (!dryRun && !stockSync.limited && !stockSync.next && reads + 4 <= STOCK_READS_PER_PASS) {
    let attempts = 0;
    for (const o of listed.values()) {
      if (!needsPurchaseTerms(o)) continue;
      if (attempts >= 2) break;
      try {
        const description = withPurchaseTerms({ title: o.offerTitle, description: o.description });
        if (readGapMs > 0) await keepAliveSleep(readGapMs);
        attempts++;
        const after = await mp.eldoradoUpdateOffer(o.id, { description, expectedOffer: o });
        if (after?.description !== description || after.offerState !== o.offerState) {
          throw new Error("listing description or sale state did not verify");
        }
        await MarketplaceListing.updateOne(
          { marketplace: "eldorado", externalId: o.id, title: o.offerTitle, description: o.description },
          { $set: { description } },
        );
        changes.push({ title: o.offerTitle, action: "added purchase terms" });
      } catch (e) {
        failed("purchase terms for", { externalId: o.id }, e);
        if (stockSync.limited) break;
      }
    }
  }
  return changes;
}

// One pass over every paid-but-undelivered Eldorado order.
// A paid order the bot cannot ship is the WORST silent state: money is taken,
// the buyer is waiting, and the log line reads like a routine skip.
//
// PlayerAuctions and G2G both page the operator here. Eldorado did not — a
// `grep -c sendTelegram` over this file returned 0 — so an Eldorado BUNDLE order
// that could not ship produced one console.error per 60-second tick and nothing
// else. It is invisible to the health page too: `orders.undelivered` counts
// FarmServiceOrder rows, and a bundle sale never creates one. Eldorado is the
// marketplace where a rent-farm order was already lost exactly this way
// (4b20765f); the bundle half had the same hole.
//
// One page per order per process, like the PlayerAuctions version: a stuck order
// re-reads every tick and an unthrottled alert would be a message a minute.
// The two account-listing phrases are spelled out rather than matched loosely
// on "account listing".
//
// S3: the account-listing kill switches (contract B8) were originally left OUT
// of this list on the reasoning that a switch the owner flipped on purpose
// should not page every minute — but `alertedOrders` below already makes it
// once per ORDER, so the cost of that reasoning was pure silence. The Eldorado
// offer stays Active at its full quantity while delivery is off, so more buyers
// keep paying, and the refusal reached nothing at all: no Telegram, no console
// line, no SystemEvent, no lastError on the row. A PAID order parked by a
// switch is not a routine skip. Matched on the wording the two reasons share
// (deliverOrder:364 and :372) rather than listed one by one.
//
// "no free no-claim account" is the no-claim Shop listing's shortfall (contract
// §8b) — the same paid-and-stuck state as "free in the no-claim farm", and the
// same page. The no-claim kill switch ("no-claim listing auto-delivery is off")
// is already covered by SWITCHED_OFF_SKIPS.
//
// "bulk pack short" is a bulk pack row without enough free units for a paid
// order (docs/bulk-packs/FIXES-1.md L5) — the same stuck-and-paid state.
//
// "long delivery stuck" is an account-listing order sent one message per unit
// that has got no further for ELD_LONG_DELIVERY_STUCK_AFTER attempts in a row:
// the order is not marked delivered and the buyer may hold part of it. An
// attempt that fails after getting somewhere reads "long delivery interrupted"
// and deliberately does not page. An order going out per unit gets a page of
// its own (alertUnfulfillable): one already paged for something else is still
// heard about when it stops part way.
const SWITCHED_OFF_SKIPS = /auto-delivery is off/i;
const ALERT_REASONS = new RegExp(
  "out of stock|no listing row|no unsold account|ambiguous|cannot be " +
    "identified|no sellable|free in the no-claim farm|AccountOffer is " +
    "missing|rendered empty|no free no-claim account|bulk pack short|" +
    "long delivery stuck|not enough reserved stock|still held the full set|" +
    SWITCHED_OFF_SKIPS.source,
  "i",
);
const alertedOrders = new Set();

// Eldorado mints an order's chat LAZILY: a freshly paid order has no
// talkJsConversationId until the chat is first opened (see orderChatReady in
// eldoradoFarmService.js). Until then there is nothing to post into, and the
// next 60-second tick after it appears delivers. That is a wait, not a failure:
// the four orders that hit it between 2026-12-18 and 2026-12-26 all delivered
// 67-70 s after payment, and each had already paged "the bot cannot ship it".
//
// It pages once the wait passes CHAT_WAIT_PAGE_MS, counted from the payment.
// Eldorado's delivery guarantee on these orders is 20 minutes, so that leaves
// 15 to open the order page, which starts the chat.
const CHAT_WAIT_PAGE_MS = 5 * 60 * 1000;
const NO_CHAT_YET = /order has no talkJsConversationId/;
const chatWaitSince = new Map(); // orderId -> ms the wait is counted from

// Both halves on purpose: another error on an order that also has no chat yet
// is a real one and still pages at once.
function waitingForChat(order, err) {
  return !order.talkJsConversationId && NO_CHAT_YET.test(String((err && err.message) || ""));
}

// How long this order has been paid. An order row without a readable date is
// counted from the first tick that saw it. `first` is true on that tick only.
function chatWait(order, now = Date.now()) {
  const id = String(order.id || "");
  const first = !chatWaitSince.has(id);
  if (first) {
    const paidAt = Date.parse(order.deliveryStartedDate || order.createdDate || "");
    chatWaitSince.set(id, Number.isFinite(paidAt) ? Math.min(paidAt, now) : now);
  }
  return { first, ms: now - chatWaitSince.get(id) };
}

const LONG_DELIVERY_STUCK = /long delivery stuck/i;

// A delivery Eldorado refused for too many requests is tried again on the next
// tick, so it pages only when that keeps happening: this many attempts in a row.
const RATE_LIMIT_PAGE_AFTER = 3;
const rateLimitedTries = new Map(); // orderId -> attempts in a row

function alertsOperator(reason) {
  return ALERT_REASONS.test(String(reason || ""));
}

// A paid no-claim order found no account that holds its bundle. The stock
// sync's count was wrong — it reads a snapshot — and stays wrong until every
// holder is read again, so the offer would go on selling something nobody can
// hand over. Order 588d88a3 (2026-10-10, Rainbow Six 14× Esports Pack) was the
// first buyer to hit that; the second must not exist.
//
// Once per order per process (a stuck order comes back every tick):
//   1. every on-sale Eldorado row of the set is paused exactly as the stock
//      sync pauses an empty one (autoPaused + its lastError), so the sync
//      resumes it, or the rotation moves it on, when stock is real again;
//   2. the holders of the set's items are flagged for a re-read
//      (noclaimHoldings.flagRecheck): until then they count as no stock.
//
// `missed` is the claim's own account of the candidates it passed over
// (noclaimStock.claimForSet). Step 2 runs only when an account was READ and
// found short: that is the snapshot being wrong. And when all that went wrong
// is that the scan host did not answer, nothing is paused at all — the accounts
// may be exactly what the snapshot says, the order ships on the next tick that
// reaches them, and the operator has already been paged.
//
// Never throws: the order is already held, and this must not hide why.
const shortHeldOrders = new Set();
async function holdShortOffer(listing, set, orderId, missed) {
  const key = String(orderId || "");
  if (!key || shortHeldOrders.has(key)) return;
  const why = missed && typeof missed === "object" ? missed : {};
  const foundShort = Number(why["short of the set"]) || 0;
  const unread = Number(why["live read failed"]) || 0;
  if (!foundShort && unread) return; // not proven, and not remembered: asked again next tick
  shortHeldOrders.add(key);
  try {
    const MarketplaceListing = require("../models/MarketplaceListing");
    const rows = await MarketplaceListing.find({
      marketplace: "eldorado",
      noclaimStock: true,
      set: listing.set,
      status: "active",
      autoPaused: { $ne: true },
    });
    for (const row of rows) {
      try {
        const offer = await mp.eldoradoOffer(row.externalId);
        // An offer the owner paused is theirs; only one on sale is taken down.
        if (!offer || offer.offerState !== "Active") continue;
        await mp.eldoradoDelist(row.externalId);
        row.autoPaused = true;
        row.lastError = "paused: no claimable stock";
        await row.save();
        console.log(
          "eldorado offer paused — order " + key + " found no account: " + row.title,
        );
      } catch (e) {
        console.error("eldorado short-order pause of " + row.externalId + ":", e.message);
      }
    }
  } catch (e) {
    console.error("eldorado short-order pause:", e.message);
  }
  if (!foundShort) return;
  try {
    const ncs = require("./noclaimStock");
    const keys = [...ncs.requiredFromSet(set).keys()];
    const nh = require("./noclaimHoldings");
    if (typeof nh.flagRecheck === "function") {
      await nh.flagRecheck({
        itemKeys: keys,
        reason: "Eldorado order " + key + " found no account holding its bundle",
      });
    }
  } catch (e) {
    console.error("eldorado short-order recheck:", e.message);
  }
}

// Returns true only on the tick that actually paged, so the tick's new log line
// (S3) rides this same once-per-order gate instead of inventing a second one.
async function alertUnfulfillable(order, why, { handoverUnknown = false, chatNotOpen = false } = {}) {
  const id = String((order && (order.id || order.orderId)) || "");
  // Once per order — and once more for an order going out one message per
  // unit: whatever stops it then (stuck, or any other reason raised while this
  // process holds its progress) is a different thing to hear about than an
  // earlier page said, because the buyer may now hold part of the order.
  const partSent =
    LONG_DELIVERY_STUCK.test(String(why || "")) || longDeliveryProgress.has(id);
  // A chat that never opened is its own page too: whatever stops the order once
  // it does open must still be heard.
  const key = partSent ? id + ":long-delivery" : chatNotOpen ? id + ":chat" : id;
  if (!id || alertedOrders.has(key)) return false;
  alertedOrders.add(key);
  await require("./telegram")
    .sendTelegram(
      "⚠️ Eldorado order " + id + " is PAID and the bot cannot ship it.\n\n" +
        // An Eldorado order carries its title at orderOfferDetails.offerTitle —
        // the same place eldoradoFarmService.parseFarmOrder reads it. Reading a
        // bare `offerTitle` produced an alert with no title on it at all.
        String(
          (order &&
            ((order.orderOfferDetails && order.orderOfferDetails.offerTitle) ||
              order.offerTitle ||
              order.title)) ||
            "(title unknown)",
        ).slice(0, 120) + "\n" +
        "Buyer: " + ((order && (order.buyerUsername || order.buyerName || order.buyer)) || "?") + "\n\n" +
        "Reason: " + String(why || "").slice(0, 300) + "\n\n" +
        // S3: a kill-switch refusal has a different remedy from a missing row.
        // The accounts are on the shelf and one toggle ships them, so the
        // standing postscript would send the owner hunting for stock that is
        // not missing. The guarantee is running either way.
        // A no-claim listing's switch is a different toggle from the account
        // listings' one; naming the wrong one sends the owner to the wrong page.
        (/no-claim/i.test(String(why || "")) && SWITCHED_OFF_SKIPS.test(String(why || ""))
          ? "The no-claim stock is there. Turn no-claim listing delivery back on " +
            "(settings: noclaimShop.autoDeliver) and the next tick ships it — the " +
            "delivery guarantee is running."
          : SWITCHED_OFF_SKIPS.test(String(why || ""))
          ? "The accounts are on the shelf. Turn account-listing delivery back " +
            "on (Settings, or this offer's own toggle) and the next tick ships " +
            "it — the delivery guarantee is running."
          : partSent
          ? "Part of this order may already be in the buyer's chat — each unit " +
            'is its own "ACCOUNT i of N" message there. The bot keeps trying ' +
            "every minute. If it has to be finished by hand, look at the chat " +
            "first and send only the missing units — the delivery guarantee " +
            "is running."
          : chatNotOpen
          ? "Open this order's page on Eldorado: that starts the chat, and the bot " +
            "delivers by itself within about a minute. Nothing has been sent yet, so " +
            "do not send it by hand as well — the delivery guarantee is running."
          : handoverUnknown
          ? "Check the order state and the buyer's chat before a manual handover. The worker will retry."
          : "This one needs delivering by hand, and the delivery guarantee is running."),
    )
    .catch(() => {});
  return true;
}

// PER-OFFER OFFLINE HOLD (operator away). Some offers must NOT auto-deliver for
// a while: the operator is offline and wants the buyer TOLD so, then hands the
// credential over by hand later. For an offer on this list the fulfiller posts
// ONE canned message into the order chat and NEVER marks the order delivered —
// no account is claimed, no rent-farm pool account is provisioned, no stock is
// touched. The order stays Paid for manual fulfilment. Driven entirely by
// settings (autoFarm.eldoradoOfflineHold = { message, offers: [offerId, …] })
// so it can be turned off without a deploy, and it is a complete no-op for
// every other offer and whenever the setting is empty. Dedupe is in-memory,
// like alertedOrders: one reply per order per process. A restart may re-send
// the reassurance, but eldoradoSendOrderMessage's idempotencyKey (order id +
// message text) makes TalkJS dedupe it, so the buyer sees it at most once.
function eldoradoOfflineHold(af) {
  const cfg = (af && af.eldoradoOfflineHold) || null;
  const offers = Array.isArray(cfg && cfg.offers) ? cfg.offers : [];
  const message = String((cfg && cfg.message) || "").trim();
  if (!offers.length || !message) return null;
  return { offers: new Set(offers.map((o) => String(o))), message };
}

const offlineHoldSent = new Set();

// Right after a delivery, take an offer that just sold its last unit off sale.
//
// The offers handled here claim their stock at sale time, and nothing told
// Eldorado the shelf was empty until the next stock sync, up to 15 minutes
// later. On 2026-12-31 a sale took the only account of its set at 06:33Z
// and the offer stayed Active at quantity 1 until 06:48Z: anyone could have paid
// for stock we did not have. A row with its own reserved units is not looked at,
// because deliverOrder already pushes that row's quantity.
//
// It only ever lowers: a pause when nothing is left, a smaller quantity when
// less is left than Eldorado shows. Resuming and raising stay with the sync,
// which also repeats this work if a call here fails. A failed stock count is
// not an empty shelf, and nothing here may fail an order already delivered.
async function lowerSoldStock(offerId) {
  const MarketplaceListing = require("../models/MarketplaceListing");
  try {
    const row = await MarketplaceListing.findOne({
      marketplace: "eldorado",
      externalId: String(offerId || ""),
      status: "active",
      bulkOfferId: null,
      $or: [{ autoClaimSet: true }, { accountOffer: { $ne: null } }, { noclaimStock: true }],
    });
    if (!row) return null;

    let real;
    if (row.noclaimStock) {
      real = await require("./noclaimStock").stockForListing(row);
    } else if (row.accountOffer) {
      real = await require("./suppliedStock").stockFor(row);
    } else {
      const set = await require("../models/DropSet").findById(row.set).lean();
      if (!set) return null;
      const { availableAccountsForSet } = require("../routes/shopRoutes");
      real = notListed(await availableAccountsForSet(set), await loginsOnActiveListings()).length;
    }
    if (typeof real !== "number" || !Number.isFinite(real)) return null;

    const offer = await mp.eldoradoOffer(row.externalId);
    if (!offer || offer.offerState !== "Active") return null;
    if (real > 0) {
      if (!(Number(offer.quantity) > real)) return null;
      await mp.eldoradoSetQuantity(row.externalId, real);
      return { title: row.title, action: offer.quantity + " -> " + real };
    }
    await mp.eldoradoDelist(row.externalId);
    // Same marks as the sync's own pause, so it resumes when stock returns.
    await MarketplaceListing.updateOne(
      { _id: row._id, status: "active" },
      { $set: { autoPaused: true, lastError: "paused: no claimable stock" } },
    );
    return { title: row.title, action: "pause (last one sold)" };
  } catch (e) {
    console.error("eldorado stock after sale " + offerId + ":", e.message);
    return null;
  }
}

async function deliverPaidOrders() {
  const af = getAutoFarm() || {};
  if (!af.eldoradoAutoDeliver) return { skipped: "eldoradoAutoDeliver off" };
  if (!(mp.keyStatus().eldorado || {}).configured) {
    return { skipped: "eldorado not configured" };
  }
  const dryRun = af.eldoradoDeliverDryRun !== false;
  const offlineHold = eldoradoOfflineHold(af);

  let orders;
  try {
    await mp.eldoradoEnsureFreshSession();
    orders = await mp.eldoradoPaidOrders();
  } catch (e) {
    console.error("eldorado fulfiller: could not read orders:", e.message);
    // Paged once it keeps failing — a paid order that is never READ creates no
    // row, so nothing else could ever notice it (utils/intakeWatch).
    await intakeWatch("failed", "Eldorado", e);
    return { error: e.message };
  }
  await intakeWatch("ok", "Eldorado");
  if (!orders.length) return { orders: 0 };

  // The pool is the hard limit on rent-farm sales, and it is small. Surface it
  // once per tick rather than discovering it order by order.
  let poolLeft = null;
  try {
    poolLeft = (await require("./operatorFarm").previewFreshAccounts({ count: 1 }))
      .eligibleTotal;
    if (poolLeft <= POOL_LOW_WATERMARK) {
      console.error(
        "eldorado fulfiller: only " + poolLeft + " pristine pool accounts left — " +
          "rent-farm orders will start failing. Top the pool up or pause the " +
          "farming listings.",
      );
    }
  } catch {
    /* the guard must never stop a delivery */
  }

  const results = [];
  const soldOffers = new Set();
  for (const order of orders) {
    try {
      // PER-OFFER OFFLINE HOLD. Post the canned "away" reply once and leave the
      // order Paid — never provision, claim, or mark delivered. This sits ABOVE
      // the farm/bundle routing on purpose, so a rent-farm offer on the list
      // cannot provision a pool account either. Scoped strictly to the offer
      // ids in the setting; every other order falls through unchanged below.
      if (offlineHold && offlineHold.offers.has(String(order.offerId || ""))) {
        const orderId = String(order.id || "");
        if (dryRun) {
          results.push({
            orderId,
            dryRun: true,
            wouldSend:
              "offline-hold reply (" + offlineHold.message.length +
              " chars), NOT delivered",
          });
          console.log(
            "eldorado deliver (DRY RUN) " + orderId +
              ": offline hold, would reply only",
          );
        } else if (offlineHoldSent.has(orderId)) {
          results.push({ orderId, skipped: "offline hold: reply already sent" });
        } else {
          // Send first, record only on success: a throw is caught below and the
          // reply is retried next tick rather than being silently swallowed.
          await mp.eldoradoSendOrderMessage(order, offlineHold.message);
          offlineHoldSent.add(orderId);
          results.push({
            orderId,
            skipped: "offline hold: auto-reply sent, left undelivered for manual handling",
          });
          console.log(
            "eldorado offline hold " + orderId +
              ": auto-reply sent, NOT delivered",
          );
        }
        continue;
      }

      // Two products share this queue. A rent-farm order provisions a pool
      // account into the farm for a window; a bundle order hands over a farmed
      // account. deliverFarmOrder returns null when the order is not a rent-farm
      // one, which is what routes it to the bundle path.
      const r =
        (await farmService.deliverFarmOrder(order, { dryRun })) ||
        (await deliverOrder(order, { dryRun }));
      results.push(r);
      rateLimitedTries.delete(String(order.id || ""));
      // Money is already taken on any of these; a human has to hear about it.
      // A FunPay resale result pages by itself (utils/funpayResale.js, once per
      // purchase and reason), and its reason can quote FunPay ("…out of stock"):
      // it must not page a second time from here.
      const ownPager = /^funpay resale:/.test(String(r.error || r.skipped || ""));
      if (!ownPager && ((r.error && alertsOperator(r.error)) || (r.skipped && alertsOperator(r.skipped)))) {
        const alerted = await alertUnfulfillable(order, r.error || r.skipped);
        // S3: the chain below prints only errors, dry runs and deliveries, so a
        // paid order parked by one of the account-listing kill switches left
        // NOTHING behind — the only way to learn why the buyer never got their
        // account was to read this file. Log it beside the page, and only on
        // the tick that actually paged: a switch can stay off for days, and one
        // line per order beats one line every 60s tick.
        if (alerted && r.skipped) {
          console.error(
            "eldorado deliver " + r.orderId + " NOT delivered: " + r.skipped,
          );
        }
      }
      if (r.error)
        console.error("eldorado deliver " + r.orderId + ":", r.error);
      else if (r.dryRun)
        console.log(
          "eldorado deliver (DRY RUN) " + r.orderId + ":",
          r.wouldSend,
        );
      else if (r.delivered)
        console.log(
          "eldorado delivered " + r.orderId + ":",
          r.delivered + " account(s)",
        );
      if (r.delivered && order.offerId) soldOffers.add(String(order.offerId));
    } catch (e) {
      const orderId = String(order.id || "");
      if (waitingForChat(order, e)) {
        const wait = chatWait(order);
        if (wait.first) {
          console.log("eldorado deliver " + orderId + ": waiting for Eldorado to open the order chat");
        }
        if (!dryRun && wait.ms >= CHAT_WAIT_PAGE_MS) {
          await alertUnfulfillable(
            order,
            "The order chat is still not open " + Math.floor(wait.ms / 60000) +
              " minutes after payment, so there is nowhere to post the delivery.",
            { chatNotOpen: true },
          );
        }
        results.push({ orderId, waiting: "chat-not-open" });
        continue;
      }
      console.error("eldorado deliver failed for " + orderId + ":", e.message);
      if (rateLimited(e)) {
        const tries = (rateLimitedTries.get(orderId) || 0) + 1;
        rateLimitedTries.set(orderId, tries);
        if (tries < RATE_LIMIT_PAGE_AFTER) {
          results.push({ orderId, error: e.message });
          continue;
        }
      } else {
        rateLimitedTries.delete(orderId);
      }
      if (!dryRun) {
        await alertUnfulfillable(order, "Unexpected delivery error. See the worker log for this order.", { handoverUnknown: true });
      }
      results.push({ orderId, error: e.message });
    }
  }
  // After every order of this tick, so a paid buyer is always served first.
  for (const offerId of soldOffers) {
    const change = await lowerSoldStock(offerId);
    if (change) console.log("eldorado stock after sale: " + change.action + " — " + change.title);
  }
  return { orders: orders.length, results };
}

// ---------------------------------------------------------------------------
// Offer keep-alive
// ---------------------------------------------------------------------------
// Every Eldorado offer dies 21 days after it was last ACTIVATED (created or
// resumed), at 18:00 that day. There is no renew endpoint, and expireDate sent
// through the edit DTO is silently ignored (verified 2026-09-07). What DOES
// restart the clock is a pause followed by a resume — verified live 2026-09-23
// on offer d5283fa2, which went from 2026-09-27T18:00 to 2026-10-14T18:00 and
// kept its id, price, quantity, title and order history. Re-creating offers
// instead would spend a day of Eldorado's creation quota every three weeks,
// mint new ids every listing row would have to follow, and throw each offer's
// sales history away. 123 offers — all 87 rent-farm windows among them — were
// due to expire together on 2026-09-27 when this was written.
//
// Only ACTIVE offers are renewed. A paused offer was paused by the owner or by
// the stock sync, and a resume would put it back on sale; when the stock sync
// resumes one of its own pauses, that resume restarts the clock anyway.
// And only offers that are still ours to sell: see renewalBlockedByRow.
// Kill switch: autoFarm.eldoradoKeepAlive = false.
const KEEPALIVE_MS = 6 * 60 * 60 * 1000;
const KEEPALIVE_WINDOW_MS = 5 * 24 * 60 * 60 * 1000;
const KEEPALIVE_MAX_PER_PASS = 150;
const KEEPALIVE_GAP_MS = 1500;

function keepAliveSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Eldorado sends expireDate with no zone ("2026-09-27T18:00:00"); read it as
// UTC. A few hours either way is nothing against a five-day window.
function eldoradoExpiryMs(expireDate) {
  const s = String(expireDate || "").trim();
  if (!s) return NaN;
  return new Date(/(z|[+-]\d\d:?\d\d)$/i.test(s) ? s : s + "Z").getTime();
}

// The offers one pass renews: ACTIVE and expiring inside the window, soonest
// first. Pure, so the rule is testable without Eldorado.
function offersDueForRenewal(offers, now = Date.now(), windowMs = KEEPALIVE_WINDOW_MS) {
  return (Array.isArray(offers) ? offers : [])
    .map((o) => ({ o, at: eldoradoExpiryMs(o && o.expireDate) }))
    .filter(
      ({ o, at }) =>
        !!o &&
        !!o.id &&
        o.offerState === "Active" &&
        Number.isFinite(at) &&
        at - now <= windowMs,
    )
    .sort((a, b) => a.at - b.at)
    .map(({ o }) => o);
}

async function listOwnOffers(gapMs = 0) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    if (page > 1 && gapMs > 0) await keepAliveSleep(gapMs);
    const r = await mp.eldoradoMyListings(page, 50);
    const results = (r && r.results) || [];
    for (const x of results) {
      const o = x && (x.offer || x);
      if (o && o.id) out.push(o);
    }
    if (!results.length || page >= ((r && r.totalPages) || 1)) break;
  }
  return out;
}

// The bulk pack behind an Eldorado offer id (docs/bulk-packs/FIXES-1.md R3-4),
// found by the BulkOffer's own externalId and by the listing row's
// bulkOfferId: null when there is none, else { notLive } — the first state
// that is not "live", or "". A failed read is null, the way autoPausedNow
// reads a failed lookup as "not paused", so every other offer renews exactly
// as before.
async function bulkOfferFor(offerId) {
  try {
    const BulkOffer = require("../models/BulkOffer");
    const id = String(offerId || "");
    if (!id) return null;
    const states = (
      await BulkOffer.find({ market: "eldorado", externalId: id }, { state: 1 })
        .limit(5)
        .lean()
    ).map((b) => b.state);
    const row = await MarketplaceListing.findOne(
      { marketplace: "eldorado", externalId: id, bulkOfferId: { $ne: null } },
      { bulkOfferId: 1 },
    ).lean();
    if (row) {
      const b = await BulkOffer.findById(row.bulkOfferId, { state: 1 }).lean();
      if (b) states.push(b.state);
    }
    if (!states.length && !row) return null;
    return { notLive: states.find((s) => s !== "live") || "" };
  } catch {
    return null;
  }
}

// The skip result for an offer that must NOT be renewed, or null when it may.
// An offer with no listing row at all is a rent-farm window or a hand-made
// offer, and keeping those alive is what the keep-alive is for. An offer whose
// every row is delisted, sold or removed was taken off sale here. Renewing it
// keeps it on sale against our own records for another 21 days, every 21 days:
// that is how 00ec3522, delisted since 2026-09-07, was given until 10-19 after
// it came back on 2026-09-28. It is left to lapse, not paused: the row, not
// this loop, decides what is on sale. A failed lookup skips this pass too — a
// Mongo hiccup is not a verdict, and the offer is due again in six hours.
async function renewalBlockedByRow(offerId) {
  let rows;
  try {
    rows = await MarketplaceListing.find(
      { marketplace: "eldorado", externalId: String(offerId) },
      { status: 1 },
    ).lean();
  } catch (e) {
    return {
      offerId,
      skipped: "listing row lookup failed (" + e.message + "), retried next pass",
    };
  }
  if (!rows || !rows.length) return null;
  if (rows.some((r) => r.status === "active")) return null;
  const rowStatus = [...new Set(rows.map((r) => r.status || "?"))].join("/");
  return {
    offerId,
    rowStatus,
    skipped: "our listing row is " + rowStatus + " — not renewed, left to expire",
  };
}

// Pause + resume one offer and read it back. `ok` only when it is Active again
// with a later expiry. Skipped when its listing row was taken off sale (see
// renewalBlockedByRow), when it is no longer Active, or when the stock sync
// paused it on purpose while this ran (its row turned autoPaused) — that pause
// means there is nothing to sell, so it stays.
//
// A bulk offer that is not "live" (paused by its owner or its loop, sold out,
// withdrawn, held after an unknown publish) is never resumed by this
// (FIXES-1 R3-4): it is skipped untouched, and one that stops being live
// while this runs is left paused. It can still stop being live just before
// the relist lands — its owner's or its loop's pause is a no-op on an offer
// this already paused — so after a relist the bulk state is read once more,
// and a bulk offer no longer live is paused again at once (FIXES-2 V3).
async function renewOffer(offerId) {
  const blocked = await renewalBlockedByRow(offerId);
  if (blocked) return blocked;
  const before = await mp.eldoradoOffer(offerId);
  if (!before || before.offerState !== "Active") {
    return { offerId, skipped: "not active" };
  }
  const bulk = await bulkOfferFor(offerId);
  if (bulk && bulk.notLive) {
    return {
      offerId,
      title: before.offerTitle,
      skipped: "bulk offer is " + bulk.notLive + " — the keep-alive never resumes it",
    };
  }
  const autoPausedNow = async () => {
    const row = await MarketplaceListing.findOne(
      { marketplace: "eldorado", externalId: String(offerId) },
      { autoPaused: 1 },
    )
      .lean()
      .catch(() => null);
    return !!(row && row.autoPaused);
  };
  // FIXES-2 V3 (bulk offers only): a relist of ours may have put back on sale
  // a bulk offer that stopped being live meanwhile — take it off again now.
  const pauseAgain = async (notLive) => {
    let error = "";
    try {
      await mp.eldoradoDelist(offerId);
    } catch (e) {
      error = (e && e.message) || String(e);
    }
    const what =
      "bulk offer " + offerId + " (" + (before.offerTitle || "untitled") +
      ") turned " + notLive + " while the keep-alive renewed it";
    if (!error) {
      console.log("eldorado keep-alive: " + what + " — paused it again");
    } else {
      console.error("eldorado keep-alive: " + what + " — could NOT pause it again: " + error);
      try {
        require("./telegram")
          .sendTelegram(
            "⚠️ Eldorado keep-alive: " + what + " and could NOT pause it again — " +
              "it may be on sale on Eldorado. Pause it there by hand.\n\n" + error,
          )
          .catch(() => {});
      } catch {
        /* the page is best-effort; the log line above stands */
      }
    }
    return {
      offerId,
      title: before.offerTitle,
      skipped:
        "bulk offer turned " + notLive + " while it was renewed — " +
        (error ? "could NOT pause it again (" + error + ")" : "paused it again"),
      ...(error ? { error } : {}),
    };
  };
  const flaggedBefore = await autoPausedNow();
  let pauseError = "";
  try {
    await mp.eldoradoDelist(offerId);
  } catch (e) {
    pauseError = e.message;
  }
  let after = null;
  let relisted = false;
  for (let i = 0; i < 3; i++) {
    if (!flaggedBefore && (await autoPausedNow())) {
      return {
        offerId,
        title: before.offerTitle,
        skipped: "paused by the stock sync meanwhile",
      };
    }
    const bulkNow = bulk ? await bulkOfferFor(offerId) : null;
    if (bulkNow && bulkNow.notLive) {
      // An earlier relist of this renewal may yet have landed.
      if (relisted) return pauseAgain(bulkNow.notLive);
      return {
        offerId,
        title: before.offerTitle,
        skipped: "bulk offer turned " + bulkNow.notLive + " meanwhile — left paused",
      };
    }
    // A no-op on an offer that is still Active (e.g. the pause failed).
    await mp.eldoradoRelist(offerId).catch(() => {});
    relisted = true;
    after = await mp.eldoradoOffer(offerId).catch(() => null);
    if (after && after.offerState === "Active") break;
    await keepAliveSleep(2000);
  }
  // FIXES-2 V3: once more, after the relist.
  const bulkAfter = bulk ? await bulkOfferFor(offerId) : null;
  if (bulkAfter && bulkAfter.notLive) return pauseAgain(bulkAfter.notLive);
  return {
    offerId,
    title: before.offerTitle,
    from: before.expireDate,
    to: after ? after.expireDate : null,
    state: after ? after.offerState : "unknown",
    error: pauseError,
    ok:
      !!after &&
      after.offerState === "Active" &&
      eldoradoExpiryMs(after.expireDate) > eldoradoExpiryMs(before.expireDate),
  };
}

async function renewExpiringOffers({ dryRun = false, now = Date.now() } = {}) {
  const offers = await listOwnOffers();
  const due = offersDueForRenewal(offers, now).slice(0, KEEPALIVE_MAX_PER_PASS);
  const out = {
    scanned: offers.length,
    due: due.length,
    renewed: [],
    skipped: [],
    failed: [],
  };
  if (dryRun) {
    // The same row gate as a real pass, so a preview never lists an offer the
    // pass would refuse.
    out.wouldRenew = [];
    for (const o of due) {
      const blocked = await renewalBlockedByRow(o.id);
      if (blocked) out.skipped.push({ title: o.offerTitle, ...blocked });
      else out.wouldRenew.push({ offerId: o.id, title: o.offerTitle, expire: o.expireDate });
    }
    return out;
  }
  for (const o of due) {
    try {
      const r = await renewOffer(o.id);
      if (r.skipped) out.skipped.push({ title: o.offerTitle, ...r });
      else if (r.ok) out.renewed.push(r);
      else out.failed.push(r);
    } catch (e) {
      out.failed.push({ offerId: o.id, title: o.offerTitle, error: e.message });
    }
    await keepAliveSleep(KEEPALIVE_GAP_MS);
  }
  return out;
}

// One log line, one SystemEvent and — only when something failed — one
// Telegram per pass. An offer left PAUSED is the urgent case: it is off sale
// until someone resumes it by hand.
async function reportKeepAlive(r) {
  console.log(
    "eldorado keep-alive: renewed " + r.renewed.length + " of " + r.due +
      " expiring offer(s)" +
      (r.skipped.length ? ", skipped " + r.skipped.length : "") +
      (r.failed.length ? ", FAILED " + r.failed.length : ""),
  );
  for (const f of r.failed) {
    console.error(
      "eldorado keep-alive failed:", f.offerId, f.title || "",
      "state=" + (f.state || "?"), f.error || "",
    );
  }
  // Live on Eldorado while our row says it is off sale: name it, so a human can
  // pause it now or relist the row if it is meant to be selling.
  for (const s of r.skipped) {
    if (!s.rowStatus) continue;
    console.log(
      "eldorado keep-alive: not renewing " + s.offerId + " " + (s.title || "") +
        " — " + s.skipped,
    );
  }
  try {
    await require("./systemLog").logEvent({
      category: "listings",
      action: "eldorado_keepalive",
      actor: "system",
      severity: r.failed.length ? "warn" : "info",
      count: r.renewed.length,
      detail:
        "renewed " + r.renewed.length + "/" + r.due + " Eldorado offer(s) near expiry" +
        (r.skipped.length ? "; skipped " + r.skipped.length : "") +
        (r.failed.length ? "; failed " + r.failed.length : ""),
      meta: {
        failed: r.failed.slice(0, 20),
        skipped: r.skipped.slice(0, 20).map((s) => ({ offerId: s.offerId, why: s.skipped })),
      },
    });
  } catch {
    /* diagnostic only */
  }
  if (!r.failed.length) return;
  const stuck = r.failed.filter((f) => f.state && f.state !== "Active");
  const lines = r.failed
    .slice(0, 10)
    .map((f) => "• " + (f.title || f.offerId) + " — " + (f.state || "?"));
  await require("./telegram")
    .sendTelegram(
      (stuck.length
        ? "⚠️ Eldorado keep-alive left " + stuck.length + " offer(s) PAUSED — resume them on Eldorado:\n"
        : "Eldorado keep-alive could not renew " + r.failed.length +
          " offer(s) (still live, expiry unchanged):\n") + lines.join("\n"),
    )
    .catch(() => {});
}

// Delivery is only worth polling often — a buyer waiting on credentials is the
// whole product. 60s keeps us well inside the "20 min" promise on the offers
// while staying nowhere near Eldorado's rate limits.
// Below this many pristine pool accounts, rent-farm orders are at risk.
const POOL_LOW_WATERMARK = 15;

const TICK_MS = 60 * 1000;
// Stock drifts slowly; re-syncing every delivery tick would be a lot of API
// calls for nothing, so it runs on its own slower clock.
const STOCK_SYNC_MS = 15 * 60 * 1000;
// After a pass that stopped early (see syncBundleStock).
const STOCK_RESUME_MS = 3 * 60 * 1000;
let started = false;

function start() {
  if (started) return;
  started = true;
  const tick = async () => {
    try {
      await deliverPaidOrders();
    } catch (e) {
      console.error("eldorado fulfiller error:", e.message);
    }
    const t = setTimeout(tick, TICK_MS);
    if (t.unref) t.unref();
  };
  // Self-guards on autoFarm.eldoradoAutoDeliver, so starting it unconditionally
  // is a no-op until the flag is flipped on.
  const t = setTimeout(tick, 45 * 1000);
  if (t.unref) t.unref();

  const stockTick = async () => {
    try {
      const af = getAutoFarm() || {};
      if (af.eldoradoAutoDeliver && (mp.keyStatus().eldorado || {}).configured) {
        const changes = await syncBundleStock();
        for (const c of changes) {
          console.log("eldorado stock sync: " + c.action + " — " + c.title);
        }
        // Not while Eldorado is refusing requests: the next pass is minutes away.
        if (!stockSync.limited) await rotateNoclaimOffers();
      }
    } catch (e) {
      console.error("eldorado stock sync error:", e.message);
    }
    const t2 = setTimeout(stockTick, stockSync.next ? STOCK_RESUME_MS : STOCK_SYNC_MS);
    if (t2.unref) t2.unref();
  };
  const t2 = setTimeout(stockTick, 90 * 1000);
  if (t2.unref) t2.unref();

  // Renews offers near their expiry; see renewExpiringOffers. Independent of
  // eldoradoAutoDeliver — rent-farm windows and hand-made offers expire too.
  const keepAliveTick = async () => {
    try {
      const af = getAutoFarm() || {};
      if (af.eldoradoKeepAlive !== false && (mp.keyStatus().eldorado || {}).configured) {
        const r = await renewExpiringOffers();
        if (r.due) await reportKeepAlive(r);
      }
    } catch (e) {
      console.error("eldorado keep-alive error:", e.message);
    }
    const t3 = setTimeout(keepAliveTick, KEEPALIVE_MS);
    if (t3.unref) t3.unref();
  };
  const t3 = setTimeout(keepAliveTick, 5 * 60 * 1000);
  if (t3.unref) t3.unref();
}

// A no-claim offer the sync paused because its bundle expired off every account
// is switched to the bundle the farm holds now — same offer, same price
// (utils/noclaimOfferRotation, owner rule 2026-10-02). It has its own kill
// switch; a missing module or a failed pass never breaks the stock tick.
async function rotateNoclaimOffers() {
  try {
    const r = await require("./noclaimOfferRotation").rotationPass();
    for (const line of (r && r.log) || []) console.log("noclaim offer rotation: " + line);
  } catch (e) {
    console.error("noclaim offer rotation error:", e.message);
  }
  // An offer still on sale whose accounts now hold MORE than it advertises is
  // updated to the bigger bundle — same offer, same price, never paused
  // (utils/noclaimOfferGrow, owner rule 2026-10-06). Own kill switch.
  try {
    const r = await require("./noclaimOfferGrow").growPass();
    for (const line of (r && r.log) || []) console.log("noclaim offer grow: " + line);
  } catch (e) {
    console.error("noclaim offer grow error:", e.message);
  }
}

// The intake-failure watch (utils/intakeWatch) must never break a delivery
// tick: not by rejecting, and not by failing to load (a require that throws
// happens before any .catch could apply).
function intakeWatch(fn, ...args) {
  try {
    return Promise.resolve(require("./intakeWatch")[fn](...args)).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

module.exports = {
  ELD_CLAIM_TAG,
  start,
  eldoradoDeliveryCode,
  eldoradoClaimGuide,
  eldoradoUnclaimedGuide,
  eldoradoAccountsMessage,
  claimAccountsForSet,
  claimUnclaimedForGame,
  unclaimedGameFilter,
  releaseAccounts,
  restockListing,
  undeliveredUnits,
  deliverOrder,
  deliverPaidOrders,
  syncBundleStock,
  lowerSoldStock,
  renewExpiringOffers,
  renewOffer,
  reportKeepAlive,
  offersDueForRenewal,
  eldoradoExpiryMs,
  // Exported for the S3 regression: the predicate is what decides whether a
  // PAID order parked by a kill switch is ever heard about, and a reworded
  // reason falling out of it would be indistinguishable from no problem.
  alertsOperator,
  alertUnfulfillable,
  alertedOrders,
  RATE_LIMIT_PAGE_AFTER,
  STOCK_READS_PER_PASS,
  stockSync,
  setClaims,
  CHAT_WAIT_PAGE_MS,
  chatWaitSince,
  holdShortOffer,
  shortHeldOrders,
  // Exported for tests/eldoradoLongDelivery*.test.js: the figures a long
  // account-listing delivery runs on, and what this process remembers of one
  // under way (clearing it is how a test plays a restart).
  ELD_LONG_DELIVERY_CHARS,
  ELD_LONG_DELIVERY_MAX,
  ELD_UNIT_MESSAGE_GAP_MS,
  ELD_UNIT_STAMP_WAIT_MS,
  ELD_LONG_DELIVERY_STUCK_AFTER,
  LONG_DELIVERY_PROGRESS_MAX,
  longDeliveryProgress,
};
