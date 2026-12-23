// Pure classifier. Input is safe lifecycle facts, never credentials or a live
// token probe. A token candidate is an operator diagnostic, not proof of health.
const { DAY, time, key } = require("./autoRecycleEvidence");
const CLASSES = ["farmingWithoutListing", "unverified", "poolTokenCandidate", "expiredDrops", "disconnectNotReused"];
function classifyStuck(rows, now = Date.now()) {
  const sets = Object.fromEntries(CLASSES.map((c) => [c, new Set()]));
  const older = (at, days) => Number.isFinite(time(at)) && now - time(at) > days * DAY;
  for (const row of rows) {
    const login = key(row.login);
    if (!login) continue;
    if (row.recycled && row.farming && row.noclaimFarm === true && older(row.farmingAt, 3) && row.farmGame && !row.farmListed && !row.resold) sets.farmingWithoutListing.add(login);
    if (row.recyclable && row.unverified >= 3) sets.unverified.add(login);
    if (row.needsBotRescan && row.hasToken && !row.deadToken) sets.poolTokenCandidate.add(login);
    if (row.dropsBlocked && older(row.spentAt, 30) && row.unsoldDrops > 0 && row.unsoldDrops === row.expiredDrops) sets.expiredDrops.add(login);
    if ((row.disconnects || []).some((d) => older(d.at, 7) && !d.reused)) sets.disconnectNotReused.add(login);
  }
  return Object.fromEntries(CLASSES.map((c) => {
    const logins = [...sets[c]].sort();
    return [c, { count: logins.length, logins: logins.slice(0, 5) }];
  }));
}
function countsOnly(classes) { return Object.fromEntries(CLASSES.map((c) => [c, classes[c].count])); }
module.exports = { classifyStuck, countsOnly, CLASSES };
