"use strict";
const crypto = require("node:crypto");

// Run inside the existing farm process so imports update its live caches.
function createImporter({ farm, accounts, sessions, receipts, db, custody, openJar, validateToken, jar, client }) {
  let running = false;
  return async function importStudio(body) {
    if (running) throw new Error("studio_import_busy");
    running = true;
    try {
      const { loginId, twitchLogin, cookies } = body || {};
      if (!/^[a-zA-Z0-9]{6,12}$/.test(loginId || "") || !/^[a-z0-9_]{3,25}$/.test(twitchLogin || "")) throw new Error("invalid_identity");
      if (!Array.isArray(cookies) || !cookies.length || cookies.length > 200 || cookies.some(c => !c || typeof c.name !== "string" || typeof c.value !== "string" || !/^\.?([a-z0-9-]+\.)*sooplive\.com$/i.test(c.domain || "") || /[\r\n;]/.test(c.name + c.value))) throw new Error("invalid_cookies");
      const tickets = cookies.filter(c => c.name === "AuthTicket" && c.value);
      if (!tickets.length || new Set(tickets.map(c => c.value)).size !== 1) throw new Error("invalid_ticket");
      const before = await accounts.findOne({ loginId });
      const receipt = await receipts.findOne({ _id: loginId });
      if (before?.sold || before?.twitchLogin && before.twitchLogin !== twitchLogin || receipt && receipt.twitchLogin !== twitchLogin) throw new Error("account_conflict");
      if (before && before.twitchLogin !== twitchLogin && !receipt) throw new Error("existing_account_unlinked");
      if (await accounts.findOne({ twitchLogin, loginId: { $ne: loginId } })) throw new Error("twitch_already_linked");
      const pool = await db.collection("availableaccounts").findOne({ usernameLower: twitchLogin });
      if (!pool) throw new Error("twitch_unavailable");
      await custody(db, pool);
      const captured = await sessions.findOne({ login: twitchLogin, validationStatus: "valid" }).select("+jarCipher").lean();
      if (!captured) throw new Error("twitch_capture_unavailable");
      const opened = openJar(captured);
      await validateToken(opened.token, { login: twitchLogin, userId: captured.userId });
      const twitchCookies = opened.cookies;
      const probe = client(cookies, { id: loginId });
      const info = await probe.privateInfo();
      if (!info.loggedIn || info.loginId !== loginId) throw new Error("identity_mismatch");
      await probe.missions();
      await receipts.updateOne({ _id: loginId }, { $setOnInsert: { twitchLogin, createdAt: new Date() } }, { upsert: true });
      await jar.saveJar({ login: twitchLogin, cookies: twitchCookies, harvestedAt: captured.capturedAt, source: "SOOP Studio" });
      const result = await farm.importAccounts(JSON.stringify(cookies));
      if (result.length !== 1 || !result[0].ok || result[0].id !== loginId) throw new Error("farm_import_failed");
      const link = await jar.linkJar({ login: twitchLogin, soopId: loginId }, (id, login) => farm.setTwitchLogin(id, login));
      if (!["linked", "already"].includes(link.state)) throw new Error("renewal_link_failed");
      // Recover a timeout after import but before assignment, only for our own receipt.
      if ((!before || receipt) && !receipt?.completedAt) await farm._autoJoin([loginId]);
      const bot = [...farm.bots.values()].find(b => b.active && b.accountIds.includes(loginId));
      const out = { ok: true, loginId, linked: true, assigned: !!bot, botName: bot?.name || null, at: new Date().toISOString() };
      await receipts.updateOne({ _id: loginId }, { $set: { completedAt: new Date(), cookieHash: crypto.createHash("sha256").update(JSON.stringify(cookies)).digest("hex") } });
      return out;
    } finally { running = false; }
  };
}
module.exports = { createImporter };
