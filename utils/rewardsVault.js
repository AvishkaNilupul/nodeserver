"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const box = require("./secretBox");
const { DEFAULT_DIR } = require("./rewardsStudio");
function fail(message, status = 400) { const e = new Error(message); e.status = status; throw e; }
function validate(body, account, now = new Date()) {
  if (!body || Object.keys(body).some(k => !["version", "account", "reportedAt", "rewards"].includes(k)) || body.version !== 1 || body.account !== account) fail("Invalid reward scope", 403);
  if (typeof body.reportedAt !== "string" || !Number.isFinite(Date.parse(body.reportedAt)) || Math.abs(+now - Date.parse(body.reportedAt)) > 600000) fail("Stale reward report");
  if (!Array.isArray(body.rewards) || body.rewards.length > 40) fail("Invalid reward batch");
  return body.rewards.map(row => {
    if (!row || Object.keys(row).some(k => !["id", "title", "url", "kind", "code", "claimedAt"].includes(k))) fail("Invalid reward fields");
    if (typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,150}$/.test(row.id) || row.url !== "https://rewards.bing.com/earn/quest/" + row.id) fail("Invalid reward source");
    if (typeof row.title !== "string" || !row.title.trim() || row.title.length > 240 || /[\r\n@]/.test(row.title)) fail("Invalid reward title");
    if (!["code", "account_credit"].includes(row.kind) || typeof row.code !== "string" || row.code.length > 4000 || (row.kind === "code" && !row.code.trim()) || (row.kind === "account_credit" && row.code)) fail("Invalid reward value");
    if (typeof row.claimedAt !== "string" || !Number.isFinite(Date.parse(row.claimedAt)) || Date.parse(row.claimedAt) > +now + 600000) fail("Invalid claim time");
    return { id: row.id, title: row.title, url: row.url, kind: row.kind, code: row.code, claimedAt: new Date(row.claimedAt).toISOString() };
  });
}
function createVault(dir = DEFAULT_DIR) {
  const file = path.join(dir, "reward-vault.json");
  const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code === "ENOENT") return []; throw e; } };
  const metadata = rows => rows.map(({ id, title, url, kind, claimedAt, savedAt }) => ({ id, title, url, kind, claimedAt, savedAt }));
  return {
    list() { return metadata(read()); },
    save(rows) {
      const current = read(), byId = new Map(current.map(r => [r.id, r]));
      if (current.length + rows.filter(r => !byId.has(r.id)).length > 500) fail("Reward vault capacity requires review", 409);
      for (const row of rows) {
        const digest = crypto.createHash("sha256").update(JSON.stringify([row.kind, row.code])).digest("hex");
        const old = byId.get(row.id);
        if (old && old.digest !== digest) fail("Saved reward changed; review required", 409);
        if (!old) byId.set(row.id, { id: row.id, title: row.title, url: row.url, kind: row.kind, claimedAt: row.claimedAt,
          savedAt: new Date().toISOString(), digest, sealed: box.encrypt(JSON.stringify({ code: row.code })) });
      }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
      const temp = file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
      try { fs.writeFileSync(temp, JSON.stringify([...byId.values()]), { flag: "wx", mode: 0o600 }); fs.renameSync(temp, file); }
      finally { fs.rmSync(temp, { force: true }); }
      return metadata([...byId.values()]);
    },
    reveal(id) {
      const row = read().find(r => r.id === id); if (!row) fail("Reward not found", 404);
      const plain = box.decrypt(row.sealed); if (!plain) fail("Reward could not be decrypted", 500);
      return JSON.parse(plain).code;
    },
  };
}
module.exports = { validate, createVault };
