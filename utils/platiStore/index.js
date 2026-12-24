"use strict";
// The Plati store: our products on Plati.market (Digiseller), planned, stocked
// and followed from one place. Replaces the old way (one product per auto-farm
// set, sales guessed from a shrinking stock number, 581 products and 9 sales).
//
// What it does each round, in this order:
//   1. sales    asks Plati which delivery units were bought and marks exactly
//               those units sold (the guess in marketplaceGuardian.js is off for
//               these rows: they carry qtyTarget 0);
//   2. pull     takes units off whose drops ran out, whose account died, or
//               whose codes are about to stop working;
//   3. refill   tops products up from stock Eldorado does not need (plan.js);
//   4. close    switches off products that are empty and got no new stock;
//   5. list     adds a few new products a day.
//
// Rules it keeps: every product has a picture and the refund feature is off
// (both enforced by the connector), nothing under Plati's price floor, a unit
// leaves the product BEFORE its account goes back on the shelf, and an account
// is only handed back by its own set's reservation, never by the market tag
// (that would also free accounts Plati already sold).
//
// Rows: MarketplaceListing, note "plati store…", origin "manual" so no
// auto-farm code reprices or closes them. Account rows keep units[].contentId =
// Plati's unit id; code rows keep the ledger id there, like every other
// offer-backed row, and Plati's id on the ledger row.
const fsp = require("fs/promises");
const plan = require("./plan");
const games = require("./games");
const texts = require("./texts");

const MARKET = "digiseller";
const NOTE = "plati store";
const NOTE_RE = /^plati store/;
const DAY = 864e5;
const SALES_LOOKBACK_DAYS = 14;
const RIVALS_TTL_MS = 6 * 3600e3;
// Planning reads the whole archive for some 20 games; stock does not change
// fast enough to do that every round.
const PLAN_EVERY_MS = 3 * 3600e3;
const PUBLISH_GAP_MS = 5000;
// How often the log gets a sign of life when nothing else happens.
const ALIVE_EVERY_MS = 3 * 3600e3;
const OVERWATCH_GAME_NO = "12";
// Plati cataloguer (read 2026-12-23): Overwatch, platform Battle.net, and the
// section's one required field, content type = Keys.
const CODE_CATEGORY = {
  owner: 1,
  categoryId: "39948",
  attributes: [
    { attributeId: 68776, attributeValueId: 190532 },
    { attributeId: 37478, attributeValueId: 84220 },
  ],
};
const RU_SOURCE_RE = /официальн|трансляц|перевод/i;

const REAL = {
  mp: () => require("../marketplaces"),
  settings: () => require("../settings").getAutoFarm(),
  Listing: () => require("../../models/MarketplaceListing"),
  DropSet: () => require("../../models/DropSet"),
  DropLog: () => require("../../models/DropLog"),
  BotAccount: () => require("../../models/BotAccount"),
  CodeProduct: () => require("../../models/CodeProduct"),
  CodeStock: () => require("../../models/CodeStock"),
  SuppliedAccount: () => require("../../models/SuppliedAccount"),
  shop: () => require("../../routes/shopRoutes"),
  listed: () => require("../listedLogins"),
  reservation: () => require("../dropReservation"),
  supplied: () => require("../suppliedStock"),
  decrypt: (v) => require("../secretBox").decrypt(v),
  unusable: (s) => require("../twitchAccountState").isUnusableScanStatus(s),
  deliveryCode: (l, p) => require("../digisellerFulfiller").digisellerDeliveryCode(l, p),
  setCover: (set) => require("../listingCover").buildSetCover(set, { marketplace: MARKET, kind: "claimed" }),
  codeCover: (p) => require("../codeShop/cover").createCover().build(p, { marketplace: MARKET }),
  checkText: (t) => require("../codeShop/textGuard").checkBuyerText(t),
  recordSale: (a) => require("../saleLearning").recordListingSale(a),
  telegram: (t) => require("../telegram").sendTelegram(t),
  log: (e) => require("../systemLog").logEvent(e),
  // plati.market, not plati.io: from the server plati.io opens and then stalls
  // (2026-12-23, 3 of 3 reads cut at 12 s; plati.market answered in 1 s).
  search: async (query, page) =>
    (await require("axios").get("https://plati.market/api/search.ashx", {
      params: { query, pagesize: 100, pagenum: page, visibleOnly: true, response: "json" },
      timeout: 10000,
    })).data,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const str = (v) => (v === undefined || v === null ? "" : String(v));
const errText = (e) => str((e && e.message) || e).slice(0, 300);
const undelivered = (row) => (row.units || []).filter((u) => u && u.contentId && !u.deliveredAt);

function createStore(overrides = {}) {
  const d = { ...REAL, ...overrides };
  const rivalCache = new Map();
  const refundSeen = new Set();
  const unknownSeen = new Set();
  let plannedAt = 0;
  let chain = Promise.resolve();
  let last = null;

  // One job at a time: a tick, a manual run and a take-down never interleave.
  function locked(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }
  const cfg = () => plan.config((d.settings() || {}).platiStore);
  const storeRows = (extra = {}) =>
    d.Listing().find({ marketplace: MARKET, status: "active", note: NOTE_RE, ...extra }).lean();
  const tell = async (text) => {
    try { await d.telegram(text); } catch (e) { console.error("plati store telegram:", errText(e)); }
  };
  const note = (action, subject, detail, severity = "info") => {
    try { d.log({ category: "plati-store", action, severity, subject: str(subject), detail }); } catch { /* never blocks */ }
  };

  /* ------------------------------- sales -------------------------------- */

  // Plati names the unit it sold, so a sale is matched on that id or not at all.
  async function syncSales() {
    const sales = await d.mp().digisellerSales({ since: new Date(d.now() - SALES_LOOKBACK_DAYS * DAY) });
    const out = { read: sales.length, marked: 0, unknown: 0, refunds: 0 };
    for (const s of sales) {
      if (!s.productId || !s.contentId) continue;
      const row = await d.Listing().findOne({ marketplace: MARKET, externalId: s.productId, note: NOTE_RE }).lean();
      if (!row) continue;
      let unitId = s.contentId;
      if (row.accountOffer) {
        const unit = await d.SuppliedAccount().findOne({ market: MARKET, contentId: s.contentId }, { _id: 1 }).lean();
        unitId = unit ? String(unit._id) : "";
      }
      const unit = (row.units || []).find((u) => u.contentId === unitId);
      if (!unit) {
        out.unknown++;
        if (unknownSeen.has(s.contentId)) continue;
        unknownSeen.add(s.contentId);
        note("unknown-unit", s.productId, "Plati sold a unit this row does not know (order " + s.invoiceId + ")", "warn");
        continue;
      }
      if (s.returned) {
        out.refunds++;
        if (!refundSeen.has(s.invoiceId) && +s.paidAt > d.now() - 2 * DAY) {
          refundSeen.add(s.invoiceId);
          await tell("Plati: order " + s.invoiceId + " was refunded (" + row.title + ")");
        }
      }
      if (unit.deliveredAt) continue;
      const res = await d.Listing().updateOne(
        { _id: row._id, units: { $elemMatch: { contentId: unitId, deliveredAt: null } } },
        { $set: { "units.$.deliveredAt": s.paidAt, "units.$.orderId": s.invoiceId } },
      );
      if (!res.modifiedCount) continue;
      if (row.accountOffer) {
        await d.supplied().markDelivered([unitId], { orderId: s.invoiceId, market: MARKET });
        await d.Listing().updateOne({ _id: row._id }, { $inc: { unitsSold: 1 } });
      } else {
        const set = await d.DropSet().findById(row.set).lean();
        await d.recordSale({ listing: row, set, units: 1, at: s.paidAt, priceUsd: Number(row.price) || 0 });
      }
      out.marked++;
      note("sold", row.externalId, row.title);
      await tell("Sold on Plati: " + row.title + " ($" + (Number(row.price) || 0).toFixed(2) + ")");
    }
    return out;
  }

  /* -------------------------------- pull -------------------------------- */

  // Take units out of a product, then give their stock back. Digiseller refuses
  // to delete a unit it already handed out, so a unit that will not come out
  // stays reserved and is looked at again after the next sales read.
  async function pullUnits(row, units) {
    const out = { pulled: 0, stuck: 0 };
    let platformId = (u) => u.contentId;
    if (row.accountOffer && units.length) {
      const led = await d.SuppliedAccount().find({ _id: { $in: units.map((u) => u.contentId) } }, { contentId: 1 }).lean();
      const by = new Map(led.map((x) => [String(x._id), str(x.contentId)]));
      platformId = (u) => by.get(u.contentId) || "";
    }
    for (const u of units) {
      const id = platformId(u);
      try {
        if (!id) throw new Error("no Plati unit id on record");
        await d.mp().digisellerRemoveContent(row.externalId, id);
      } catch (e) {
        out.stuck++;
        note("pull-refused", row.externalId, errText(e), "warn");
        continue;
      }
      if (row.accountOffer) await d.supplied().releaseClaim([u.contentId], { statuses: ["fed"] });
      else await d.reservation().releaseSetForAccounts([u.accountId], String(row.set), MARKET);
      await d.Listing().updateOne({ _id: row._id }, { $pull: { units: { contentId: u.contentId, deliveredAt: null } } });
      out.pulled++;
    }
    return out;
  }

  async function badAccountUnits(row, units) {
    const ids = units.map((u) => u.accountId).filter(Boolean);
    if (!ids.length) return [];
    const set = await d.DropSet().findById(row.set).lean();
    const expired = set ? await d.reservation().expiredUnitAccounts(ids, set) : new Set();
    const accs = await d.BotAccount().find({ _id: { $in: ids } }, { lastScanStatus: 1, suspendedAt: 1 }).lean();
    const dead = new Set(accs.filter((a) => a.suspendedAt || d.unusable(a.lastScanStatus)).map((a) => String(a._id)));
    return units.filter((u) => expired.has(u.accountId) || dead.has(u.accountId));
  }

  async function badCodeUnits(row, units, c) {
    const offer = await d.supplied().offerFor(row);
    if (!offer || !d.supplied().deliveryEnabled(offer) || offer.status !== "active") return units;
    const cut = new Date(d.now() + c.codePullHours * 3600e3);
    const soon = await d.CodeStock().distinct("unit", { unit: { $in: units.map((u) => u.contentId) }, useBy: { $ne: null, $lt: cut } });
    const s = new Set(soon.map(String));
    return units.filter((u) => s.has(u.contentId));
  }

  async function pullBad(c) {
    const out = { pulled: 0, stuck: 0 };
    for (const row of await storeRows()) {
      const units = undelivered(row);
      if (!units.length) continue;
      const bad = row.accountOffer ? await badCodeUnits(row, units, c) : await badAccountUnits(row, units);
      if (!bad.length) continue;
      const r = await pullUnits(row, bad);
      out.pulled += r.pulled;
      out.stuck += r.stuck;
    }
    return out;
  }

  /* ------------------------------ accounts ------------------------------ */

  // Per account: sellable days left of the set's drops, and how many different
  // rewards of the game it holds.
  async function accountFacts(ids, set) {
    const R = d.reservation();
    const max = R.sellableMaxAgeDays();
    const keys = R.setKeys(set);
    const rows = await d.DropLog().aggregate([
      { $match: { account: { $in: ids }, game: set.items[0].game, ...R.AVAILABLE_DROP } },
      { $group: {
        _id: "$account",
        oldest: { $min: { $cond: [{ $in: ["$itemKey", keys] }, "$awardedAt", null] } },
        kinds: { $addToSet: "$itemKey" },
      } },
    ]);
    return new Map(rows.filter((r) => r.oldest).map((r) => [
      String(r._id),
      { days: max - (d.now() - +new Date(r.oldest)) / DAY, kinds: r.kinds.length },
    ]));
  }

  // Free accounts for a set, the ones that run out first at the front: Plati
  // uses up what would be lost, the long-lived accounts stay for Eldorado.
  async function candidates(set, c, listed) {
    const list = d.listed().notListed(await d.shop().availableAccountsForSet(set), listed);
    if (!list.length) return [];
    const facts = await accountFacts(list.map((x) => x.accountId), set);
    const most = Math.max(d.reservation().setKeys(set).length * c.richFactor, 2);
    return list
      .map((x) => ({ accountId: String(x.accountId), login: x.login, days: 0, kinds: 0, ...facts.get(String(x.accountId)) }))
      .filter((x) => x.days >= c.minDaysLeft && x.kinds <= most)
      .sort((a, b) => a.days - b.days);
  }

  async function soldElsewhere(game) {
    const rows = await d.DropLog().distinct("account", {
      game, soldAt: { $gte: new Date(d.now() - 30 * DAY) }, soldToUsername: { $not: /^digiseller/ },
    });
    return rows.length;
  }

  // Free for Plati = accounts for this set minus what the other markets keep.
  async function freeFor(set, c, listed, sold30) {
    const list = await candidates(set, c, listed);
    const mid = list.length ? list[list.length >> 1].days : 0;
    const keep = plan.keepFor({ sold30, daysLeft: mid }, c);
    return { list, keep, free: Math.max(0, list.length - keep), daysLeft: Math.round(mid) };
  }

  async function claim(set, list, want) {
    const out = [];
    for (const x of list) {
      if (out.length >= want) break;
      const ok = await d.reservation().reserveSetOnAccount(x.accountId, set, { soldToUsername: MARKET, soldSetId: String(set._id) });
      if (!ok) continue;
      const a = await d.BotAccount().findById(x.accountId, { login: 1, credUsername: 1, credPassword: 1 }).lean();
      const login = str(a && (a.login || a.credUsername));
      const password = a ? d.decrypt(a.credPassword) : "";
      if (!login || !password) {
        await d.reservation().releaseSetForAccounts([x.accountId], String(set._id), MARKET);
        continue;
      }
      out.push({ accountId: x.accountId, login, code: d.deliveryCode(login, password) });
    }
    return out;
  }
  const giveBack = (set, claimed) =>
    d.reservation().releaseSetForAccounts(claimed.map((x) => x.accountId), String(set._id), MARKET);

  // Put text units into a product. Answers { ids } or { landed } when Plati
  // failed AFTER taking some of them: those accounts must stay reserved.
  async function feed(productId, codes) {
    let before = null;
    try { before = await d.mp().digisellerProductStock(productId); } catch { /* unknown */ }
    try {
      const r = await d.mp().digisellerAddContent(productId, codes);
      const ids = (r && r.contentIds) || [];
      if (ids.length !== codes.length || ids.some((x) => !x)) {
        return { landed: true, error: "Plati did not return an id for every unit" };
      }
      return { ids };
    } catch (e) {
      let after = null;
      try { after = await d.mp().digisellerProductStock(productId); } catch { /* unknown */ }
      const none = after !== null && after === (before === null ? 0 : before);
      return { landed: !none, error: errText(e) };
    }
  }

  const accountUnits = (claimed, ids) =>
    claimed.map((x, i) => ({ contentId: ids[i], accountId: x.accountId, login: x.login, addedAt: new Date(d.now()) }));

  async function stuckFeed(productId, title, error) {
    note("feed-unclear", productId, error, "error");
    await d.mp().digisellerDelist(productId).catch(() => {});
    await tell("Plati store: product " + productId + " (" + title + ") was switched off. Plati failed while taking stock, so its accounts stay reserved. " + error);
  }

  /* -------------------------------- plan -------------------------------- */

  // Null when Plati's search could not be read: the caller must not take that
  // for "no rivals" and price the game blind.
  async function rivals(game) {
    const k = games.key(game);
    const hit = rivalCache.get(k);
    if (hit && hit.until > d.now()) return hit.rows;
    const rows = [];
    try {
      const own = new Set((await d.Listing().distinct("externalId", { marketplace: MARKET })).map(String));
      for (let page = 1; page <= 3; page++) {
        const r = (await d.search(game.replace(/[:]/g, "") + " twitch drops", page)) || {};
        const items = Array.isArray(r.items) ? r.items : [];
        for (const i of items) {
          const name = str(i.name_eng || i.name);
          if (!games.key(name).includes(k) || !/twitch|твич/i.test(name + i.name)) continue;
          if (own.has(str(i.id))) continue;
          rows.push({ count: plan.rewardCount(name), price: Number(i.price_usd) || 0, sold: Number(i.numsold) || 0 });
        }
        if (items.length < 100) break;
      }
      rivalCache.set(k, { rows, until: d.now() + RIVALS_TTL_MS });
    } catch (e) {
      note("rivals-unreadable", game, errText(e), "warn");
      return null;
    }
    return rows;
  }

  // What could go on Plati now, best first. Reads only.
  async function planAccounts(c, { only = null } = {}) {
    const listed = await d.listed().loginsOnActiveListings();
    const active = await d.Listing().find({ marketplace: MARKET, status: "active", set: { $ne: null } }, { set: 1 }).lean();
    const have = new Set(active.map((r) => String(r.set)));
    const out = [];
    for (const info of games.GAMES) {
      if (games.neverList(info.game) || (only && games.key(only) !== games.key(info.game))) continue;
      const all = await d.DropSet().find({ "items.game": info.game, stockSource: { $ne: "noclaim" } }).lean();
      const sets = all.filter((s) => (s.items || []).length && s.items.every((i) => i.itemKey && i.game === info.game));
      if (!sets.length) continue;
      const listedSets = sets.filter((s) => have.has(String(s._id)));
      const room = { ...c, setsPerGame: c.setsPerGame - listedSets.length };
      if (room.setsPerGame < 1) continue;
      const rv = await rivals(info.game);
      if (!rv) continue;
      const stock = await d.shop().stockForSets(sets);
      const sold30 = await soldElsewhere(info.game);
      // A bundle about as big as one already on Plati would be the same product
      // twice.
      const taken = listedSets.map((s) => texts.countOf(s));
      const twin = (n) => taken.some((t) => Math.min(n, t) > Math.max(n, t) * 0.7);
      const ranked = sets
        .filter((s) => !have.has(String(s._id)) && ((stock.get(String(s._id)) || {}).stock || 0) > c.keepMin)
        .map((s) => ({ set: s, count: texts.countOf(s), stock: stock.get(String(s._id)).stock }))
        .filter((r) => !twin(r.count))
        .sort((a, b) => b.count - a.count || b.stock - a.stock);
      const checked = [];
      for (const r of ranked) {
        // The exact picker is slow, so only bundles that could be chosen get it.
        if (checked.length >= 6) break;
        if (checked.some((x) => x.free > 0 && r.count > x.count * 0.7)) continue;
        const f = await freeFor(r.set, c, listed, sold30);
        if (f.daysLeft < c.minDaysNew) f.free = 0;
        checked.push({ ...r, ...f });
        if (checked.filter((x) => x.free > 0).length >= room.setsPerGame) break;
      }
      for (const p of plan.pickSets(checked, room)) {
        const other = await d.Listing().find({ set: p.set._id, status: "active", marketplace: { $nin: [MARKET, "playerauctions"] } }, { price: 1 }).lean();
        const elsewhere = Math.min(...other.map((o) => Number(o.price)).filter((x) => x > 0), Infinity);
        const price = plan.priceFor({ count: p.count, rivals: rv, elsewhere: Number.isFinite(elsewhere) ? elsewhere : 0 });
        out.push({ game: info.game, order: games.infoFor(info.game).order, set: p.set, count: p.count, accounts: p.list.length, keep: p.keep, free: p.free, daysLeft: p.daysLeft, sold30, ...price });
      }
    }
    return out.sort((a, b) => Number(a.beaten) - Number(b.beaten) || a.order - b.order);
  }

  /* ------------------------------- publish ------------------------------ */

  async function publishAccounts(p, c) {
    const set = p.set;
    const text = texts.accountTexts(set);
    const af = d.settings() || {};
    const listed = await d.listed().loginsOnActiveListings();
    const f = await freeFor(set, c, listed, p.sold30 || 0);
    const claimed = await claim(set, f.list, Math.min(c.unitsPerProduct, f.free));
    if (!claimed.length) throw new Error("no free account left for " + set.name);
    let img = "";
    let made = null;
    let row = null;
    try {
      img = await d.setCover(set);
      made = await d.mp().digisellerPublish({
        ...text,
        priceUsd: p.price,
        categories: [{ owner: 1, categoryId: af.platiCategoryId, attributes: af.platiAttributes || [] }],
        imagePath: img,
      });
      row = await d.Listing().create({
        set: set._id, marketplace: MARKET, externalId: made.externalId, url: made.url || "",
        title: text.title, description: text.description, price: made.price || p.price,
        status: "active", origin: "manual", note: NOTE + ": accounts", autoDeliver: true, qtyTarget: 0, units: [],
      });
    } catch (e) {
      // Nothing was put into the product yet, so the accounts are safe to free.
      if (made) await d.mp().digisellerDelist(made.externalId).catch(() => {});
      await giveBack(set, claimed);
      throw e;
    } finally {
      if (img) await fsp.unlink(img).catch(() => {});
    }
    const fed = await feed(made.externalId, claimed.map((x) => x.code));
    if (!fed.ids) {
      await d.Listing().updateOne({ _id: row._id }, { $set: { status: "error", lastError: fed.error, accountLogin: fed.landed ? claimed.map((x) => x.login).join(", ") : "" } });
      if (fed.landed) await stuckFeed(made.externalId, text.title, fed.error);
      else {
        await d.mp().digisellerDelist(made.externalId).catch(() => {});
        await giveBack(set, claimed);
      }
      throw new Error("Plati did not take the stock: " + fed.error);
    }
    await d.Listing().updateOne({ _id: row._id }, { $set: { units: accountUnits(claimed, fed.ids) } });
    note("listed", made.externalId, text.title);
    return { externalId: made.externalId, url: made.url, title: text.title, titleRu: text.titleRu, price: made.price, units: claimed.length };
  }

  async function refill(row, c, listed) {
    const have = undelivered(row).length;
    if (have >= c.unitsPerProduct) return 0;
    const set = await d.DropSet().findById(row.set).lean();
    if (!set || games.neverList(set.items[0] && set.items[0].game)) return 0;
    const f = await freeFor(set, c, listed, await soldElsewhere(set.items[0].game));
    const claimed = await claim(set, f.list, Math.min(c.unitsPerProduct - have, f.free));
    if (!claimed.length) return 0;
    const fed = await feed(row.externalId, claimed.map((x) => x.code));
    if (!fed.ids) {
      if (fed.landed) {
        await d.Listing().updateOne({ _id: row._id }, { $set: { status: "error", lastError: fed.error, accountLogin: claimed.map((x) => x.login).join(", ") } });
        await stuckFeed(row.externalId, row.title, fed.error);
      } else await giveBack(set, claimed);
      return 0;
    }
    await d.Listing().updateOne({ _id: row._id }, { $push: { units: { $each: accountUnits(claimed, fed.ids) } } });
    for (const x of claimed) listed.add(x.login.toLowerCase());
    return claimed.length;
  }

  /* -------------------------------- codes ------------------------------- */

  async function planCodes(c) {
    const products = await d.CodeProduct().find({ status: "active", gameNo: OVERWATCH_GAME_NO, offer: { $ne: null } }).lean();
    const rows = await storeRows({ accountOffer: { $ne: null } });
    const byOffer = new Map(rows.map((r) => [String(r.accountOffer), r]));
    const out = [];
    for (const p of products) {
      const shelf = await d.SuppliedAccount().countDocuments({ offer: p.offer, status: "available", conflict: "" });
      const row = byOffer.get(String(p.offer)) || null;
      const have = row ? undelivered(row).length : 0;
      const give = Math.min(c.codeUnits - have, shelf - c.codeKeep);
      out.push({ product: p, row, shelf, have, give: Math.max(0, give), price: Math.max(plan.MIN_USD, Number(p.pricing && p.pricing.priceUsd) || 0) });
    }
    return out.sort((a, b) => b.shelf - a.shelf);
  }

  async function claimCodes(offerId, want, c) {
    const S = d.supplied();
    const offer = await S.offerFor(offerId);
    if (!offer || offer.status !== "active") return { offer, units: [] };
    const got = await S.claimForListing(offerId, want, { market: MARKET });
    const ids = got.map((x) => String(x.ledgerId));
    const cut = new Date(d.now() + c.codeMinDays * DAY);
    const soon = new Set((await d.CodeStock().distinct("unit", { unit: { $in: ids }, useBy: { $ne: null, $lt: cut } })).map(String));
    const units = [];
    const back = [];
    for (const x of got) {
      const body = str(S.deliveryText(x, offer)).trim();
      if (!body || soon.has(String(x.ledgerId))) back.push(String(x.ledgerId));
      else units.push({ ledgerId: String(x.ledgerId), login: str(x.login), code: body + texts.CODE_NOTE_RU });
    }
    if (back.length) await S.releaseClaim(back);
    return { offer, units };
  }

  async function saveCodeUnits(row, units, ids) {
    await d.supplied().markFed(units.map((u) => u.ledgerId), { listing: row._id, market: MARKET, contentIds: ids });
    await d.Listing().updateOne({ _id: row._id }, {
      $push: { units: { $each: units.map((u) => ({ contentId: u.ledgerId, accountId: "", login: u.login, addedAt: new Date(d.now()) })) } },
    });
  }

  async function publishCodes(p, c) {
    const text = texts.codeTexts(p.product);
    const bad = d.checkText(p.product.texts);
    const problems = (Array.isArray(bad) ? bad : (bad && bad.problems) || []).slice();
    if (RU_SOURCE_RE.test(text.titleRu + text.descriptionRu)) problems.push("the Russian text says where the codes are from");
    if (problems.length) throw new Error("buyer text refused: " + problems.join("; "));
    const { units } = await claimCodes(p.product.offer, p.give, c);
    if (!units.length) throw new Error("no code bundle free for " + p.product._id);
    const back = () => d.supplied().releaseClaim(units.map((u) => u.ledgerId));
    let img = "";
    let made = null;
    let row = null;
    try {
      img = await d.codeCover(p.product);
      made = await d.mp().digisellerPublish({ ...text, priceUsd: p.price, categories: [CODE_CATEGORY], imagePath: img });
      row = await d.Listing().create({
        accountOffer: p.product.offer, marketplace: MARKET, externalId: made.externalId, url: made.url || "",
        title: text.title, description: text.description, price: made.price || p.price,
        status: "active", origin: "manual", note: NOTE + ": codes", autoDeliver: true, qtyTarget: 0, units: [],
      });
    } catch (e) {
      if (made) await d.mp().digisellerDelist(made.externalId).catch(() => {});
      await back();
      throw e;
    } finally {
      if (img) await fsp.unlink(img).catch(() => {});
    }
    const fed = await feed(made.externalId, units.map((u) => u.code));
    if (!fed.ids) {
      await d.Listing().updateOne({ _id: row._id }, { $set: { status: "error", lastError: fed.error } });
      if (fed.landed) await stuckFeed(made.externalId, text.title, fed.error);
      else {
        await d.mp().digisellerDelist(made.externalId).catch(() => {});
        await back();
      }
      throw new Error("Plati did not take the codes: " + fed.error);
    }
    await saveCodeUnits(row, units, fed.ids);
    note("listed", made.externalId, text.title);
    return { externalId: made.externalId, url: made.url, title: text.title, titleRu: text.titleRu, price: made.price, units: units.length };
  }

  async function refillCodes(p, c) {
    if (!p.row || p.give < 1) return 0;
    const { units } = await claimCodes(p.product.offer, p.give, c);
    if (!units.length) return 0;
    const fed = await feed(p.row.externalId, units.map((u) => u.code));
    if (!fed.ids) {
      if (fed.landed) {
        await d.Listing().updateOne({ _id: p.row._id }, { $set: { status: "error", lastError: fed.error } });
        await stuckFeed(p.row.externalId, p.row.title, fed.error);
      } else await d.supplied().releaseClaim(units.map((u) => u.ledgerId));
      return 0;
    }
    await saveCodeUnits(p.row, units, fed.ids);
    return units.length;
  }

  /* -------------------------------- close ------------------------------- */

  // An empty product that got no new stock goes off sale. One that sold out a
  // moment ago waits `emptyDays` first: its page and sales count are worth
  // keeping. One whose stock ran out of time unsold goes at once. An empty row
  // would also keep a fresh bundle of the same game from being listed.
  async function closeEmpty(c, skip) {
    let closed = 0;
    for (const row of await storeRows()) {
      if (skip.has(String(row._id)) || undelivered(row).length) continue;
      const lastSale = Math.max(0, ...(row.units || []).map((u) => +new Date(u.deliveredAt || 0)));
      if (lastSale && d.now() - lastSale < c.emptyDays * DAY) continue;
      // Our record says empty; only Plati saying the same closes it.
      const stock = await d.mp().digisellerProductStock(row.externalId);
      if (stock !== 0) {
        note("empty-mismatch", row.externalId, "our record is empty, Plati says " + stock, "warn");
        continue;
      }
      await d.mp().digisellerDelist(row.externalId);
      await d.Listing().updateOne({ _id: row._id }, { $set: { status: "delisted" } });
      note("closed-empty", row.externalId, row.title);
      closed++;
    }
    return closed;
  }

  /* -------------------------------- rounds ------------------------------ */

  function mayStock() {
    const b = d.mp().digisellerBlockState();
    return !(b && b.blocked);
  }

  // One round. `list`: how many new products at most (null = the daily limit).
  async function runOnce({ list = null } = {}) {
    const c = cfg();
    const out = { at: new Date(d.now()), sales: null, pull: null, refilled: 0, closed: 0, live: 0, listed: [], errors: [] };
    // Products whose refill failed this round are not judged empty.
    const failedRefill = new Set();
    // Without a fresh sales read nothing is pulled or handed back.
    out.sales = await syncSales();
    out.pull = await pullBad(c);
    if (!mayStock()) {
      out.errors.push("Plati seller account is blocked: no new stock");
      return (last = out);
    }
    const listed = await d.listed().loginsOnActiveListings();
    if (c.accounts) {
      for (const row of await storeRows({ set: { $ne: null } })) {
        try { out.refilled += await refill(row, c, listed); } catch (e) { failedRefill.add(String(row._id)); out.errors.push(row.externalId + ": " + errText(e)); }
      }
    }
    const codes = c.codes ? await planCodes(c) : [];
    for (const p of codes) {
      if (!p.row) continue;
      try { out.refilled += await refillCodes(p, c); } catch (e) { failedRefill.add(String(p.row._id)); out.errors.push(p.row.externalId + ": " + errText(e)); }
    }
    try { out.closed = await closeEmpty(c, failedRefill); } catch (e) { out.errors.push("closing empty products: " + errText(e)); }
    const today = await d.Listing().countDocuments({ marketplace: MARKET, note: NOTE_RE, createdAt: { $gte: new Date(d.now() - DAY) } });
    const live = (await storeRows()).filter((r) => undelivered(r).length).length;
    out.live = live;
    let room = Math.min(list === null ? c.maxNewPerDay - today : list, c.maxProducts - live);
    for (const p of codes) {
      if (room < 1) break;
      if (p.row || p.give < 1) continue;
      try { out.listed.push(await publishCodes(p, c)); room--; } catch (e) { out.errors.push("codes: " + errText(e)); }
      await d.sleep(PUBLISH_GAP_MS);
    }
    if (c.accounts && room > 0 && (list !== null || d.now() - plannedAt >= PLAN_EVERY_MS)) {
      plannedAt = d.now();
      let failed = 0;
      for (const p of await planAccounts(c)) {
        // Three failures in a round: something is wrong with Plati, not a set.
        if (room < 1 || failed >= 3) break;
        try { out.listed.push(await publishAccounts(p, c)); room--; } catch (e) { failed++; out.errors.push(p.game + ": " + errText(e)); }
        await d.sleep(PUBLISH_GAP_MS);
      }
    }
    return (last = out);
  }

  // Off sale for good: switch the product off, read the sales, empty it, and
  // hand back only what came out.
  async function takeDown(rowId) {
    const row = await d.Listing().findById(rowId).lean();
    if (!row || row.marketplace !== MARKET || !NOTE_RE.test(str(row.note))) throw new Error("not a Plati store product");
    await d.mp().digisellerDelist(row.externalId);
    await syncSales();
    const fresh = await d.Listing().findById(rowId).lean();
    const r = await pullUnits(fresh, undelivered(fresh));
    await d.Listing().updateOne({ _id: rowId }, { $set: { status: "delisted" } });
    note("taken-down", row.externalId, r.pulled + " unit(s) back in stock, " + r.stuck + " kept reserved");
    return r;
  }

  const isStoreRow = (row) => !!row && row.marketplace === MARKET && NOTE_RE.test(str(row.note));

  async function status() {
    const rows = await d.Listing().find({ marketplace: MARKET, note: NOTE_RE }).sort({ createdAt: -1 }).limit(300).lean();
    return {
      config: cfg(),
      last,
      products: rows.map((r) => ({
        id: String(r._id), productId: r.externalId, url: r.url, title: r.title, price: r.price, status: r.status,
        kind: r.accountOffer ? "codes" : "accounts", stock: undelivered(r).length,
        sold: (r.units || []).filter((u) => u.deliveredAt).length, error: r.lastError || "", createdAt: r.createdAt,
      })),
    };
  }

  // The list a person can read before anything goes live.
  async function preview() {
    const c = cfg();
    const accounts = (await planAccounts(c)).map((p) => {
      const t = texts.accountTexts(p.set);
      return { game: p.game, set: String(p.set._id), title: t.title, titleRu: t.titleRu, rewards: p.count, price: p.price, accounts: p.accounts, keptForOthers: p.keep, free: p.free, daysLeft: p.daysLeft, beaten: p.beaten, rival: p.rival };
    });
    const codes = (await planCodes(c)).map((p) => ({ product: String(p.product._id), title: p.product.texts && p.product.texts.title, titleRu: texts.codeTexts(p.product).titleRu, price: p.price, shelf: p.shelf, onPlati: p.have, give: p.give }));
    return { config: c, accounts, codes };
  }

  // What a timed round leaves in the log: its errors, once until they change,
  // and a line every few hours, so silence means the store has stopped.
  let errorsSeen = "";
  let aliveAt = 0;
  let rounds = 0;
  function report(out) {
    rounds++;
    const errors = out.errors.join(" | ");
    if (errors && errors !== errorsSeen) note("round-errors", "", errors, "warn");
    errorsSeen = errors;
    if (d.now() - aliveAt < ALIVE_EVERY_MS) return;
    aliveAt = d.now();
    note("alive", "", "round " + rounds + " since start: " + out.sales.read + " sales read, " + out.live + " products with stock, " +
      out.refilled + " units added, " + out.listed.length + " listed, " + out.closed + " closed");
  }

  let timer = null;
  function start() {
    if (timer) return;
    const next = (ms) => {
      timer = setTimeout(async () => {
        try {
          if (cfg().enabled) report(await locked(() => runOnce()));
        } catch (e) {
          console.error("plati store round failed:", errText(e));
          note("round-failed", "", errText(e), "error");
        }
        next(cfg().tickMinutes * 60e3);
      }, ms);
      if (timer.unref) timer.unref();
    };
    next(4 * 60e3);
  }

  return {
    start, status, preview, isStoreRow, config: cfg,
    runOnce: (o) => locked(() => runOnce(o)),
    takeDown: (id) => locked(() => takeDown(id)),
    syncSales: () => locked(syncSales),
    pullBad: () => locked(() => pullBad(cfg())),
    _: { planAccounts, planCodes, candidates, feed, refill, publishAccounts, publishCodes, report },
  };
}

module.exports = { ...createStore(), createStore, NOTE };
