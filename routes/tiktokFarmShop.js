const { parseReward, eligibility, buyerLabelOf, profileFor } = require("../utils/tiktokRewards");
const source = require("../utils/codeShop/tiktok");
const { saleState } = require("../utils/listingSaleState");
const OBJECT_ID = /^[a-f0-9]{24}$/;
const shop = () => require("../utils/codeShop/service").service;
const Stock = () => require("../models/CodeStock");
// A campaign's page stops answering once it has ended, so a failed check backs
// off instead of coming back every hour for ever: 1 h, 2 h, 4 h ... up to a week
// for a reward that was verified before, a day for one that never was (it cannot
// be sold until it is).
const checkDelay = (fails, verified) => Math.min(3600e3 * 2 ** Math.min(fails - 1, 20), (verified ? 7 : 1) * 86400e3);

async function inventoryStatus(rows, now = Date.now()) {
  const entries = rows.length ? await Stock().find({ loginId: /^tiktok:/, itemId: { $in: rows.map((r) => r._id) } })
    .select("itemId state product problem useBy").lean() : [];
  const byId = new Map(entries.map((e) => [String(e.itemId), e]));
  return rows.map((r) => {
    const ledger = byId.get(String(r._id)), reason = r.rewardBlocked ? "Verified reward details changed; review required" : eligibility(r.reward);
    return { ...r, shop: ledger ? { state: ledger.state, product: ledger.product, reason: ledger.problem || "" } : {
      state: reason ? "review" : r.reward.useBy <= now + 36 * 3600e3 ? "expiring" : r.revealedAt ? "held" : "pending",
      reason: reason || (r.revealedAt ? "Code was revealed; review before selling" : "Waiting for the next code-shop cycle"),
    }, rewardLabel: r.reward ? buyerLabelOf(r.reward) : "", useBy: r.reward?.useBy || null };
  });
}

async function reveal(Model, id, now) {
  return shop().exclusive(async () => {
    const stock = await Stock().findOne({ itemId: id, loginId: /^tiktok:/ }).select("state").lean();
    if (stock && stock.state !== "in_stock" && stock.state !== "held" && stock.state !== "expired" && stock.state !== "expiring")
      return { status: 409, error: "This code is allocated or sold. Manage it in Code shop to avoid giving it out twice." };
    const row = await Model.findOneAndUpdate({ _id: id, state: "completed", code: { $exists: true } },
      { $set: { revealedAt: new Date(now) } }, { returnDocument: "after", timestamps: false }).select("+code").lean();
    if (!row) return { status: 404, error: "Code not found" };
    await Stock().updateOne({ itemId: id, loginId: /^tiktok:/, state: "in_stock" }, { $set: {
      state: "held", problem: "its code was shown in the farm panel" }, $push: { history: { $each: [{ at: new Date(now),
        from: "in_stock", to: "held", why: "its code was shown in the farm panel" }], $slice: -20 } } });
    return { code: require("../utils/secretBox").decrypt(row.code) };
  });
}

const soldStates = ["sold", "dead"]; // Reporting a faulty code does not undo its original sale.
const tiktokStock = { loginId: /^tiktok:/, market: { $ne: "replacement" } };

async function soldHistory(stock, page) {
  const size = 20;
  // Each code carries its share of the sale. Group before paging so bundles stay intact.
  const [result] = await stock.aggregate([
    { $match: { ...tiktokStock, state: { $in: soldStates } } },
    { $group: {
      _id: { market: "$market", key: { $cond: [
        { $ne: [{ $ifNull: ["$orderId", ""] }, ""] }, "$orderId", { $ifNull: ["$unit", "$_id"] },
      ] } },
      orderId: { $first: "$orderId" }, soldAt: { $max: "$soldAt" },
      usd: { $sum: "$saleUsd" }, games: { $addToSet: "$gameName" }, rewards: { $push: "$name" },
    } },
    { $facet: {
      summary: [{ $group: { _id: null, orders: { $sum: 1 }, codes: { $sum: { $size: "$rewards" } }, usd: { $sum: "$usd" } } }],
      rows: [{ $sort: { soldAt: -1, _id: -1 } }, { $skip: (page - 1) * size }, { $limit: size },
        { $project: { _id: 0, market: "$_id.market", orderId: 1, soldAt: 1, games: 1, rewards: 1, usd: 1 } }],
    } },
  ]);
  const { orders = 0, codes = 0, usd = 0 } = result.summary[0] || {};
  return { rows: result.rows, page, pages: Math.max(1, Math.ceil(orders / size)), orders, codes, usd };
}

function mount(router, { Model, authenticate, jsonOnly, wrap, admin, now }) {
  router.post("/api/tiktok-farm/worker/stock", authenticate, jsonOnly, wrap(async (req, res) => {
    const { id, account, codeHash, reward, error } = req.body || {};
    if (!OBJECT_ID.test(id || "") || !/^tiktok-\d{2}$/.test(account || "") || !/^[a-f0-9]{64}$/.test(codeHash || ""))
      return res.status(400).json({ error: "Invalid reward identity" });
    const query = { _id: id, account, state: "completed", codeHash };
    const row = await Model.findOne(query).select("campaign task reward rewardCheckFails").lean();
    if (!row) return res.status(409).json({ error: "Stored reward does not match" });
    if (error) {
      const fails = (row.rewardCheckFails || 0) + 1;
      await Model.updateOne(query, { $set: { rewardCheckError: "Reward details could not be verified", rewardCheckFails: fails,
        rewardNextCheckAt: new Date(now() + checkDelay(fails, Boolean(row.reward))) } }, { timestamps: false });
      return res.json({ ok: true, verified: false });
    }
    const parsed = parseReward(reward);
    if (!parsed || parsed.campaign !== row.campaign || row.task !== "auto" && parsed.task !== row.task)
      return res.status(400).json({ error: "Reward metadata is incomplete or mismatched" });
    if (row.reward && (profileFor(row.reward)?.gameNo !== profileFor(parsed)?.gameNo ||
        (!eligibility(row.reward) && eligibility({ ...parsed, verifiedAt: now() })) ||
        ["gameId", "giftId", "task", "redeemType", "redeemUrl"].some((k) => row.reward[k] !== parsed[k]) ||
        JSON.stringify(row.reward.items) !== JSON.stringify(parsed.items))) {
      await Model.updateOne(query, { $set: { rewardBlocked: true, rewardCheckError: "Verified reward details changed; review required" } }, { timestamps: false });
      return res.status(409).json({ error: "Stored reward identity changed" });
    }
    await Model.updateOne(query, { $set: { reward: { ...parsed, verifiedAt: now() }, rewardCheckError: "", rewardCheckFails: 0,
      rewardNextCheckAt: new Date(now() + 6 * 3600e3) } }, { timestamps: false });
    res.json({ ok: true, verified: true });
  }));
  router.get("/api/tiktok-farm/sales/sold", ...admin, wrap(async (req, res) => {
    const { page = "1" } = req.query;
    if (typeof page !== "string" || !/^[1-9][0-9]{0,5}$/.test(page)) return res.status(400).json({ error: "Invalid sales page" });
    res.json(await soldHistory(Stock(), Number(page)));
  }));
  router.get("/api/tiktok-farm/sales", ...admin, wrap(async (_req, res) => {
    const cfg = await shop().modules.config.get();
    const products = await require("../models/CodeProduct").find({ groupKeys: /:tiktok-/ })
      .select("name status texts pricing useBy proposed publish offer slots marketGame markets").lean();
    const problems = new Map(await Promise.all(products.map(async (p) => [String(p._id), await shop().modules.publisher.problems(p)])));
    const offers = products.map((p) => p.offer).filter(Boolean);
    const listings = offers.length ? await require("../models/MarketplaceListing").find({ accountOffer: { $in: offers } })
      .select("accountOffer marketplace status autoPaused lastError url title price quantity").lean() : [];
    const counts = await Stock().aggregate([{ $match: tiktokStock },
      { $group: { _id: { $cond: [{ $in: ["$state", soldStates] }, "sold", "$state"] }, count: { $sum: 1 } } }]);
    const dates = await Stock().aggregate([{ $match: { loginId: /^tiktok:/, state: { $in: ["in_stock", "in_unit"] } } },
      { $group: { _id: "$slotKey", at: { $min: "$useBy" } } }]);
    const dateOfSlot = new Map(dates.filter((r) => r.at).map((r) => [r._id, +r.at]));
    const pending = await Model.find({ state: "completed", code: { $exists: true } })
      .select("account campaign task eventName reward revealedAt rewardCheckError rewardBlocked").lean();
    res.json({ enabled: cfg.sources.tiktok === true, autoPublish: cfg.autoPublish, leadHours: cfg.expiryLeadHours,
      products: products.map((p) => { const times = p.slots.map((s) => dateOfSlot.get(s.slotKey)).filter(Number.isFinite); return {
        ...p, problems: problems.get(String(p._id)), useBy: times.length ? new Date(Math.min(...times)) : p.useBy,
        listings: listings.filter((l) => String(l.accountOffer) === String(p.offer))
          .map(({ lastError, ...l }) => ({ ...l, state: saleState({ ...l, lastError }) })) }; }),
      counts: Object.fromEntries(counts.map((c) => [c._id, c.count])), inventory: await inventoryStatus(pending, now()) });
  }));
}
module.exports = { mount, reveal, inventoryStatus, checkDelay };
