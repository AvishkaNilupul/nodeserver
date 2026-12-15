"use strict";
const { check } = require("./twitchSessionVault");
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function checkFleet(pool) {
  // Existing host APIs batch file reads; an unreadable host fails closed.
  const hosts = require("./botHosts");
  let configs = 0,
    hits = 0;
  function inspect(files, data) {
    for (const f of files) {
      check(data[f]?.ok, "fleet_unreadable");
      let users;
      try {
        users = JSON.parse(data[f].text)?.TwitchSettings?.TwitchUsers;
      } catch {
        /* shape check below */
      }
      check(Array.isArray(users), "fleet_config_invalid");
      configs++;
      hits += users.filter(
        (u) =>
          u.ClientSecret === pool.clientSecret ||
          String(u.Login || "").toLowerCase() === pool.usernameLower,
      ).length;
    }
  }
  const configured = hosts.listHosts();
  check(configured.length > 0, "fleet_hosts_missing");
  const reads = await Promise.all(
    configured.map(async (summary) => {
      const host = hosts.resolveHost(summary.id);
      const files = (await hosts.readdir(host)).filter((f) =>
        /^config.*\.json$/.test(f),
      );
      check(files.length > 0, "fleet_configs_missing");
      return { files, data: await hosts.readFiles(host, files) };
    }),
  );
  reads.forEach(({ files, data }) => inspect(files, data));
  const fleet = require("./noclaimFleet");
  const state = await fleet.readFleet();
  check(Array.isArray(state.bots), "fleet_state_invalid");
  const files = state.bots.map((b) => fleet.configPath(b.id));
  if (files.length) inspect(files, await hosts.readFiles(fleet.pi(), files));
  check(hits === 0, "account_in_live_config");
  return { configs, hits };
}

async function custody(
  db,
  pool,
  { holdNote, fleet = checkFleet, now = Date.now() } = {},
) {
  const login = pool.usernameLower;
  const rx = new RegExp("^" + escapeRx(login) + "$", "i");
  const tokenMatch = pool.clientSecret
    ? [{ clientSecret: pool.clientSecret }]
    : [];
  const bots = await db
    .collection("botaccounts")
    .find(
      { $or: [{ login: rx }, ...tokenMatch] },
      { projection: { _id: 1, configFile: 1, resellerId: 1 } },
    )
    .toArray();
  const ids = [String(pool._id), ...bots.map((b) => String(b._id))];
  const tags = require("./marketClaimTags").MARKET_CLAIM_TAGS;
  const results = await Promise.all([
    db
      .collection("availableaccounts")
      .countDocuments({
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
    db
      .collection("droplogs")
      .countDocuments({
        login: rx,
        soldAt: { $ne: null },
        soldToUsername: { $in: [...tags] },
      }),
    db
      .collection("renteraccounts")
      .countDocuments({ $or: [{ login: rx }, ...tokenMatch] }),
    db.collection("farmserviceorders").countDocuments({ "accounts.login": rx }),
    db
      .collection("droplogs")
      .countDocuments({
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
          new Date(s.soldAt).getTime() < now - 14 * 86400000,
      ) &&
      soldGames.every(ow));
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
      : pool.status === "available",
    reviewed:
      !pool.manualSold && !pool.listed && pool.lastCheckStatus !== "suspended",
    hasFarmIdentity: !!pool.clientSecret && /^\d+$/.test(pool.twitchId || ""),
    ownerRetainedScope,
    uniquePoolIdentity: twins === 0,
    noListedStock: ledgers.every((l) => l.status !== "listed"),
    noAssignment: bots.every((b) => !b.configFile && !b.resellerId),
    activeUnits,
    reservations,
    leases,
    farmOrders,
    pendingDelivery,
  };
  const blocked = Object.entries(checks)
    .filter(([, v]) => (typeof v === "boolean" ? !v : v !== 0))
    .map(([k]) => k);
  check(blocked.length === 0, "custody_blocked_" + blocked.join("_"));
  const fleetEvidence = await fleet(pool);
  return {
    checks,
    fleet: fleetEvidence,
    checkedAt: new Date(now).toISOString(),
    soldGames,
    scope: hasHistory ? "owner_retained_overwatch_drop_access" : "idle_unsold",
  };
}
module.exports = { custody, checkFleet };
