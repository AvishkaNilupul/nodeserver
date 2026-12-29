"use strict";
const packs = require("../utils/codeShop/giveaways");
const { publicAccount } = require("../utils/alienwareDashboard");
const box = require("../utils/secretBox");
const { saleState } = require("../utils/listingSaleState");

function createShop({ Model, service, models, now = Date.now }) {
  const shop = () => service || require("../utils/codeShop/service").service;
  const db = () => models || shop().deps.models;
  const status = cfg => ({
    enabled: cfg.sources?.alienware === true,
    publishing: !!(cfg.autoDraft && cfg.autoPublish && cfg.autoBuildUnits && cfg.markets?.eldorado &&
      cfg.expiryGuard && cfg.expiryLeadHours >= 36 && process.env.CODE_SHOP !== "0"),
    leadHours: Math.max(packs.LEAD_HOURS, cfg.expiryLeadHours),
  });

  async function dashboard() {
    const cfg = await shop().modules.config.get();
    const { CodeStock, CodeProduct, MarketplaceListing, SuppliedAccount } = db();
    const rows = await Model.find({}).select("+emailEncrypted +keys.codeHash +withheldHashes").lean();
    const held = packs.withheld(rows);
    const stock = await CodeStock.find({ loginId: { $in: rows.map(a => packs.PREFIX + a._id) } })
      .select("loginId itemKey state unit unitStatus wasFed soldAt problem").lean();
    const byId = new Map(stock.map(s => [s.loginId + "/" + s.itemKey, s]));
    const counts = {}, ids = new Set();
    const accounts = rows.map(a => {
      const view = publicAccount(a);
      view.keys.forEach((k, i) => {
        const id = k.giveawayId, identity = packs.identity(a._id, id);
        const entry = byId.get(identity.loginId + "/" + identity.itemKey);
        const check = packs.inspect(k, now(), cfg.expiryLeadHours, cfg);
        let { state, reason } = check;
        if (entry) {
          state = entry.state;
          reason = ({ in_unit: "Assigned to a delivery unit", sold: "Delivered to a buyer",
            in_stock: "Ready for allocation", held: "Held for review", expired: "Sales window ended",
            expiring: "Inside the sale cutoff", dead: "Unavailable" })[state] || "Check code shop";
        }
        if (held.has(a.keys[i].codeHash) && !entry) { state = "held"; reason = "Revealed in the dashboard"; }
        const pack = packs.profile(id, cfg);
        if (pack) ids.add(id);
        k.review = ["archive", "review"].includes(state) && !pack?.deadline ? (pack ? "deadline" : "campaign") : "";
        k.validity = k.unusedConfirmedAt ? "owner-confirmed unused at intake" : "unverified";
        k.shop = { state, reason, locked: !!(entry && (entry.unit || entry.soldAt || entry.wasFed ||
          !["in_stock", "held", "expired", "expiring"].includes(entry.state) ||
          entry.state === "held" && entry.problem !== "Revealed in the giveaway dashboard")) };
        counts[state] = (counts[state] || 0) + 1;
      });
      return view;
    });
    const products = await CodeProduct.find({ groupKeys: { $in: [...ids].map(id => packs.groupKey(id, cfg)) }, status: { $ne: "retired" } })
      .select("groupKeys status offer texts.title texts.description pricing.priceUsd publish.lastError").lean();
    const offers = products.map(p => p.offer).filter(Boolean);
    const available = offers.length ? await SuppliedAccount.find({ offer: { $in: offers }, status: "available", conflict: "" })
      .select("offer").lean() : [];
    const live = offers.length ? await MarketplaceListing.find({ accountOffer: { $in: offers }, marketplace: "eldorado" })
      .select("accountOffer externalId status autoPaused lastError price url").lean() : [];
    const listings = [...ids].map(id => {
      const pack = packs.profile(id, cfg), product = products.find(p => p.groupKeys.includes(packs.groupKey(id, cfg)));
      const matches = live.filter(l => String(l.accountOffer) === String(product?.offer));
      const listing = matches.find(l => l.status === "active") || matches[0];
      const link = /^https:\/\/(www\.)?eldorado\.gg\//i.test(listing?.url) ? listing.url :
        /^[a-f0-9-]{36}$/i.test(listing?.externalId) ? "https://www.eldorado.gg/twitch-drops/oi/" + listing.externalId : "";
      const d = packs.dates(pack, cfg.expiryLeadHours);
      return { id, title: product?.texts?.title || pack.title, description: product?.texts?.description || packs.copy(pack).description,
        price: listing?.price ?? product?.pricing?.priceUsd ?? 1, quantity: listing && saleState(listing) === "active" ? available.filter(u => String(u.offer) === String(product?.offer)).length : 0,
        status: (listing && saleState(listing)) || (product?.publish?.lastError ? "publish error" :
          product?.status === "active" ? "awaiting publication" : product?.status || (!d ? "date needed" : d.cutoff <= now() ? "closed" : "preview")),
        url: link, cutoff: d && new Date(d.cutoff), expires: d?.expires, redeemBy: d?.redeemBy };
    });
    return { accounts, sales: { ...status(cfg), counts, listings } };
  }
  function reveal(account, giveawayId) {
    return shop().exclusive(() => packs.reveal({ Model, Stock: db().CodeStock, account, giveawayId, box, now: now() }));
  }
  function enable(value) {
    return shop().exclusive(async () => status(await shop().modules.config.set(
      { sources: { alienware: value } }, { actor: "giveaway-dashboard" })));
  }
  async function profile(id) { return packs.profile(id, await shop().modules.config.get()); }
  function review(id, fields) {
    return shop().exclusive(async () => {
      const reject = message => { throw Object.assign(new Error(message), { status: 400 }); };
      const config = shop().modules.config, cfg = await config.get({ fresh: true });
      if (!/^[1-9]\d{0,19}$/.test(id) || fields?.verified !== true || packs.profile(id, cfg)?.deadline)
        reject("Choose an unreviewed campaign and verify its terms.");
      const rows = await Model.find({ "keys.giveawayId": id }).select("+keys.codeEncrypted +keys.codeHash +withheldHashes").lean();
      const keys = rows.flatMap(a => a.keys.filter(k => k.giveawayId === id));
      if (!keys.length || keys.some(k => !["review", "archive"].includes(packs.inspect(k, now(), cfg.expiryLeadHours, cfg).state)))
        reject("This campaign is closed or already reviewed.");
      const review = { deadline: fields.deadline, titleDigest: packs.digest(keys[0].title) };
      if (typeof review.deadline !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(review.deadline) ||
          !(packs.dates(review, cfg.expiryLeadHours)?.cutoff > now())) reject("Provide a verified date beyond the sale cutoff.");
      if (!packs.profiles[id]) {
        for (const [field, limit] of Object.entries({ game: 45, label: 60, details: 600, help: 350, eligibility: 300 })) {
          const value = typeof fields[field] === "string" ? fields[field].trim() : "";
          if (!value || value.length > limit || /[^ -~]|[{}=<>@]|https?:|giveaway|arena rewards/i.test(value))
            reject("Check " + field + ". Use plain English without links, source or placeholders.");
          review[field] = value;
        }
      }
      const pack = packs.profile(id, { giveawayReviews: { [id]: review } });
      if (!pack || keys.some(k => !packs.verify(k, pack, box) || packs.inspect(k, now(), cfg.expiryLeadHours,
          { giveawayReviews: { [id]: review } }).state !== "pending")) reject("The saved keys do not match one verified reward.");
      const copy = packs.copy(pack);
      const problems = require("../utils/codeShop/textGuard").checkBuyerText({ ...copy, labels: [pack.label] }, cfg);
      const text = JSON.stringify(copy).toLowerCase();
      if (problems.length || rows.some(a => a.keys.some(k => {
        const v = box.decrypt(k.codeEncrypted);
        return v && text.includes(v.toLowerCase());
      }))) reject("Remove sensitive content, store credit or invalid wording from the listing.");
      const path = "data.giveawayReviews." + id;
      const update = { [path]: review };
      if (!cfg.games?.[pack.gameNo]) update["data.games." + pack.gameNo] =
        { sell: true, displayName: pack.game, marketGame: pack.game };
      // One atomic insertion. The normal settings endpoint does not accept
      // arbitrary reviews, and resubmission cannot extend a deadline.
      const write = await db().CodeShopConfig.updateOne({ key: "main", [path]: { $exists: false } },
        { $set: { ...update, updatedAt: new Date(now()), updatedBy: "giveaway-dashboard" } });
      if (!write.modifiedCount) reject("Campaign has changed. Refresh and check its status.");
      config.forget();
    });
  }
  return { dashboard, reveal, enable, review, profile };
}
module.exports = { createShop };
