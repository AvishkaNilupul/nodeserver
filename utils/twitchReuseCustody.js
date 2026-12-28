// JavaScript, Twitch capture service, Node.js 20, engine not applicable.
"use strict";
const { check } = require("./twitchSessionVault");
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function custody(
  db,
  pool,
  { holdNote, fleet, now = Date.now(), captureOnly = false } = {},
) {
  captureOnly = captureOnly === true;
  const login = pool.usernameLower;
  const rx = new RegExp("^" + escapeRx(login) + "$", "i");
  const tokenMatch = pool.clientSecret
    ? [{ clientSecret: pool.clientSecret }]
    : [];
  const bots = await db
    .collection("botaccounts")
    .find(
      { $or: [{ login: rx }, ...tokenMatch] },
      { projection: { _id: 1, configFile: 1, container: 1, resellerId: 1 } },
    )
    .toArray();
  const ids = [String(pool._id), ...bots.map((b) => String(b._id))];
  const tags = require("./marketClaimTags").MARKET_CLAIM_TAGS;
  const results = await Promise.all([
    db.collection("availableaccounts").countDocuments({
      _id: { $ne: pool._id },
      $or: [{ username: rx }, { usernameLower: login }, ...tokenMatch],
    }),
    db
      .collection("unclaimedaccounts")
      .find(
        {
          $or: [
            { loginLower: login },
            { login: rx },
            { poolAccountId: String(pool._id) },
          ],
        },
        { projection: { status: 1, soldAt: 1, game: 1 } },
      )
      .toArray(),
    db
      .collection("marketplacelistings")
      .find(
        {
          status: { $in: ["active", "error", "paused", "draft", "pending"] },
          $or: [
            { accountLogin: rx },
            { accountId: { $in: ids } },
            { "units.login": rx },
            { "units.accountId": { $in: ids } },
          ],
        },
        { projection: { accountLogin: 1, accountId: 1, units: 1 } },
      )
      .toArray(),
    db.collection("droplogs").countDocuments({
      login: rx,
      soldAt: { $ne: null },
      soldToUsername: { $in: [...tags] },
    }),
    db
      .collection("renteraccounts")
      .countDocuments({ $or: [{ login: rx }, ...tokenMatch] }),
    db.collection("farmserviceorders").countDocuments({ "accounts.login": rx }),
    db.collection("droplogs").countDocuments({
      login: rx,
      soldAt: { $ne: null },
      connected: { $ne: true },
      soldToUsername: { $nin: [...tags] },
    }),
  ]);
  const [
    twins,
    ledgers,
    listings,
    reservations,
    leases,
    farmOrders,
    pendingDelivery,
  ] = results;
  const sold = ledgers.filter((l) => l.status === "sold");
  const soldGames = pool.soldGames || [];
  const hasHistory =
    sold.length > 0 ||
    soldGames.length > 0 ||
    (pool.usageHistory || []).some((u) =>
      ["sold", "rented", "spent"].includes(u.event),
    );
  const ow = (s) => /^overwatch(?: 2)?$/i.test(s || "");
  const ownerRetainedScope =
    !hasHistory ||
    (sold.length > 0 &&
      sold.every(
        (s) =>
          ow(s.game) &&
          s.soldAt &&
          new Date(s.soldAt).getTime() <= now - 7 * 86400000,
      ) &&
      soldGames.every(ow));
  // The farm stamps this only after removing the account from its bots. It is
  // a completed handoff, not an active reservation. Disconnects temporarily
  // hold and restore the exact original claimed state without recycling it.
  const idleSpent =
    sold.length > 0 &&
    ownerRetainedScope &&
    pool.status === "claimed" &&
    /^spent — /i.test(String(pool.claimedNote || "").trim());
  const activeUnits = listings.reduce(
    (n, l) =>
      n +
      (l.units || []).filter(
        (u) =>
          (rx.test(u.login || "") || ids.includes(String(u.accountId))) &&
          !u.deliveredAt,
      ).length +
      ((rx.test(l.accountLogin || "") || ids.includes(String(l.accountId))) &&
      !(l.units || []).length
        ? 1
        : 0),
    0,
  );
  const checks = {
    poolIdle: holdNote
      ? pool.status === "claimed" && pool.claimedNote === holdNote
      : pool.status === "available" || idleSpent,
    reviewed:
      !pool.manualSold && !pool.listed && pool.lastCheckStatus !== "suspended",
    hasFarmIdentity: !!pool.clientSecret && /^\d+$/.test(pool.twitchId || ""),
    // Cookie capture uses owner-selected accounts without changing grants or sale history.
    ownerRetainedScope: captureOnly || ownerRetainedScope,
    uniquePoolIdentity: twins === 0,
    noListedStock: ledgers.every((l) => l.status !== "listed"),
    noAssignment: bots.every(
      (b) => !b.configFile && !b.container && !b.resellerId,
    ),
    activeUnits,
    reservations,
    leases,
    farmOrders,
    pendingDelivery,
  };
  const blocked = Object.entries(checks)
    .filter(([, v]) => (typeof v === "boolean" ? !v : v !== 0))
    .map(([k]) => k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()));
  check(blocked.length === 0, "custody_blocked_" + blocked.join("_"));
  // Owner-selected local workflow: recorded server assignments are authoritative.
  // Browser work runs on the Mac; custody never requires remote host SSH/Pi.
  const fleetEvidence = fleet
    ? await fleet(pool)
    : {
        source: "server_assignment_ledger",
        checkedRecords: bots.length,
        assignments: 0,
        remoteHostReads: false,
      };
  return {
    checks,
    fleet: fleetEvidence,
    checkedAt: new Date(now).toISOString(),
    soldGames,
    idleSpent,
    scope: captureOnly
      ? "owner_requested_cookie_capture"
      : hasHistory
        ? "owner_retained_overwatch_drop_access"
        : "idle_unsold",
    captureOnly,
  };
}
module.exports = { custody };
