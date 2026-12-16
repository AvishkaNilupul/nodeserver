"use strict";
const { check, fingerprint } = require("./twitchSessionVault");
const { setTimeout: delay } = require("node:timers/promises");
const DAY = 86400000;
const isOverwatch = (v) => /^overwatch(?: 2)?$/i.test(v || "");
const normal = (v) =>
  String(v || "")
    .trim()
    .toLowerCase();

function saleAge(sales, now = Date.now()) {
  check(sales.length > 0, "sold_history_missing");
  check(
    sales.every((s) => isOverwatch(s.game)),
    "sold_scope_overwatch_only",
  );
  const dates = sales.map((s) => s.soldAt && new Date(s.soldAt).getTime());
  check(
    dates.every((d) => Number.isFinite(d) && d > 0),
    "sale_date_missing",
  );
  const latest = Math.max(...dates);
  check(latest <= now - 7 * DAY, "sale_under_seven_days");
  return { latestSaleAt: new Date(latest).toISOString(), minimumDays: 7 };
}

// A name identifies the archived campaign row, never a claimed reward. Only
// its benefit ID, quantity and campaign earning window can satisfy the sale.
function claimedEvidence({
  sales,
  campaigns,
  inventory,
  login,
  userId,
  now = Date.now(),
}) {
  const age = saleAge(sales, now);
  check(
    normal(inventory?.login) === login &&
      String(inventory.twitchId) === String(userId),
    "claim_identity_mismatch",
  );
  check(
    Array.isArray(inventory.drops) && Array.isArray(inventory.inProgress),
    "claim_inventory_missing",
  );
  const rewards = [];
  const groupKey = (item) => normal(item.campaign) + "|" + normal(item.name);
  const groupSales = new Map();
  for (const sale of sales) {
    if (!Array.isArray(sale.drops)) continue;
    for (const key of new Set(sale.drops.map(groupKey)))
      groupSales.set(key, (groupSales.get(key) || 0) + 1);
  }
  for (const sale of sales) {
    check(
      Array.isArray(sale.drops) && sale.drops.length > 0,
      "sold_reward_snapshot_missing",
    );
    const needed = new Map();
    const coveredGroups = new Set();
    for (const item of sale.drops) {
      check(
        isOverwatch(item.game) && item.name && item.campaign,
        "sold_reward_identity_missing",
      );
      const matches = campaigns.filter(
        (c) => isOverwatch(c.game) && normal(c.name) === normal(item.campaign),
      );
      check(matches.length === 1, "sold_campaign_ambiguous");
      const campaign = matches[0];
      const rows = (campaign.drops || []).filter(
        (d) => normal(d.name) === normal(item.name),
      );
      const ids = [...new Set(rows.map((d) => d.benefitId).filter(Boolean))];
      const start = new Date(campaign.startAt).getTime();
      const end = new Date(campaign.endAt).getTime();
      check(
        campaign.startAt &&
          campaign.endAt &&
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          start < end,
        "campaign_window_missing",
      );
      if (ids.length > 1) {
        const group = groupKey(item);
        if (coveredGroups.has(group)) continue;
        const quantity = sale.drops.filter((d) => groupKey(d) === group).length;
        // Generated no-claim snapshots retain one entry per earned drop but
        // omit its IDs. Verify the entire canonical candidate set; never pick
        // an ID from a shared name or infer a mapping for a partial/imported set.
        check(
          sale.source === "noclaim" &&
            !sale.snapshotEvidence &&
            groupSales.get(group) === 1 &&
            quantity > 1 &&
            rows.length === quantity &&
            ids.length === quantity &&
            rows.every(
              (d) => typeof d.dropId === "string" && d.dropId.trim(),
            ) &&
            new Set(rows.map((d) => d.dropId)).size === quantity &&
            ids.every(
              (id) =>
                typeof id === "string" &&
                id.trim() &&
                campaign.drops.filter((d) => d.benefitId === id).length === 1,
            ),
          "sold_benefit_ambiguous",
        );
        for (const benefitId of ids)
          needed.set(campaign.campaignId + ":" + benefitId, {
            campaign,
            item,
            benefitId,
            quantity: 1,
            start,
            end,
            mapping: "complete_campaign_candidate_set",
            soldGroupQuantity: quantity,
          });
        coveredGroups.add(group);
        continue;
      }
      check(ids.length === 1, "sold_benefit_ambiguous");
      const key = campaign.campaignId + ":" + ids[0];
      const prior = needed.get(key);
      needed.set(key, {
        campaign,
        item,
        benefitId: ids[0],
        quantity: (prior?.quantity || 0) + 1,
        start,
        end,
      });
    }
    for (const r of needed.values()) {
      const matching = inventory.drops.filter(
        (d) =>
          d.gameId === "515025" &&
          d.benefitId === r.benefitId &&
          d.source === "gameEventDrop",
      );
      check(matching.length === 1, "sold_reward_not_claimed");
      const drop = matching[0],
        awarded = new Date(drop.awardedAt).getTime();
      check(
        drop.awardedAt &&
          Number.isFinite(awarded) &&
          awarded >= r.start &&
          awarded <= r.end,
        "sold_reward_campaign_unproven",
      );
      check(
        Number.isInteger(drop.count) && drop.count >= r.quantity,
        "sold_reward_quantity_incomplete",
      );
      check(
        !inventory.inProgress.some(
          (p) =>
            isOverwatch(p.game) &&
            normal(p.campaign) === normal(r.item.campaign) &&
            normal(p.name) === normal(r.item.name) &&
            p.claimed !== true,
        ),
        "sold_reward_still_unclaimed",
      );
      // This is Twitch's claimed inventory evidence, not publisher delivery proof.
      rewards.push({
        saleId: String(sale._id),
        campaignId: r.campaign.campaignId,
        benefitId: r.benefitId,
        rewardId: drop.dropId,
        quantity: r.quantity,
        claimedCount: drop.count,
        ...(r.mapping
          ? { mapping: r.mapping, soldGroupQuantity: r.soldGroupQuantity }
          : {}),
      });
    }
  }
  return {
    ...age,
    rewards,
    checkedAt: new Date(now).toISOString(),
    source: "live_twitch_claimed_inventory",
    publisherDeliveryVerified: false,
    salesHash: fingerprint(JSON.stringify(sales)),
    ...(sales.some((s) => s.snapshotEvidence)
      ? {
          snapshotEvidence: sales
            .filter((s) => s.snapshotEvidence)
            .map((s) => ({ saleId: String(s._id), ...s.snapshotEvidence })),
        }
      : {}),
  };
}

async function readClaimInventory(inventory, token, wait = delay) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await inventory(token);
    } catch (e) {
      // Observed Twitch transient after Connections reads. This retries only
      // the read, never a login, grant mutation, or integrity rejection.
      if (e.code || !/^service error$/i.test(e.message || "")) throw e;
      check(attempt < 2, "claim_inventory_unavailable", 503);
      await wait((attempt + 1) * 1000);
    }
  }
}
function createClaimGate({
  db,
  inventory = require("./twitchInventory").fetchInventory,
  now = () => Date.now(),
}) {
  return async (pool) => {
    const rx = new RegExp(
      "^" + pool.usernameLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
      "i",
    );
    let sales = await db
      .collection("unclaimedaccounts")
      .find(
        {
          status: "sold",
          $or: [
            { loginLower: pool.usernameLower },
            { login: rx },
            { poolAccountId: String(pool._id) },
          ],
        },
        {
          projection: {
            game: 1,
            soldAt: 1,
            drops: 1,
            source: 1,
            login: 1,
            loginLower: 1,
            poolAccountId: 1,
            twitchId: 1,
            userId: 1,
          },
        },
      )
      .sort({ _id: 1 })
      .toArray();
    saleAge(sales, now());
    sales = await require("./twitchSoldSaleEvidence").recoverSaleSnapshots(
      db,
      pool,
      sales,
    );
    const names = [
      ...new Set(
        sales
          .flatMap((s) => (s.drops || []).map((d) => d.campaign))
          .filter(Boolean),
      ),
    ];
    const campaigns = await db
      .collection("campaigndrops")
      .find(
        { name: { $in: names } },
        { projection: { campaignId: 1, name: 1, game: 1, drops: 1 } },
      )
      .toArray();
    const windows = await db
      .collection("twitchcampaigns")
      .find(
        { campaignId: { $in: campaigns.map((c) => c.campaignId) } },
        { projection: { campaignId: 1, startAt: 1, endAt: 1 } },
      )
      .toArray();
    for (const c of campaigns)
      Object.assign(
        c,
        windows.find((w) => w.campaignId === c.campaignId) || {},
      );
    return claimedEvidence({
      sales,
      campaigns,
      inventory: await readClaimInventory(inventory, pool.clientSecret),
      login: pool.usernameLower,
      userId: pool.twitchId,
      now: now(),
    });
  };
}
module.exports = {
  saleAge,
  claimedEvidence,
  createClaimGate,
  isOverwatch,
  readClaimInventory,
};
