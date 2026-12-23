// Marketplace guardian: the background integrity checker + auto-feeder.
//
// Every pass does two jobs across all live auto-delivery listings:
//
// 1. AUTO-FEED — for quantity-based listings (Plati / GGSel) with a qtyTarget,
//    read how many units the platform still has and top the listing up with
//    freshly claimed farmed accounts when units sold, so stock never runs dry
//    while the server has accounts. (Gameflip is fed by its own relist chain.)
//
// 2. INTEGRITY CHECKS — find situations that would burn a buyer and surface
//    them as AuditFinding rows for human review (the Integrity tab):
//      - duplicate-account: the same account attached to 2+ active listings
//        (i.e. sellable on more than one platform at once)
//      - claim-mismatch: an account in a live listing that is no longer
//        reserved for that platform (released, or sold to someone else)
//      - redeemed-drops: an account in a live listing whose drops for that
//        set are already connected/redeemed
//      - dead-token: an account in a live listing whose Twitch token is
//        invalid (credentials likely changed — delivery may not work)
//    Findings are upserted by a stable dedupeKey and auto-resolve when the
//    underlying condition clears, so the tab always reflects reality.
const { isObjectIdOrHexString } = require("mongoose");
const AuditFinding = require("../models/AuditFinding");
const BotAccount = require("../models/BotAccount");
const DropLog = require("../models/DropLog");
const DropSet = require("../models/DropSet");
const MarketplaceListing = require("../models/MarketplaceListing");
const dsFulfiller = require("./digisellerFulfiller");
const ggFulfiller = require("./ggselFulfiller");
const mp = require("./marketplaces");
const { sendTelegram } = require("./telegram");
const accountState = require("./twitchAccountState");
const { recordListingSale, unitsSoldSince } = require("./saleLearning");

const CLAIM_TAGS = {
  ggsel: ggFulfiller.GG_CLAIM_TAG,
  digiseller: dsFulfiller.DS_CLAIM_TAG,
  gameflip: "gameflip",
};

// Last pass summary for the UI ("checking… found N").
let lastRun = null;
let running = false;

// Findings first raised during the current pass, and units auto-fed, collected
// so one pass sends at most one Telegram of each kind instead of a message per
// row. Reset at the start of every pass.
let freshFindings = [];
let freshFeeds = [];
// Auto-heal summary for the pass, so the digest can report what was repaired.
let freshHeals = null;

// Which claim tag holds this drop, or null when it is free. A drop the
// account never farmed has no row at all and is likewise unheld.
function reservedBy(log) {
  return log && log.soldAt ? log.soldToUsername || "" : null;
}

// Pure: how one attached account stands against the set its listing sells.
// `logs` maps itemKey -> that account's DropLog row; a key with no row is a
// drop the account never farmed. `tag` is the listing's claim tag.
//
// Both answers hinge on WHO holds each drop rather than on which marketplace
// the listing is on, because the same on-disk state means opposite things
// depending on ownership: drops redeemed while still reserved to this listing
// are a delivered sale, the very same drops redeemed under someone else's tag
// are a burned unit.
// An account can hold SEVERAL copies of the same drop, and reserving a unit
// only marks the copies it needs. Collapse each item's copies into one verdict
// that prefers the copy reserved for THIS listing, so a spare unreserved copy
// sitting next to a reserved one cannot make a properly reserved unit look
// released.
function summarizeDrops(rows, tag) {
  const out = new Map();
  for (const d of rows) {
    const s = out.get(d.itemKey) || {
      held: false,
      otherTag: "",
      otherSet: "",
      connected: false,
      connectedForeign: false,
      name: "",
    };
    const by = reservedBy(d);
    if (by === tag) s.held = true;
    else if (by && !s.otherTag) {
      s.otherTag = by;
      // WHICH product holds it decides what the owner has to do, so carry the
      // set id: a rival claim on the same set is two listings double-selling
      // one unit, while a claim from a different set means this set was edited
      // to include drops the account had already committed to another product.
      s.otherSet = String(d.soldSetId || "");
    }
    if (d.connected) {
      s.connected = true;
      if (by !== tag) s.connectedForeign = true;
      s.name = s.name || d.name || "item";
    }
    out.set(d.itemKey, s);
  }
  return out;
}

function classifyUnit(uniqKeys, drops) {
  const at = (k) => drops.get(k) || null;
  const held = uniqKeys.filter((k) => at(k) && at(k).held).length;
  let reservation = null;
  if (held !== uniqKeys.length) {
    const clash = uniqKeys
      .map((k) => (at(k) && !at(k).held ? at(k) : null))
      .find((s) => s && s.otherTag);
    const otherTag = clash ? clash.otherTag : "";
    reservation = {
      kind: otherTag ? "conflict" : held ? "partial" : "released",
      held,
      total: uniqKeys.length,
      otherSet: clash ? clash.otherSet : "",
      // Never farmed here, so no reservation can conjure it: the unit cannot
      // deliver what the listing advertises.
      absent: uniqKeys.filter((k) => !drops.has(k)).length,
      otherTag: otherTag || "",
    };
  }
  const conn = uniqKeys.map(at).filter((s) => s && s.connected);
  return {
    reservation,
    redeemed: conn.length
      ? {
          items: [...new Set(conn.map((s) => s.name || "item"))],
          delivered: !conn.some((s) => s.connectedForeign),
        }
      : null,
  };
}

// Pure: turn a stuck listing's stock census into the sentence explaining it.
// "Nothing to feed" has two completely different meanings — the drops were
// never farmed, or they were farmed onto accounts that can't be sold — and
// only the first is fixed by farming more.
function nothingToFeedReason(c) {
  if (!c.holders) return "";
  const parts = [];
  if (c.suspended) parts.push(c.suspended + " suspended or dead-token");
  if (c.noPassword) parts.push(c.noPassword + " with no stored password");
  if (c.deleted) parts.push(c.deleted + " deleted");
  const other = c.holders - c.suspended - c.noPassword - c.deleted;
  if (other > 0) parts.push(other + " short of the copies the set asks for");
  if (!parts.length) return "";
  return (
    c.holders +
    " account(s) hold this bundle but none can be delivered: " +
    parts.join(", ")
  );
}

// The census behind nothingToFeedReason: accounts carrying every one of the
// set's drops free and unconnected, broken down by what makes them unsellable.
async function censusForSet(set) {
  const keys = [
    ...new Set((set.items || []).map((i) => i.itemKey).filter(Boolean)),
  ];
  const empty = { holders: 0, suspended: 0, noPassword: 0, deleted: 0 };
  if (!keys.length) return empty;
  const rows = await DropLog.aggregate([
    {
      $match: {
        itemKey: { $in: keys },
        connected: { $ne: true },
        soldAt: null,
        // Expired drops are not stock (utils/dropReservation.js).
        ...require("./dropReservation").notExpiredMatch(),
      },
    },
    { $group: { _id: { a: "$account", k: "$itemKey" } } },
    { $group: { _id: "$_id.a", n: { $sum: 1 } } },
    { $match: { n: keys.length } },
  ]);
  if (!rows.length) return empty;
  const ids = rows.map((r) => r._id);
  const accs = await BotAccount.find(
    { _id: { $in: ids } },
    { credPassword: 1, lastScanStatus: 1 },
  ).lean();
  const c = {
    ...empty,
    holders: ids.length,
    deleted: ids.length - accs.length,
  };
  for (const a of accs) {
    if (accountState.isUnusableScanStatus(a.lastScanStatus)) c.suspended++;
    else if (!(a.credPassword && String(a.credPassword).length)) c.noPassword++;
  }
  return c;
}

function accountIdsOf(row) {
  return String(row.accountId || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function upsertFinding(f) {
  const now = new Date();
  const res = await AuditFinding.findOneAndUpdate(
    { dedupeKey: f.dedupeKey },
    {
      $set: {
        type: f.type,
        severity: f.severity || "medium",
        marketplace: f.marketplace || "",
        listing: f.listing || null,
        accountId: f.accountId || "",
        accountLogin: f.accountLogin || "",
        message: f.message || "",
        lastSeenAt: now,
      },
      $setOnInsert: { status: "open", detectedAt: now },
    },
    // includeResultMetadata tells us whether this pass CREATED the finding or
    // merely re-saw a known one — only brand-new problems are worth a push.
    // `res.value` is the document as it was BEFORE this update (null on insert).
    { upsert: true, includeResultMetadata: true },
  );
  const isNew = !!(res && res.lastErrorObject && res.lastErrorObject.upserted);
  const prev = res && res.value;
  // A condition that cleared and came back: autoResolveStale had closed it, and
  // the upsert above only refreshes fields — without this the row would stay
  // "resolved", so a returning problem would be invisible in the tab and would
  // never alert. Only rows the system auto-resolved are reopened; one a human
  // resolved or ignored stays that way.
  const returned =
    !isNew &&
    prev &&
    prev.status === "resolved" &&
    String(prev.resolution || "").startsWith("auto-resolved");
  if (returned) {
    await AuditFinding.updateOne(
      { _id: prev._id },
      {
        $set: {
          status: "open",
          resolution: "",
          resolvedAt: null,
          // A condition that cleared and came back is a fresh problem, so give
          // the healer its full attempt budget again rather than leaving it
          // exhausted from the previous episode.
          healAttempts: 0,
          healLastError: "",
        },
      },
    );
  }
  if (isNew || returned) {
    freshFindings.push(f);
  }
  return isNew || returned;
}

// Findings of the "condition" types that were NOT re-detected this pass have
// cleared — mark them resolved so the tab doesn't show stale alarms.
const CONDITION_TYPES = [
  "duplicate-account",
  "claim-mismatch",
  "redeemed-drops",
  "dead-token",
  "account-gone",
  "stock-unknown",
  "orphaned-reservation",
];

async function autoResolveStale(seenKeys) {
  await AuditFinding.updateMany(
    {
      // needs-human rows are included on purpose: a finding the healer parked
      // still describes a condition, and when that condition goes away (someone
      // fixed it by hand, the listing sold out, the account came back) it must
      // clear like any other — otherwise the tab keeps showing a problem that
      // no longer exists and the parked row is immortal.
      status: { $in: ["open", "needs-human"] },
      dedupeKey: { $nin: [...seenKeys] },
      $or: [
        { type: { $in: CONDITION_TYPES } },
        // "Nothing to feed" restock findings are condition-based too (stable
        // dedupe key, re-flagged every pass while stock is short) — once the
        // listing gets fed or delisted they must clear, or the tab shows a
        // stale alarm forever. One-shot "restock-err:<ts>" events stay.
        { type: "restock-failed", dedupeKey: /^restock-empty:/ },
      ],
    },
    {
      $set: {
        status: "resolved",
        resolution: "auto-resolved: condition no longer detected",
        resolvedAt: new Date(),
      },
    },
  );
}

// ------------------------------------------------------------------
// Integrity checks
// ------------------------------------------------------------------
// DropLog.soldSetId can also identify a whole-account reservation. Only
// archive set ids can be looked up in DropSet or reported as deleted sets.
async function reservationOwnerName(owner, listingSet, setMap) {
  if (!owner) return "";
  if (String(owner) === String(listingSet)) return "this same set";
  if (!isObjectIdOrHexString(owner)) {
    return String(owner).startsWith("skin-account:") ? "a Skin Account" : "a non-set reservation";
  }
  const rival = setMap.get(String(owner)) || await DropSet.findById(owner, { name: 1 }).lean();
  return rival ? '"' + rival.name + '"' : "a set that has since been DELETED";
}

async function runChecks(allRows, seenKeys) {
  // Account listings are skipped WHOLE, not check by check
  // (docs/ACCOUNT-LISTINGS-CONTRACT.md §B5). Every check below is ultimately a
  // question about DropLog reservations, and an offer-backed row has none: its
  // stock is a list of accounts the owner pasted in, held in
  // models/SuppliedAccount, and double-selling is prevented by that ledger's
  // atomic status transition instead of a reservation. Run against one of these
  // rows the checks do not merely find nothing — they find EVERYTHING: no set
  // means no items, so every attached account reads as holding no reservation
  // for this game, which is a high-severity claim-mismatch per account per
  // pass, and guardianAutoHeal would then set about "repairing" it by reserving
  // drops that do not exist on accounts that were never in the archive.
  // Skipping at the door rather than inside each check means a check added
  // later cannot start flagging them by accident.
  //
  // No-claim rows (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §6) are skipped for
  // the same reason: their units are no-claim farm accounts committed through
  // utils/noclaimStock's ledger, with no DropLog reservation behind them.
  //
  // Gameflip rent-farm buffer rows (docs/GAMEFLIP-RENT-FARM-CONTRACT.md) sell a
  // rental window, not stock: no set, no accountId, just the pool account's
  // login, held through utils/gameflipFarmService's rentFarmPoolId. Their set
  // used to reach the DropSet lookup below as the string "undefined", and the
  // CastError it threw killed every pass from that line on — claim-mismatch,
  // redeemed-drops, orphaned reservations, autoResolveStale and auto-heal were
  // all skipped fleet-wide, with one log line to show for it.
  const rows = allRows.filter(
    (r) => !r.accountOffer && !r.noclaimStock && !r.rentFarm,
  );
  let found = 0;
  const flag = async (f) => {
    seenKeys.add(f.dedupeKey);
    await upsertFinding(f);
    found++;
  };

  // Account -> the active listings it is attached to (by id and by login so
  // manually-fed accounts are caught too).
  const byAccount = new Map();
  const byLogin = new Map();
  for (const row of rows) {
    for (const id of accountIdsOf(row)) {
      if (!byAccount.has(id)) byAccount.set(id, []);
      byAccount.get(id).push(row);
    }
    for (const login of String(row.accountLogin || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)) {
      if (!byLogin.has(login)) byLogin.set(login, []);
      byLogin.get(login).push(row);
    }
  }

  // 1. Same account on more than one live listing / platform.
  const dupSeen = new Set();
  const dupCheck = async (key, listings, label) => {
    if (listings.length < 2) return;
    const uniq = [...new Set(listings.map((l) => String(l._id)))];
    if (uniq.length < 2) return;
    if (dupSeen.has(key)) return;
    dupSeen.add(key);
    const where = listings
      .map((l) => l.marketplace + " " + (l.externalId || ""))
      .join(", ");
    await flag({
      type: "duplicate-account",
      severity: "high",
      dedupeKey: "dup:" + key,
      accountId: byAccount.has(key) ? key : "",
      accountLogin: label,
      message:
        "Account " +
        (label || key) +
        " is attached to " +
        uniq.length +
        " live listings (" +
        where +
        ") — a second buyer would receive an already-sold account. Delist " +
        "one of them or replace the account.",
    });
  };
  // Per-game reservation means the SAME account on two listings for DIFFERENT
  // sets (games) is fine — only two listings of the SAME set on one account is
  // a real double-sell. So group an account's listings by set before flagging.
  const bySet = (listings) => {
    const m = new Map();
    for (const l of listings) {
      const k = String(l.set || "");
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(l);
    }
    return m;
  };
  for (const [id, listings] of byAccount) {
    const login = (listings[0].accountLogin || "").split(",")[0].trim();
    for (const [setId, ls] of bySet(listings)) {
      await dupCheck(id + "|" + setId, ls, login);
    }
  }
  for (const [login, listings] of byLogin) {
    for (const [setId, ls] of bySet(listings)) {
      await dupCheck("login:" + login + "|" + setId, ls, login);
    }
  }

  // Load every referenced account once.
  const allIds = [...byAccount.keys()];
  const accounts = allIds.length
    ? await BotAccount.find(
        { _id: { $in: allIds } },
        { login: 1, soldAt: 1, soldToUsername: 1, lastScanStatus: 1 },
      ).lean()
    : [];
  const accMap = new Map(accounts.map((a) => [String(a._id), a]));

  for (const [id, listings] of byAccount) {
    const acc = accMap.get(id);
    if (!acc) continue;
    for (const row of listings) {
      // 4. Dead token — credentials likely changed; delivery MAY not work. A
      // suspended account is a different alarm, not a worse token: the login is
      // gone from Twitch, so delivery certainly fails and "the password may have
      // changed" reads as something a re-auth could fix. The suspension sweep
      // takes these off their listings on its own, so a finding that stays open
      // means that surgery could not be completed and needs a human.
      const gone = acc.lastScanStatus === "suspended";
      if (gone || accountState.isUnusableScanStatus(acc.lastScanStatus)) {
        await flag({
          type: gone ? "account-gone" : "dead-token",
          severity: gone ? "high" : "medium",
          marketplace: row.marketplace,
          listing: row._id,
          accountId: id,
          accountLogin: acc.login || "",
          dedupeKey: (gone ? "gone:" : "token:") + id + ":" + row._id,
          message:
            "Account " +
            (acc.login || id) +
            " in a live " +
            row.marketplace +
            " listing " +
            (gone
              ? "no longer exists on Twitch (suspended or deleted) — a buyer " +
                "cannot use it. Replace the unit or delist."
              : "has an invalid Twitch token — the password may have " +
                "changed, so the delivered login may not work."),
        });
      }
    }
  }

  // 3. Redeemed drops: for each listing's set, accounts whose drops for the
  // set's items are already connected can no longer deliver those rewards.
  // Only rows that HAVE a set: String() of a missing one is "undefined", which
  // Mongoose refuses to cast and which fails the whole lookup, not just its row.
  const setIds = [
    ...new Set(rows.map((r) => r.set).filter(isObjectIdOrHexString).map(String)),
  ];
  const sets = setIds.length
    ? await DropSet.find({ _id: { $in: setIds } }, { items: 1, name: 1 }).lean()
    : [];
  const setMap = new Map(sets.map((s) => [String(s._id), s]));
  for (const row of rows) {
    const set = setMap.get(String(row.set));
    if (!set) continue;
    const keys = (set.items || []).map((i) => i.itemKey).filter(Boolean);
    const ids = accountIdsOf(row);
    if (!keys.length || !ids.length) continue;

    const tag = CLAIM_TAGS[row.marketplace] || row.marketplace;
    const uniqKeys = [...new Set(keys)];
    const logs = await DropLog.find(
      { account: { $in: ids }, itemKey: { $in: keys } },
      {
        account: 1,
        itemKey: 1,
        soldAt: 1,
        soldToUsername: 1,
        soldSetId: 1,
        connected: 1,
        name: 1,
      },
    ).lean();
    const logsByAcc = new Map();
    for (const d of logs) {
      const k = String(d.account);
      if (!logsByAcc.has(k)) logsByAcc.set(k, []);
      logsByAcc.get(k).push(d);
    }

    for (const accId of ids) {
      const km = summarizeDrops(logsByAcc.get(accId) || [], tag);
      const acc = accMap.get(accId);
      const label = (acc && acc.login) || accId;

      const { reservation, redeemed } = classifyUnit(uniqKeys, km);

      // 2. Per-game reservation: every one of this set's drops on each
      // attached account should be reserved by THIS listing's tag.
      if (reservation) {
        const { kind, held, total, absent, otherTag, otherSet } = reservation;
        // Naming the product that holds the drops is the difference between a
        // finding the owner can act on and one they have to go dig out by
        // hand. A set id with no set behind it is itself the answer: the drops
        // are frozen by a product that no longer exists.
        const rivalName = await reservationOwnerName(otherSet, row.set, setMap);
        await flag({
          type: "claim-mismatch",
          // Only a cross-tag conflict or a wholly-unreserved unit is about to
          // burn a buyer. A unit that holds SOME of the set is the ordinary
          // result of adding drops to a set after units were reserved — the
          // new drops are merely unclaimed, which is worth fixing but is not
          // an emergency, and calling it one buried the real conflicts.
          severity: kind === "partial" ? "medium" : "high",
          marketplace: row.marketplace,
          listing: row._id,
          accountId: accId,
          accountLogin: (acc && acc.login) || "",
          dedupeKey: "claim:" + accId + ":" + row._id,
          message:
            kind === "conflict"
              ? "Account " +
                label +
                " on a live " +
                row.marketplace +
                " listing: " +
                (total - held) +
                " of this set's " +
                total +
                ' drops are reserved as "' +
                otherTag +
                '"' +
                (rivalName ? " for " + rivalName : "") +
                " — the same drops are committed twice, so whichever sells " +
                "first leaves the other buyer with nothing."
              : kind === "released"
                ? "Account " +
                  label +
                  " on a live " +
                  row.marketplace +
                  " listing holds no reservation for this game's drops — " +
                  "they were released and could be sold again elsewhere."
                : "Account " +
                  label +
                  " on a live " +
                  row.marketplace +
                  " listing covers only " +
                  held +
                  " of this set's " +
                  total +
                  " drops — the set gained drops after the unit was " +
                  "reserved." +
                  (absent
                    ? " " +
                      absent +
                      " of them were never farmed on this account, so a " +
                      "buyer would not receive them; the rest can be " +
                      "re-reserved."
                    : " Re-reserve to cover the whole set, or they could be " +
                      "sold again elsewhere."),
        });
      }

      // 3. Redeemed drops: the set's items are already connected on this
      // account, so they can no longer be delivered to anyone new.
      if (!redeemed) continue;
      const delivered = redeemed.delivered;
      await flag({
        type: "redeemed-drops",
        severity: delivered ? "low" : "high",
        marketplace: row.marketplace,
        listing: row._id,
        accountId: accId,
        accountLogin: (acc && acc.login) || "",
        dedupeKey: "redeemed:" + accId + ":" + row._id,
        message:
          "Account " +
          label +
          " in a live " +
          row.marketplace +
          " listing already redeemed: " +
          redeemed.items.slice(0, 5).join(", ") +
          (delivered
            ? " — likely a completed sale (the buyer connected it). Only " +
              "act if this unit was never sold."
            : " — the buyer could not redeem these. Replace the account or " +
              "delist."),
      });
    }
  }

  // 4. Drops reserved for a set that no longer exists. Every release is keyed
  // on soldSetId, so once the set is gone nothing can ever hand these back:
  // they read as unavailable to every listing, forever, and until now did so
  // completely silently. Reporting is all the guardian may do — a reservation
  // looks the same whether the unit is still on the shelf or already sold and
  // awaiting redemption, and freeing the latter would sell it twice.
  found += await reportOrphanedReservations(flag);
  return found;
}

// Reservations whose set has been deleted, grouped by set: one finding each,
// carrying the count so the size of the frozen inventory is visible.
async function reportOrphanedReservations(flag) {
  const owners = await DropLog.distinct("soldSetId", {
    soldAt: { $ne: null },
    connected: { $ne: true },
    soldSetId: { $nin: [null, ""] },
  });
  const referenced = owners.filter(isObjectIdOrHexString);
  if (!referenced.length) return 0;
  const alive = new Set(
    (await DropSet.find({ _id: { $in: referenced } }, { _id: 1 }).lean()).map(
      (s) => String(s._id),
    ),
  );
  let n = 0;
  for (const id of referenced) {
    if (alive.has(String(id))) continue;
    const frozen = await DropLog.countDocuments({
      soldSetId: id,
      soldAt: { $ne: null },
      connected: { $ne: true },
    });
    if (!frozen) continue;
    await flag({
      type: "orphaned-reservation",
      // Unsellable stock, but nothing is being mis-delivered to a buyer.
      severity: "medium",
      marketplace: "",
      dedupeKey: "orphan-set:" + id,
      message:
        frozen +
        " unredeemed drop(s) are still reserved for a drop set that was " +
        "deleted (" +
        id +
        "). Nothing can sell or release them — the release path needs the " +
        "set that made the reservation. Recover them from the Drop Archive " +
        "once you have confirmed no buyer is waiting on them.",
    });
    n++;
  }
  return n;
}

// Consecutive passes on which a given GGSel offer needed re-activating. A
// healthy heal fires once and the offer stays active (entry deleted); an offer
// that GGSel keeps re-pausing climbs until it crosses the threshold and gets a
// finding instead of an endless run of "re-activated" log lines. Keyed by
// externalId and process-local — a restart re-learns the streak within a few
// passes, which is the right trade for not persisting churn to the DB.
const reactivateStreak = new Map();
const REACTIVATE_LOOP_THRESHOLD = 3;

// ------------------------------------------------------------------
// Auto-feed (Plati / GGSel quantity listings)
// ------------------------------------------------------------------

// May the auto-feed add accounts to this marketplace? Plati and GGSel each
// have an owner's on/off switch (and Plati also stops while its seller is
// blocked); every other market is always open here.
function marketTakesNewStock(marketplace) {
  if (marketplace === "digiseller") {
    return typeof mp.digisellerTakesNewStock !== "function" || mp.digisellerTakesNewStock();
  }
  if (marketplace === "ggsel") {
    return typeof mp.ggselTakesNewStock !== "function" || mp.ggselTakesNewStock();
  }
  return true;
}

// Did the marketplace refuse the stock read outright, rather than merely
// answer with something we couldn't parse? A refusal is account-wide (the
// seller is blocked, the key was revoked or lost its rights), so it hits every
// listing on that market at once and only a human can clear it.
//
// The match is deliberately tight: it names the account-level failure modes
// (blocked seller, revoked/rights-less key, HTTP 401/403) and nothing else.
// In particular it does NOT match the generic "refused the read" prefix that
// digisellerProductStockDetailed prefixes onto EVERY unreadable-product error
// ("товар не найден" — a deleted SKU). One dead product is a single-listing
// problem, not an account outage, and treating it as a platform-wide refusal
// raised a "whole marketplace is down" finding off one stale SKU.
function platformRefusedRead(reason) {
  return /заблокирован|blocked|suspended|HTTP 401|HTTP 403|access denied|auth-0|недостаточно прав/i.test(
    String(reason || ""),
  );
}

// A finalize failure is recorded one-shot (it describes a moment, not a
// standing condition), so autoResolveStale never sweeps it — a single GGSel
// 504 left a high finding open indefinitely. A later finalize that actually
// succeeded is proof the offer is fine, so close it there, mirroring how a
// successful restock closes "restock-err:".
async function clearFinalizeFinding(row) {
  await AuditFinding.updateMany(
    { dedupeKey: "autosell-sync:" + row._id, status: "open" },
    {
      $set: {
        status: "resolved",
        resolution: "auto-resolved: a later finalize succeeded",
        resolvedAt: new Date(),
      },
    },
  );
}

// The reactivate-loop finding is raised from the self-heal branch, not from a
// check, so autoResolveStale never sweeps it: its type is "restock-failed"
// (not a CONDITION_TYPE) and its dedupeKey is "reactivate-loop:", not the
// "restock-empty:" prefix the sweep whitelists. Left to that, the finding
// would outlive the condition forever — the same immortal-finding bug already
// fixed twice in this file (the 504 "autosell-sync:" row, and the archived
// offer that produced 38 identical rows). So it is resolved explicitly, the
// way clearFinalizeFinding does, the moment a pass proves the offer is active.
//
// Resolving here rather than adding the prefix to autoResolveStale's $or is
// deliberate: feedOne() runs feedListing with a throwaway seenKeys Set and
// never calls autoResolveStale, so a sweep-based clear would leave the finding
// open on that path.
async function clearReactivateLoopFinding(row) {
  await AuditFinding.updateMany(
    {
      dedupeKey: "reactivate-loop:" + row._id,
      status: { $in: ["open", "needs-human"] },
    },
    {
      $set: {
        status: "resolved",
        resolution:
          "auto-resolved: the offer was found already active — GGSel is no " +
          "longer re-pausing it",
        resolvedAt: new Date(),
      },
    },
  );
}

// Account listings (docs/ACCOUNT-LISTINGS-CONTRACT.md §B5): the shelf behind an
// offer-backed row. Required lazily and only on the offer-backed path, so this
// module loads and every existing listing feeds exactly as it did even if the
// account-listing layer is missing or broken on a host — a guardian that cannot
// load is a guardian that stops feeding 159 live listings.
function suppliedStock() {
  return require("./suppliedStock");
}

// S2/G1: render an offer-backed hand-over and REFUSE when any unit comes out
// empty. Exported so there is exactly one copy of this rule — round 2 wrote it
// at the two publish sites in routes/marketplaceRoutes.js (:660) and the top-up
// below needed the same thing; a third copy of a load-bearing rule is how
// utils/marketClaimTags.js drifted into four divergent lists. That route module
// already requires this one (routes/marketplaceRoutes.js:18, as `guardian`), so
// it can call this instead of its local `suppliedUnitsOrRefuse` with no other
// change — same arguments, same { units } / { message } answer.
//
// The owner's deliveryTemplate can be all placeholders the pasted accounts have
// none of ("{token}" against a login:password paste), and both vault APIs
// .filter(Boolean) the list they are handed (utils/marketplaces.js:1401 for
// Digiseller, :1793/:1864 for GGSel). By then claimForListing has taken the
// accounts and markFed moves them out of sellable stock, so the offer keeps
// advertising N units with fewer — or zero — behind them and the accounts are
// burned. On GGSel an all-empty add is worse still: `autoselling` goes false
// (marketplaces.js:1868) while the row still says autoDeliver:true, so a plain
// manual offer sits live where an auto-delivery one was intended.
//
// Puts the claim back and lets the caller report it. Archive-backed rows never
// reach here — their `code` is a farmed credential blob that cannot render
// empty — so an ordinary DropSet feed is untouched.
async function suppliedUnitsOrRefuse(offer, claimed) {
  const units = claimed.map((c) => suppliedStock().deliveryText(c, offer));
  if (units.every((t) => String(t || "").trim())) return { units };
  const empty = units.filter((t) => !String(t || "").trim()).length;
  await suppliedStock()
    .releaseClaim(claimed.map((c) => c.ledgerId))
    .catch((err) => {
      console.error("supplied releaseClaim (empty render):", err.message);
    });
  return {
    empty,
    total: units.length,
    message:
      "Delivery text rendered empty for " +
      empty +
      " of " +
      units.length +
      " account(s) — nothing was published and the accounts are back on " +
      "the shelf. Check this listing's delivery template against the " +
      "fields the pasted accounts actually carry.",
  };
}

// Claim an offer-backed row's top-up out of the owner's pasted account list.
// Returns null when there is nothing to feed (having already reported why), or
// units in the same shape the archive fulfillers return so the feed below stays
// one code path: `code` is the text the platform's vault hands the buyer (the
// supplied equivalent of a farmed account's credential blob) and `ledgerId` is
// the SuppliedAccount row to put back if the add throws.
async function claimSupplied(row, need, target, seenKeys) {
  const store = suppliedStock();
  const offer = await store.offerFor(row);
  const key = "restock-empty:" + row._id;
  // The empty-render finding (S2) is a different condition from an empty shelf
  // and gets its own key, but keeps the "restock-empty:" prefix on purpose:
  // autoResolveStale (:271) only sweeps restock-failed findings whose key
  // starts with that, so a key outside the prefix would stay open forever once
  // the owner fixed the template.
  const renderKey = "restock-empty:render:" + row._id;
  if (!offer) {
    seenKeys.add(key);
    await upsertFinding({
      type: "restock-failed",
      severity: "high",
      marketplace: row.marketplace,
      listing: row._id,
      dedupeKey: key,
      message:
        row.marketplace +
        " listing " +
        row.externalId +
        " is backed by an account listing that no longer exists, so its " +
        "stock can never be topped up — delist it or recreate the offer.",
    });
    return null;
  }
  // The kill switch is a delivery gate, and on these two markets the FEED *is*
  // the delivery: the credential leaves our custody into the platform's own
  // vault and is handed over without us in the loop. An owner who switches
  // account listings off must stop this too, not only the claim-at-sale
  // markets, or the switch would be a lie on exactly the two markets that
  // deliver fastest.
  if (!store.deliveryEnabled(offer)) {
    // S6: pausing delivery is not evidence that anything cleared. Returning
    // here without seeding this row's keys let autoResolveStale close an
    // already-open restock-failed finding as "auto-resolved: condition no
    // longer detected" — while the shelf is just as empty, the template just as
    // broken, and the GGSel/Plati offer just as short as it was. Seed both keys
    // so a standing warning survives the pause and clears only on a pass that
    // actually re-checked the condition.
    seenKeys.add(key);
    seenKeys.add(renderKey);
    return null;
  }
  // No orderId: a vault feed is not an order, so there is nothing to resume
  // against. The claim is still atomic per row, which is what stops the same
  // account reaching two platforms.
  const claimed = await store.claimForListing(row, need, {
    market: row.marketplace,
  });
  if (!claimed.length) {
    seenKeys.add(key);
    await upsertFinding({
      type: "restock-failed",
      severity: "medium",
      marketplace: row.marketplace,
      listing: row._id,
      dedupeKey: key,
      message:
        row.marketplace +
        " listing " +
        row.externalId +
        " is " +
        need +
        " unit(s) below its target of " +
        target +
        " but its account listing has no accounts left on the shelf — paste " +
        "more into the offer, or the offer will simply run dry.",
    });
    return null;
  }
  // S2: render BEFORE anything is fed. Everything below this point is spent
  // stock — the add call drops empty strings without complaint, so an empty
  // render is accounts burned for units the platform never received.
  const rendered = await suppliedUnitsOrRefuse(offer, claimed);
  if (!rendered.units) {
    seenKeys.add(renderKey);
    await upsertFinding({
      type: "restock-failed",
      severity: "high",
      marketplace: row.marketplace,
      listing: row._id,
      dedupeKey: renderKey,
      message:
        row.marketplace +
        " listing " +
        row.externalId +
        " could not be topped up: its account listing's delivery template " +
        "rendered empty for " +
        rendered.empty +
        " of " +
        rendered.total +
        " claimed account(s), so nothing was fed and they are back on the " +
        "shelf. Check the template against the fields the pasted accounts " +
        "actually carry.",
    });
    return null;
  }
  return {
    offer,
    claimed: claimed.map((a, i) => ({
      ledgerId: String(a.ledgerId || ""),
      // Left empty on purpose — see the units bookkeeping below.
      accountId: "",
      login: a.login || "",
      // The text suppliedUnitsOrRefuse already checked, not a second render:
      // rendering twice is what lets a checked value and a fed value diverge.
      code: rendered.units[i],
    })),
  };
}

// Bookkeeping for a feed that came off the owner's list. Both writes are
// best-effort in exactly the way the digiseller content_id write already is: a
// bookkeeping failure must not undo a feed the platform has already accepted.
//
// The unit's `contentId` carries the SuppliedAccount id, matching what every
// other ledger-backed fulfiller writes there (eldorado and g2g both put
// their `ledgerId` in this field). The platform's own content id goes onto the
// ledger row instead, which is the only place a supplied unit is looked up
// from. `accountId` stays empty because it is one of the two fields runChecks
// indexes duplicates off, while `login` is written because utils/listedLogins.js
// reads units[].login — that is what stops a supplied login also being sold by
// an archive-backed listing.
async function recordSuppliedFeed(row, claimed, contentIds) {
  const ids = [];
  const platformIds = [];
  const units = [];
  claimed.forEach((c, i) => {
    if (!c.ledgerId) return;
    ids.push(String(c.ledgerId));
    platformIds.push(String((contentIds && contentIds[i]) || ""));
    units.push({
      contentId: String(c.ledgerId),
      accountId: "",
      login: c.login || "",
      addedAt: new Date(),
    });
  });
  if (!ids.length) return;
  await MarketplaceListing.updateOne(
    { _id: row._id },
    { $push: { units: { $each: units } } },
  ).catch((e) => console.error("guardian supplied units error:", e.message));
  await suppliedStock()
    .markFed(ids, {
      listing: row._id,
      market: row.marketplace,
      contentIds: platformIds,
    })
    .catch((e) => console.error("guardian markFed error:", e.message));
}

// ------------------------------------------------------------------
// The mass stock-drop guard
// ------------------------------------------------------------------
//
// Plati and GGSel never announce a sale: the pile of codes is simply smaller than we
// left it, and feedListing reads that as "units sold". But codes also vanish for reasons
// that are not purchases: the owner's cleanup scripts archive them, a delist empties the
// vault, a blocked or broken seller account can read as an empty pile. On 2026-09-28 the
// owner's "free Plati + GGSel" cleanup drained 3,290 GGSel codes while a pass was
// running, and the guardian recorded 236 units as SOLD in one hour: 77 listings / 233
// units in a single 5-minute pass, against a normal one listing and a few units. Those
// fake sales then sat in the farm engine's 45-day demand window and in the price evidence.
//
// So the sales a pass INFERS are no longer recorded one by one as they are read. They are
// collected, and recorded once the whole pass has been read (flushPendingSales):
//   1. a listing that is no longer active by then (delisted / removed while the pass was
//      still reading) cannot have sold the codes that vanished: not recorded, and not
//      counted toward the check below either;
//   2. if ONE marketplace shows inferred sales on `rows` or more listings, or `units` or
//      more units, in a single pass, or on `windowRows` / `windowUnits` across the last
//      hour (a cleanup that outlasts one pass, a slow drain), that is a closeout or an
//      outage, not demand: nothing from that marketplace is recorded this pass, and a high
//      finding, a Telegram alert, a log line and an audit event say so. The baseline
//      (`lastStock`) was already advanced when the drop was read, so the same drop is never
//      read as a sale again next pass.
// The hour's memory counts every drop that was inferred, recorded or not, so a drain that
// outlasts a pass stays suppressed instead of leaking through a few listings at a time. It
// lives in memory: a restart forgets it.
// The bias is the one this module already chose ("under-reporting, never inventing sales
// that did not happen"): at this shop's volume (GGSel 1-3 units a day, Digiseller up to 8)
// a real pass, or a real hour, never comes near the thresholds.
//
// Settings `autoFarm.saleOutageGuard` = { enabled, rows, units, windowRows, windowUnits }
// override the defaults; enabled:false (or 0 / "off" / "false") restores the old
// record-as-you-read behaviour exactly. It is re-read every pass, so no restart is needed.
const MASS_DROP_DEFAULTS = Object.freeze({
  enabled: true,
  rows: 5,
  units: 12,
  windowRows: 8,
  windowUnits: 20,
});
const MASS_DROP_WINDOW_MS = 60 * 60 * 1000;

// marketplace -> [{ at, id, units }]: the stock drops inferred there in the last hour.
const recentDrops = new Map();
// finding dedupe key -> when it was alerted. Only consulted when the findings store itself
// is failing, so an outage there cannot turn one alert into one alert per pass.
const alertedKeys = new Map();

// A switch typed by hand into settings.json: false / 0 / "off" / "false" / "no" all mean off.
function isOffValue(v) {
  if (v === false || v === 0) return true;
  return (
    typeof v === "string" &&
    ["false", "0", "off", "no", "disabled"].includes(v.trim().toLowerCase())
  );
}

function massDropConfig() {
  let raw = null;
  try {
    raw = require("./settings").getAutoFarm().saleOutageGuard;
  } catch {
    raw = null;
  }
  const r = raw && typeof raw === "object" ? raw : {};
  // A threshold below 2 would drop an ordinary single sale, so it is never honoured.
  const num = (v, fallback) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 2 ? n : fallback;
  };
  const rows = num(r.rows, MASS_DROP_DEFAULTS.rows);
  const units = num(r.units, MASS_DROP_DEFAULTS.units);
  return {
    enabled: !(isOffValue(raw) || isOffValue(r.enabled)),
    rows,
    units,
    // The hour contains the pass, so an hourly limit below the pass limit would only make
    // the pass limit meaningless.
    windowRows: Math.max(num(r.windowRows, MASS_DROP_DEFAULTS.windowRows), rows),
    windowUnits: Math.max(num(r.windowUnits, MASS_DROP_DEFAULTS.windowUnits), units),
  };
}

// Pure: does this marketplace's batch of inferred sales look like a closeout or an outage?
// `recent` is what the same marketplace already showed in the last hour ({ id, units }).
function evaluateMassDrop(items, cfg = MASS_DROP_DEFAULTS, recent = []) {
  const rows = items.length;
  const units = items.reduce((n, p) => n + (Number(p.units) || 0), 0);
  if (!cfg.enabled) return { tripped: false, scope: "", rows, units };
  if (rows >= cfg.rows || units >= cfg.units) {
    return { tripped: true, scope: "pass", rows, units };
  }
  const ids = new Set((recent || []).map((r) => String(r.id)));
  let windowUnits = (recent || []).reduce((n, r) => n + (Number(r.units) || 0), 0);
  for (const p of items) {
    ids.add(String(p.row && p.row._id));
    windowUnits += Number(p.units) || 0;
  }
  if (ids.size >= cfg.windowRows || windowUnits >= cfg.windowUnits) {
    return { tripped: true, scope: "window", rows: ids.size, units: windowUnits };
  }
  return { tripped: false, scope: "", rows, units };
}

function recentFor(marketplace, now) {
  const kept = (recentDrops.get(marketplace) || []).filter(
    (r) => now - r.at < MASS_DROP_WINDOW_MS,
  );
  if (kept.length) recentDrops.set(marketplace, kept);
  else recentDrops.delete(marketplace);
  return kept;
}

// Learn one inferred sale (the sale-learning write and the log line a pass has always made).
async function recordInferredSale({ row, supplied, units }) {
  // Sale learning is keyed on the DropSet, and an offer-backed row has none —
  // its stock is the owner's own list — so there is nothing to learn against
  // and DropSet.findById(null) would be a pointless round trip. The sale is
  // still worth saying out loud, hence the log below covering both.
  const soldSet = supplied ? null : await DropSet.findById(row.set).lean();
  if (soldSet) {
    await recordListingSale({
      listing: row,
      set: soldSet,
      units,
      priceUsd: Number(row.price) || 0,
    });
  }
  if (soldSet || supplied) {
    console.log(
      "guardian: " +
        row.marketplace +
        " listing " +
        row.externalId +
        " sold " +
        units +
        " unit(s) since the last pass",
    );
  }
}

// Tell the owner. Every step is independent: a failing findings store, Telegram or audit
// log must never cost the others, and none of them may be able to hold up the pass.
async function reportMassDrop(marketplace, items, verdict, now = Date.now()) {
  const sample = items
    .slice(0, 4)
    .map((p) => String(p.row.title || p.row.externalId || "").slice(0, 45))
    .join("; ");
  const message =
    marketplace +
    ": " +
    verdict.rows +
    " listing(s) lost " +
    verdict.units +
    " unit(s) of stock " +
    (verdict.scope === "window" ? "within the last hour" : "in ONE guardian pass") +
    " (a normal pass is one listing and a few units). " +
    "Treated as a closeout or an outage: this pass's stock drops are NOT recorded as sales, so the farm engine's demand count is not inflated " +
    "(a 'RESTOCKED … those units sold' message from the same pass is the same stock drop, not sales). " +
    "If these really were purchases, raise autoFarm.saleOutageGuard rows/units (windowRows/windowUnits for the one-hour check) or set enabled:false. e.g. " +
    sample;
  console.error("guardian: " + message);

  // One finding per marketplace per hour. Its type is not a "condition" type, so nothing
  // auto-resolves it: it stays until a human closes it.
  const key = "mass-stock-drop:" + marketplace + ":" + new Date(now).toISOString().slice(0, 13);
  let isNew;
  try {
    isNew = await upsertFinding({
      type: "mass-stock-drop",
      severity: "high",
      marketplace,
      dedupeKey: key,
      message,
    });
  } catch (e) {
    console.error("guardian mass-drop finding error:", e.message);
    isNew = !alertedKeys.has(key);
  }
  alertedKeys.set(key, now);
  for (const [k, at] of alertedKeys) {
    if (now - at > 2 * MASS_DROP_WINDOW_MS) alertedKeys.delete(k);
  }

  if (isNew) {
    // In a real closeout every drained listing ALSO raises its own restock finding, so this
    // one would sit at the bottom of the pass's digest under "...and 73 more": it gets its
    // own message. Never awaited: telegram.js sets no request timeout, and a hung
    // connection must not be able to freeze the guardian pass.
    Promise.resolve()
      .then(() => sendTelegram("🚨 GUARDIAN — " + message))
      .catch((e) => console.error("guardian mass-drop notify error:", e && e.message));
  }

  try {
    const logged = require("./systemLog").logEvent({
      category: "guardian",
      action: "mass_stock_drop_ignored",
      actor: "guardian",
      severity: "warn",
      subject: marketplace,
      count: verdict.units,
      detail: message,
      meta: {
        scope: verdict.scope,
        rows: verdict.rows,
        units: verdict.units,
        listingIds: items.slice(0, 50).map((p) => String(p.row._id)),
      },
    });
    if (logged && typeof logged.catch === "function") logged.catch(() => {});
  } catch {
    /* an audit line must never be able to fail a pass */
  }
}

// The ids (as strings) of the listings that are still active NOW, not as the pass loaded
// them: a pass can run for minutes and the owner's scripts mark rows delisted while it is
// still reading. One retry; if the status still cannot be read this returns null and every
// row counts as active — the breaker is the guard that matters, this check only spares rows
// that were delisted mid-pass.
async function readActiveIds(ids) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const fresh = await MarketplaceListing.find({ _id: { $in: ids } }, { status: 1 }).lean();
      return new Set(
        (fresh || []).filter((f) => f && f.status === "active").map((f) => String(f._id)),
      );
    } catch (e) {
      console.error("guardian sale status check error:", e.message);
    }
  }
  return null;
}

// Record (or refuse to record) every sale a pass inferred. Never throws for one bad row:
// the guardian must finish its pass whatever happens here.
async function flushPendingSales(pending, cfg = massDropConfig(), now = Date.now()) {
  const out = { recorded: 0, droppedInactive: 0, droppedMass: 0, failed: 0, tripped: [] };
  if (!pending || !pending.length) return out;

  const activeNow = await readActiveIds(pending.map((p) => p.row._id));

  // Inactive rows are set aside BEFORE a marketplace is judged: a handful of delisted rows
  // must neither sink a real sale nor, by their number, make an ordinary pass look like a
  // closeout.
  const byMarket = new Map();
  for (const p of pending) {
    if (activeNow && !activeNow.has(String(p.row._id))) {
      out.droppedInactive++;
      console.log(
        "guardian: " +
          p.row.marketplace +
          " listing " +
          p.row.externalId +
          " is no longer active — its " +
          p.units +
          " vanished unit(s) are not a sale",
      );
      continue;
    }
    const m = p.row.marketplace;
    if (!byMarket.has(m)) byMarket.set(m, []);
    byMarket.get(m).push(p);
  }

  for (const [marketplace, items] of byMarket) {
    const recent = recentFor(marketplace, now);
    const verdict = evaluateMassDrop(items, cfg, recent);
    recentDrops.set(
      marketplace,
      recent.concat(
        items.map((p) => ({ at: now, id: String(p.row._id), units: Number(p.units) || 0 })),
      ),
    );
    if (verdict.tripped) {
      out.droppedMass += items.length;
      out.tripped.push({
        marketplace,
        scope: verdict.scope,
        rows: verdict.rows,
        units: verdict.units,
      });
      try {
        await reportMassDrop(marketplace, items, verdict, now);
      } catch (e) {
        console.error("guardian mass-drop report error:", e.message);
      }
      continue;
    }
    for (const p of items) {
      try {
        await recordInferredSale(p);
        out.recorded++;
      } catch (e) {
        out.failed++;
        console.error("guardian sale record error:", e.message);
      }
    }
  }
  return out;
}

async function feedListing(row, seenKeys, refusals, pendingSales = null) {
  // A no-claim row is stocked by its own lifecycle (utils/noclaimListings.js)
  // from the no-claim farm; feeding it archive accounts would sell claimed
  // drops under a no-claim product (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md §6).
  if (row.noclaimStock) return 0;
  const target = Number(row.qtyTarget) || 0;
  if (!target) return 0;
  // Account listings: this row's stock is an explicit list of accounts the
  // owner pasted in, not the Drop Archive. Every branch below is guarded on
  // this, so a row without the field takes byte-identical the path it always
  // took.
  const supplied = !!row.accountOffer;
  let read;
  if (row.marketplace === "ggsel") {
    read = await mp.ggselOfferStockDetailed(row.externalId);
  } else if (row.marketplace === "digiseller") {
    read = await mp.digisellerProductStockDetailed(row.externalId);
  } else {
    return 0;
  }
  const remaining = read.stock;
  if (remaining === null) {
    const key = "stock:" + row._id;
    seenKeys.add(key);
    // A platform refusing the read outright (a blocked seller, a revoked key)
    // takes the WHOLE market offline, so it is reported once per marketplace
    // below rather than once per listing — one blocked seller raising a high
    // on each of 159 listings buries every other finding in the tab.
    if (refusals && platformRefusedRead(read.reason)) {
      const r = refusals.get(row.marketplace) || { n: 0, reason: read.reason };
      r.n++;
      refusals.set(row.marketplace, r);
    }
    await upsertFinding({
      type: "stock-unknown",
      severity: "low",
      marketplace: row.marketplace,
      listing: row._id,
      dedupeKey: key,
      message:
        "Could not read remaining stock for " +
        row.marketplace +
        " listing " +
        row.externalId +
        " — auto-feed skipped this pass." +
        (read.reason ? " " + row.marketplace + " said: " + read.reason : ""),
    });
    return 0;
  }
  // Sale detection. Plati and GGSel deliver natively out of the stock pile and
  // never tell us a purchase happened — the pile is simply smaller than what we
  // left there. That difference is the only evidence these two markets ever
  // give that a game sells, and until now it was read purely as "needs a
  // top-up" and discarded. Done before the need<=0 return so a listing whose
  // qtyTarget was lowered still reports its sales.
  const soldUnits = unitsSoldSince(row.lastStock, remaining);
  if (soldUnits > 0) {
    if (pendingSales) {
      // Collected, not recorded yet: runOnce records them after the WHOLE pass has been
      // read, once flushPendingSales has checked they are not a closeout or an outage.
      pendingSales.push({ row, supplied, units: soldUnits });
    } else {
      // feedOne (a single retried listing) and the kill switch: recorded as it is read.
      await recordInferredSale({ row, supplied, units: soldUnits });
    }
  }
  // Baseline for the next pass. Set before any feed so that a feed which fails
  // after the platform partially accepted it reads as "stock went up", i.e.
  // zero sales — under-reporting, never inventing sales that did not happen.
  await MarketplaceListing.updateOne(
    { _id: row._id },
    { $set: { lastStock: remaining } },
  ).catch(() => {});

  const need = target - remaining;
  if (need <= 0) {
    // Self-heal: a GGSel offer can be fully stocked yet still paused if a
    // prior feed's async product-add settled after finalize ran (so activate
    // was skipped). Re-finalize is idempotent and re-activates a paused,
    // stocked offer — so a stuck-paused listing recovers on the next tick
    // without needing a fresh feed.
    if (row.marketplace === "ggsel") {
      try {
        const fin = await mp.ggselFinalizeStock(row.externalId);
        if (fin.reactivated) {
          console.log(
            "guardian: re-activated stuck-paused ggsel offer " + row.externalId,
          );
          // A re-activation that has to happen again every pass is not a
          // heal, it is a loop: GGSel accepts batch_activate (HTTP 2xx) and
          // the offer is paused again by the next tick, so the "success" log
          // repeated forever and nothing ever escalated. Count consecutive
          // re-activations per offer and raise a finding once the same offer
          // needs it repeatedly — the heal keeps running, it just stops being
          // silent. The counter is cleared below the moment a pass finds the
          // offer already active.
          const n = (reactivateStreak.get(row.externalId) || 0) + 1;
          reactivateStreak.set(row.externalId, n);
          // Two independent signals that the activation isn't taking:
          //   - activationStuck: finalize re-read the offer right after
          //     batch_activate and it was STILL paused/draft. Direct proof,
          //     available on the very first pass.
          //   - n >= threshold: the offer went active but was paused again
          //     before the next tick. Only visible across passes.
          // Either one means the offer is off sale despite a "successful"
          // heal, so either one raises the finding.
          if (fin.activationStuck || n >= REACTIVATE_LOOP_THRESHOLD) {
            const key = "reactivate-loop:" + row._id;
            if (seenKeys) seenKeys.add(key);
            await upsertFinding({
              type: "restock-failed",
              severity: "medium",
              marketplace: row.marketplace,
              listing: row._id,
              dedupeKey: key,
              message: fin.activationStuck
                ? "ggsel offer " +
                  row.externalId +
                  " still reads " +
                  (fin.activationStatus || "paused/draft") +
                  " immediately after GGSel accepted the activate call, so it" +
                  " is stocked but off sale. GGSel is rejecting the activation" +
                  " without reporting an error — needs a look on the GGSel" +
                  " side." +
                  (fin.activationStatus === "draft"
                    ? " A draft offer was published but never went live at" +
                      " all, which usually means something incomplete on the" +
                      " listing itself (moderation, a missing required field)" +
                      " rather than anything this end can retry."
                    : "")
                : "ggsel offer " +
                  row.externalId +
                  " has needed re-activation on " +
                  n +
                  " consecutive passes — GGSel accepts the activate call but" +
                  " the offer keeps returning to paused, so it is off sale" +
                  " between passes. Needs a look on the GGSel side.",
            });
          }
        } else if (!fin.pending) {
          // Verified active: finalize read the offer, found it neither paused
          // nor draft, and had nothing to re-activate. Whatever was pausing it
          // has stopped, so drop the streak and close any standing finding.
          //
          // The !fin.pending guard matters. reactivated is ALSO false on the
          // pending early return, where finalize saw in_stock_products_count
          // <= 0 and returned WITHOUT ever reading offer.status. That is not
          // evidence of health. And the two stock reads disagree by design:
          // the upstream gate uses ggselStockField, which prefers
          // in_stock_splitted_products_count on a splitted offer, while
          // finalize reads only in_stock_products_count. So a splitted offer
          // can be stocked upstream, reach this branch, come back pending, and
          // — without this guard — wipe its streak every pass, making the loop
          // detection permanently unreachable for that whole class of offer.
          reactivateStreak.delete(row.externalId);
          await clearReactivateLoopFinding(row);
        }
        if (!fin.pending) await clearFinalizeFinding(row);
      } catch (e) {
        console.error(
          "guardian ggsel reconcile error " + row.externalId + ": " + e.message,
        );
      }
    }
    return 0;
  }
  // Plati or GGSel switched off (or the Plati seller blocked): the read and the
  // sale bookkeeping above still run, but no new account is fed onto the offer.
  if (!marketTakesNewStock(row.marketplace)) return 0;
  let claimed;
  let fulfiller = null;
  if (supplied) {
    const picked = await claimSupplied(row, need, target, seenKeys);
    if (!picked) return 0;
    claimed = picked.claimed;
  } else {
    const set = await DropSet.findById(row.set).lean();
    if (!set) return 0;
    fulfiller = row.marketplace === "ggsel" ? ggFulfiller : dsFulfiller;
    claimed = await fulfiller.claimAccountsForSet(set, need);
    if (!claimed.length) {
      const key = "restock-empty:" + row._id;
      seenKeys.add(key);
      // Say WHICH kind of empty. Reporting "no unsold account holds this
      // bundle" when 15 accounts hold it and are merely suspended sends the
      // owner off to farm drops they already have.
      const reason = nothingToFeedReason(await censusForSet(set));
      await upsertFinding({
        type: "restock-failed",
        severity: "medium",
        marketplace: row.marketplace,
        listing: row._id,
        dedupeKey: key,
        message:
          row.marketplace +
          " listing " +
          row.externalId +
          " is " +
          need +
          " unit(s) below its target of " +
          target +
          (reason
            ? " — " + reason + "."
            : " but no unsold account holds this bundle — nothing to feed."),
      });
      return 0;
    }
  }
  try {
    if (row.marketplace === "ggsel") {
      // GGSel rejects /products unless the offer is already autoselling, so
      // enable it BEFORE the add (a no-op once on). An offer published empty
      // starts non-autoselling; this is what makes the first feed stick.
      await mp.ggselEnableAutoselling(row.externalId);
      await mp.ggselAddProducts(
        row.externalId,
        claimed.map((c) => c.code),
      );
      // GGSel hands back no per-product id, so the ledger rows are marked fed
      // with none — the listing link is what makes them findable again.
      if (supplied) await recordSuppliedFeed(row, claimed, []);
    } else {
      const res = await mp.digisellerAddContent(
        row.externalId,
        claimed.map((c) => c.code),
      );
      // Record each unit's content_id against the account it carries, in the
      // order they were sent (Digiseller answers in that order). Without this
      // the unit can never be removed individually — see the `units` comment
      // on models/MarketplaceListing.js. Best-effort: a bookkeeping failure
      // must not undo a feed that the platform already accepted.
      const ids = (res && res.contentIds) || [];
      if (supplied) {
        await recordSuppliedFeed(row, claimed, ids);
      } else if (ids.length) {
        const units = claimed
          .map((c, i) => ({
            contentId: ids[i] || "",
            accountId: String(c.accountId || ""),
            login: c.login || "",
            addedAt: new Date(),
          }))
          .filter((u) => u.contentId);
        if (units.length) {
          await MarketplaceListing.updateOne(
            { _id: row._id },
            { $push: { units: { $each: units } } },
          ).catch(() => {});
        }
      }
    }
  } catch (e) {
    // The bulk add call can fail as a whole even though the platform already
    // accepted some of the lines — both APIs return one error code for the
    // entire batch, with no per-line status. Blindly releasing every claimed
    // account back to the pool in that case risks a second buyer being
    // handed an account whose code is already live on the listing. Re-check
    // stock first: if it moved, leave the accounts reserved and flag for a
    // human instead of guessing which ones are safe to release.
    let stockAfter = null;
    try {
      stockAfter =
        row.marketplace === "ggsel"
          ? await mp.ggselOfferStock(row.externalId)
          : await mp.digisellerProductStock(row.externalId);
    } catch {
      stockAfter = null;
    }
    const partial = stockAfter !== null && stockAfter > remaining;
    if (!partial) {
      if (supplied) {
        // Same reasoning, different shelf: only the rows this call claimed go
        // back, and only when the platform is provably still at the stock we
        // read, or a second buyer could be handed a credential that is already
        // sitting in the vault.
        await suppliedStock()
          .releaseClaim(claimed.map((c) => c.ledgerId))
          .catch((e) =>
            console.error("guardian supplied release error:", e.message),
          );
      } else {
        // Scoped to this listing's set: the GGSel release is set-scoped and
        // takes it (a tag-wide one freed every other set the account had
        // already sold on GGSel). Digiseller's release ignores the argument.
        await fulfiller.releaseAccounts(
          claimed.map((c) => c.accountId),
          row.set,
        );
      }
    }
    // An offer archived on the platform's side can never accept products
    // again, but our row stayed "active" — so every pass re-tried the feed and
    // refreshed the same alarm forever. Mirror the platform: mark the listing
    // delisted and close its findings, so it leaves the live set entirely.
    if (!partial && /\barchived\b/i.test(e.message || "")) {
      await MarketplaceListing.updateOne(
        { _id: row._id },
        { $set: { status: "delisted" } },
      );
      await AuditFinding.updateMany(
        { listing: row._id, status: "open" },
        {
          $set: {
            status: "resolved",
            resolution:
              "auto-resolved: offer is archived on " +
              row.marketplace +
              " — listing marked delisted",
            resolvedAt: new Date(),
          },
        },
      );
      console.log(
        "guardian: " +
          row.marketplace +
          " offer " +
          row.externalId +
          " is archived — marked delisted",
      );
      return 0;
    }
    await upsertFinding({
      type: "restock-failed",
      severity: partial ? "high" : "medium",
      marketplace: row.marketplace,
      listing: row._id,
      // One finding per listing, NOT one per pass. Date.now() made this key
      // unique every time, so the dedupe above never matched: each pass
      // inserted a brand-new row and, because an insert counts as isNew, sent
      // another Telegram. A permanently-failing listing therefore re-alerted
      // forever — one archived GGSel offer produced 38 identical open findings.
      // Keyed on the listing, a repeat now just refreshes lastSeenAt.
      dedupeKey: "restock-err:" + row._id,
      message:
        "Auto-feed of " +
        row.marketplace +
        " listing " +
        row.externalId +
        " failed: " +
        e.message +
        (partial
          ? " — stock moved despite the error, so the claimed account(s) " +
            "were kept reserved instead of released (avoids risking a " +
            "double-delivered account); check manually."
          : ""),
    });
    return 0;
  }
  // Enabling autoselling on an empty offer (above) also pauses it, so after
  // the products are attached, sync the sellable quantity to the real stock
  // and re-activate. Without this a freshly-fed offer sits paused — stocked
  // but off sale.
  if (row.marketplace === "ggsel") {
    try {
      const fin = await mp.ggselFinalizeStock(row.externalId);
      if (fin.reactivated) {
        console.log(
          "guardian: re-activated ggsel offer " +
            row.externalId +
            " with " +
            fin.stock +
            " in stock",
        );
      }
      // Deliberately does NOT touch reactivateStreak. A re-activation here is
      // the expected end of a feed — enabling autoselling on a then-empty
      // offer pauses it, so the offer we just filled is *supposed* to need
      // activating, exactly once, right now. The streak counts the pathological
      // case instead: an offer needing re-activation on consecutive passes when
      // nothing fed it (the need <= 0 self-heal branch above). Counting this
      // call site would make every normal restock look like a loop; clearing it
      // would reset a genuine streak the moment a feed landed mid-loop.
      if (!fin.pending) await clearFinalizeFinding(row);
    } catch (e) {
      await upsertFinding({
        type: "restock-failed",
        severity: "high",
        marketplace: row.marketplace,
        listing: row._id,
        dedupeKey: "autosell-sync:" + row._id,
        message:
          "GGSel listing " +
          row.externalId +
          " was fed products but could not be finalized (quantity/activate): " +
          e.message +
          " — the offer may be paused with stock; check it.",
      });
    }
  }
  // An offer-backed row keeps `accountId` / `accountLogin` EMPTY on purpose:
  // those two are exactly what runChecks indexes duplicates off, and all of one
  // offer's accounts sell under the one listing, so filling them would raise a
  // duplicate-account finding on every pass forever. Its logins live in units[]
  // instead, which is where utils/listedLogins.js reads them.
  if (!supplied) {
    await MarketplaceListing.updateOne(
      { _id: row._id },
      {
        $set: {
          accountId: accountIdsOf(row)
            .concat(claimed.map((c) => c.accountId))
            .join(","),
          accountLogin: [
            ...String(row.accountLogin || "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            ...claimed.map((c) => c.login),
          ].join(", "),
        },
      },
    );
  }
  freshFeeds.push({
    marketplace: row.marketplace,
    externalId: row.externalId,
    title: row.title || "",
    units: claimed.length,
    remaining,
    target,
  });
  // A successful feed clears any standing failure for this listing. Now that
  // the failure finding is keyed on the listing rather than the moment, it
  // would otherwise stay open forever once a listing had failed even once:
  // "restock-err:" is not one of the CONDITION_TYPES autoResolveStale sweeps,
  // so nothing else would ever close it. Resolving it here also lets the
  // reopen-on-return path treat a recurrence as genuinely new.
  await AuditFinding.updateMany(
    { dedupeKey: "restock-err:" + row._id, status: "open" },
    {
      $set: {
        status: "resolved",
        resolution: "auto-resolved: a later restock succeeded",
        resolvedAt: new Date(),
      },
    },
  );
  // Log the restock as an already-resolved finding so it shows as activity.
  await AuditFinding.create({
    type: "restocked",
    severity: "info",
    marketplace: row.marketplace,
    listing: row._id,
    accountLogin: claimed.map((c) => c.login).join(", "),
    dedupeKey: "restocked:" + row._id + ":" + Date.now(),
    status: "resolved",
    resolution: "auto-fed",
    resolvedAt: new Date(),
    message:
      "Auto-fed " +
      claimed.length +
      " fresh account(s) to " +
      row.marketplace +
      " listing " +
      row.externalId +
      " (was " +
      remaining +
      "/" +
      target +
      " in stock).",
  });
  // The units we just added are ours, not a buyer's — fold them into the
  // baseline so the next pass measures the drop from the topped-up level.
  // Without this every successful feed would hide that many real sales.
  await MarketplaceListing.updateOne(
    { _id: row._id },
    { $set: { lastStock: remaining + claimed.length } },
  ).catch(() => {});
  return claimed.length;
}

// One Telegram per pass, at most: a restock digest (units auto-fed, which
// means those units SOLD on Plati/GGSel — the closest thing those platforms
// give us to a sale event) and a digest of problems first seen this pass.
// Re-seen findings stay silent so a persistent issue can't spam the chat.
const NOTIFY_LINES = 5;

async function notifyPass() {
  if (freshFeeds.length) {
    const total = freshFeeds.reduce((n, f) => n + f.units, 0);
    const lines = freshFeeds
      .slice(0, NOTIFY_LINES)
      .map(
        (f) =>
          "• " +
          f.marketplace +
          " " +
          (f.title ? f.title.slice(0, 60) : f.externalId) +
          " — fed " +
          f.units +
          " (was " +
          f.remaining +
          "/" +
          f.target +
          ")",
      );
    if (freshFeeds.length > NOTIFY_LINES) {
      lines.push("…and " + (freshFeeds.length - NOTIFY_LINES) + " more");
    }
    await sendTelegram(
      "📦 RESTOCKED " +
        total +
        " unit(s) — those units sold\n\n" +
        lines.join("\n"),
    );
  }
  // "restocked" is the success side of a feed, already covered above.
  const problems = freshFindings.filter((f) => f.severity !== "info");
  if (problems.length) {
    const lines = problems
      .slice(0, NOTIFY_LINES)
      .map((f) => "• [" + (f.severity || "medium") + "] " + f.message);
    if (problems.length > NOTIFY_LINES) {
      lines.push("…and " + (problems.length - NOTIFY_LINES) + " more");
    }
    await sendTelegram(
      "⚠️ GUARDIAN found " +
        problems.length +
        " new issue(s)\n\n" +
        lines.join("\n") +
        "\n\nReview them in the app under More → Integrity.",
    );
  }
  // What the healer repaired by itself. Reported separately from the findings
  // digest so "fixed itself" never reads as "needs your attention"; anything it
  // gave up on is called out, because those are the only ones left for a human.
  if (
    freshHeals &&
    (freshHeals.healed || freshHeals.parked || freshHeals.escalated)
  ) {
    const lines = (freshHeals.notes || [])
      .slice(0, NOTIFY_LINES)
      .map((n) => "• " + n);
    if ((freshHeals.notes || []).length > NOTIFY_LINES) {
      lines.push("…and " + (freshHeals.notes.length - NOTIFY_LINES) + " more");
    }
    await sendTelegram(
      "🔧 AUTO-HEAL fixed " +
        freshHeals.healed +
        " issue(s)" +
        (freshHeals.parked
          ? ", " + freshHeals.parked + " need(s) a human"
          : "") +
        (freshHeals.escalated
          ? ", " + freshHeals.escalated + " escalated (stuck)"
          : "") +
        "\n\n" +
        lines.join("\n"),
    );
  }
}

// A marketplace that refused every stock read is ONE problem — the account is
// blocked or the key is revoked — so it gets one high finding naming how much
// of the market it took down, instead of one per affected listing.
async function reportRefusals(refusals, seenKeys) {
  for (const [marketplace, r] of refusals) {
    const key = "platform-refused:" + marketplace;
    seenKeys.add(key);
    await upsertFinding({
      type: "stock-unknown",
      severity: "high",
      marketplace,
      dedupeKey: key,
      message:
        marketplace +
        " refused every stock read this pass (" +
        r.n +
        " listing(s) skipped) — " +
        r.reason +
        ". Auto-feed for this marketplace is down until the account is restored.",
    });
  }
}

// ------------------------------------------------------------------
// One guardian pass
// ------------------------------------------------------------------
async function runOnce() {
  if (running) return lastRun;
  running = true;
  const startedAt = new Date();
  freshFindings = [];
  freshFeeds = [];
  freshHeals = null;
  try {
    // Uncapped on purpose. This was `.limit(500)` with no sort, the same shape
    // of bug that silently froze the Gameflip sale sweep: natural order means a
    // fixed tail is skipped on EVERY pass once the fleet outgrows the cap, so
    // those listings are never fed or healed and nothing reports them missing.
    // The scope was already at 490 of 500 when that was found — days of growth
    // from losing rows quietly. A pass is bounded by the work it finds, not by
    // an arbitrary page size.
    const rows = await MarketplaceListing.find({
      status: "active",
      autoDeliver: true,
      bulkOfferId: null, // bulk-pack rows are the bulk loop's (docs/bulk-packs/CONTRACT.md H5)
    }).lean();
    const seenKeys = new Set();
    const refusals = new Map();
    // Sales inferred from stock drops are collected here and recorded after the whole
    // pass has been read (flushPendingSales); null = the guard is switched off and each
    // sale is recorded as it is read, exactly as before.
    const guardCfg = massDropConfig();
    const pendingSales = guardCfg.enabled ? [] : null;
    let fed = 0;
    for (const row of rows) {
      try {
        fed += await feedListing(row, seenKeys, refusals, pendingSales);
      } catch (e) {
        console.error("guardian feed error:", e.message);
      }
    }
    let salesFlush = null;
    if (pendingSales) {
      try {
        salesFlush = await flushPendingSales(pendingSales, guardCfg);
      } catch (e) {
        console.error("guardian sale flush error:", e.message);
      }
    }
    await reportRefusals(refusals, seenKeys);
    const found = await runChecks(rows, seenKeys);
    await autoResolveStale(seenKeys);
    // Repair what this pass (and earlier ones) turned up. Runs last so it acts
    // on a settled picture: conditions that cleared by themselves have already
    // been auto-resolved and are never "fixed" with needless marketplace calls.
    // Isolated because a healer failure must not cost us the pass's detection.
    let healResult = null;
    try {
      // Required lazily: guardianAutoHeal -> guardianFixes -> this module, so a
      // top-level require would be a cycle and hand the healer a half-built
      // exports object.
      const { healOpenFindings } = require("./guardianAutoHeal");
      healResult = await healOpenFindings();
    } catch (e) {
      console.error("guardian auto-heal error:", e.message);
    }
    const open = await AuditFinding.countDocuments({ status: "open" });
    lastRun = {
      at: startedAt,
      tookMs: Date.now() - startedAt.getTime(),
      listingsChecked: rows.length,
      sales: salesFlush,
      accountsFed: fed,
      issuesDetected: found,
      openFindings: open,
      autoHealed: healResult ? healResult.healed : 0,
      autoHealFailed: healResult ? healResult.failed : 0,
      autoHealParked: healResult ? healResult.parked : 0,
      autoHealEscalated: healResult ? healResult.escalated || 0 : 0,
    };
    if (
      healResult &&
      (healResult.healed || healResult.parked || healResult.escalated)
    ) {
      freshHeals = healResult;
    }
    notifyPass().catch((e) =>
      console.error("guardian notify error:", e.message),
    );
    return lastRun;
  } finally {
    running = false;
  }
}

function status() {
  return { running, lastRun };
}

// Run the auto-feed for ONE listing right now (the Integrity tab's
// "Retry restock" fix). Same feedListing path as a pass, so a success also
// clears the standing restock-err finding and logs the restock activity row.
async function feedOne(listingId) {
  const row = await MarketplaceListing.findOne({
    _id: listingId,
    status: "active",
    autoDeliver: true,
    bulkOfferId: null, // never feed a bulk-pack row (docs/bulk-packs/CONTRACT.md H5)
  }).lean();
  if (!row) {
    throw new Error("Listing is not an active auto-delivery listing");
  }
  return feedListing(row, new Set());
}

const TICK_MS = 5 * 60 * 1000;
let started = false;

function start() {
  if (started) return;
  started = true;
  // The Plati store keeps its own products (utils/platiStore). Started from
  // here, guarded: a broken optional module must never stop the feeds.
  try {
    require("./platiStore").start();
  } catch (e) {
    console.error("plati store failed to start:", e.message);
  }
  const tick = async () => {
    try {
      await runOnce();
    } catch (e) {
      console.error("marketplace guardian error:", e.message);
    }
    const t = setTimeout(tick, TICK_MS);
    if (t.unref) t.unref();
  };
  const t = setTimeout(tick, TICK_MS);
  if (t.unref) t.unref();
}

module.exports = {
  runOnce,
  status,
  start,
  feedOne,
  classifyUnit,
  evaluateMassDrop,
  massDropConfig,
  flushPendingSales,
  recordInferredSale,
  MASS_DROP_DEFAULTS,
  MASS_DROP_WINDOW_MS,
  summarizeDrops,
  nothingToFeedReason,
  platformRefusedRead,
  // Shared with the publish route so the empty-render refusal has one copy
  // (S2). See the comment on the function.
  suppliedUnitsOrRefuse,
  CLAIM_TAGS,
};
