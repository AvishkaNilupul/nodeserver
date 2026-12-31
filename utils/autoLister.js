// Auto-listing: the moment auto-farm bots start on a campaign, publish a
// Gameflip auto-delivery listing for the bundle — mirroring the owner's manual
// "create the listing while it's still farming" early-bird flow. Buyers who
// purchase early receive an account that finishes farming within hours (the
// exact trade-off the owner already makes by hand).
//
// Title/description follow the seller's house style (verified against their
// live Gameflip profile), price comes from market research, and the existing
// gameflipFulfiller relist chain takes over after the first sale.
const AutoFarmTask = require("../models/AutoFarmTask");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const DropSet = require("../models/DropSet");
const MarketplaceListing = require("../models/MarketplaceListing");
const { loginsOnActiveListings } = require("./listedLogins");
const MarketResearch = require("../models/MarketResearch");
const {
  gameflipDeliveryCode,
  GF_CLAIM_TAG,
  gameflipCodeHeldLogins,
  noteIfCodeRefused,
  STUCK_ALERT_AT_ATTEMPT,
} = require("./gameflipFulfiller");
const {
  digisellerDeliveryCode,
  DS_CLAIM_TAG,
} = require("./digisellerFulfiller");
const { ggselDeliveryCode, GG_CLAIM_TAG } = require("./ggselFulfiller");
const pricingEngine = require("./pricing");
const pricingEvidenceMod = require("./pricingEvidence");
const { classifyKind } = require("./marketPricing");
// ZeusX sells the same accounts, so its reservations need their own tag or a
// release on one market would free stock another market is selling.
const ZX_CLAIM_TAG = "zeusx";
const ELD_CLAIM_TAG = "eldorado";
const PA_CLAIM_TAG = "playerauctions";
const { G2G_CLAIM_TAG } = require("./g2gFulfiller");
// G2G files an offer under the GAME's own brand, and a miss returns null
// rather than a nearest match — nine Rainbow Six bundles already sit under
// "Rainbow Six Mobile" because someone approximated once.
const { brandForGame } = require("./g2gGames");
const {
  reserveSetOnAccount,
  releaseSetForAccounts,
  AVAILABLE_DROP,
} = require("./dropReservation");
const settings = require("./settings");
const { UNCLAIMED_LINE, claimedLine } = require("./stockText");
const mp = require("./marketplaces");
// Event bundles: which of a game's farmed waves belong to the same Twitch
// event, what the merged bundle promises, and what it is worth. Pure + read
// only; it never publishes anything itself (docs/AUTOFARM-BUNDLES-CONTRACT.md).
const autoFarmBundles = require("./autoFarmBundles");
const paCopy = require("./playerauctionsCopy");
const { isNoClaimGame } = require("./settings");
const { decrypt } = require("./secretBox");
const { sendTelegram } = require("./telegram");
// The stock side (twitchInventory.buildDrops) keys every earned drop through
// itemKeyFor. Reuse the SAME function here so the campaign side's itemKeys are
// normalised identically and the holdings gate can match them (no circular
// require — twitchInventory does not require autoLister).
const { itemKeyFor } = require("./twitchInventory");
// The one rule for "can a viewer earn this drop by watching" — the same one
// that decides whether a campaign is worth farming at all.
const { isWatchableDrop } = require("./campaignFarmability");
const accountState = require("./twitchAccountState");

const fsp = require("fs/promises");

// The regular lister shares one cover across its image-capable markets.
// Its archive contains claimed drops. If the renderer and its grid fallback
// both fail, each publisher retains its own missing-image policy.
async function buildClaimedCover(set) {
  try {
    return await require("./listingCover").buildSetCover(set, {
      marketplace: "eldorado",
      kind: "claimed",
      showTotal: false,
    });
  } catch {
    return "";
  }
}

// Plati (Digiseller) takes new stock — a new product, or more delivery codes
// on one — only while the owner's switch is on (autoFarm.platiEnabled) and
// the seller account is not blocked (mp.digisellerTakesNewStock). A blocked
// seller's products cannot be bought: every account split onto Plati then is
// stock taken off the markets that do sell.
function platiTakesNewStock(af) {
  if (!af.platiCategoryId || af.platiEnabled === false) return false;
  return typeof mp.digisellerTakesNewStock === "function" ? mp.digisellerTakesNewStock() : true;
}

// GGSel takes new stock — a new offer, or more products on one — only while
// the owner's switch is on (autoFarm.ggselEnabled).
function ggselTakesNewStock(af) {
  return !!af && af.ggselEnabled !== false;
}

// Why a listing got no Plati share, for its plati.error.
function platiOffReason(af) {
  if (!af.platiCategoryId) return "no Plati category id in auto-farm settings";
  if (af.platiEnabled === false) return "Plati is switched off in auto-farm settings";
  return "Plati seller account is blocked — nothing is listed there";
}

// ---- Games the owner keeps out of the auto-lister ----
// autoFarm.autoListSkipGames, empty by default. A game on it gets nothing NEW
// from this file: no listing for a freshly farmed bundle, no stacked or event
// bundle, no extra share on a market it is missing, no stock top-up. What is
// already listed is left exactly as it is — it sells, expires or is taken down
// like any other listing.
//
// It is the whole auto-lister and not "Gameflip only" on purpose. Gameflip is
// the market every auto-listing is built on: its listing id is what
// `task.listing.externalId` holds, that id being set is what "listed" means to
// the farmer, the lane engine and the Auto-farm tab, and it is where stock that
// finishes farming later goes (the relist chain, the refill, the post-event
// release). A bundle listed everywhere BUT Gameflip was built and reviewed on
// 2026-10-14: nothing could be sold twice, but accounts that completed the
// bundle after the first publish were never listed anywhere.
//
// Exact normalised label, the way reuseOnlyGames matches: a substring test
// would let "Rust" take "Rustler".
//
// "*" on the list is every game, including one first farmed after the list was
// written — the owner's pause of the whole auto-lister. Added 2026-10-15, when
// every listing came off Gameflip while its Game Accounts approval is asked
// for: the names alone left out the one or two new games the farm picks up a
// day, and each of those would have opened a fresh Gameflip listing.
function autoListSkippedFor(game, af) {
  const list = af && af.autoListSkipGames;
  if (!Array.isArray(list) || !list.length) return false;
  if (list.some((x) => typeof x === "string" && x.trim() === "*")) return true;
  const g = settings.normGameName(game);
  if (!g) return false;
  return list.some((x) => settings.normGameName(x) === g);
}

// What such a task shows where a listing error would be.
function autoListSkipNote(game) {
  return (
    "not listed: " +
    game +
    " is kept out of the auto-lister (autoFarm.autoListSkipGames)"
  );
}

/* --------------------------- campaign details --------------------------- */

// Normalise a label for placeholder comparison, keeping letters/digits of ANY
// script ("AC Black Flag Resynced" -> "acblackflagresynced"). Uses the Unicode
// letter/number classes rather than [a-z0-9]: the old ASCII-only strip reduced
// a fully non-Latin name to "" (e.g. Tanks Blitz's Cyrillic drop
// "Аватар «Медаль хочу»" -> ""), which the empty-string check below then
// misread as a placeholder — so every Cyrillic/CJK-named drop was silently
// rejected and its campaign never listed. \p{L}\p{N} preserves those letters
// so a real non-Latin item stays a real item.
function normLabel(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

// A benefit whose name is really just the game or campaign title is NOT a real
// drop item — it's Twitch handing back an unresolved/placeholder benefit
// (observed: a campaign whose only "drop" was named "AC Black Flag Resynced",
// the campaign title itself). Real drops have specific reward names
// ("Rustborne Swords", "Cheetah Claw Cat"). Refuse to treat a title as an item
// so we never build a set around a fake itemKey that no account can ever hold.
//
// A name matching the GAME title is always an unresolved placeholder. A name
// matching the CAMPAIGN title usually is too, EXCEPT when the campaign is
// legitimately named after its single reward (ELDEN RING's "Sorcerer Rogier"
// campaign hands out a "Sorcerer Rogier" drop). Real drops carry Twitch
// artwork; unresolved placeholders don't — so a campaign-name match is only
// treated as a placeholder when the benefit has no artwork (`hasImage`).
function looksLikeTitlePlaceholder(name, { game, campaignName, hasImage = false }) {
  const n = normLabel(name);
  if (!n) return true;
  const g = normLabel(game);
  if (g && n === g) return true;
  const c = normLabel(campaignName);
  if (c && n === c && !hasImage) return true;
  return false;
}

// Turn a fetched campaign-details object into deduped item rows, dropping any
// benefit that is really just the game/campaign title. Pure (no I/O) so the
// placeholder guard is unit-testable. `rawBenefits` counts benefits seen
// BEFORE filtering, so the caller can tell "campaign resolved but every benefit
// was a placeholder" (don't publish) apart from "campaign didn't resolve at
// all" (try another token).
//
// Only drops a viewer can earn by WATCHING become items. A drop with
// requiredSubs > 0 goes to paying subscribers alone and the bots drop it from
// their own list, so no farmed account ever holds it — and a bundle that asks
// for it is one no account can complete. Every campaign that mixed the two
// kinds was farmed and never listed: PAYDAY 3 (three watch drops + "Dallas"
// for a sub) had 18 accounts holding all three earnable items and a listing
// that waited on the fourth for two weeks. `subOnlyBenefits` counts what was
// left out for that reason (it is part of rawBenefits), so the caller can say
// "every drop here needs a subscription" instead of "only a title". An item a
// watch drop ALSO gives stays: it is earnable through that drop.
function resolveCampaignItems(camp, { game, campaignName }) {
  const items = [];
  const seen = new Set();
  let rawBenefits = 0;
  let subOnlyBenefits = 0;
  for (const d of (camp && camp.timeBasedDrops) || []) {
    const subOnly = !isWatchableDrop(d);
    for (const e of d.benefitEdges || []) {
      const b = e && e.benefit;
      if (!b || !b.name) continue;
      rawBenefits++;
      if (subOnly) {
        subOnlyBenefits++;
        continue;
      }
      const hasImage = !!String((b && b.imageAssetURL) || "").trim();
      if (looksLikeTitlePlaceholder(b.name, { game, campaignName, hasImage }))
        continue;
      // Build the itemKey game-token EXACTLY as the stock side does
      // (twitchInventory.buildDrops): prefer the game's displayName, then its
      // name, then the campaign's own game, then the task game — and normalise
      // through the shared itemKeyFor so the two sides can never drift. Before
      // this the campaign query fetched only `game { name }` and keyed on it,
      // while stock keyed on `displayName || name`; any game whose displayName
      // differed from its name beyond case produced two itemKeys that never
      // matched, so the holdings gate found 0 holders and the set never listed.
      const g =
        (b.game && (b.game.displayName || b.game.name)) ||
        (camp && camp.game && camp.game.displayName) ||
        game ||
        "";
      const key = itemKeyFor(b.name, g);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        itemKey: key,
        name: String(b.name),
        game: g,
        // Keep the real Twitch artwork for the listing cover.
        image: String(b.imageAssetURL || ""),
        qty: 1,
        requiredMinutes: Number(d.requiredMinutesWatched) || 0,
      });
    }
  }
  return { items, rawBenefits, subOnlyBenefits };
}

// A campaign whose EVERY drop needs a paid subscription has nothing to list,
// and that is the campaign's own definition: the same from any token, on any
// day. So the answer is kept and Twitch is not asked again on each sweep —
// such a task is swept every tick for as long as it stays active.
const SUB_ONLY_CAMPAIGN = "sub_only_campaign";
const SUB_ONLY_TTL_MS = 6 * 60 * 60 * 1000;
const subOnlyCampaigns = new Map(); // campaignId -> ms

function subOnlyCampaignError(campaignId, game, campaignName) {
  const e = new Error(
    "Campaign " +
      campaignId +
      " (" +
      (campaignName || game) +
      ") has only subscriber-only drops — nothing a farmed account can earn. " +
      "Not publishing.",
  );
  e.code = SUB_ONLY_CAMPAIGN;
  return e;
}

// Borrow a healthy bot-account token (same trick campaignWatcher uses) to ask
// Twitch what items this campaign actually gives, before anything is farmed.
// Refuses to return a set built only from a title placeholder (the AC bug).
//
// The items are the EARNABLE ones (see resolveCampaignItems). A campaign with
// none — every drop subscriber-only — throws an error coded SUB_ONLY_CAMPAIGN:
// nothing is listed and no pre-order is stamped for it, and the reason is the
// error's own text rather than "waiting for an account to hold the full
// bundle" (the legacy sweep records it as the task's listing error; a lane
// reports it as the task's verify note).
async function campaignItems(campaignId, game, campaignName) {
  const knownSubOnly = subOnlyCampaigns.get(String(campaignId));
  if (knownSubOnly) {
    if (Date.now() - knownSubOnly < SUB_ONLY_TTL_MS) {
      throw subOnlyCampaignError(campaignId, game, campaignName);
    }
    subOnlyCampaigns.delete(String(campaignId));
  }
  const { fetchCampaignDetails } = require("./twitchInventory");
  // fetchCampaignDetails is integrity-gated: a token whose last scan failed
  // integrity will throw "Campaign details unavailable". So prefer known-good
  // (lastScanStatus:"ok") tokens FIRST — pulled in their own query so the
  // limit doesn't fill up with recently-scanned-but-integrity-failed tokens
  // before the ok ones are even considered (the old code did .limit(5) BEFORE
  // the ok-first sort, so a relist could fail with healthy tokens sitting
  // right there). Fall back to any token if no ok one works.
  const okC = await BotAccount.find({
    clientSecret: { $exists: true, $ne: "" },
    lastScanStatus: "ok",
  })
    .sort({ lastScanAt: -1 })
    .limit(8)
    .lean();
  const anyC = await BotAccount.find({
    clientSecret: { $exists: true, $ne: "" },
  })
    .sort({ lastScanAt: -1 })
    .limit(8)
    .lean();
  const seen = new Set();
  const ordered = [];
  for (const a of [...okC, ...anyC]) {
    const s = String(a.clientSecret || "");
    if (s && !seen.has(s)) {
      seen.add(s);
      ordered.push(a);
    }
  }
  let lastErr = null;
  let sawPlaceholderOnly = false;
  let subOnly = false;
  for (const acc of ordered) {
    try {
      const camp = await fetchCampaignDetails(acc.clientSecret, campaignId);
      const { items, rawBenefits, subOnlyBenefits } = resolveCampaignItems(
        camp,
        { game, campaignName },
      );
      if (items.length) return items;
      // Every drop needs a subscription. No other token will say otherwise.
      if (rawBenefits > 0 && subOnlyBenefits === rawBenefits) {
        subOnly = true;
        break;
      }
      // The campaign resolved, but every benefit it returned was a title
      // placeholder (or there were none). There is nothing real to sell here —
      // probing another token won't change that, and publishing would create
      // the exact fake-item listing we're guarding against.
      if (rawBenefits > 0) sawPlaceholderOnly = true;
    } catch (e) {
      lastErr = e;
    }
  }
  if (subOnly) {
    subOnlyCampaigns.set(String(campaignId), Date.now());
    throw subOnlyCampaignError(campaignId, game, campaignName);
  }
  if (sawPlaceholderOnly) {
    throw new Error(
      "Campaign " +
        campaignId +
        " (" +
        (campaignName || game) +
        ") has no resolvable drop items — only the campaign/game title. " +
        "Not publishing.",
    );
  }
  if (lastErr) throw lastErr;
  throw new Error("No bot tokens available for campaign details");
}

/* ------------------------- title / description -------------------------- */

// House title style (matches the seller's live listings):
//   "{Game} Twitch Drops ({N} Items) — {Item A} + {Item B} +{N-2} more"
// with graceful truncation to Gameflip's 120-char limit.
//
// The title is the same before and after a campaign ends. An earlier version
// prefixed post-event listings with "[EVENT ENDED]"; it burns characters of a
// 120-char limit, and the buyer is shopping for the drops, not the campaign.
function buildTitle({ game, items, campaignName }) {
  const n = items.length;
  const names = items.map((i) => i.name);
  const prefix = game + " Twitch Drops";
  const countBit = " (" + n + " Item" + (n === 1 ? "" : "s") + ")";
  let tail = "";
  if (names.length) {
    const first = names.slice(0, 2).join(" + ");
    const more = n > 2 ? " +" + (n - 2) + " more" : "";
    tail = " — " + first + more;
  } else if (campaignName) {
    tail = " — " + campaignName;
  }
  let title = prefix + countBit + tail;
  if (title.length > 120) {
    const one = names[0] ? " — " + names[0] + " +" + (n - 1) + " more" : "";
    title = prefix + countBit + one;
  }
  if (title.length > 120) title = (prefix + countBit).slice(0, 120);
  return title;
}

// House description: item list first, then the seller's standard sections
// (check before buying / multi-purchase warning / activation window / pitch).
// The closing support line names the marketplace the buyer is actually on —
// "message me here on Gameflip" must never appear on a GGSel or Digiseller
// product, and vice versa. marketplace is one of "gameflip", "digiseller",
// "ggsel", "zeusx", "eldorado", "playerauctions", "g2g" (or anything else → a
// neutral line with no site name).
function buildDescription({
  game,
  items,
  campaignName,
  postEvent,
  marketplace,
  extraLines = [],
  // true only for no-claim stock, which the buyer connects and claims. Every
  // auto-farm and Drop Archive account is claimed already.
  unclaimed = false,
}) {
  const support = {
    gameflip: "message me here on Gameflip",
    digiseller: "message me here on Digiseller",
    ggsel: "message me here on GGSel",
    zeusx: "message me here on ZeusX",
    eldorado: "message me here on Eldorado",
    playerauctions: "message me here on PlayerAuctions",
    g2g: "message me here on G2G",
  };
  const supportLine =
    "Any issue or question — " +
    (support[String(marketplace || "").toLowerCase()] ||
      "message me here on the site") +
    " before opening a dispute. I reply fast and always make it right.";
  const lines = [];
  if (postEvent) {
    lines.push(
      "THE " +
        (campaignName || game) +
        " DROP EVENT IS OVER — these items can no longer be earned by " +
        "watching streams. Accounts farmed during the event are the only " +
        "remaining supply, and the drops still redeem instantly when you " +
        "connect the account.",
      "",
    );
  } else if (campaignName) {
    lines.push(game + " — " + campaignName + " Twitch Drops.", "");
  }
  // Facts the house template has no slot for — which event and waves an event
  // bundle covers, which items arrive as several copies. Empty for every
  // non-bundle listing, so those descriptions stay byte-identical.
  const extras = (extraLines || [])
    .map((l) => String(l == null ? "" : l).trim())
    .filter(Boolean);
  if (extras.length) lines.push(...extras, "");
  lines.push("Includes:");
  for (const i of items) {
    lines.push(
      "- " +
        ((i.qty || 1) > 1 ? i.qty + "\u00d7 " : "") +
        i.name +
        (i.game ? " (" + i.game + ")" : ""),
    );
  }
  // NB: the item list above is the whole advertised bundle \u2014 deliberately just
  // the set. A delivered account carries far more (this one held 87 extra
  // drops), and an earlier version enumerated those in a "Bonus" block. Don't
  // reintroduce it: it made a 5-item listing read as a 56-item one, and it
  // advertised drops that are often reserved to OTHER buyers, inviting the
  // buyer to claim them (the cross-buyer theft dropReservation exists to stop).
  lines.push(
    "",
    unclaimed ? UNCLAIMED_LINE : claimedLine(game),
    "",
    "\ud83d\udc8e Please check the item list carefully before buying.",
    "",
    "\ud83d\udca1 Buying more than one? Each purchase delivers a different " +
      "account — every bundle can be claimed once per game account.",
    "",
    "\u269c\ufe0f Please redeem the drops within the first hour after " +
      "delivery. The account is guaranteed at the moment of delivery.",
    "",
    "\ud83d\ude80 Seller's comment: instant auto-delivery, farmed by me, " +
      "clean accounts. Check my profile for more Twitch drop bundles.",
    "",
    "\ud83d\udcac " + supportLine,
  );
  return lines.join("\n").slice(0, 5000);
}

/* ------------------------------ hold-back split -------------------------- */

// "Farm 6, list 3 now, save the rest": half the farmed accounts (rounded up)
// go on sale immediately at the early-bird price; the remainder is held back
// and only released into the listing AFTER the event ends, at the +50%
// post-event price — when supply is frozen and each account is worth more.
function computeSplit(qty) {
  const n = Math.max(0, Number(qty) || 0);
  if (n <= 1) return { listNow: n, holdBack: 0 };
  const listNow = Math.ceil(n / 2);
  return { listNow, holdBack: n - listNow };
}

/* --------------------------------- price -------------------------------- */

function round25(x) {
  return Math.round(x * 4) / 4;
}

// Price from market research: what buyers actually PAID on Gameflip beats
// asking prices; competitor floors (GGSel/Plati/Gameflip active) refine it.
// postEventMultiplier applies the scarcity markup once farming is impossible.
// Minimum verified sales before avgSoldPrice is trusted as an anchor. Below
// this the mean is one or two rows and can be a bundle: Hunt: Showdown shows
// $28.20 over 5 sales while its cheapest live listing is $0.75.
const MIN_SOLD_SAMPLES = 3;
// Hard ceiling on the anchor, for the same reason. Realised own price is $1.25;
// anything above this is a multi-account bundle, not our single-account product.
const MAX_ANCHOR_USD = 10;

function derivePrice(research, { postEventMultiplier = 1 } = {}) {
  const m = (research && research.markets) || {};
  const gf = m.gameflip || {};

  // Price against the marketplace we are actually selling on, and NOTHING else.
  //
  // This used to take Math.min across Gameflip, GGSel and Plati. GGSel and Plati
  // are Russian, ruble-denominated marketplaces: live prod shows ggsel.lowest at
  // $0.38 and plati.lowest at $1.28 (Plati's ~100 RUB platform floor) while the
  // cheapest live GAMEFLIP competitor for the same game is $1.20. Taking the min
  // let a ruble floor set the price of a USD listing, undercut it 5%, and hit
  // Gameflip's $0.75 clamp — so Rocket League, with 20 verified sales averaging
  // $7.93, was listed at $0.75. Different marketplace, different currency,
  // different buyer; it is not competition for this listing.
  //
  // The old shape was also unreachable: `candidates` already contained
  // avgSoldPrice, so `floor` was <= avgSoldPrice by construction and
  // `Math.min(avgSoldPrice, floor * 0.95)` always collapsed to floor * 0.95.
  // The "anchor on real sold prices" branch could never anchor on anything.
  const soldEnough = Number(gf.soldRecent) >= MIN_SOLD_SAMPLES;
  const sold = soldEnough
    ? Math.min(Number(gf.avgSoldPrice) || 0, MAX_ANCHOR_USD)
    : 0;
  // `lowestOther`, NOT `lowest`. `gf.lowest` is the cheapest live Gameflip row
  // INCLUDING OUR OWN, so undercutting it by 5% every cycle undercuts
  // ourselves: our listing becomes the new cheapest, the next publish anchors on
  // that, and the price ratchets down to the $0.75 clamp regardless of what
  // buyers actually pay. utils/marketResearch.js:252 was written for exactly
  // this ("for OW/R6/MR the lowest live row was our own $0.75 listing — so it
  // undercut itself to the floor forever"), utils/pricingEvidence.js:141 states
  // the rule outright ("ONLY lowestOther may act as a rival"), and
  // unclaimedBundles already obeys it. derivePrice was the one place left
  // reading the wrong field.
  //
  // lowestOther is deliberately 0 when every live row is ours — which is "no
  // rival", not "free" — and the branches below already treat 0 that way.
  const rival = Number(gf.lowestOther) > 0 ? Number(gf.lowestOther) : 0;

  let base;
  if (rival > 0 && sold > 0) {
    // Undercut the cheapest live Gameflip listing to be the one that sells, but
    // never price above what buyers have actually paid.
    base = Math.min(sold, rival * 0.95);
  } else if (rival > 0) {
    base = rival * 0.95;
  } else if (sold > 0) {
    // No live competition — the proven sold price stands on its own.
    base = sold;
  } else {
    // No Gameflip signal of any kind. Only here do the other marketplaces get a
    // say: a ruble floor is a poor guide for a USD listing, but it beats
    // guessing. (The bug this replaces let them override Gameflip evidence
    // rather than merely stand in for its absence.)
    const others = [];
    if (m.ggsel && Number(m.ggsel.lowest) > 0)
      others.push(Number(m.ggsel.lowest));
    if (m.plati && Number(m.plati.lowest) > 0)
      others.push(Number(m.plati.lowest));
    base = others.length ? Math.min(...others) * 0.95 : 1.0;
  }
  let priced = round25(base * postEventMultiplier);
  // Rounding to the nearest quarter can undo the undercut: a $1.20 rival gives
  // base $1.14, which round25 lifts back to $1.25 — above the listing we were
  // trying to beat. Step to the first quarter strictly below the rival so the
  // "be the one that sells" intent survives. Only when we are not applying the
  // post-event scarcity markup, which is deliberately meant to price high.
  if (postEventMultiplier === 1 && rival > 0 && priced >= rival) {
    priced = Math.floor((rival - 0.01) * 4) / 4;
  }
  // A FLOOR AND A CEILING. This used to clamp only the bottom, so the anchor cap
  // was the sole bound on the way out — and it does not bind the rival branch
  // (`rival * 0.95`) or survive the post-event multiplier, which multiplies
  // AFTER it. A rival-polluted average could therefore publish a single-account
  // bundle in double figures. Measured reality on this marketplace: 119 realised
  // sales, median $1.25, highest ever $5.00. MAX_ANCHOR_USD already encodes the
  // reason ("anything above this is a multi-account bundle, not our
  // single-account product"); the output is held to the same bound.
  return Math.min(MAX_ANCHOR_USD, Math.max(0.75, priced));
}

// `derivePrice` prices GAMEFLIP — it anchors on Gameflip's order book and on
// Gameflip's realised sales, by design and with good reason (see the comment
// above about a ruble floor setting a USD listing's price). But its answer was
// then published verbatim to GGSel, Digiseller and ZeusX, which is the same
// mistake pointing the other way: one number, six venues, and only one of them
// was measured.
//
// The venues are not interchangeable. Our realised medians, prod 2026-09-09:
// Gameflip $1.25 (n=172), Digiseller $1.28 (n=62), GGSel $0.75 (n=13). GGSel's
// live rows had drifted to a median of $1.55 — more than twice what GGSel has
// ever actually paid us, on a market whose rival median is $0.69. The owner's
// reading of it, and the reason this exists: "ggsell market is so cheap so we
// have to be as well."
//
// So translate the Gameflip price into the venue's own price level with the
// shared engine's venue factor (utils/pricing.js), which is the ratio of the two
// medians and needs no per-game lookup — only the venue's own realised sales.
// A venue with fewer than `minSamples` sales returns a factor of exactly 1, so
// the unproven venues (ZeusX, Eldorado, G2G, PlayerAuctions) are unaffected
// until they have earned an opinion.
//
// TWO THINGS ARE NEVER TOUCHED:
//   * Gameflip, because the base price is already its own.
//   * Rent-farm listings. The owner's rule, same day: "renter listings are same
//     price." A farming window is a different product at a different price
//     level ($4.99-$6.00 against sub-$1 drop bundles), and the venue factor is
//     computed from drop-bundle money that has no bearing on it.
async function venuePrice(marketplace, basePriceUsd, { title = "" } = {}) {
  const base = Number(basePriceUsd) || 0;
  const venue = String(marketplace || "").toLowerCase();
  if (!(base > 0) || !venue || venue === "gameflip") return base;
  if (classifyKind(title) === "farm") return base;
  try {
    // No game is passed: the venue factor reads only the `platform` and
    // `global` buckets, so the per-game lookup would be dead weight.
    const ev = await pricingEvidenceMod.evidenceFor({ game: "", marketplace: venue });
    const factor = pricingEngine.venueFactor(ev);
    if (!(factor > 0) || factor === 1) return base;
    const floor = pricingEngine.floorForMarketplace(venue);
    return Math.max(floor, Math.round(base * factor * 100) / 100);
  } catch {
    // Evidence is a nicety, not a precondition for selling. An Atlas hiccup
    // must not stop a publish, and the Gameflip price is a defensible fallback.
    return base;
  }
}

/* ------------------------------- publishing ------------------------------ */

// Pick a delivery account from the task's assigned pool accounts: needs a
// ---- Holdings gate (the fix for wrong/incomplete auto-delivered content) ----
//
// The initial auto-list path used to attach accounts straight from
// task.assignedAccounts after only checking "exists + has password + not
// already listed" — it NEVER verified the account actually holds the promised
// drops. Accounts still mid-farm (partial bundle), accounts that farmed a
// DIFFERENT campaign of the same game, or accounts holding none of the promised
// itemKeys all sailed through, so buyers received wrong/incomplete accounts.
//
// The Shop path (routes/shopRoutes.js availableAccountsForSet) already does the
// right thing: only accounts holding EVERY item in the set, unconnected and
// unsold, with the required per-item copy count. This gate applies that same
// verification to the initial path, intersected with the task's own accounts.
// (Mirrors shopRoutes.holdingsForKeys/sellableAccountMap deliberately rather
// than importing the routes layer into a util; keep the two in sync — a shared
// utils/holdings module is the natural future refactor.)

// Pure: given holdings-aggregation rows (account -> { have, items:[{k,count}] }),
// a map accId -> { login, password }, the per-key required copy counts, and the
// set of assigned logins (lowercased), return the deliverable, verified
// accounts. Exported for unit tests — this is the load-bearing decision.
function filterVerifiedHolders(rows, accById, { needByKey, assignedLower }) {
  const out = [];
  for (const r of rows || []) {
    const acc = accById.get(String(r._id));
    if (!acc) continue; // no BotAccount resolved / not deliverable
    // Must be one of THIS task's assigned accounts (an assigned-scoped sale).
    if (
      assignedLower &&
      assignedLower.size &&
      !assignedLower.has(String(acc.login || "").toLowerCase())
    ) {
      continue;
    }
    if (!acc.password) continue; // buyer needs a usable password
    // A dead token means the credentials likely changed — the drops are on
    // the account but the delivered login may not work. Never sell those. A
    // suspended account is worse still: there is nothing on the other end of
    // the login at all.
    if (accountState.isUnusableScanStatus(acc.scanStatus)) continue;
    // Holds at least the required number of copies of EVERY promised item.
    const enough = (r.items || []).every(
      (it) => (it.count || 0) >= (needByKey.get(it.k) || 1),
    );
    if (!enough) continue;
    out.push({ login: acc.login, password: acc.password, accountId: r._id });
  }
  return out;
}

// Assigned accounts that ACTUALLY hold EVERY item in `items`, unconnected and
// unsold (per-drop reservation via AVAILABLE_DROP), with a usable password.
// Same verification as the Shop's availableAccountsForSet, intersected with the
// task's assigned accounts.
async function verifiedHoldersForItems(task, items) {
  const keys = [
    ...new Set((items || []).map((i) => i.itemKey).filter(Boolean)),
  ];
  if (!keys.length) return [];
  const needByKey = new Map(
    (items || [])
      .filter((i) => i.itemKey)
      .map((i) => [i.itemKey, Math.max(1, Number(i.qty) || 1)]),
  );
  const assignedLower = new Set(
    (task.assignedAccounts || []).map((u) => String(u).toLowerCase()),
  );
  if (!assignedLower.size) return [];
  const guard = require("./soldGameGuard");
  const reuseContext = await guard.stockReuseContext({ itemKey: { $in: keys }, ...AVAILABLE_DROP }, { items });
  // Accounts holding ALL keys, counting only available (unconnected + unsold)
  // drops. `have === keys.length` is the "holds the WHOLE bundle" gate.
  const rows = await DropLog.aggregate([
    { $match: { itemKey: { $in: keys }, ...AVAILABLE_DROP, ...guard.reuseStockMatch(reuseContext) } },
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
        items: { $push: { k: "$_id.k", count: "$count" } },
      },
    },
    { $match: { have: keys.length } },
  ]);
  if (!rows.length) return [];
  const accs = await BotAccount.find(
    { _id: { $in: rows.map((r) => r._id) } },
    { login: 1, credPassword: 1, lastScanStatus: 1 },
  ).lean();
  const accById = new Map(
    accs.map((a) => [
      String(a._id),
      {
        login: a.login,
        password: decrypt(a.credPassword),
        scanStatus: a.lastScanStatus || "",
      },
    ]),
  );
  const verified = filterVerifiedHolders(rows, accById, { needByKey, assignedLower });
  if (reuseContext) Object.defineProperty(verified, "reuseContext", { value: reuseContext });
  return verified;
}

// Up to `max` VERIFIED delivery accounts for this task's bundle. Every returned
// account provably holds the full set (unconnected + unsold), belongs to the
// task, has a usable password, and isn't already attached to another active
// listing (one account sells once). Returns { login, password, accountId }.
//
// `items` is REQUIRED — it's what the holdings gate verifies against. An
// assigned account that hasn't finished farming the whole bundle is simply not
// eligible yet: 0 eligible => list nothing this sweep, retry next (the honest
// early-bird behaviour — only list accounts that have actually completed).
async function pickDeliveryAccounts(task, max, items) {
  const verified = await verifiedHoldersForItems(task, items);
  if (!verified.length) return [];
  // Exclude any login already live on another active listing — as its
  // auto-delivery account OR as a unit fed to a stock product later
  // (utils/listedLogins.js; this used to read accountLogin only, so every
  // refilled account was invisible here). Per-drop reservation covers
  // committed sales; this also guards the window before a concurrent listing
  // commits its reservation.
  const used = await loginsOnActiveListings();
  // An account in a renter's bot stack is the renter's — never a delivery
  // account (utils/rentedAccounts.js), whatever its old task still says.
  const rented = await require("./rentedAccounts").rentedAccountIds(
    verified.map((a) => a.accountId),
  );
  // One Twitch account can have two BotAccount records (utils/accountTwins.js):
  // pick it once, and not at all when its other record's copy of these drops
  // is already reserved, sold or claimed.
  const twins = require("./accountTwins");
  const keys = [...new Set((items || []).map((i) => i && i.itemKey).filter(Boolean))];
  const gone = await twins.goneKeysFor(verified.map((a) => a.login), keys);
  // One sale per game per account (utils/soldGameGuard.js). A SOLD row is not
  // an active listing, so `used` above lets an account through the moment its
  // last listing sells. Its other sets of the same game then read as free,
  // although the buyer's game link takes those drops too. One account went on
  // ZeusX six minutes after Gameflip delivered it for another MCOC set.
  const sameGame = await require("./soldGameGuard").sameGameTakenAccounts(
    verified.map((a) => a.accountId),
    { items },
    { reuseContext: verified.reuseContext },
  );
  const out = [];
  for (const acc of twins.onePerLogin(verified)) {
    if (out.length >= max) break;
    if (used.has(String(acc.login).toLowerCase())) continue;
    if (rented.has(String(acc.accountId))) continue;
    if (twins.hitsAny(gone.get(twins.loginKey(acc.login)), keys)) continue;
    if (sameGame.has(String(acc.accountId))) continue;
    out.push(acc);
  }
  return out;
}

// Reserve every account's drops for this set before its credentials go out
// as a real delivery code — the actual commit point, not pickDeliveryAccounts
// (see the comment there). Filters out any account that lost the race (e.g.
// a Shop sale claimed it a moment earlier); the caller ends up delivering
// fewer units than requested rather than handing out drops twice.
async function reserveAccountsForPublish(accounts, set, tag) {
  const out = [];
  for (const a of accounts) {
    const ok = await reserveSetOnAccount(a.accountId, set, {
      soldToUsername: tag,
      soldSetId: String(set._id),
    });
    if (ok) out.push(a);
  }
  return out;
}

// Deal the sellable accounts across `marketOrder` round-robin into `shares`.
// A Gameflip slot takes the next account Gameflip will ACCEPT. One whose code a
// listing of ours already holds — sold on Gameflip before, its other games
// still in stock — is refused with "code for digital goods already exists"
// (gameflipFulfiller.gameflipCodeHeldLogins), and Gameflip anchors this
// listing: its publish failing deletes the set and lists the bundle on NO
// market. Such an account goes to the next market's slot instead, where its
// old Gameflip code means nothing. With nothing held this is exactly the old
// round-robin; with only Gameflip in the order, held accounts stay unlisted.
function dealShares(accounts, marketOrder, shares, gfHeld) {
  const queue = (accounts || []).slice();
  const takes = (a) => !(gfHeld && gfHeld.has(String((a && a.login) || "").toLowerCase()));
  for (let i = 0; queue.length; i++) {
    const market = marketOrder[i % marketOrder.length];
    let at = 0;
    if (market === "gameflip") {
      at = queue.findIndex(takes);
      if (at === -1) {
        if (marketOrder.length === 1) break;
        continue;
      }
    }
    shares[market].push(queue.splice(at, 1)[0]);
  }
  return shares;
}

// Same idea, for Gameflip's single immediately-shipped unit: try candidates
// in order and reserve+return the first one that still holds the bundle.
async function reserveOneForDelivery(accounts, set, tag) {
  for (const a of accounts) {
    const ok = await reserveSetOnAccount(a.accountId, set, {
      soldToUsername: tag,
      soldSetId: String(set._id),
    });
    if (ok) return a;
  }
  return null;
}

// Release the reservation made for THIS attempt on `set` from `accounts`. Keyed
// on set._id (not the market tag) so it frees exactly this attempt's drops and
// can never overreach into another set the same account may be reserved for
// under the same tag. `accounts` may be one {accountId} or an array of them.
async function releaseReservedForSet(accounts, set) {
  const list = Array.isArray(accounts) ? accounts : [accounts];
  const ids = list
    .map((a) => a && a.accountId)
    .filter(Boolean)
    .map(String);
  if (!ids.length || !set || !set._id) return;
  await releaseSetForAccounts(ids, String(set._id));
}

// Run `doPublish` after a reservation is already held for `reserved` on `set`;
// if it throws, release that reservation before rethrowing so a failed publish
// never strands stock (a Gameflip 429 after reserving, a Digiseller timeout,
// etc.). A failure of the release itself is swallowed — the ORIGINAL publish
// error is always what surfaces, never masked by rollback trouble.
async function withReservationRollback(
  reserved,
  set,
  doPublish,
  { release = releaseReservedForSet } = {},
) {
  try {
    return await doPublish();
  } catch (err) {
    try {
      await release(reserved, set);
    } catch {
      /* never let a rollback failure hide the real publish error */
    }
    throw err;
  }
}

// ---- Secondary-market publishers, shared by the initial listing and the
// sweep retry. Each returns { externalId, url, qty } on success and throws
// on failure; the caller records the error without touching other markets.
async function publishPlatiShare({
  set,
  title,
  description,
  price,
  img,
  accounts,
  categoryId,
}) {
  // The Plati "Twitch" cataloguer category (34187) has a REQUIRED "Content
  // type" attribute; without it the create is rejected ("marketplace-1: you
  // can not add goods"). Auto-farm only ever lists Twitch-drop accounts, so
  // pass the configured attribute (default: Content type = Twitch Drops
  // Accounts, 91328 -> 183570) alongside the category.
  accounts = await reserveAccountsForPublish(accounts, set, DS_CLAIM_TAG);
  if (!accounts.length) {
    throw new Error(
      "no account still held the full bundle unclaimed at publish time",
    );
  }
  // reserve → publish → (on throw) release the reservation so a failed publish
  // never strands the account's drops.
  return withReservationRollback(accounts, set, async () => {
    const attributes = settings.getAutoFarm().platiAttributes || [];
    const r = await mp.digisellerPublish({
      title,
      description,
      priceUsd: price,
      categories: [{ owner: 1, categoryId, attributes }],
      imagePath: img,
    });
    let contentIds = [];
    try {
      const added = await mp.digisellerAddContent(
        r.externalId,
        accounts.map((a) => digisellerDeliveryCode(a.login, a.password)),
      );
      contentIds = (added && added.contentIds) || [];
    } catch (err) {
      await mp.digisellerDelist(r.externalId).catch(() => {});
      throw err;
    }
    await MarketplaceListing.create({
      set: set._id,
      marketplace: "digiseller",
      externalId: r.externalId,
      url: r.url || "",
      title,
      description,
      // What Plati actually charges: the connector lifts anything under the
      // platform floor, so the published price can differ from the model's.
      price: r.price || price,
      status: "active",
      origin: "auto",
      note: "auto-farm: " + accounts.length + " account(s)",
      autoDeliver: true,
      accountLogin: accounts.map((a) => a.login).join(", "),
      qtyTarget: accounts.length,
      // Record which unit belongs to which account. Digiseller has no endpoint
      // that lists a product's content, so an id not captured here can NEVER be
      // targeted again — a single bad unit then has no remedy but delisting the
      // whole product (which is exactly what the EA FC listings needed on
      // 2026-07-30, having been fed before this bookkeeping existed).
      units: accounts.map((a, i) => ({
        accountId: String(a.accountId || ""),
        login: a.login,
        contentId: contentIds[i] || "",
      })),
    });
    return { externalId: r.externalId, url: r.url || "", qty: accounts.length };
  });
}

async function publishGgselShare({
  set,
  title,
  description,
  price,
  img,
  accounts,
  categoryId,
}) {
  // Price this for GGSel, not for Gameflip. Done here rather than at the three
  // call sites so a fourth cannot forget: the adapted number is what gets
  // published AND what the row records, which is the only way the two stay in
  // agreement.
  price = await venuePrice("ggsel", price, { title });
  accounts = await reserveAccountsForPublish(accounts, set, GG_CLAIM_TAG);
  if (!accounts.length) {
    throw new Error(
      "no account still held the full bundle unclaimed at publish time",
    );
  }
  // reserve → publish → (on throw) release the reservation.
  return withReservationRollback(accounts, set, async () => {
    const r = await mp.ggselPublish({
      title,
      description,
      priceUsd: price,
      categoryId,
      delivery: "auto",
      coverImagePath: img,
      products: accounts.map((a) => ggselDeliveryCode(a.login, a.password)),
    });
    await MarketplaceListing.create({
      set: set._id,
      marketplace: "ggsel",
      externalId: r.externalId,
      url: r.url || "",
      title,
      description,
      price,
      status: "active",
      origin: "auto",
      note:
        (r.note ? r.note + " " : "") +
        "auto-farm: " +
        accounts.length +
        " account(s)",
      autoDeliver: true,
      // Both fields, like the Drop Archive publish route writes them: the
      // guardian's per-account checks read accountId, and a share recorded by
      // login alone stayed invisible to them until its first refill.
      accountId: accounts.map((a) => String(a.accountId || "")).filter(Boolean).join(","),
      accountLogin: accounts.map((a) => a.login).join(", "),
      qtyTarget: accounts.length,
    });
    return { externalId: r.externalId, url: r.url || "", qty: accounts.length };
  });
}

// True when the ZeusX game map covers this game (exact or fuzzy, matching the
// connector's own lookup).
function zeusxGameMapped(af, game) {
  const map = (af && af.zeusxGames) || {};
  const key = String(game || "")
    .trim()
    .toLowerCase();
  if (!key) return false;
  return Object.keys(map).some((k) => k === key || key.includes(k) || k.includes(key));
}

// ZeusX share. Two modes, chosen by the zeusxAutoDeliver switch:
//
//  • OFF (default): one "Coordinated" offer for the whole share (quantity N).
//    Accounts are reserved so they're never sold twice on another market, then
//    handed over by hand in ZeusX chat and marked sold from the Drop Archive.
//
//  • ON: native ZeusX "Automatic" delivery — ZeusX carries the credential and
//    hands it to the buyer the instant they pay (no chat, no manual step, like
//    the Gameflip auto-delivery here). ZeusX only accepts ONE credential
//    per offer (game_account is a single object — verified live), so each
//    reserved account becomes its own single-stock listing.
async function publishZeusxShare({
  set,
  title,
  description,
  price,
  img,
  accounts,
  game,
}) {
  const autoDeliver = !!settings.getAutoFarm().zeusxAutoDeliver;
  accounts = await reserveAccountsForPublish(accounts, set, ZX_CLAIM_TAG);
  if (!accounts.length) {
    throw new Error(
      "no account still held the full bundle unclaimed at publish time",
    );
  }

  if (!autoDeliver) {
    return withReservationRollback(accounts, set, async () => {
      const r = await mp.zeusxPublish({
        title,
        description,
        priceUsd: price,
        quantity: accounts.length,
        game,
        coverImagePath: img,
      });
      await MarketplaceListing.create({
        set: set._id,
        marketplace: "zeusx",
        externalId: r.externalId,
        url: r.url || "",
        title,
        description,
        price,
        status: "active",
        origin: "auto",
        note: "auto-farm: " + accounts.length + " account(s), manual hand-over",
        accountLogin: accounts.map((a) => a.login).join(", "),
        qtyTarget: accounts.length,
      });
      return { externalId: r.externalId, url: r.url || "", qty: accounts.length };
    });
  }

  // Automatic: one instant-delivery listing per reserved account. A single
  // account failing to list frees only its own reservation and never sinks the
  // rest of the share; the whole share throwing (nothing listed) rolls every
  // reservation back.
  const listed = [];
  for (const acc of accounts) {
    try {
      const r = await mp.zeusxPublish({
        title,
        description,
        priceUsd: price,
        game,
        coverImagePath: img,
        autoDeliverAccounts: [
          { login: acc.login, password: acc.password, email: "" },
        ],
      });
      await MarketplaceListing.create({
        set: set._id,
        marketplace: "zeusx",
        externalId: r.externalId,
        url: r.url || "",
        title,
        description,
        price,
        status: "active",
        origin: "auto",
        note: "auto-farm: automatic delivery — " + acc.login,
        autoDeliver: true,
        accountId: String(acc.accountId),
        accountLogin: acc.login,
        qtyTarget: 1,
      });
      listed.push({ acc, r });
    } catch (e) {
      await releaseReservedForSet([acc], set).catch(() => {});
      console.error("zeusx auto-delivery listing failed for", acc.login, "-", e.message);
    }
  }
  if (!listed.length) {
    // Everything failed — release the whole share so nothing is stranded.
    await releaseReservedForSet(accounts, set).catch(() => {});
    throw new Error("ZeusX auto-delivery: no account could be listed");
  }
  return {
    externalId: listed[0].r.externalId,
    url: listed[0].r.url || "",
    qty: listed.length,
  };
}

// Eldorado bans a second offer for an item already listed, and two drop sets
// with the same items render the same title — 11 such copies were on sale on
// 2026-10-17. Compared without case, spacing or punctuation, so "3,000
// Credits" and "3000 Credits" are the same title too.
function eldoradoTitleKey(title) {
  return String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// The active Eldorado row (ours or the owner's) already selling this title.
async function eldoradoSameTitleOnSale(title) {
  const key = eldoradoTitleKey(title);
  if (!key) return null;
  const rows = await MarketplaceListing.find(
    { marketplace: "eldorado", status: "active" },
    { externalId: 1, title: 1 },
  ).lean();
  return rows.find((r) => eldoradoTitleKey(r.title) === key) || null;
}

// Eldorado share. One offer whose QUANTITY is the number of reserved accounts
// — Eldorado's Twitch Drops category is multi-stock, so unlike ZeusX we do not
// need a listing per account. The reserved accounts ride along as the row's
// `units`, which is what utils/eldoradoFulfiller.js hands out (and stamps) when
// an order is paid. Delivery is a chat message, because Eldorado has no
// credential vault for this category.
async function publishEldoradoShare({
  set,
  title,
  description,
  price,
  img,
  accounts,
  game,
}) {
  // Same rule as PlayerAuctions: a claimed drop is worthless to the buyer for
  // these games, so the auto-farm's archive can never back the listing.
  if (isNoClaimGame(game)) {
    throw new Error(
      game + " is a no-claim game — sellable only from the unclaimed farm, " +
        "not the auto-farm's claimed archive",
    );
  }
  // Before anything is reserved, so the accounts stay free for other markets.
  const twin = await eldoradoSameTitleOnSale(title);
  if (twin) {
    throw new Error(
      "same title already on sale on Eldorado (offer " + twin.externalId +
        ") — a second offer for the same item breaks Eldorado's rules",
    );
  }
  accounts = await reserveAccountsForPublish(accounts, set, ELD_CLAIM_TAG);
  if (!accounts.length) {
    throw new Error(
      "no account still held the full bundle unclaimed at publish time",
    );
  }
  return withReservationRollback(accounts, set, async () => {
    const r = await mp.eldoradoPublish({
      game,
      title,
      description,
      purchaseKind: "drops",
      priceUsd: price,
      quantity: accounts.length,
      coverImagePath: img,
    });
    await MarketplaceListing.create({
      set: set._id,
      marketplace: "eldorado",
      externalId: r.id,
      url: r.url || "",
      title,
      description: r.description ?? description,
      price,
      status: "active",
      origin: "auto",
      note:
        "auto-farm: " + accounts.length + " account(s), chat auto-delivery",
      accountLogin: accounts.map((a) => a.login).join(", "),
      qtyTarget: accounts.length,
      units: accounts.map((a) => ({
        contentId: "",
        accountId: String(a.accountId),
        login: a.login,
        addedAt: new Date(),
        deliveredAt: null,
        orderId: "",
      })),
    });
    return { externalId: r.id, url: r.url || "", qty: accounts.length };
  });
}

// G2G share. Same multi-stock shape as Eldorado — ONE Game Items offer whose
// actual_qty is the number of reserved accounts, with the accounts riding
// along as the row's `units` for utils/g2gFulfiller.js to hand out.
//
// The one structural difference is the brand. G2G files an offer under a
// (service, brand) pair where the brand IS the game, and there is no universal
// "Twitch Drops" bucket to fall back to the way Eldorado has one. A game
// without a hand-checked brand is skipped rather than approximated: the
// account is already paying for one such guess, with nine Rainbow Six Siege
// bundles filed under "Rainbow Six Mobile" where no drops buyer will ever see
// them.
// Why a bundle gets no G2G share, or "" when it may have one. A game can carry
// a minimum size there (autoFarm.g2gMinItems, owner 2026-10-13): G2G's buyers
// of Rocket League, Marvel Rivals and Tarkov drops are offered 25-160 item
// accounts at the price of our fresh 2-5 item set, so a share there only keeps
// its accounts reserved away from the markets that do sell them. The count is
// the one the title shows ("(3 Items)").
function g2gBundleTooSmall(game, items) {
  const min = settings.g2gMinItemsFor(game);
  const n = (items || []).length;
  if (!(min > 0) || n >= min) return "";
  return (
    "under G2G's minimum of " + min + " items for " + game +
    " (this bundle has " + n + ")"
  );
}

async function publishG2gShare({
  set,
  title,
  description,
  price,
  accounts,
  game,
}) {
  // Same rule as Eldorado/PlayerAuctions: a claimed drop is worthless to the
  // buyer for these games, so the auto-farm's archive can never back the
  // listing.
  if (isNoClaimGame(game)) {
    throw new Error(
      game + " is a no-claim game — sellable only from the unclaimed farm, " +
        "not the auto-farm's claimed archive",
    );
  }
  const brand = brandForGame(game);
  if (!brand) throw new Error("no G2G brand for " + game);
  accounts = await reserveAccountsForPublish(accounts, set, G2G_CLAIM_TAG);
  if (!accounts.length) {
    throw new Error(
      "no account still held the full bundle unclaimed at publish time",
    );
  }
  // g2gPublish REJECTS a sub-floor price outright, so the floor is applied
  // here and carried onto the row — the same thing publishPlayerAuctionsShare
  // does, and the reason the stored price must match what was really published.
  const priceUsd = Math.max(mp.G2G_MIN_PRICE, price);
  return withReservationRollback(accounts, set, async () => {
    const r = await mp.g2gPublish({
      serviceId: mp.G2G_ITEMS_SERVICE,
      brandId: brand.brandId,
      title,
      description,
      priceUsd,
      qty: accounts.length,
      minQty: 1,
      // Left to g2gPublish: the legal delivery methods are per (service,
      // brand), so it reads the product settings and takes the first one G2G
      // itself offers rather than us pinning an id that another game rejects.
    });
    await MarketplaceListing.create({
      set: set._id,
      marketplace: "g2g",
      externalId: r.externalId,
      url: r.url || "",
      title,
      description,
      price: priceUsd,
      status: "active",
      origin: "auto",
      note:
        "auto-farm: " + accounts.length + " account(s), chat auto-delivery",
      accountLogin: accounts.map((a) => a.login).join(", "),
      qtyTarget: accounts.length,
      units: accounts.map((a) => ({
        contentId: "",
        accountId: String(a.accountId),
        login: a.login,
        addedAt: new Date(),
        // G2G's hand-over is several calls (start_deliver, then the chat
        // message, then delivered_qty), so `messagedAt` marks the point past
        // which a retry must re-confirm rather than re-send credentials.
        messagedAt: null,
        deliveredAt: null,
        orderId: "",
      })),
    });
    return { externalId: r.externalId, url: r.url || "", qty: accounts.length };
  });
}

// PlayerAuctions publisher.
//
// Unlike Eldorado — whose Twitch Drops category takes every game, with the
// unlisted ones going under "Other" — PlayerAuctions files a drops bundle under
// the GAME's own Items category, and only 149 of its ~400 games accept Item
// offers at all. Rainbow Six, Apex, Rocket League, Dead by Daylight and The
// Finals are account-only there, so this can legitimately have nowhere to put a
// share; the caller gates on playerauctionsGameEnabled() first.
//
// The long claim guide goes in the offer's `instruction` field rather than the
// hand-over message, because PlayerAuctions caps an order message at 300
// characters (utils/playerauctionsCopy explains the split).
async function publishPlayerAuctionsShare({
  set,
  title,
  description,
  price,
  img,
  accounts,
  game,
}) {
  // Overwatch / Rainbow Six / Call of Duty drops have to reach the buyer
  // UNCLAIMED so they can connect and claim to their own game account. Every
  // account this publisher can reach comes from the auto-farm, which CLAIMS as
  // it farms — so for those games the stock is categorically wrong and the
  // listing could never be honoured. They are sellable here only from an
  // unclaimedGame-backed row fed by the no-claim farm.
  if (isNoClaimGame(game)) {
    throw new Error(
      game + " is a no-claim game — sellable only from the unclaimed farm, " +
        "not the auto-farm's claimed archive",
    );
  }
  accounts = await reserveAccountsForPublish(accounts, set, PA_CLAIM_TAG);
  if (!accounts.length) {
    throw new Error(
      "no account still held the full bundle unclaimed at publish time",
    );
  }
  return withReservationRollback(accounts, set, async () => {
    const r = await mp.playerauctionsPublish({
      game,
      title,
      description,
      instruction: paCopy.bundleInstruction(),
      priceUsd: Math.max(mp.PA_MIN_PRICE, price),
      itemsPerUnit: (set.items || []).length || 1,
      totalUnit: accounts.length,
      minUnitPerOrder: 1,
      // A delivery bot can honour the fastest tier PlayerAuctions offers, and
      // the guarantee is the main conversion lever on this marketplace.
      deliveryGuarantee: mp.PA_DELIVERY.min20,
      coverImagePath: img,
    });
    await MarketplaceListing.create({
      set: set._id,
      marketplace: "playerauctions",
      externalId: r.offerId,
      url: r.url || "",
      title,
      description,
      price: Math.max(mp.PA_MIN_PRICE, price),
      status: "active",
      origin: "auto",
      note:
        "auto-farm: " + accounts.length + " account(s), message auto-delivery",
      accountLogin: accounts.map((a) => a.login).join(", "),
      qtyTarget: accounts.length,
      units: accounts.map((a) => ({
        contentId: "",
        accountId: String(a.accountId),
        login: a.login,
        addedAt: new Date(),
        deliveredAt: null,
        orderId: "",
      })),
    });
    return { externalId: r.offerId, url: r.url || "", qty: accounts.length };
  });
}

// PlayerAuctions only accepts an Item offer when the game's catalogue row lists
// "item" among its product types, so this is a real per-game gate, not a
// formality.
async function playerauctionsGameEnabled(game) {
  try {
    const g = await mp.playerauctionsResolveGame(game);
    if (!g) return false;
    return String(g.productType || "").toLowerCase().split(",").includes("item");
  } catch {
    return false;
  }
}

// Eldorado refuses a create with HTTP 400 once a category holds 100 active
// offers ("Maximum of 100 active offers is allowed.") or once the day's
// creation quota is spent ("Offer creation limits exceeded."). Neither clears
// for hours, and the secondaries retry runs every few minutes per task, so
// after one of those answers the retry leaves Eldorado alone for a while
// instead of spending a create on every task every run.
const ELD_LIMIT_RE = /maximum of \d+ active offers|offer creation limits exceeded/i;
const ELD_LIMIT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
let eldoradoLimitUntil = 0;

// Does this task need a (new) Eldorado share? Eldorado's share was only ever
// taken in the round-robin of the FIRST publish, behind Gameflip, Digiseller,
// GGSel and ZeusX — and an early-bird publish rarely has more than the four
// finished accounts ahead of it. So most games never reached Eldorado: 6 of the
// 19 listings in the two weeks to 2026-09-23 (both of that day's) recorded "no
// spare account for this market yet", and nothing ever asked again.
//
// A share that SOLD OUT is missing too. Eldorado closes an offer when its last
// unit sells, and refillMarkets never tops an Eldorado share up, so a game that
// sold its few accounts there stayed off Eldorado for the rest of the campaign
// while more finished accounts sat free. Its row is retired as "sold" (and the
// offer paused, in case it is somehow still live) so the new share gets a row
// of its own; a "sold" row still referenced by the task means a replacement is
// owed. A share the owner delisted, or one that was removed, is NOT missing —
// republishing it would overrule a decision made on purpose.
async function eldoradoShareMissing(L) {
  const id = L && L.eldorado && L.eldorado.externalId;
  if (!id) return true;
  const row = await MarketplaceListing.findOne({
    marketplace: "eldorado",
    externalId: String(id),
  });
  if (!row) return false;
  if (row.status === "sold") return true;
  if (row.status !== "active") return false;
  const units = row.units || [];
  if (!units.length || units.some((u) => !u.deliveredAt)) return false;
  await mp.eldoradoDelist(String(id)).catch(() => {});
  row.status = "sold";
  row.lastError = "sold out — every unit delivered; a fresh share replaces it";
  await row.save();
  return true;
}

// A transient failure (e.g. a Digiseller login timeout) must not permanently
// cost a market. On every sweep tick where the Gameflip listing is alive,
// try to publish any secondary market that has no externalId yet, using
// accounts not attached to any active listing. Title/description/price come
// from the stored Gameflip listing row so all markets stay identical.
async function retryMissingSecondaries(task) {
  // A share on a market the task is missing is a NEW listing: none for a game
  // kept out of the auto-lister.
  if (autoListSkippedFor(task.game, settings.getAutoFarm())) return null;
  const L = task.listing || {};
  // A Plati share is only "missing" while Plati can take new stock: switched
  // off or blocked, every task would otherwise look incomplete and retry it
  // on each sweep.
  const platiMissing =
    !(L.plati && L.plati.externalId) && platiTakesNewStock(settings.getAutoFarm());
  // Same for GGSel: switched off, a task without a GGSel offer is complete.
  const ggselMissing =
    !(L.ggsel && L.ggsel.externalId) && ggselTakesNewStock(settings.getAutoFarm());
  // ZeusX was added after this retry existed, so it was only ever attempted in
  // the same second as the initial publish: a task listed before ZeusX was
  // switched on, or whose ZeusX publish failed once, never got an offer there
  // again (24 live tasks were in exactly that state, most with no error to
  // explain it). It retries on the same terms as the other secondaries.
  const zeusxMissing = !(L.zeusx && L.zeusx.externalId);
  // G2G joins on the same terms, for the same reason: a session that had
  // expired at publish time, or a flag switched on mid-campaign, would
  // otherwise cost the market for the whole campaign.
  const g2gMissing = !(L.g2g && L.g2g.externalId);
  // Eldorado too — see eldoradoShareMissing. No-claim games never take an
  // auto-farm share there (publishEldoradoShare refuses them), so they are not
  // asked at all rather than recording that refusal on every run.
  const afNow = settings.getAutoFarm();
  const eldoradoMissing =
    !!afNow.eldoradoAuto &&
    !isNoClaimGame(task.game) &&
    Date.now() >= eldoradoLimitUntil &&
    (await eldoradoShareMissing(L));
  if (
    !platiMissing &&
    !ggselMissing &&
    !zeusxMissing &&
    !g2gMissing &&
    !eldoradoMissing
  ) {
    return null;
  }

  const gfRow = await MarketplaceListing.findOne({
    marketplace: "gameflip",
    externalId: L.externalId,
  }).lean();
  const set = L.setId ? await DropSet.findById(L.setId) : null;
  if (!gfRow || !set) return null;

  // Verify against the set's items — a retry must not attach an account that
  // doesn't hold the full bundle any more than the initial publish may.
  const spare = await pickDeliveryAccounts(task, 6, set.items || []);
  if (!spare.length) return null;

  const af = settings.getAutoFarm();
  const targets = [];
  if (platiMissing && af.platiCategoryId) targets.push("plati");
  if (ggselMissing) {
    let cat = "";
    try {
      cat = await mp.ggselResolveCategoryId(task.game);
    } catch {
      cat = "";
    }
    if (!cat) cat = String(af.ggselCategoryId || "");
    if (cat) targets.push("ggsel:" + cat);
  }
  if (zeusxMissing && af.zeusxAuto) {
    const mapped =
      zeusxGameMapped(af, task.game) ||
      !!(await mp.zeusxResolveCategory(task.game).catch(() => null));
    if (mapped) targets.push("zeusx");
  }
  if (
    g2gMissing &&
    af.g2gAuto &&
    brandForGame(task.game) &&
    !g2gBundleTooSmall(task.game, set.items || [])
  ) {
    targets.push("g2g");
  }
  if (eldoradoMissing) targets.push("eldorado");
  if (!targets.length) return null;

  const shares = {};
  spare.forEach((acc, i) => {
    const t = targets[i % targets.length];
    (shares[t] = shares[t] || []).push(acc);
  });

  // The G2G client accepts no image. Skip rendering on a G2G-only retry.
  const img = Object.keys(shares).some((market) => market !== "g2g")
    ? await buildClaimedCover(set)
    : "";
  const base = {
    set,
    title: gfRow.title,
    description: gfRow.description,
    price: gfRow.price,
    img,
  };
  const retried = [];
  try {
    for (const t of targets) {
      const accounts = shares[t] || [];
      if (!accounts.length) continue;
      if (t === "plati") {
        try {
          const r = await publishPlatiShare({
            ...base,
            accounts,
            categoryId: af.platiCategoryId,
          });
          task.listing.plati = { ...r, error: "" };
          retried.push("plati");
        } catch (err) {
          task.listing.plati = {
            externalId: "",
            url: "",
            qty: 0,
            error: err.message,
          };
        }
      } else if (t === "zeusx") {
        try {
          const r = await publishZeusxShare({
            ...base,
            accounts,
            game: task.game,
          });
          task.listing.zeusx = { ...r, error: "" };
          retried.push("zeusx");
        } catch (err) {
          task.listing.zeusx = {
            externalId: "",
            url: "",
            qty: 0,
            error: err.message,
          };
        }
      } else if (t === "g2g") {
        try {
          const r = await publishG2gShare({
            ...base,
            accounts,
            game: task.game,
          });
          task.listing.g2g = { ...r, error: "" };
          retried.push("g2g");
        } catch (err) {
          task.listing.g2g = {
            externalId: "",
            url: "",
            qty: 0,
            error: err.message,
          };
        }
      } else if (t === "eldorado") {
        try {
          const r = await publishEldoradoShare({
            ...base,
            // The Gameflip row's copy tells the buyer to message the seller
            // "on Gameflip"; Eldorado gets its own support line, exactly as the
            // first publish builds it.
            description: buildDescription({
              game: task.game,
              items: (set.items || []).map((i) =>
                i && typeof i.toObject === "function" ? i.toObject() : i,
              ),
              campaignName: task.campaignName,
              postEvent: !!L.postEvent,
              marketplace: "eldorado",
            }),
            accounts,
            game: task.game,
          });
          task.listing.eldorado = { ...r, error: "" };
          retried.push("eldorado");
        } catch (err) {
          if (ELD_LIMIT_RE.test(String((err && err.message) || ""))) {
            eldoradoLimitUntil = Date.now() + ELD_LIMIT_COOLDOWN_MS;
          }
          task.listing.eldorado = {
            externalId: "",
            url: "",
            qty: 0,
            error: err.message,
          };
        }
      } else {
        try {
          const r = await publishGgselShare({
            ...base,
            // Same reason as Eldorado above: the Gameflip row's copy tells a
            // GGSel buyer to message the seller "on Gameflip". GGSel gets its
            // own support line, exactly as the first publish builds it.
            description: buildDescription({
              game: task.game,
              items: (set.items || []).map((i) =>
                i && typeof i.toObject === "function" ? i.toObject() : i,
              ),
              campaignName: task.campaignName,
              postEvent: !!L.postEvent,
              marketplace: "ggsel",
            }),
            accounts,
            categoryId: t.slice("ggsel:".length),
          });
          task.listing.ggsel = { ...r, error: "" };
          retried.push("ggsel");
        } catch (err) {
          task.listing.ggsel = {
            externalId: "",
            url: "",
            qty: 0,
            error: err.message,
          };
        }
      }
    }
  } finally {
    if (img) await fsp.unlink(img).catch(() => {});
  }
  task.markModified("listing");
  await task.save();
  return retried.length ? retried : null;
}

/* ------------------------------- refiller ------------------------------- */

function splitCsv(v) {
  return String(v || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Record who is behind each unit a refill just fed into a quantity product.
// Without this a top-up leaves no trace on the listing but a counter, and the
// consequences are silent: the guardian's integrity pass reads the row's
// accounts, so an account that later gets suspended is never flagged and the
// buyer receives a login that no longer exists (449 units on prod were in this
// state), and on Digiseller the content_id is the only handle for deleting that
// one unit later, so losing it means the whole product has to be delisted.
// Best-effort by design: the platform already accepted the codes, so a
// bookkeeping failure must not look like a failed feed.
async function recordFedUnits(marketplace, externalId, accounts, contentIds) {
  const row = await MarketplaceListing.findOne({
    marketplace,
    externalId: String(externalId),
    status: "active",
  });
  if (!row) return;
  const ids = splitCsv(row.accountId);
  const logins = splitCsv(row.accountLogin);
  const seen = new Set(logins.map((l) => l.toLowerCase()));
  accounts.forEach((a, i) => {
    const id = String(a.accountId || "");
    const login = String(a.login || "");
    if (id && !ids.includes(id)) ids.push(id);
    if (login && !seen.has(login.toLowerCase())) {
      logins.push(login);
      seen.add(login.toLowerCase());
    }
    row.units.push({
      accountId: id,
      login,
      contentId: String((contentIds && contentIds[i]) || ""),
    });
  });
  row.accountId = ids.join(",");
  row.accountLogin = logins.join(", ");
  await row.save();
}

// Is this market's listing still live? The Gameflip refill branch gets this
// for free (it loads the row with status:"active"), but the Plati/GGSel
// branches addressed the platform by id alone, so a task kept refilling a
// listing that had since been delisted — every sweep re-read stock for a
// product the platform had already dropped, logging an unreadable-stock error
// on a loop with no live listing left to feed. A task can outlive any one of
// its per-market listings, so each market is checked on its own.
async function listingIsLive(marketplace, externalId) {
  if (!externalId) return false;
  const row = await MarketplaceListing.findOne({
    marketplace,
    externalId: String(externalId),
  })
    .select("status")
    .lean();
  return !!row && row.status === "active";
}

// Auto-refiller: top up markets that sold out (or were shorted at listing
// time) WITHOUT delisting anything. Stock sources in order: free spare
// accounts (assigned but not tied to any active listing), then the 50%
// post-event holdback (decrementing the counter so the post-event release
// stays honest), and when both run dry the task's target is raised so the
// farmer's backfill pass grows the supply. Gameflip refills bump the relist
// chain counter; Plati/GGSel refills add delivery codes to the SAME product.
async function refillMarkets(task, { perMarketStock = 3 } = {}) {
  const L = task.listing || {};
  if (!L.externalId) return null; // not listed yet — nothing to refill
  // No top-up for a game kept out of the auto-lister — and above all no
  // "target raised": running out of spare accounts must not make the farmer
  // farm MORE of a game the owner has stopped listing.
  if (autoListSkippedFor(task.game, settings.getAutoFarm())) return null;
  const actions = [];
  const per = Math.max(1, Number(perMarketStock) || 3);

  // Refill stock must pass the same holdings gate — never top a market up with
  // an account that doesn't hold the full bundle. Verify against the listing's
  // set items.
  const set = L.setId ? await DropSet.findById(L.setId).lean() : null;
  if (!set) return null;

  // How many accounts are free right now, and how many of those belong to
  // the post-event holdback reserve.
  const spare = await pickDeliveryAccounts(
    task,
    (task.assignedAccounts || []).length,
    set.items || [],
  );
  let heldBack = Math.max(0, Number(L.heldBack) || 0);
  let freeSpare = Math.max(0, spare.length - heldBack);
  let holdbackUsed = 0;
  let cursor = 0;

  function takeAccounts(n) {
    // freeSpare first, then dip into the holdback reserve.
    const take = Math.min(n, spare.length - cursor);
    if (take < 1) return [];
    const fromFree = Math.min(take, freeSpare);
    const fromHold = take - fromFree;
    freeSpare -= fromFree;
    heldBack -= fromHold;
    holdbackUsed += fromHold;
    const out = spare.slice(cursor, cursor + take);
    cursor += take;
    return out;
  }

  // --- Gameflip: the relist chain sells while qtyRemaining > 0. Accounts
  // are reserved from the archive at delivery time, so a refill is just a
  // counter bump backed by real spare accounts.
  try {
    // Look the live row up by SET, not by L.externalId: the relist chain mints
    // a fresh external id on every sale and the task's stored id is never
    // updated, so an externalId match silently misses the live successor and
    // the refill never fires. (Same set-based lookup the post-event reprice
    // uses.)
    const row = await MarketplaceListing.findOne({
      set: set._id,
      marketplace: "gameflip",
      status: "active",
      origin: "auto",
    });
    if (row) {
      const stock = Math.max(0, Number(row.qtyRemaining) || 0);
      if (stock < per) {
        const add = takeAccounts(per - stock).length;
        if (add > 0) {
          row.qtyRemaining = stock + add;
          await row.save();
          task.listing.qty = (Number(task.listing.qty) || 0) + add;
          actions.push("gameflip +" + add);
        }
      }
    }
  } catch {
    /* refill is best-effort per market */
  }

  // --- Plati (Digiseller): live stock read, then add codes to the product.
  // Never while Plati is switched off or its seller account is blocked.
  if (
    L.plati &&
    L.plati.externalId &&
    platiTakesNewStock(settings.getAutoFarm()) &&
    (await listingIsLive("digiseller", L.plati.externalId))
  ) {
    try {
      const stock = await mp.digisellerProductStock(L.plati.externalId);
      if (stock !== null && stock < per) {
        let accs = takeAccounts(per - stock);
        if (accs.length)
          accs = await reserveAccountsForPublish(accs, set, DS_CLAIM_TAG);
        if (accs.length) {
          // reserve → add → (on throw, into the surrounding catch) release.
          const added = await withReservationRollback(accs, set, () =>
            mp.digisellerAddContent(
              L.plati.externalId,
              accs.map((a) => digisellerDeliveryCode(a.login, a.password)),
            ),
          );
          await recordFedUnits(
            "digiseller",
            L.plati.externalId,
            accs,
            (added && added.contentIds) || [],
          ).catch(() => {});
          task.listing.plati.qty =
            (Number(task.listing.plati.qty) || 0) + accs.length;
          actions.push("plati +" + accs.length);
        }
      }
    } catch {
      /* stock read or add failed — retried next sweep */
    }
  }

  // --- GGSel: live stock read, add products, resync sellable quantity.
  // Never while GGSel is switched off.
  if (
    L.ggsel &&
    L.ggsel.externalId &&
    ggselTakesNewStock(settings.getAutoFarm()) &&
    (await listingIsLive("ggsel", L.ggsel.externalId))
  ) {
    try {
      const stock = await mp.ggselOfferStock(L.ggsel.externalId);
      if (stock !== null && stock < per) {
        let accs = takeAccounts(per - stock);
        if (accs.length)
          accs = await reserveAccountsForPublish(accs, set, GG_CLAIM_TAG);
        if (accs.length) {
          // reserve → add → (on throw, into the surrounding catch) release.
          await withReservationRollback(accs, set, () =>
            mp.ggselAddProducts(
              L.ggsel.externalId,
              accs.map((a) => ggselDeliveryCode(a.login, a.password)),
            ),
          );
          await mp.ggselFinalizeStock(L.ggsel.externalId).catch(() => {});
          // GGSel returns no per-unit id (and rejects every unit delete), so
          // only the account is recorded — enough for the guardian to see it.
          await recordFedUnits("ggsel", L.ggsel.externalId, accs, []).catch(
            () => {},
          );
          task.listing.ggsel.qty =
            (Number(task.listing.ggsel.qty) || 0) + accs.length;
          actions.push("ggsel +" + accs.length);
        }
      }
    } catch {
      /* retried next sweep */
    }
  }

  // Bookkeeping: holdback we consumed is no longer waiting for post-event.
  if (holdbackUsed > 0) {
    task.listing.heldBack = Math.max(
      0,
      (Number(task.listing.heldBack) || 0) - holdbackUsed,
    );
    actions.push("holdback -" + holdbackUsed);
  }

  // Supply ran dry mid-refill? Raise the target so the farmer's backfill
  // pass claims more pool accounts for this game ("farm more" leg).
  if (cursor >= spare.length && actions.length === 0 && heldBack === 0) {
    const target =
      Number(task.targetAccounts) || Number(task.plannedAccounts) || 0;
    const have = (task.assignedAccounts || []).length;
    if (have >= target) {
      task.targetAccounts = have + per;
      actions.push("target raised to " + task.targetAccounts);
    }
  }

  if (!actions.length) return null;
  task.markModified("listing");
  await task.save();
  return actions;
}

// Main entry: called by the auto-farmer right after a task's bots start (and
// re-tried on later ticks while no listing exists). Dry-run stores a preview.
async function listActivatedTask(taskId, { dryRun = false } = {}) {
  const task = await AutoFarmTask.findById(taskId);
  if (!task) return { skipped: "task gone" };
  if (task.listing && task.listing.externalId) {
    // Verify the listing still exists on Gameflip — if the seller deleted it
    // manually, forget it and fall through to create a fresh one.
    try {
      const status = await mp.gameflipListingStatus(task.listing.externalId);
      if (status && status !== "expired") {
        // Gameflip is alive — use this tick to fill in any secondary market
        // that failed transiently on the original attempt (e.g. Digiseller
        // login timeout).
        if (!dryRun) {
          try {
            const retried = await retryMissingSecondaries(task);
            if (retried) return { skipped: "already listed", retried };
          } catch {
            /* never let a retry error break the sweep */
          }
        }
        return { skipped: "already listed" };
      }
    } catch (e) {
      const msg = String(e.message || "");
      // Anything other than "not found" (auth trouble, timeouts) keeps the
      // record — we only relist when Gameflip confirms the listing is gone.
      if (!/404|not.?found/i.test(msg)) {
        return { skipped: "already listed (status check failed: " + msg + ")" };
      }
    }
    // Also retire the stale DB listing row so the fulfiller stops watching it.
    try {
      await MarketplaceListing.updateOne(
        {
          set: task.listing.setId,
          marketplace: "gameflip",
          externalId: task.listing.externalId,
        },
        { $set: { status: "removed" } },
      );
    } catch {
      /* best-effort */
    }
    task.listing = undefined;
    task.wouldList = undefined;
    await task.save();
  }
  // The owner keeps this game out of the auto-lister. Before anything is read
  // from Twitch, picked or reserved: nothing is published on any market and the
  // accounts stay in stock. The task says why — written once, not on every
  // sweep (this runs each tick for as long as the task is unlisted).
  if (autoListSkippedFor(task.game, settings.getAutoFarm())) {
    const note = autoListSkipNote(task.game);
    if (!dryRun && !(task.listing && task.listing.error === note)) {
      task.listing = task.listing || {};
      task.listing.error = note;
      task.wouldList = undefined;
      await task.save();
    }
    return { skipped: "game is kept out of the auto-lister", waiting: true };
  }
  const items = await campaignItems(
    task.campaignId,
    task.game,
    task.campaignName,
  );
  const research = await MarketResearch.findOne({ game: task.game }).lean();
  const price = derivePrice(research);
  const qty = Math.max(1, (task.assignedAccounts || []).length);
  const split = computeSplit(qty);
  const title = buildTitle({
    game: task.game,
    items,
    campaignName: task.campaignName,
    postEvent: false,
  });
  // One house description per marketplace: the closing support line names the
  // site the buyer is actually on, so a GGSel/Digiseller/ZeusX product never
  // tells a buyer to message the seller "on Gameflip".
  const descriptions = {
    gameflip: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "gameflip",
    }),
    digiseller: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "digiseller",
    }),
    ggsel: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "ggsel",
    }),
    zeusx: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "zeusx",
    }),
    eldorado: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "eldorado",
    }),
    playerauctions: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "playerauctions",
    }),
    g2g: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "g2g",
    }),
  };
  const description = descriptions.gameflip;

  if (dryRun) {
    task.wouldList = { title, price, qty: split.listNow };
    await task.save();
    return { wouldList: { title, price, qty: split.listNow } };
  }

  const accounts = await pickDeliveryAccounts(task, split.listNow, items);
  if (!accounts.length) {
    // No assigned account holds the COMPLETE bundle yet (still farming, or the
    // finished ones are already listed). This is the honest early-bird state —
    // publish nothing rather than ship a partial/wrong account, and let the
    // next sweep pick it up once an account completes. Not an error, so it
    // doesn't spam the task error field every tick.
    task.listing = task.listing || {};
    task.listing.error =
      "waiting: no assigned account holds the full bundle yet";
    await task.save();
    return { skipped: "no verified holder yet", waiting: true };
  }

  // Split the sellable accounts across the markets round-robin — Gameflip
  // first (it always gets at least one), then Plati, then GGSel. One account
  // is only ever attached to one market, so a sale on one platform can never
  // hand out an account a buyer on another platform already received.
  const af = settings.getAutoFarm();
  const platiEnabled = platiTakesNewStock(af);
  // Per-game category: own-history match first, then catalog search for the
  // game's "Twitch Drops" section, then its Accounts section. The settings
  // value is only a manual override / last resort.
  let ggselCategoryId = "";
  try {
    ggselCategoryId = await mp.ggselResolveCategoryId(task.game);
  } catch {
    ggselCategoryId = "";
  }
  if (!ggselCategoryId) ggselCategoryId = String(af.ggselCategoryId || "");
  // ZeusX only joins the split when the owner has it switched on AND the
  // game has a ZeusX category mapped.
  let zeusxEnabled = false;
  if (af.zeusxAuto) {
    zeusxEnabled =
      zeusxGameMapped(af, task.game) ||
      !!(await mp.zeusxResolveCategory(task.game).catch(() => null));
  }
  // Eldorado needs no per-game mapping: its Twitch Drops category takes every
  // game, with anything outside its 13-value list going under "Other".
  const eldoradoEnabled = !!af.eldoradoAuto;
  // PlayerAuctions DOES need a per-game check: a drops bundle is filed under
  // the game's own Items category, and only 149 of its ~400 games accept Item
  // offers (Rainbow Six, Apex, Rocket League, Dead by Daylight and The Finals
  // are account-only there).
  const paEnabled =
    !!af.playerauctionsAuto && (await playerauctionsGameEnabled(task.game));
  // G2G is gated like PlayerAuctions, not like Eldorado: an offer is filed
  // under the game's own brand and there is no catch-all bucket, so a game
  // with no hand-checked brand must never take a share of the accounts —
  // it would burn them on a publish that is guaranteed to throw.
  // ...and a game can have a minimum bundle size there (autoFarm.g2gMinItems):
  // a bundle under it takes no share, so its accounts go to the other markets.
  const g2gTooSmall = g2gBundleTooSmall(task.game, items);
  const g2gEnabled =
    !!af.g2gAuto && !!brandForGame(task.game) && !g2gTooSmall;
  const marketOrder = ["gameflip"];
  if (platiEnabled) marketOrder.push("plati");
  if (ggselCategoryId && ggselTakesNewStock(af)) marketOrder.push("ggsel");
  if (zeusxEnabled) marketOrder.push("zeusx");
  if (eldoradoEnabled) marketOrder.push("eldorado");
  if (paEnabled) marketOrder.push("playerauctions");
  if (g2gEnabled) marketOrder.push("g2g");
  const shares = {
    gameflip: [],
    plati: [],
    ggsel: [],
    zeusx: [],
    eldorado: [],
    playerauctions: [],
    g2g: [],
  };
  dealShares(accounts, marketOrder, shares, await gameflipCodeHeldLogins());

  // The DropSet makes the listing part of the normal machinery: the relist
  // chain, the Shop and the drop archive all understand sets.
  const set = await DropSet.create({
    name: task.game + " — " + (task.campaignName || task.campaignId),
    note: "Auto-farmed Twitch drops (" + (task.campaignName || task.game) + ")",
    items: items.map(({ itemKey, name, game, image, qty: q }) => ({
      itemKey,
      name,
      game,
      image,
      qty: q,
    })),
    price,
    // The floor the Gameflip relist chain prices against. A relist inherits
    // its predecessor's price verbatim and nothing else corrects it, so a
    // chain born without a floor could drift below the researched price
    // forever (Halo listed at $1.02 beside its $1.50 twin). 1,382 of 1,385
    // sets on prod had none. The derived price IS the floor.
    minPriceUsd: price,
    listed: false,
    custom: true,
    coverGame: task.game,
  });

  const img = await buildClaimedCover(set);
  const gfAccounts = shares.gameflip;
  let published;
  const plati = { externalId: "", url: "", qty: 0, error: "" };
  const ggsel = { externalId: "", url: "", qty: 0, error: "" };
  const zeusx = { externalId: "", url: "", qty: 0, error: "" };
  const eldorado = { externalId: "", url: "", qty: 0, error: "" };
  const playerauctions = { externalId: "", url: "", qty: 0, error: "" };
  const g2g = { externalId: "", url: "", qty: 0, error: "" };
  try {
    const gfDeliver = await reserveOneForDelivery(gfAccounts, set, GF_CLAIM_TAG);
    if (!gfDeliver) {
      await DropSet.deleteOne({ _id: set._id }).catch(() => {});
      throw new Error(
        "Auto-list " +
          task.game +
          (gfAccounts.length
            ? ": no account still held the full bundle unclaimed at publish time"
            : ": every account holding the full bundle was already sold on " +
              "Gameflip, which refuses the same login twice — nothing to anchor the listing"),
      );
    }
    // reserve → publish → (on throw) release the gameflip unit AND delete the
    // now-empty set (mirrors the no-deliver path above) so a failed publish
    // strands neither the account's drops nor an orphan DropSet.
    published = await withReservationRollback(
      gfDeliver,
      set,
      () =>
        mp
          .gameflipPublish({
            title,
            description,
            priceUsd: price,
            imagePath: img,
            autoDeliverCode: gameflipDeliveryCode(
              gfDeliver.login,
              gfDeliver.password,
            ),
          })
          .catch((e) => {
            // A holder the DB cannot name: the next deal skips this account.
            noteIfCodeRefused(gfDeliver.login, e);
            throw e;
          }),
      {
        release: async (acct, s) => {
          await releaseReservedForSet(acct, s);
          await DropSet.deleteOne({ _id: s._id }).catch(() => {});
        },
      },
    );

    // ---- Plati (Digiseller): same flow as the manual Shop route — create
    // the product in the configured cataloguer category, attach one delivery
    // code per account, upload the cover. A Plati failure never rolls back
    // the Gameflip listing; it is recorded and retried by hand if needed.
    if (platiEnabled && shares.plati.length) {
      try {
        const r = await publishPlatiShare({
          set,
          title,
          description: descriptions.digiseller,
          price,
          img,
          accounts: shares.plati,
          categoryId: af.platiCategoryId,
        });
        plati.externalId = r.externalId;
        plati.url = r.url;
        plati.qty = r.qty;
      } catch (err) {
        plati.error = err.message;
      }
    } else if (!platiEnabled) {
      plati.error = platiOffReason(af);
    } else {
      plati.error = "no spare account for this market yet";
    }

    // ---- GGSel: publish with autoselling + one product line per account,
    // in the configured category (or the one copied from the newest live
    // offer). Same isolation: failures are recorded, not fatal.
    if (ggselCategoryId && shares.ggsel.length) {
      try {
        const r = await publishGgselShare({
          set,
          title,
          description: descriptions.ggsel,
          price,
          img,
          accounts: shares.ggsel,
          categoryId: ggselCategoryId,
        });
        ggsel.externalId = r.externalId;
        ggsel.url = r.url;
        ggsel.qty = r.qty;
      } catch (err) {
        ggsel.error = err.message;
      }
    } else if (!ggselTakesNewStock(af)) {
      ggsel.error = "GGSel is switched off in auto-farm settings";
    } else if (!ggselCategoryId) {
      ggsel.error =
        "no GGSel category found for " +
        task.game +
        " (set an override in auto-farm settings)";
    } else {
      ggsel.error = "no spare account for this market yet";
    }

    // ---- ZeusX: coordinated offer for its share (see publishZeusxShare).
    if (zeusxEnabled && shares.zeusx.length) {
      try {
        const r = await publishZeusxShare({
          set,
          title,
          description: descriptions.zeusx,
          price,
          img,
          accounts: shares.zeusx,
          game: task.game,
        });
        zeusx.externalId = r.externalId;
        zeusx.url = r.url;
        zeusx.qty = r.qty;
      } catch (err) {
        zeusx.error = err.message;
      }
    } else if (!af.zeusxAuto) {
      zeusx.error = "ZeusX auto-listing is switched off";
    } else if (!zeusxEnabled) {
      zeusx.error = "no ZeusX category for " + task.game;
    } else {
      zeusx.error = "no spare account for this market yet";
    }

    if (eldoradoEnabled && shares.eldorado.length) {
      try {
        const r = await publishEldoradoShare({
          set,
          title,
          description: descriptions.eldorado,
          price,
          img,
          accounts: shares.eldorado,
          game: task.game,
        });
        eldorado.externalId = r.externalId;
        eldorado.url = r.url;
        eldorado.qty = r.qty;
      } catch (err) {
        eldorado.error = err.message;
      }
    } else if (!af.eldoradoAuto) {
      eldorado.error = "Eldorado auto-listing is switched off";
    } else {
      eldorado.error = "no spare account for this market yet";
    }

    if (paEnabled && shares.playerauctions.length) {
      try {
        const r = await publishPlayerAuctionsShare({
          set,
          title,
          description: descriptions.playerauctions,
          price,
          img,
          accounts: shares.playerauctions,
          game: task.game,
        });
        playerauctions.externalId = r.externalId;
        playerauctions.url = r.url;
        playerauctions.qty = r.qty;
      } catch (err) {
        playerauctions.error = err.message;
      }
    } else if (!af.playerauctionsAuto) {
      playerauctions.error = "PlayerAuctions auto-listing is switched off";
    } else if (!paEnabled) {
      playerauctions.error =
        "PlayerAuctions has no Item category for " + task.game;
    } else {
      playerauctions.error = "no spare account for this market yet";
    }

    if (g2gEnabled && shares.g2g.length) {
      try {
        const r = await publishG2gShare({
          set,
          title,
          description: descriptions.g2g,
          price,
          accounts: shares.g2g,
          game: task.game,
        });
        g2g.externalId = r.externalId;
        g2g.url = r.url;
        g2g.qty = r.qty;
      } catch (err) {
        g2g.error = err.message;
      }
    } else if (!af.g2gAuto) {
      g2g.error = "G2G auto-listing is switched off";
    } else if (g2gTooSmall) {
      g2g.error = g2gTooSmall;
    } else if (!g2gEnabled) {
      g2g.error = "no G2G brand for " + task.game;
    } else {
      g2g.error = "no spare account for this market yet";
    }
  } finally {
    if (img) await fsp.unlink(img).catch(() => {});
  }

  await MarketplaceListing.create({
    set: set._id,
    marketplace: "gameflip",
    externalId: published.externalId,
    url: published.url || "",
    title,
    description,
    price,
    status: "active",
    origin: "auto",
    autoDeliver: true,
    accountLogin: gfAccounts.map((a) => a.login).join(", "),
    // First unit is the pool account itself; the rest of Gameflip's SHARE
    // relists through the farmed-archive chain. Accounts given to Plati and
    // GGSel are excluded — they sell on those platforms. Held-back units
    // join qtyRemaining after the event ends, at the post-event price.
    qtyRemaining: Math.max(0, gfAccounts.length - 1),
  });

  task.listing = {
    setId: String(set._id),
    externalId: published.externalId,
    url: published.url || "",
    title,
    price,
    qty: gfAccounts.length,
    heldBack: split.holdBack,
    plati,
    ggsel,
    zeusx,
    eldorado,
    playerauctions,
    g2g,
    listedAt: new Date(),
    repricedAt: null,
    postEvent: false,
    error: "",
  };
  await task.save();
  return { listed: task.listing };
}

/* --------------------------- stacked-bundle listing ---------------------- */

// Price for a stacked (multi-event) bundle. Anchored to the CURRENT event's
// market price (derivePrice already undercuts live competition) with only a
// modest premium for the extra items — competitors sell stacked accounts
// cheap, so summing bundle prices would price ours out of the market. The
// premium is +25%, capped at +$1.00, and never above the two bundles' prices
// combined. Read once at publish time, so it cannot compound tick over tick.
const STACK_PREMIUM = 1.25;
const STACK_PREMIUM_MAX_ADD = 1.0;
function stackedBundlePrice(basePrice, priorPrice) {
  const base = Number(basePrice) > 0 ? Number(basePrice) : 1.0;
  const prior = Number(priorPrice) > 0 ? Number(priorPrice) : 0;
  let bumped = Math.min(base * STACK_PREMIUM, base + STACK_PREMIUM_MAX_ADD);
  if (prior > 0) bumped = Math.min(bumped, base + prior);
  return Math.max(base, round25(bumped));
}

/* ------------------------- shared bundle publisher ----------------------- */

// Publish one already-decided second listing for a task (an EVENT bundle or
// the older cross-event stack) and record it on `task.stackListing`.
//
// Extracted so both callers publish through the exact same path: the market
// split, the Gameflip reservation and its rollback, the Plati/GGSel shares and
// the bookkeeping row are all behaviour that was already load-bearing here and
// must not fork. The caller owns everything ABOVE this line — which items, what
// title, what price, and which accounts back them.
async function publishStackedListing({
  task,
  set,
  title,
  descriptions,
  price,
  accounts,
  split,
}) {
  const description = descriptions.gameflip;
  // Same market split as the solo flow: Gameflip first, then Plati, then GGSel.
  const af = settings.getAutoFarm();
  const platiEnabled = platiTakesNewStock(af);
  let ggselCategoryId = "";
  try {
    ggselCategoryId = await mp.ggselResolveCategoryId(task.game);
  } catch {
    ggselCategoryId = "";
  }
  if (!ggselCategoryId) ggselCategoryId = String(af.ggselCategoryId || "");
  const marketOrder = ["gameflip"];
  if (platiEnabled) marketOrder.push("plati");
  if (ggselCategoryId && ggselTakesNewStock(af)) marketOrder.push("ggsel");
  const shares = { gameflip: [], plati: [], ggsel: [] };
  dealShares(accounts, marketOrder, shares, await gameflipCodeHeldLogins());

  const img = await buildClaimedCover(set);
  const gfAccounts = shares.gameflip;
  let published;
  const plati = { externalId: "", url: "", qty: 0, error: "" };
  const ggsel = { externalId: "", url: "", qty: 0, error: "" };
  try {
    const gfDeliver = await reserveOneForDelivery(gfAccounts, set, GF_CLAIM_TAG);
    if (!gfDeliver) {
      await DropSet.deleteOne({ _id: set._id }).catch(() => {});
      return {
        skipped: gfAccounts.length
          ? "stack holder lost the race at publish time"
          : "every stack holder was already sold on Gameflip, which refuses the same login twice",
        waiting: true,
      };
    }
    published = await withReservationRollback(
      gfDeliver,
      set,
      () =>
        mp
          .gameflipPublish({
            title,
            description,
            priceUsd: price,
            imagePath: img,
            autoDeliverCode: gameflipDeliveryCode(
              gfDeliver.login,
              gfDeliver.password,
            ),
          })
          .catch((e) => {
            // A holder the DB cannot name: the next deal skips this account.
            noteIfCodeRefused(gfDeliver.login, e);
            throw e;
          }),
      {
        release: async (acct, s) => {
          await releaseReservedForSet(acct, s);
          await DropSet.deleteOne({ _id: s._id }).catch(() => {});
        },
      },
    );

    if (platiEnabled && shares.plati.length) {
      try {
        const r = await publishPlatiShare({
          set,
          title,
          description: descriptions.digiseller,
          price,
          img,
          accounts: shares.plati,
          categoryId: af.platiCategoryId,
        });
        plati.externalId = r.externalId;
        plati.url = r.url;
        plati.qty = r.qty;
      } catch (err) {
        plati.error = err.message;
      }
    } else if (!platiEnabled) {
      plati.error = platiOffReason(af);
    } else {
      plati.error = "no spare account for this market yet";
    }

    if (ggselCategoryId && shares.ggsel.length) {
      try {
        const r = await publishGgselShare({
          set,
          title,
          description: descriptions.ggsel,
          price,
          img,
          accounts: shares.ggsel,
          categoryId: ggselCategoryId,
        });
        ggsel.externalId = r.externalId;
        ggsel.url = r.url;
        ggsel.qty = r.qty;
      } catch (err) {
        ggsel.error = err.message;
      }
    } else if (!ggselTakesNewStock(af)) {
      ggsel.error = "GGSel is switched off in auto-farm settings";
    } else if (!ggselCategoryId) {
      ggsel.error =
        "no GGSel category found for " +
        task.game +
        " (set an override in auto-farm settings)";
    } else {
      ggsel.error = "no spare account for this market yet";
    }
  } finally {
    if (img) await fsp.unlink(img).catch(() => {});
  }

  await MarketplaceListing.create({
    set: set._id,
    marketplace: "gameflip",
    externalId: published.externalId,
    url: published.url || "",
    title,
    description,
    price,
    status: "active",
    origin: "auto",
    autoDeliver: true,
    accountLogin: gfAccounts.map((a) => a.login).join(", "),
    qtyRemaining: Math.max(0, gfAccounts.length - 1),
  });

  task.stackListing = {
    setId: String(set._id),
    externalId: published.externalId,
    url: published.url || "",
    title,
    price,
    qty: gfAccounts.length,
    heldBack: split.holdBack,
    plati,
    ggsel,
    listedAt: new Date(),
    error: "",
  };
  await task.save();
  return { listed: task.stackListing };
}

/* ---------------------------- event bundles ------------------------------ */

// Plans describe a whole GAME and change only when a task or a campaign does,
// so a sweep of fifty tasks must not rebuild them fifty times (four queries
// each, on a shared-tier Atlas that bills bytes returned). One short-lived
// cache per game, kept well under the sweep interval so a newly farmed wave is
// picked up on the next tick rather than the next restart.
const BUNDLE_PLAN_TTL_MS = 5 * 60 * 1000;
const bundlePlanCache = new Map(); // normalised game -> { at, plans }

// "Nobody holds this bundle yet" is the NORMAL answer, and it is the expensive
// one: measured on prod 2026-09-08, 15 of 16 planned bundles had zero holders
// because their waves were farmed by different accounts, and each of those
// verdicts costs a DropLog aggregation. Every wave's task is swept, so without
// this the same verdict is recomputed several times a tick, forever. Keyed by
// the bundle's item signature, so the moment the bundle changes the cache
// entry stops matching and a fresh answer is computed.
const BUNDLE_WAIT_TTL_MS = 10 * 60 * 1000;
const bundleWaitCache = new Map(); // eventKey|signature -> at

async function eventBundlePlans(game, { fresh = false } = {}) {
  const key = settings.normGameName(game);
  const hit = bundlePlanCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < BUNDLE_PLAN_TTL_MS)
    return hit.plans;
  const plans = await autoFarmBundles.plansForGame(game);
  bundlePlanCache.set(key, { at: Date.now(), plans });
  return plans;
}

// Publish this task's EVENT as one bundle: every wave of it the auto-farm has
// actually farmed, merged, titled as the event, priced on evidence.
//
// Returns null when the task belongs to no multi-wave event — that is the
// signal for listStackedBundle to fall back to its older cross-event stack.
// Any other return value (published, dry-run or a reasoned skip) is final.
// Two publishers can reach the same event: the auto-farmer's stacked-bundle
// sweep (once per active task) and this module's own event-bundle sweep. The
// duplicate guard below is a read of the live rows followed by a write, so two
// callers can sit inside that window at once and both publish. Same process,
// so a Set is enough — and far cheaper than discovering the duplicate on a
// marketplace, where taking one back is a manual delist.
const eventBundleInFlight = new Set();

/**
 * Publish this task's EVENT as one bundle.
 *
 * `plan` may be passed by a caller that already computed it (the sweep does),
 * which also removes the second source of truth: without it the sweep decides
 * on a freshly computed plan and then publishes against a separately cached
 * one.
 *
 * Returns null when the task belongs to no multi-wave event — the signal for
 * listStackedBundle to fall back to its older cross-event stack. Any other
 * return value is final.
 */
async function listEventBundle(task, { dryRun = false, plan = null } = {}) {
  let resolved = plan;
  if (!resolved) {
    resolved = autoFarmBundles.planForTask(
      task,
      await eventBundlePlans(task.game),
    );
  }
  if (!resolved) return null;
  if (eventBundleInFlight.has(resolved.key)) {
    return {
      skipped: "another pass is already publishing this event",
      waiting: true,
    };
  }
  eventBundleInFlight.add(resolved.key);
  try {
    return await publishEventBundleFor(task, resolved, dryRun);
  } finally {
    eventBundleInFlight.delete(resolved.key);
  }
}

async function publishEventBundleFor(task, plan, dryRun) {
  // No new bundle for a game kept out of the auto-lister; this is also the
  // door the event-bundle sweep comes through.
  if (autoListSkippedFor(task.game, settings.getAutoFarm())) {
    return { skipped: "game is kept out of the auto-lister" };
  }
  // The bundle has to be strictly bigger than what this event ALREADY sells,
  // or it is the same listing published twice.
  //
  // Measured against the biggest of the event's own solo sets, not the owner
  // task's alone: any of the event's tasks may be chosen as the owner, and
  // comparing against whichever one happened to be picked made the verdict
  // depend on that arbitrary choice. onCampaignEnded also grows a solo set to
  // the sibling union, so one wave's listing frequently already advertises the
  // whole event — which is exactly the duplicate this refuses to publish.
  let soloCount = 0;
  try {
    const siblings = await AutoFarmTask.find(
      { _id: { $in: plan.taskIds } },
      { "listing.setId": 1 },
    ).lean();
    const setIds = [
      ...new Set(
        siblings
          .map((t) => String((t.listing && t.listing.setId) || ""))
          .filter(Boolean),
      ),
    ];
    if (setIds.length) {
      const sets = await DropSet.find(
        { _id: { $in: setIds } },
        { items: 1 },
      ).lean();
      for (const set of sets) {
        soloCount = Math.max(soloCount, ((set && set.items) || []).length);
      }
    }
  } catch {
    soloCount = 0;
  }
  if (plan.items.length <= soloCount) {
    return {
      skipped:
        "the event bundle adds nothing over this event's own listings (" +
        plan.items.length +
        " vs " +
        soloCount +
        " items)",
    };
  }

  // One live bundle per event. Every wave's task is swept, so without this the
  // same event would be published once per wave — the duplicate-set sprawl
  // that had three Halo sets competing over one pool of accounts.
  const live = await autoFarmBundles.liveBundleForEvent(plan.key);
  if (live) {
    return {
      skipped:
        '"' +
        plan.eventName +
        '" is already selling as a bundle (' +
        live.marketplace +
        " " +
        live.externalId +
        ")",
    };
  }

  const waitKey = plan.key + "|" + plan.signature;
  const waitedAt = bundleWaitCache.get(waitKey);
  if (waitedAt && Date.now() - waitedAt < BUNDLE_WAIT_TTL_MS) {
    return {
      skipped:
        "still waiting for an account that holds the whole " +
        plan.eventName +
        " bundle",
      waiting: true,
    };
  }

  // Only accounts that provably hold EVERY item at the promised copy count,
  // unconnected, unsold, and not already on a live listing — so the bundle can
  // never take stock the wave listings are selling.
  const eligible = await pickDeliveryAccounts(
    { assignedAccounts: plan.logins },
    plan.logins.length,
    plan.items,
  );
  if (!eligible.length) {
    bundleWaitCache.set(waitKey, Date.now());
    return {
      skipped:
        "no free account holds the whole " + plan.eventName + " bundle yet",
      waiting: true,
    };
  }
  bundleWaitCache.delete(waitKey);
  // Half now, half kept back: the next wave of the event bundles on top of it.
  const split = computeSplit(eligible.length);
  const accounts = eligible.slice(0, split.listNow);

  const research = await MarketResearch.findOne({ game: task.game }).lean();
  const soldFloorUsd = await autoFarmBundles.soldFloorForEvent(plan.key);
  const priced = await autoFarmBundles.priceBundle({
    plan,
    game: task.game,
    marketplace: "gameflip",
    research,
    soldFloorUsd,
  });
  // The shared engine, not derivePrice: this bundle's size, its completeness
  // and what it has already sold for are all inputs, and derivePrice has none
  // of them (it also anchors on gameflip.lowest, which is often our own row).
  // If the engine is unavailable the old stacked price still applies — a
  // bundle is never published at an invented number.
  const price =
    priced && Number(priced.price) > 0
      ? Number(priced.price)
      : stackedBundlePrice(derivePrice(research), soldFloorUsd);

  const title = autoFarmBundles.bundleTitleFor(plan);
  const describe = (marketplace) =>
    buildDescription({
      game: task.game,
      items: plan.items,
      campaignName: plan.eventName,
      postEvent: false,
      marketplace,
      extraLines: autoFarmBundles.bundleDescriptionLinesFor(plan, marketplace),
    });
  const descriptions = {
    gameflip: describe("gameflip"),
    digiseller: describe("digiseller"),
    ggsel: describe("ggsel"),
  };

  if (dryRun) {
    return {
      wouldList: {
        title,
        price,
        qty: accounts.length,
        items: plan.items.length,
        event: plan.eventName,
        waves: plan.labels,
        full: plan.full,
        priceBasis: (priced && priced.basis) || "fallback",
      },
    };
  }

  const set = await DropSet.create({
    name: autoFarmBundles.bundleSetName(plan),
    note: autoFarmBundles.bundleSetNote(plan),
    items: plan.items.map(({ itemKey, name, game, image, qty }) => ({
      itemKey,
      name,
      game,
      image: image || "",
      qty,
    })),
    price,
    minPriceUsd: price,
    listed: false,
    custom: true,
    coverGame: task.game,
    sourceType: autoFarmBundles.SOURCE_TYPE,
    sourceEventKey: plan.key,
    sourceEventName: plan.eventName,
    sourceCampaignIds: plan.campaignIds,
    // Stock stays inside the accounts the auto-farmer assigned to this event's
    // waves. Without the scope, a relist would resolve delivery against the
    // whole archive and could hand out an account no task here ever farmed.
    accountScopeLogins: plan.logins,
  });

  const out = await publishStackedListing({
    task,
    set,
    title,
    descriptions,
    price,
    accounts,
    split,
  });
  // The plan is stale the moment a bundle publishes (those accounts are now on
  // a live listing), so the next task of this game re-reads rather than
  // re-publishing against a cached view.
  bundlePlanCache.delete(settings.normGameName(task.game));
  return out;
}

// Publish a SECOND listing for a task whose accounts were reused across this
// game's earlier campaigns: those accounts hold every prior bundle PLUS the
// current one, so the stack sells as its own combined-bundle listing at a
// combined price — while the task's main listing keeps selling the current
// event solo from its other accounts.
//
// Only accounts that verifiably hold EVERY item of the combined stack qualify
// (the same holdings gate the solo listing uses), and pickDeliveryAccounts
// already excludes anything attached to a live listing — so the stack is fed
// exactly by the reused/held-back accounts, never by stock the solo listing
// (or any other listing) is selling. Half of the qualifying stack is listed
// now; the rest stays unlisted so the NEXT event can stack on top of it again.
async function listStackedBundle(taskId, { dryRun = false } = {}) {
  const task = await AutoFarmTask.findById(taskId);
  if (!task) return { skipped: "task not found" };
  if (task.stackListing && task.stackListing.externalId) {
    return { skipped: "already listed" };
  }
  // The solo listing goes first — it anchors the current event's stock split.
  if (!task.listing || !task.listing.externalId) {
    return { skipped: "no solo listing yet" };
  }
  // No new bundle for a game kept out of the auto-lister, even when its solo
  // listing went up before the game joined the list.
  if (autoListSkippedFor(task.game, settings.getAutoFarm())) {
    return { skipped: "game is kept out of the auto-lister" };
  }

  // Event bundles come first. A game's campaigns are WAVES of an event, and
  // "Week 1 + Finals, complete" is a product; "this campaign plus every other
  // campaign this game ever ran" is not, which is why the union below is
  // usually refused by the holdings gate. Only a task belonging to no
  // multi-wave event falls through to it.
  if (settings.getAutoFarm().autoFarmEventBundles !== false) {
    try {
      const bundled = await listEventBundle(task, { dryRun });
      if (bundled) return bundled;
    } catch (e) {
      console.error("autoLister event bundle failed:", e.message);
    }
  }

  // Prior bundles: every OTHER auto-farm set this game has published.
  const siblings = await AutoFarmTask.find(
    {
      game: task.game,
      _id: { $ne: task._id },
      "listing.setId": { $nin: ["", null] },
    },
    { "listing.setId": 1 },
  ).lean();
  const setIds = [
    ...new Set(
      siblings.map((t) => t.listing && t.listing.setId).filter(Boolean),
    ),
  ];
  if (!setIds.length) return { skipped: "no prior campaign bundles" };
  const priorSets = await DropSet.find({ _id: { $in: setIds } }).lean();
  if (!priorSets.length) return { skipped: "prior sets gone" };

  const current = await campaignItems(
    task.campaignId,
    task.game,
    task.campaignName,
  );
  const items = stackItems([...priorSets, { items: current }]);
  // The stack must actually be BIGGER than the solo bundle, or it's the same
  // listing twice.
  if (items.length <= current.length) {
    return { skipped: "nothing extra to stack" };
  }

  const research = await MarketResearch.findOne({ game: task.game }).lean();
  const priorPrice = priorSets.reduce(
    (m, s) => Math.max(m, Number(s.price) || 0),
    0,
  );
  const price = stackedBundlePrice(derivePrice(research), priorPrice);
  const title = buildTitle({
    game: task.game,
    items,
    campaignName: task.campaignName,
  });
  const descriptions = {
    gameflip: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "gameflip",
    }),
    digiseller: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "digiseller",
    }),
    ggsel: buildDescription({
      game: task.game,
      items,
      campaignName: task.campaignName,
      postEvent: false,
      marketplace: "ggsel",
    }),
  };

  // Candidate accounts: everything this GAME's auto-farm tasks ever assigned
  // (the previous events' held-back stash lives on older tasks, not this one),
  // minus anything currently assigned to a DIFFERENT game's live plan (its
  // solo listing counts on those accounts). Deliberately never the manual
  // fleet — that stash is the owner's to sell by hand.
  const gameTasks = await AutoFarmTask.find(
    { game: task.game },
    { assignedAccounts: 1 },
  ).lean();
  const candidates = new Set();
  for (const t of gameTasks) {
    for (const u of t.assignedAccounts || []) {
      const k = String(u).toLowerCase();
      if (k) candidates.add(k);
    }
  }
  for (const t of await AutoFarmTask.find(
    { game: { $ne: task.game }, status: { $in: ["active", "planned"] } },
    { assignedAccounts: 1 },
  ).lean()) {
    for (const u of t.assignedAccounts || []) {
      candidates.delete(String(u).toLowerCase());
    }
  }
  if (!candidates.size) return { skipped: "no candidate accounts" };

  // Everyone who provably holds the WHOLE stack and isn't already on a live
  // listing. List half, keep half for the next event's stack.
  const eligible = await pickDeliveryAccounts(
    { assignedAccounts: [...candidates] },
    candidates.size,
    items,
  );
  if (!eligible.length) {
    return {
      skipped: "no free account holds the full stack yet",
      waiting: true,
    };
  }
  const split = computeSplit(eligible.length);
  const accounts = eligible.slice(0, split.listNow);

  if (dryRun) {
    return {
      wouldList: { title, price, qty: accounts.length, items: items.length },
    };
  }

  const set = await DropSet.create({
    name:
      task.game +
      " — stacked bundle (" +
      (task.campaignName || task.campaignId) +
      " + " +
      priorSets.length +
      " earlier event" +
      (priorSets.length === 1 ? "" : "s") +
      ")",
    note:
      "Auto-farmed Twitch drops, stacked across campaigns (" + task.game + ")",
    items: items.map(({ itemKey, name, game, image, qty: q }) => ({
      itemKey,
      name,
      game,
      image,
      qty: q,
    })),
    price,
    minPriceUsd: price,
    listed: false,
    custom: true,
    coverGame: task.game,
  });

  return publishStackedListing({
    task,
    set,
    title,
    descriptions,
    price,
    accounts,
    split,
  });
}

/* --------------------- event-bundle sweep (its own trigger) -------------- */

// The stacked-bundle sweep in utils/autoFarmer.js reads ACTIVE tasks only, and
// an event's waves are almost always COMPLETED by the time the whole event is
// worth selling as one bundle. Measured on prod 2026-09-08: all 12 games with a
// bundle were backed ENTIRELY by completed tasks, and only one of them had any
// stackable active task at all — so riding on that sweep, the bundler would
// essentially never fire. This is the bundler's own trigger, and the only
// thing here that reaches completed work.
//
// Deliberately conservative: it publishes at most a few bundles per pass, only
// ones no live row already sells, only where an account provably holds the
// whole bundle, and never while the auto-farm is disabled or in dry run.
const EVENT_BUNDLE_TICK_MS = 20 * 60 * 1000;
const EVENT_BUNDLE_FIRST_TICK_MS = 5 * 60 * 1000;
const EVENT_BUNDLE_MAX_PER_PASS = 3;
let eventBundleStarted = false;

// The task a bundle is recorded on. Any of the event's own tasks is truthful —
// they all farmed a wave of it — so prefer one still active, then the most
// recently touched. A task already carrying a stackListing is skipped rather
// than overwritten: that field is the record of a listing it already published.
async function ownerTaskForPlan(plan) {
  const tasks = await AutoFarmTask.find({ _id: { $in: plan.taskIds } });
  const free = tasks.filter(
    (t) => !(t.stackListing && t.stackListing.externalId),
  );
  if (!free.length) return null;
  free.sort(
    (a, b) =>
      (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) ||
      new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0),
  );
  return free[0];
}

async function publishReadyEventBundles({
  apply = true,
  max = EVENT_BUNDLE_MAX_PER_PASS,
} = {}) {
  const af = settings.getAutoFarm();
  if (!af.enabled) return { skipped: "auto-farm disabled", published: [] };
  if (af.autoFarmEventBundles === false) {
    return { skipped: "event bundles turned off", published: [] };
  }
  // The auto-farm's global dry run means "decide, but change nothing".
  if (af.dryRun) apply = false;

  const byGame = await autoFarmBundles.plansForAllGames();
  const plans = [...byGame.values()].flat();
  const out = {
    plans: plans.length,
    published: [],
    skipped: [],
    dryRun: !apply,
  };
  if (!plans.length) return out;

  // Complete events first: they are the ones that carry the full-event price.
  plans.sort(
    (a, b) =>
      Number(b.full) - Number(a.full) || b.items.length - a.items.length,
  );
  const live = await autoFarmBundles.liveBundlesForEvents(
    plans.map((p) => p.key),
  );

  for (const plan of plans) {
    if (out.published.length >= max) break;
    if (live.has(plan.key)) {
      out.skipped.push({ event: plan.eventName, why: "already selling" });
      continue;
    }
    const task = await ownerTaskForPlan(plan);
    if (!task) {
      out.skipped.push({
        event: plan.eventName,
        why: "every task of this event already carries a bundle listing",
      });
      continue;
    }
    let r;
    try {
      r = await listEventBundle(task, { dryRun: !apply, plan });
    } catch (e) {
      console.error("event bundle " + plan.eventName + " failed:", e.message);
      out.skipped.push({ event: plan.eventName, why: "failed: " + e.message });
      continue;
    }
    if (r && r.listed) {
      out.published.push({
        game: task.game,
        event: plan.eventName,
        ...r.listed,
      });
      sendTelegram(
        "📦 Auto-listed EVENT bundle — " +
          task.game +
          "\n" +
          r.listed.title +
          "\n$" +
          r.listed.price +
          " · qty " +
          r.listed.qty +
          "\n" +
          (r.listed.url || ""),
      ).catch(() => {});
    } else if (r && r.wouldList) {
      out.published.push({
        game: task.game,
        event: plan.eventName,
        dryRun: true,
        ...r.wouldList,
      });
    } else {
      out.skipped.push({
        event: plan.eventName,
        why: (r && r.skipped) || "not part of a multi-wave event",
      });
    }
  }
  return out;
}

// Same shape as unclaimedAutoList.start(): re-arms in `finally`, so a thrown
// pass never kills the loop, and unref'd so it can never hold the process open.
function startEventBundleSweep() {
  if (eventBundleStarted) return;
  eventBundleStarted = true;
  const tick = async () => {
    try {
      const r = await publishReadyEventBundles({});
      if (r && r.published && r.published.length) {
        console.log(
          "event bundles: published " +
            r.published.length +
            " (" +
            r.published.map((p) => p.event).join(", ") +
            ")",
        );
      }
    } catch (e) {
      console.error("event bundle sweep error:", e.message);
    } finally {
      const t = setTimeout(tick, EVENT_BUNDLE_TICK_MS);
      if (t.unref) t.unref();
    }
  };
  const t = setTimeout(tick, EVENT_BUNDLE_FIRST_TICK_MS);
  if (t.unref) t.unref();
}

/* --------------------------- campaign end flow --------------------------- */

// Once the drop event ends the items can no longer be earned — supply is fixed.
// Two things happen to this task's listing:
//   1. +50% scarcity markup (the user-approved post-event repricing). The
//      TITLE is left alone — it reads the same before and after the event.
//   2. STACKING: auto-bots are reused across a game's campaigns, so the same
//      accounts hold drops from EVERY campaign farmed so far. The listing's
//      set is rebuilt as the union of all completed auto-farm sets for the
//      game, so the bundle (and its value) grows with each ended event.
const POST_EVENT_MARKUP = 1.5;

// The one rule that decides whether the auto-farmer is allowed to change a
// listing's price. Positive-only on purpose: only a row explicitly marked
// origin:"auto" is auto-farmed stock. Everything else is the owner's — listings
// made by hand from the Listings page, and rows that predate the field — and
// their prices are theirs to set, so an unknown row is never repriced.
function isAutoOwned(row) {
  return !!row && row.origin === "auto";
}

function stackItems(sets) {
  const out = [];
  const seen = new Set();
  for (const set of sets) {
    for (const i of set.items || []) {
      if (!i || !i.itemKey || seen.has(i.itemKey)) continue;
      seen.add(i.itemKey);
      out.push({
        itemKey: i.itemKey,
        name: i.name,
        game: i.game,
        image: i.image || "",
        qty: i.qty || 1,
      });
    }
  }
  return out;
}

// The load-bearing decision for onCampaignEnded's stacking gate (pure, exported
// for tests). Grow the advertised bundle from `current` to the sibling union
// `stacked` ONLY when the union is strictly bigger AND at least one account
// provably holds the WHOLE union (holderCount, from verifiedHoldersForItems).
//
// Growing past what any account holds is the bug this guards: delivery for the
// live row and every backlog relist resolves through availableAccountsForSet,
// which returns only accounts holding EVERY item — so an over-grown set makes
// the live row over-promise and every relist find no holder and stall. When no
// holder is there yet we keep `current`: the markup still applies to it, we just
// under-advertise honestly instead of advertising contents no account backs.
// Total function: `stacked` not bigger than `current` (fewer/equal, e.g. no
// siblings) also keeps `current` with no skip note.
function chooseStackItems(current, stacked, holderCount) {
  const cur = current || [];
  const stk = stacked || [];
  if (stk.length <= cur.length) return { items: cur, stackSkipped: "" };
  if (holderCount > 0) return { items: stk, stackSkipped: "" };
  return {
    items: cur,
    stackSkipped:
      "no assigned account holds the full stacked bundle yet — kept " +
      cur.length +
      " backed item(s) instead of advertising " +
      stk.length,
  };
}

// The scarcity markup: +50% on what this listing already charges.
//
// It used to sum EVERY past campaign price for the game and mark that up, on
// the theory that a stacked bundle is worth the sum of its campaigns. Two
// things made that produce nonsense. The item union is de-duplicated while the
// sum is not, so price grew with the number of campaigns a game had run even
// when the bundle did not: The Quinfall stacked to a SINGLE item and priced at
// $12.50. And each sibling's recorded price already includes its own markup
// once it has ended, so the markup compounded on itself every campaign.
//
// Basing it on the listing's own price is the literal reading of "+50%", cannot
// compound, and cannot outrun the bundle. Items still stack — the bundle really
// does grow — only its price stays tied to what the listing was actually
// selling for.
// How long a Gameflip relist may still be "pending" before the post-event markup
// stops waiting for it. Long enough for a chain to republish (the fulfiller
// retries on a 60s tick with backoff), short enough that a chain which is not
// being retried at all cannot hold a task in the retry queue indefinitely. A
// chain that IS being retried and keeps failing is bounded separately, by its
// attempt count — see the deferral in onCampaignEnded.
const POST_EVENT_RELIST_GRACE_MS = 24 * 60 * 60 * 1000;

// Hard ceiling on a post-event price — the same model-failure backstop as
// pricing.js `maxAbsoluteUsd`.
const POST_EVENT_MAX_USD = 25;

function postEventPrice(basePrice, { markup = POST_EVENT_MARKUP } = {}) {
  const base = Number(basePrice) > 0 ? Number(basePrice) : 1.0;
  return Math.max(0.75, round25(base * markup));
}

async function onCampaignEnded(taskId) {
  const task = await AutoFarmTask.findById(taskId);
  if (!task || !task.listing || !task.listing.externalId) {
    return { skipped: "no listing" };
  }
  if (task.listing.postEvent) return { skipped: "already repriced" };

  // Union of every completed auto-farm set for this game (incl. this one).
  const siblings = await AutoFarmTask.find({
    game: task.game,
    "listing.setId": { $ne: "" },
  }).lean();
  const setIds = [
    ...new Set(
      siblings.map((t) => t.listing && t.listing.setId).filter(Boolean),
    ),
  ];
  const sets = await DropSet.find({ _id: { $in: setIds } });
  const mySet = sets.find((x) => String(x._id) === task.listing.setId);
  if (!mySet) return { skipped: "set gone" };

  // What we'd grow the advertised bundle to: the de-duplicated union of every
  // completed sibling set for this game (incl. this one). But growing is only
  // safe when an account actually HOLDS that union — see the gate below.
  const stacked = stackItems(sets);
  const current = (mySet.items || []).map((i) => ({
    itemKey: i.itemKey,
    name: i.name,
    game: i.game,
    image: i.image || "",
    qty: i.qty || 1,
  }));

  // Re-verify holdings before stacking (bug fix). See chooseStackItems for the
  // full rationale: grow the advertised bundle to the sibling union ONLY when a
  // verified account holds the whole union, else keep the already-backed items.
  // The `if` is just a fetch guard — skip the aggregate when there's nothing to
  // grow. No pre-reservation here on purpose: the Gameflip relist chain reserves
  // each unit's account LAZILY at relist time (claimAccountForSet), so reserving
  // the union now would stamp soldAt on those holders, hide them from
  // availableAccountsForSet, and STARVE the very chain we're feeding.
  // onCampaignEnded reprices an already-baked live row and publishes no new
  // unit, so there is genuinely nothing to reserve.
  //
  // Residual (pre-existing, not fixed here): the ONE unit already baked into the
  // live Gameflip row was reserved for `current`; a grown bundle can over-list
  // that single already-live unit relative to what its baked account holds.
  // Fully fixing that needs a delist + republish with a union-holder's code — a
  // bigger, live-sale-path change tracked separately.
  let items = current;
  let stackSkipped = "";
  if (stacked.length > current.length) {
    const holders = await verifiedHoldersForItems(task, stacked);
    ({ items, stackSkipped } = chooseStackItems(
      current,
      stacked,
      holders.length,
    ));
    if (stackSkipped) {
      console.log("[onCampaignEnded] " + task.game + ": " + stackSkipped);
    }
  }
  // Base the markup on the price recorded ON THE TASK, not on the live row.
  // task.listing.price and postEvent are written together in the same save at
  // the end, so a retry after a partial failure recomputes from the identical
  // base — marking up the live row's (already raised) price would compound.
  const price = postEventPrice(task.listing.price);
  // Nothing here has ever sold above $4.50. A markup past the pricing engine's
  // own backstop means the stored base is already wrong; refuse it before it is
  // saved or pushed to Gameflip rather than publish it.
  if (price > POST_EVENT_MAX_USD) {
    throw new Error(
      "post-event price $" +
        price +
        " is over the $" +
        POST_EVENT_MAX_USD +
        " ceiling — task price " +
        task.listing.price +
        " looks corrupt",
    );
  }
  const title = buildTitle({
    game: task.game,
    items,
    campaignName: task.campaignName,
    postEvent: true,
  });
  const description = buildDescription({
    game: task.game,
    items,
    campaignName: task.campaignName,
    postEvent: true,
    marketplace: "gameflip",
  });
  const ggselDescription = buildDescription({
    game: task.game,
    items,
    campaignName: task.campaignName,
    postEvent: true,
    marketplace: "ggsel",
  });

  // Find the live Gameflip row by SET rather than by the id recorded on the
  // task: after the first sale the relist chain publishes a successor with a
  // brand-new external id, so the task's own id is stale and only the set still
  // identifies the live listing.
  //
  // origin:"auto" is the hard boundary on that widened lookup. The markup must
  // only ever move an auto-farmed price — anything the owner listed by hand is
  // their own stock at their own price and is never touched, even if it happens
  // to sit on the same drop set.
  const found = await MarketplaceListing.findOne({
    set: mySet._id,
    marketplace: "gameflip",
    status: "active",
    origin: "auto",
  });
  // Belt and braces: the query already excludes the owner's listings, but the
  // block below moves a real price on a real marketplace, so the rule is
  // re-checked here at the point of use rather than trusted from a filter that
  // a later refactor could widen.
  const row = isAutoOwned(found) ? found : null;
  const heldBack = Math.max(0, Number(task.listing.heldBack) || 0);

  // WAIT — and write NOTHING — while a relist is genuinely about to produce a row.
  //
  // "No ACTIVE row at this instant" is not the same as "no row will ever
  // exist". A Gameflip chain mid-relist has a `sold` row still owing units, and
  // a fresh listing lands moments later — marking the markup done in that window
  // loses the whole +50% scarcity price permanently, because the retry queue
  // will never look at the task again.
  //
  // So defer ONLY while a relist is genuinely pending, and only while it is
  // RECENT and NOT STUCK. Those two bounds are what preserve the drain: a chain
  // that never relists stops qualifying and the task leaves the queue exactly
  // as it does today.
  //
  // Recency alone is not a bound. Every failed relist re-saves the sold row,
  // and the fulfiller's backoff tops out at one retry per 12h — so a chain
  // nothing can fulfil ("out of stock") keeps its updatedAt inside the 24h
  // window for ever. The fulfiller already says when a chain has stopped being
  // "about to land": STUCK_ALERT_AT_ATTEMPT consecutive misses, ~75 minutes.
  //
  // And the wait must come before every write below. It used to sit at the end
  // and only withhold the postEvent flag, after the marked-up price had already
  // been saved on the task and the set — so each retry marked up the price the
  // previous retry had stored. One MARVEL Contest of Champions task whose chain
  // was out of stock (19 failed relists) compounded x1.5 a tick, 465 times,
  // from $1.75 to $1.5e82, and sent a Telegram notice for every one.
  let relistPending = false;
  if (!row) {
    const owed = await MarketplaceListing.findOne(
      {
        set: mySet._id,
        marketplace: "gameflip",
        origin: "auto",
        status: "sold",
        qtyRemaining: { $gt: 0 },
        updatedAt: {
          $gte: new Date(Date.now() - POST_EVENT_RELIST_GRACE_MS),
        },
        // $not/$gte rather than $lt: a row from before the counter existed has
        // no relistAttempts at all, and $lt would not match it.
        relistAttempts: { $not: { $gte: STUCK_ALERT_AT_ATTEMPT } },
      },
      { _id: 1 },
    )
      .lean()
      .catch(() => null);
    relistPending = !!owed;
  }
  if (relistPending) {
    return { skipped: "Gameflip relist pending — markup waits for the new row" };
  }

  // Persist the (possibly grown, possibly unchanged) items + the marked-up
  // price. When the gate above kept `current`, this is an items no-op plus a
  // price-only bump — the markup still applies to the already-backed bundle.
  mySet.items = items;
  mySet.price = price;
  await mySet.save();

  // Rebuild the cover from the stacked set so the Gameflip photo shows every
  // item in the grown bundle, not the pre-stack picture with items missing.
  // Best-effort: a failed image build falls back to the text/price-only reprice
  // rather than blocking the markup. Temp file is cleaned up after the reprice.
  if (row) {
    const stackedImg = await buildClaimedCover(mySet);
    try {
      await mp.gameflipReprice(row.externalId, {
        priceUsd: price,
        title,
        description,
        imagePath: stackedImg,
      });
      row.title = title;
      row.description = description;
      row.price = price;
      // Release the held-back accounts into the chain: they sell at the new
      // marked-up price — the whole point of saving them for after the event.
      row.qtyRemaining = (Number(row.qtyRemaining) || 0) + heldBack;
      await row.save();
    } finally {
      if (stackedImg) await fsp.unlink(stackedImg).catch(() => {});
    }
  }

  // Stacking regenerated title/description, but the reprice above only touched
  // the Gameflip row. The GGSel/Plati secondary rows for the same set kept
  // their pre-stack text, so they under-list the (now larger) bundle. Bring
  // them in line. origin:"auto" is the same hard owner-boundary the reprice
  // uses. Best-effort per row: a secondary hiccup must not undo the Gameflip
  // reprice or block the postEvent save.
  let secondaryUpdated = 0;
  const secondaryTextStale = [];
  const secondaries = await MarketplaceListing.find({
    set: mySet._id,
    origin: "auto",
    status: "active",
    marketplace: { $in: ["ggsel", "digiseller"] },
  });
  for (const s of secondaries) {
    if (s.marketplace === "ggsel") {
      try {
        // Text-only PATCH — omitting priceRub leaves the GGSel price untouched.
        await mp.ggselUpdateOffer(s.externalId, {
          title,
          description: ggselDescription,
        });
        s.title = title;
        s.description = ggselDescription;
        await s.save();
        secondaryUpdated++;
      } catch (e) {
        secondaryTextStale.push({
          marketplace: "ggsel",
          externalId: s.externalId,
          error: e.message,
        });
      }
    } else {
      // Digiseller has no edit-text API (publish/add-content/delist only), and
      // a republish would churn contentIds + the per-unit bookkeeping. The text
      // under-lists (content is correct — the account holds everything), so it
      // is left live and reported rather than republished.
      secondaryTextStale.push({
        marketplace: "digiseller",
        externalId: s.externalId,
        reason: "no edit-text API",
      });
    }
  }

  task.listing.title = title;
  task.listing.price = price;
  task.listing.repricedAt = new Date();
  // MARK IT DONE, in the same save as the marked-up price.
  //
  // Setting this even when no live row remains is DELIBERATE and must stay:
  // autoFarmer.repriceEndedTasks filters on exactly this flag, and the comment
  // there ("so this queue always drains rather than spinning on dead listings")
  // is the reason. Removing it would put the queue back to grinding on listings
  // that will never exist again. The one case that must NOT be marked done — a
  // relist still pending — returned above before anything was written.
  task.listing.postEvent = true;
  if (row && heldBack > 0) {
    task.listing.qty = (Number(task.listing.qty) || 0) + heldBack;
    task.listing.heldBack = 0;
  }
  await task.save();
  return {
    repriced: {
      title,
      price,
      items: items.length,
      live: !!row,
      released: row ? heldBack : 0,
      secondaryUpdated,
      secondaryTextStale,
      stackSkipped, // "" when grown to the full sibling union
    },
  };
}

module.exports = {
  // Exported so the no-claim guard on each is testable without driving a whole
  // auto-farm task through the lister.
  publishEldoradoShare,
  eldoradoTitleKey,
  eldoradoSameTitleOnSale,
  publishPlayerAuctionsShare,
  publishG2gShare,
  g2gBundleTooSmall,
  listActivatedTask,
  listStackedBundle,
  listEventBundle,
  publishEventBundleFor,
  publishReadyEventBundles,
  startEventBundleSweep,
  ownerTaskForPlan,
  eventBundlePlans,
  publishStackedListing,
  stackedBundlePrice,
  onCampaignEnded,
  refillMarkets,
  retryMissingSecondaries,
  eldoradoShareMissing,
  isAutoOwned,
  // The owner's no-auto-listing list (autoFarm.autoListSkipGames).
  autoListSkippedFor,
  autoListSkipNote,
  // exported for tests
  dealShares,
  platiTakesNewStock,
  ggselTakesNewStock,
  platiOffReason,
  listingIsLive,
  buildTitle,
  buildDescription,
  derivePrice,
  venuePrice,
  stackItems,
  chooseStackItems,
  postEventPrice,
  computeSplit,
  // holdings gate + placeholder guard (the wrong-content fix)
  normLabel,
  looksLikeTitlePlaceholder,
  resolveCampaignItems,
  campaignItems,
  // The code on the error campaignItems throws for a campaign whose every drop
  // is subscriber-only, and the remembered verdicts (tests reset them).
  SUB_ONLY_CAMPAIGN,
  _subOnlyCampaigns: subOnlyCampaigns,
  filterVerifiedHolders,
  // Additive export for the lane engine's drop checker
  // (utils/farm2/steps/verify.js). It reuses THIS holdings gate rather than
  // running its own aggregation, so "does this account really hold the bundle?"
  // has exactly one implementation across both engines. Read-only; no
  // behaviour change to any existing caller.
  verifiedHoldersForItems,
  // reserve→publish rollback (release stranded reservations on publish failure)
  withReservationRollback,
  // secondary-market publishing (used by ops scripts to rebuild bad products)
  publishPlatiShare,
  publishGgselShare,
  pickDeliveryAccounts,
};
