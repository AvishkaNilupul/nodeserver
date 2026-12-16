"use strict";
const { check, fingerprint } = require("./twitchSessionVault");

// Verified historical manifests are stored separately from the original sale.
// There is deliberately no client/API writer for this evidence collection.
async function recoverSaleSnapshots(db, pool, sales) {
  const recovered = [];
  for (const sale of sales) {
    if (Array.isArray(sale.drops) && sale.drops.length) {
      recovered.push(sale);
      continue;
    }
    const evidence = await db
      .collection("twitchsoldsalesevidence")
      .findOne({ _id: String(sale._id) });
    check(evidence, "sold_reward_snapshot_missing");
    const date = sale.soldAt && new Date(sale.soldAt).getTime();
    const hash = (value) =>
      typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    const originalLogins = [sale.login, sale.loginLower].filter(
      (v) => v !== undefined && v !== null,
    );
    check(
      (sale.drops === undefined ||
        (Array.isArray(sale.drops) && sale.drops.length === 0)) &&
        sale.source === "noclaim" &&
        originalLogins.length > 0 &&
        originalLogins.every(
          (v) =>
            typeof v === "string" &&
            v.trim().toLowerCase() === pool.usernameLower,
        ) &&
        sale.poolAccountId != null &&
        String(sale.poolAccountId) === String(pool._id) &&
        [sale.twitchId, sale.userId].every(
          (v) => v == null || String(v) === String(pool.twitchId),
        ) &&
        evidence.version === 1 &&
        evidence.state === "verified" &&
        evidence.kind === "historical_owner_handover" &&
        evidence.login === pool.usernameLower &&
        evidence.poolId === String(pool._id) &&
        evidence.userId === String(pool.twitchId) &&
        /^\d+$/.test(evidence.userId) &&
        Number.isFinite(date) &&
        evidence.soldAt instanceof Date &&
        evidence.soldAt.getTime() === date &&
        evidence.originalSnapshotHash ===
          fingerprint(
            JSON.stringify(
              sale.drops === undefined ? { absent: true } : sale.drops,
            ),
          ) &&
        Array.isArray(evidence.drops) &&
        evidence.drops.length > 0 &&
        evidence.drops.length <= 2000 &&
        evidence.drops.every(
          (item) =>
            item &&
            typeof item === "object" &&
            Object.keys(item).every((k) =>
              ["name", "game", "campaign"].includes(k),
            ) &&
            typeof item.name === "string" &&
            item.name.trim() &&
            item.name.length <= 300 &&
            typeof item.campaign === "string" &&
            item.campaign.trim() &&
            item.campaign.length <= 300 &&
            typeof item.game === "string" &&
            /^overwatch(?: 2)?$/i.test(item.game),
        ) &&
        evidence.manifestHash === fingerprint(JSON.stringify(evidence.drops)) &&
        hash(evidence.operationHash) &&
        hash(evidence.manifestSourceHash),
      "sold_reward_evidence_invalid",
    );
    recovered.push({
      ...sale,
      drops: evidence.drops,
      snapshotEvidence: {
        id: evidence._id,
        kind: evidence.kind,
        manifestHash: evidence.manifestHash,
        operationHash: evidence.operationHash,
        manifestSourceHash: evidence.manifestSourceHash,
      },
    });
  }
  return recovered;
}
module.exports = { recoverSaleSnapshots };
