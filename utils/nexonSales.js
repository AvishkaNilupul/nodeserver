// JavaScript, Nexon Studio, Node.js 20, MapleStory Global.
"use strict";
const { setInterval } = require("node:timers");
const { setTimeout: delay } = require("node:timers/promises");
const studio = require("./nexonStudio");
const crypto = require("node:crypto");
const path = require("node:path");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const Account = require("../models/NexonAccount");
const Listing = require("../models/NexonListing");
const Session = require("../models/BuyerMailSession");
const { isEncrypted, decrypt } = require("./secretBox");
const { readOwned } = require("./nexonBuyerMail");

const KEY = "maple-na",
  DAY = 86400000,
  PRICE = 1.79;
const SECTION = {
  key: KEY,
  gameId: "120",
  tradeEnvironmentId: "0",
  offerAttributes: [],
  seoAlias: "maplestory-accounts-for-sale",
};
const TITLE =
  "Fresh Nexon Account for MapleStory Global | PC | US | 7-Day Email Code Access";
const DESCRIPTION = [
  "Start a new MapleStory Global account on PC using the Nexon Launcher. This is a US-registered Nexon account for North America. No Steam link, characters, game progress, items, currency or cosmetics are included.",
  "Email verification and a fresh Nexon web login have passed. In-game access has not been tested. Global MapleStory requires a supported location. US registration does not override regional restrictions.",
  "Instant delivery includes the Nexon login and a separate password for a private mail page. You can read new Nexon messages there for seven days from purchase. The original Outlook inbox and its password are not included.",
  "Sign in to Nexon, change the linked email to your own and update the password during that window. If you need help, contact us through your Eldorado order.",
].join("\n\n");
const INFO =
  "Use Account Details for the Nexon Launcher. Use Email Details only on the provided mail page. It shows new Nexon mail for seven days from purchase. If your order is still syncing, retry in a minute. Open Nexon Account Settings, change your email to your own, and set a new password. Outlook access is not included.";
const PROFILES = Object.freeze({
  [KEY]: {
    key: KEY,
    title: TITLE,
    description: DESCRIPTION,
    price: PRICE,
    maxUnits: 2,
  },
  "maple-kronos-lethe-88": {
    key: "maple-kronos-lethe-88",
    title: "MapleStory NA Kronos | Lv. 88 Lethe | Permanent Event Damage Skin",
    price: 7.99,
    maxUnits: 1,
    description: [
      "MapleStory Global, North America, Kronos (Heroic). Level 88 Lethe, VesperOath. In-game access was verified on December 28, 2026. Hyper Burning was unused at the last check. No Steam link.",
      "Sovereign of Oaths Damage Skin (Unit) is applied and saved in Damage Skin storage, verified after signing back in. The skin is permanent. Basic Damage Skin is also saved. The first-character mission rewards have already been claimed. No rarity claim is made.",
      "Lil Fel Pet Package was last verified unopened; package expiry February 10, 2027 at 02:00 UTC. Opening grants a 90-day extendable pet and permanent Star Trail pet equipment. Sweet Spirit is already activated; its 30-day timer started by December 27, 2026 at 23:56 UTC. Pets are not permanent. No level 101 rewards are included.",
      "Progression included short automated combat and movement tests. Account enforcement by the game publisher remains a risk.",
      "Instant delivery includes the Nexon login and a separate password for a private mail page showing new Nexon messages for seven days from purchase. The original Outlook inbox and its password are not included. Change the linked email to your own and update the password during that window. Global MapleStory requires a supported location; US registration does not override regional restrictions. Contact us through your Eldorado order if you need help.",
    ].join("\n\n"),
  },
});
const ORDER_STATES = [
  "Paid",
  "Delivered",
  "Received",
  "Completed",
  "Disputed",
  "Canceled",
];
const CLOSED = /^(Closed|SoldOut)$/i;
const envId = (o) =>
  String(
    o?.tradeEnvironmentId ??
      o?.augmentedGame?.tradeEnvironmentId ??
      o?.tradeEnvironmentValues?.[0]?.id ??
      "",
  );
function fail(code) {
  const err = Error(code);
  err.publicCode = code;
  throw err;
}
function provider() {
  const base = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) fail("mail_url_missing");
  return base + "/mail/";
}
const listed = (l) => l.units.filter((u) => !u.orderId);
function checkAccount(a) {
  if (
    !a ||
    a.country !== "US" ||
    !["nexon-studio", "verified-local-test"].includes(a.source)
  )
    return "unsupported_account";
  if (
    !a.emailVerifiedAt ||
    !a.freshLoginVerifiedAt ||
    !a.signupJobId ||
    !a.nexonTag
  )
    return "verification_incomplete";
  if (!isEncrypted(a.password) || !decrypt(a.password))
    return "credential_unavailable";
  return "";
}
function parseIds(input, maximum = 2) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > maximum ||
    input.some((id) => typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id)) ||
    new Set(input).size !== input.length
  )
    fail("select_one_or_two_accounts");
  return input;
}
// Retry isolated pool failures, never marketplace writes or ownership denials.
const RETRY_DELAYS = [3000, 17000];
const TRANSIENT = new Set([
  "mail_network",
  "mail_busy",
  "mail_service_down",
  "mail_timeout",
  "imap_read_failed",
  "mail_read_failed",
]);
function failureReason(err) {
  if (TRANSIENT.has(err?.mailReason)) return err.mailReason;
  if (
    [
      "mail_access_denied",
      "mail_invalid_response",
      "mail_ownership_changed",
    ].includes(err?.mailReason)
  )
    return err.mailReason;
  if (
    [
      "mail_ownership_changed",
      "mail_ownership_missing",
      "mailbox_unreadable",
      "viewer_unavailable",
    ].includes(err?.message)
  )
    return err.message;
  return "mail_check_failed";
}
function listingInbox(account, top, signal) {
  return readOwned(account, top, (path, body) =>
    studio.mail(path, body, signal),
  );
}
function createService({
  eld,
  inbox = listingInbox,
  wait = delay,
  key = KEY,
} = {}) {
  if (!Object.hasOwn(PROFILES, key)) fail("unknown_sale_profile");
  const {
    key: listingKey,
    title: TITLE,
    description: DESCRIPTION,
    price: PRICE,
    maxUnits,
  } = PROFILES[key];
  const market = () => eld || require("./eldoradoAccountOffers");
  async function overview() {
    const l = await Listing.findById(listingKey).lean();
    const rows = (l?.units || []).map((u) => ({
      id: String(u.accountId),
      state: u.orderId
        ? u.orderState
        : l.phase === "submitted"
          ? "checking"
          : "listed",
      soldAt: u.soldAt,
      orderId: u.orderId,
    }));
    return {
      key: listingKey,
      maxUnits,
      title: TITLE,
      description: DESCRIPTION,
      price: PRICE,
      url: l?.externalId ? market().offerUrl(l.externalId, SECTION) : "",
      status: l?.state || "Draft",
      quantity: l?.quantity ?? 0,
      checkedAt: l?.checkedAt,
      lastHealthCheck: l?.lastHealthCheck,
      lastPause: l?.lastPause,
      lastMailIncident: l?.lastMailIncident,
      issue: l?.issue || "",
      pending: l?.phase === "submitted",
      command: l?.command || "",
      queue: (l?.queue || []).map(String),
      units: rows,
    };
  }
  async function inspect(ids, l) {
    provider();
    const accounts = [];
    for (const id of parseIds(ids, maxUnits)) {
      const a = await Account.findById(id).select("+password").lean();
      const reason = checkAccount(a);
      if (reason) fail(reason);
      if ((a.saleProfile || KEY) !== listingKey)
        fail("account_profile_mismatch");
      if (listingKey !== KEY && a.gameAccess !== "verified")
        fail("game_verification_required");
      if (listingKey === KEY && a.gameAccess === "verified")
        fail("verified_game_requires_separate_offer");
      if (l?.units.some((u) => String(u.accountId) === id))
        fail("already_reserved");
      if (
        await Listing.exists({
          _id: { $ne: listingKey },
          $or: [{ "units.accountId": id }, { queue: id }],
        })
      )
        fail("already_reserved");
      if (
        accounts.some(
          (b) =>
            b.email === a.email ||
            b.nexonTag.toLowerCase() === a.nexonTag.toLowerCase(),
        ) ||
        (await Account.exists({ _id: { $ne: a._id }, nexonTag: a.nexonTag }))
      )
        fail("duplicate_identity");
      if (
        await Session.exists({
          inboxAddress: a.email,
          revokedAt: null,
          expiresAt: { $gt: new Date() },
        })
      )
        fail("existing_mail_session");
      try {
        await inbox(a, 1);
      } catch {
        fail("exclusive_mail_check_failed");
      }
      accounts.push(a);
    }
    return accounts;
  }
  async function action(input = {}) {
    const { op, ids } = input;
    if (!["check", "queue", "cancel", "pause", "resume", "sync"].includes(op))
      fail("unknown_action");
    const existing = await Listing.findById(listingKey).lean();
    if (op === "check" || op === "queue") {
      await inspect(ids, existing);
      if (op === "check") return { checked: ids.length };
      if (input.price !== PRICE || input.limitedMail !== true)
        fail("confirm_price_and_limited_mail");
    }
    if (!existing) {
      if (op !== "queue") fail("listing_not_found");
      try {
        await Listing.create({ _id: listingKey, queue: ids });
      } catch (e) {
        if (e.code === 11000) fail("listing_busy");
        throw e;
      }
      return { accepted: true };
    }
    const query = {
      _id: listingKey,
      __v: existing.__v,
      $or: [{ lease: null }, { leaseUntil: { $lte: new Date() } }],
    };
    let patch;
    if (op === "cancel") {
      if (existing.phase !== "idle" || !existing.queue.length)
        fail("cannot_cancel_submission");
      patch = { queue: [] };
    } else if (op === "queue") {
      if (
        existing.phase !== "idle" ||
        existing.queue.length ||
        existing.command
      )
        fail("listing_busy");
      patch = { queue: ids, issue: "" };
    } else {
      if (existing.command || (op !== "sync" && !existing.externalId))
        fail("listing_busy");
      patch = { command: op };
    }
    const r = await Listing.updateOne(query, { $set: patch, $inc: { __v: 1 } });
    if (!r.modifiedCount) fail("listing_busy");
    return { accepted: true };
  }

  // An interrupted preparation is safe to undo because no outbound write can
  // precede the submitted checkpoint. After submission all units stay held.
  async function undoPreparation(l) {
    const ids = l.units
      .filter((u) => l.queue.some((a) => a.equals(u.accountId)))
      .map((u) => u.sessionId);
    await Session.updateMany(
      { _id: { $in: ids }, kind: "nexon", stage: "listed", revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: "unlisted" } },
    );
    l.units = l.units.filter((u) => !ids.includes(u.sessionId));
    l.phase = "idle";
    l.queue = [];
  }
  async function matchingOffers() {
    const hits = [];
    // Other managed products share the game and region but have their own stock.
    const others = await Listing.find({
      _id: { $ne: listingKey },
      externalId: { $exists: true, $ne: "" },
    })
      .select("externalId")
      .lean();
    const otherIds = new Set(others.map((l) => l.externalId));
    for (let pageIndex = 1; pageIndex <= 10; pageIndex++) {
      const rows = await market().myAccountOffers({
        gameId: SECTION.gameId,
        pageIndex,
        pageSize: 20,
      });
      for (const o of rows) {
        if (otherIds.has(String(o.id))) continue;
        if (!envId(o) || envId(o) === "0" || o.offerTitle === TITLE)
          hits.push(o);
      }
      if (rows.length < 20) return hits;
    }
    fail("offer_list_incomplete");
  }
  async function prepare(l) {
    const accounts = await inspect(l.queue.map(String), l);
    const api = market();
    const permission = await api.epicPermission(SECTION.gameId);
    if (permission.canSell !== true || permission.error)
      fail("seller_check_failed");
    if (!l.externalId && (await matchingOffers()).length)
      fail("existing_maple_offer");
    if (!l.image?.largeImage)
      l.image = await api.uploadImage(
        path.join(__dirname, "../public/nexon/maple-na.jpg"),
      );
    const units = accounts.map((a) => ({
      accountId: a._id,
      sessionId: new mongoose.Types.ObjectId(),
      offeredAt: new Date(),
    }));
    l.units.push(...units);
    l.phase = "preparing";
    await l.save();
    const entries = [];
    for (const [i, a] of accounts.entries()) {
      const password = crypto.randomBytes(18).toString("base64url");
      await Session.create({
        _id: units[i].sessionId,
        kind: "nexon",
        nexonAccountId: a._id,
        inboxAddress: a.email,
        stage: "listed",
        marketplace: "eldorado",
        passwordHash: await bcrypt.hash(password, 10),
        expiresAt: new Date(Date.now() + 365 * DAY),
      });
      entries.push({
        accountLogin: a.email,
        accountPassword: decrypt(a.password),
        emailLogin: a.email,
        emailPassword: password,
        emailProviderUrl: provider(),
        additionalInfo: INFO,
      });
    }
    const dto = {
      title: TITLE,
      description: DESCRIPTION,
      priceUsd: PRICE,
      section: SECTION,
      mainOfferImage: l.image.toObject(),
      offerImages: [],
      hasOriginalEmail: false,
      recoverByTitle: false,
      entries,
    };
    api.offerDto(dto);
    if (l.externalId) {
      const { offer, entries: old } = await stock(l);
      checkOffer(offer);
      if (old.length || !CLOSED.test(offer.offerState))
        fail("refill_requires_sold_out");
    }
    if (+l.leaseUntil < Date.now() + 60000) fail("preflight_timeout");
    l.phase = "submitted";
    l.queue = [];
    await l.save();
    if (!l.externalId) {
      const made = await api.createAccountOffer(dto);
      if (!made.id) fail("waiting_for_offer_id");
      l.externalId = made.id;
      await l.save();
    } else {
      await api.updateAccountOffer(l.externalId, dto);
    }
  }
  async function stock(l) {
    const offer = await market().getAccountOffer(l.externalId);
    const entries = await market().getAccountEntries(l.externalId);
    if (
      !offer ||
      String(offer.id) !== l.externalId ||
      String(offer.gameId) !== "120" ||
      offer.category !== "Account" ||
      envId(offer) !== "0"
    )
      fail("offer_identity_changed");
    if (
      offer.quantity == null ||
      entries.length !== Number(offer.quantity) ||
      entries.some((e) => !e.accountLogin || !e.id || e.legacy) ||
      new Set(entries.map((e) => e.id)).size !== entries.length
    )
      fail("unreadable_stock");
    l.quantity = entries.length;
    l.state = offer.offerState;
    return { offer, entries };
  }
  function checkOffer(offer) {
    if (
      offer.offerTitle !== TITLE ||
      offer.hasOriginalEmail !== false ||
      offer.guaranteedDeliveryTime !== "Instant" ||
      String(offer.description || "")
        .replace(/\r\n/g, "\n")
        .trim() !== DESCRIPTION
    )
      fail("offer_details_changed");
    const price = offer.pricePerUnitInUSD || offer.pricePerUnit;
    if (price?.currency !== "USD" || Number(price.amount) !== PRICE)
      fail("offer_price_changed");
  }
  async function viewerAccount(u) {
    const a = await Account.findById(u.accountId)
      .select("email signupJobId")
      .lean();
    if (
      !a ||
      !(await Session.exists({
        _id: u.sessionId,
        nexonAccountId: a._id,
        kind: "nexon",
        inboxAddress: a.email,
        stage: "listed",
        revokedAt: null,
        expiresAt: { $gt: new Date() },
      }))
    )
      fail("viewer_unavailable");
    return a;
  }

  async function checkLiveMail(l, remaining) {
    if (
      !remaining.length ||
      (!["resume", "sync"].includes(l.command) &&
        l.phase !== "submitted" &&
        l.lastHealthCheck &&
        !(
          l.lastMailIncident?.outcome === "blocked" &&
          l.lastMailIncident.at >= l.lastHealthCheck
        ) &&
        Date.now() - l.lastHealthCheck < 15 * 60000)
    )
      return;

    // Bound the entire probe, including sleep, inside the worker lease.
    const deadline = Math.min(+l.leaseUntil - 60000, Date.now() + 110000);
    const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
    let unit = 0,
      attempts = 0;
    const attemptsByUnit = [];
    try {
      for (const u of remaining) {
        unit++;
        attempts = 0;
        let reason;
        for (;;) {
          attempts++;
          if (Date.now() >= deadline)
            throw Object.assign(Error("deadline"), {
              mailReason: "mail_timeout",
            });
          const account = await viewerAccount(u);
          try {
            // A retry starts from scratch, including both owner reads.
            const messages = await inbox(account, 1, signal);
            if (!Array.isArray(messages)) fail("mailbox_unreadable");
            break;
          } catch (e) {
            reason = failureReason(e);
            const backoff = RETRY_DELAYS[attempts - 1];
            if (
              !TRANSIENT.has(reason) ||
              backoff == null ||
              Date.now() + backoff >= deadline
            )
              throw e;
            await wait(backoff);
          }
        }
        if (reason)
          l.lastMailIncident = {
            at: new Date(),
            unit,
            attempts,
            reason,
            outcome: "recovered",
          };
        attemptsByUnit.push(attempts);
      }
      // A reservation could also have been revoked during another unit's retry.
      for (const [i, u] of remaining.entries()) {
        unit = i + 1;
        attempts = attemptsByUnit[i];
        await viewerAccount(u);
      }
      l.lastHealthCheck = new Date();
    } catch (err) {
      const reason = failureReason(err);
      l.lastMailIncident = {
        at: new Date(),
        unit,
        attempts,
        reason,
        outcome: "blocked",
      };
      if (l.state === "Active") {
        await market().pauseAccountOffer(l.externalId);
        l.state = "Paused";
        l.lastPause = { at: new Date(), reason };
      }
      fail("check_inbox_before_resuming");
    }
  }
  async function matches(u, entry) {
    const a = await Account.findById(u.accountId).select("+password").lean();
    const s = await Session.findOne({
      _id: u.sessionId,
      kind: "nexon",
      nexonAccountId: u.accountId,
    }).lean();
    return (
      !!a &&
      !!s &&
      entry.accountLogin?.toLowerCase() === a.email &&
      entry.accountPassword === decrypt(a.password) &&
      entry.emailLogin?.toLowerCase() === a.email &&
      entry.emailProviderUrl === provider() &&
      s.inboxAddress === a.email &&
      !!entry.emailPassword &&
      (await bcrypt.compare(entry.emailPassword, s.passwordHash))
    );
  }
  async function matchAll(units, entries) {
    const selected = [];
    for (const entry of entries) {
      let hit;
      for (const u of units) {
        if (!selected.includes(u) && (await matches(u, entry))) {
          hit = u;
          break;
        }
      }
      if (!hit) fail("delivery_entry_mismatch");
      selected.push(hit);
    }
    return selected;
  }
  async function activate(l) {
    // This projection is replayable after a crash between saving the order and
    // activating the buyer session. A revoked session can never be reopened.
    for (const u of l.units.filter((u) => u.orderId)) {
      const cancel = u.orderState === "Canceled";
      await Session.updateOne(
        {
          _id: u.sessionId,
          kind: "nexon",
          nexonAccountId: u.accountId,
          revokedAt: null,
          $or: [
            { stage: "listed" },
            ...(cancel ? [{ orderRef: u.orderId, stage: "sold" }] : []),
          ],
        },
        {
          $set: {
            stage: "sold",
            orderRef: u.orderId,
            soldAt: u.soldAt,
            expiresAt: new Date(+u.soldAt + 7 * DAY),
            ...(cancel
              ? { revokedAt: new Date(), revokedReason: "refunded" }
              : {}),
          },
        },
      );
    }
  }
  async function reconcileOrders(l) {
    const orders = await market().ordersInStates(ORDER_STATES, 50);
    let issue;
    for (const o of orders) {
      if (!o.id || String(o.offerId) !== l.externalId) continue;
      const state = o.state?.state || o.orderState;
      if (!ORDER_STATES.includes(state)) continue;
      const id = String(o.id);
      const known = l.units.filter((u) => u.orderId === id);
      if (known.length) {
        for (const u of known)
          if (u.orderState !== "Canceled") u.orderState = state;
        continue;
      }
      try {
        const soldAt = new Date(o.createdDate);
        const qty = Number(o.purchaseQuantity);
        if (
          !o.createdDate ||
          !Number.isFinite(+soldAt) ||
          soldAt > Date.now() ||
          !Number.isInteger(qty) ||
          qty < 1
        )
          fail("invalid_order");
        const details = await market().orderAccountDetails(id);
        if (state === "Canceled" && !details.length) continue;
        if (details.length !== qty) fail("incomplete_order");
        const units = await matchAll(listed(l), details);
        if (units.some((u) => u.offeredAt > soldAt))
          fail("purchase_predates_listing");
        for (const u of units)
          Object.assign(u, { orderId: id, orderState: state, soldAt });
      } catch (e) {
        issue = e;
      }
    }
    await l.save();
    await activate(l);
    if (issue) throw issue;
  }
  async function reconcile(l) {
    if (!l.externalId) {
      const hits = await matchingOffers();
      if (hits.length !== 1 || hits[0].offerTitle !== TITLE)
        fail("waiting_for_offer_id");
      // Do not adopt a same-title manual offer on title alone.
      const candidate = String(hits[0].id);
      let entries = await market().getAccountEntries(candidate);
      if (!entries.length) {
        const orders = await market().ordersInStates(ORDER_STATES, 50);
        for (const o of orders.filter((o) => String(o.offerId) === candidate))
          entries.push(...(await market().orderAccountDetails(o.id)));
      }
      if (!entries.length) fail("waiting_for_offer_id");
      await matchAll(listed(l), entries);
      l.externalId = candidate;
      await l.save();
    }
    await activate(l);
    const priorState = l.state;
    let snapshot;
    try {
      snapshot = await stock(l);
      if (priorState === "Active" && l.state === "Paused")
        l.lastPause = { at: new Date(), reason: "observed_on_marketplace" };
    } catch (e) {
      // An unavailable offer must not strand a buyer who already paid.
      if (
        !l.lastOrderScan ||
        Date.now() - l.lastOrderScan > 2 * 60000 ||
        l.command === "sync"
      ) {
        await reconcileOrders(l);
        l.lastOrderScan = new Date();
      }
      throw e;
    }
    const { offer, entries } = snapshot;
    if (
      entries.length !== listed(l).length ||
      l.command === "sync" ||
      l.units.some(
        (u) =>
          u.soldAt &&
          Date.now() - u.soldAt < 7 * DAY &&
          u.orderState !== "Canceled" &&
          (!l.lastOrderScan || Date.now() - l.lastOrderScan > 10 * 60000),
      )
    ) {
      await reconcileOrders(l);
      l.lastOrderScan = new Date();
    }
    const remaining = listed(l);
    if (entries.length !== remaining.length) fail("stock_waiting_for_order");
    const ordered = await matchAll(remaining, entries);
    for (const [i, u] of ordered.entries()) {
      if (u.entryId && u.entryId !== entries[i].id)
        fail("stock_identity_changed");
      u.entryId = entries[i].id;
    }
    if (l.command === "pause" && /^active$/i.test(l.state)) {
      await market().pauseAccountOffer(l.externalId);
      l.state = "Paused";
      l.lastPause = { at: new Date(), reason: "manual" };
    }
    checkOffer(offer);
    await checkLiveMail(l, remaining);
    const submitted = l.phase === "submitted";
    l.phase = "idle";
    await l.save();
    if (
      remaining.length &&
      ((submitted && CLOSED.test(l.state)) ||
        (l.command === "resume" && /^(paused|closed)$/i.test(l.state)))
    ) {
      await market().resumeAccountOffer(l.externalId);
      l.state = (await stock(l)).offer.offerState;
      if (!/^active$/i.test(l.state)) fail("resume_unconfirmed");
    }
    return offer;
  }
  async function tick() {
    const token = crypto.randomUUID();
    const l = await Listing.findOneAndUpdate(
      {
        _id: listingKey,
        $or: [{ lease: null }, { leaseUntil: { $lt: new Date() } }],
      },
      {
        $set: { lease: token, leaseUntil: new Date(Date.now() + 300000) },
        $inc: { __v: 1 },
      },
      { returnDocument: "after" },
    );
    if (!l) return;
    if (!l.externalId && !l.queue.length && l.phase === "idle") {
      l.command = "";
      l.lease = null;
      l.leaseUntil = null;
      await l.save();
      return;
    }
    try {
      l.issue = "";
      if (l.phase === "preparing") {
        await undoPreparation(l);
        fail("preparation_interrupted");
      }
      if (l.externalId || l.phase === "submitted") {
        const offer = await reconcile(l);
        const expires = Date.parse(offer.expireDate);
        if (
          l.state === "Active" &&
          listed(l).length &&
          !l.command &&
          expires > Date.now() &&
          expires - Date.now() < 3 * DAY &&
          (!l.lastRenewedAt || Date.now() - l.lastRenewedAt > DAY)
        ) {
          // Same as Steam: renew only an active offer with confirmed stock.
          // An interrupted pause is left for review, never blindly resumed.
          l.lastRenewedAt = new Date();
          await l.save();
          await market().pauseAccountOffer(l.externalId);
          l.state = "Paused";
          l.lastPause = { at: new Date(), reason: "renewal" };
          await market().resumeAccountOffer(l.externalId);
          const fresh = await stock(l);
          checkOffer(fresh.offer);
          if (
            fresh.offer.offerState !== "Active" ||
            !(Date.parse(fresh.offer.expireDate) > expires)
          )
            fail("renewal_unconfirmed");
        }
      }
      if (
        l.queue.length &&
        l.command !== "pause" &&
        !listed(l).length &&
        (!l.externalId || CLOSED.test(l.state))
      ) {
        await prepare(l);
        await reconcile(l);
      }
      if (
        l.units.some(
          (u) => u.orderState === "Disputed" || u.orderState === "Canceled",
        )
      )
        l.issue = "order_needs_review";
    } catch (e) {
      if (l.phase === "preparing") await undoPreparation(l);
      l.issue =
        e.publicCode ||
        (l.phase === "submitted" ? "publication_uncertain" : "sync_failed");
      if (
        l.issue !== "publication_uncertain" &&
        l.phase === "idle" &&
        !l.externalId
      )
        l.queue = [];
    } finally {
      l.command = "";
      l.checkedAt = new Date();
      l.lease = null;
      l.leaseUntil = null;
      await l.save();
    }
    return l.issue;
  }
  return { action, overview, tick };
}

const service = createService();
const services = Object.fromEntries(
  Object.keys(PROFILES).map((key) => [
    key,
    key === KEY ? service : createService({ key }),
  ]),
);
async function overview() {
  const offers = await Promise.all(
    Object.values(services).map((s) => s.overview()),
  );
  return { ...offers[0], offers };
}
function action(input = {}) {
  const key = input.key === undefined ? KEY : input.key;
  if (typeof key !== "string" || !Object.hasOwn(services, key))
    fail("unknown_sale_profile");
  return services[key].action(input);
}
let timer,
  running = false,
  lastRun = 0;
async function run() {
  if (!timer || running || Date.now() - lastRun < 10000) return;
  running = true;
  lastRun = Date.now();
  try {
    for (const s of Object.values(services)) {
      try {
        await s.tick();
      } catch {
        console.warn("[nexonSales] product sync failed");
      }
    }
  } catch {
    console.warn("[nexonSales] sync failed");
  } finally {
    running = false;
  }
}
function start() {
  if (timer) return;
  timer = setInterval(run, 60000);
  timer.unref();
}
module.exports = {
  ...service,
  action,
  overview,
  createService,
  start,
  wake: run,
  SECTION,
  TITLE,
  PRICE,
  DESCRIPTION,
  INFO,
  PROFILES,
};
