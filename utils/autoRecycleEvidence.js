// Read-only auto-mode settle/hold evidence. Called ONLY for fresh recyclable
// rows, <= RECYCLE_BATCH at a time. No Twitch clients or config writes.
const DAY = 86400000;
const key = (v) => String(v || "").trim().toLowerCase();
const spellings = (values) => [...new Set(values.flatMap((v) => [String(v || "").trim(), key(v)]).filter(Boolean))];
function time(v) {
  if (v == null || v === "" || typeof v === "boolean") return NaN;
  return new Date(v).getTime();
}
function newest(values) {
  const dates = values.map(time).filter(Number.isFinite);
  return dates.length ? Math.max(...dates) : null;
}
// Mirrors TERMINAL in utils/twitchSoldDisconnect.js (codex/twitch-session-recycler).
// Any other item state in an ACTIVE disconnect batch (paused or not, failed
// items included: they retry) is still waiting for, or in, its Twitch
// disconnect, so the recycler leaves that account to the batch: the owner's
// order is clean first, then recycle.
const DISCONNECT_DONE = ["verified", "previously_verified", "already_disconnected", "skipped", "review"];
async function captureHolds(logins) {
  const mongoose = require("mongoose");
  // Missing collection is an empty cursor in Mongo. Never create it, never
  // require the production-only capture module. Disconnection/errors hold all.
  const db = mongoose.connection.db;
  if (!db) throw Error("capture collection unavailable");
  const [jobs, batches] = await Promise.all([
    db.collection("twitchcapturejobs").find({
      login: { $in: logins },
      // The capture lab marks every live job active:true (its own unique
      // partial index); its in-flight states are preparing/logging_in/
      // capturing/unlinking/closing, not only queued/running.
      $or: [{ status: { $in: ["queued", "running"] } }, { state: { $in: ["queued", "running"] } }, { active: true }],
    }, { projection: { login: 1 } }).toArray(),
    db.collection("twitchdisconnectbatches").find({ active: true }, { projection: { _id: 1 } }).toArray(),
  ]);
  const queued = batches.length ? await db.collection("twitchdisconnectitems").find({
    batchId: { $in: batches.map((b) => b._id) }, login: { $in: logins }, state: { $nin: DISCONNECT_DONE },
  }, { projection: { login: 1 } }).toArray() : [];
  return [...jobs.map((j) => ({ login: j.login, kind: "active_capture" })),
    ...queued.map((i) => ({ login: i.login, kind: "disconnect_queued" }))];
}
async function loadEvidence(rows) {
  rows = rows.filter((r) => r && r.recyclable && r._pool);
  const result = new Map();
  if (!rows.length) return result;
  const Pool = require("../models/AvailableAccount");
  const Bot = require("../models/BotAccount");
  const Drop = require("../models/DropLog");
  const Ledger = require("../models/UnclaimedAccount");
  const Spent = require("../models/NoclaimSpentAccount");
  const Usage = require("../models/PoolUsageEvent");
  const Test = require("../models/TwitchReuseTest");

  const pools = await Pool.find({ _id: { $in: rows.map((r) => r._pool._id) } }, {
    username: 1, usernameLower: 1, clientSecret: 1, status: 1, claimedAt: 1, claimedNote: 1,
  }).lean();
  const names = spellings(pools.flatMap((p) => [p.username, p.usernameLower]));
  const bots = await Bot.find({ $or: [
    { _id: { $in: rows.map((r) => r.botId).filter(Boolean) } },
    { clientSecret: { $in: pools.map((p) => p.clientSecret).filter(Boolean) } },
    { login: { $in: names } },
  ] }, { login: 1, clientSecret: 1, soldAt: 1 }).lean();
  const aliases = spellings([...names, ...bots.map((b) => b.login)]);
  const ids = [...pools, ...bots].map((p) => p._id);
  const aliasKeys = [...new Set(aliases.map(key))];
  // Group on the server: DropLog/usage histories can be long even for 20 logins.
  const [ledgers, drops, spent, usage, tests, captures] = await Promise.all([
    Ledger.find({ $or: [
      { loginLower: { $in: aliasKeys } }, { poolAccountId: { $in: pools.map((p) => String(p._id)) } },
    ] }, { loginLower: 1, poolAccountId: 1, soldAt: 1, manualDeliveredAt: 1 }).lean(),
    Drop.aggregate([
      { $match: { soldAt: { $ne: null }, $or: [{ account: { $in: ids } }, { login: { $in: aliases } }] } },
      { $group: { _id: { account: "$account", login: "$login" }, at: { $max: "$soldAt" } } },
    ]),
    Spent.find({ loginLower: { $in: aliasKeys } }, { loginLower: 1, sweptAt: 1, "history.sweptAt": 1 }).lean(),
    Usage.aggregate([
      { $match: { accountId: { $in: pools.map((p) => p._id) }, event: { $in: ["sold", "spent"] } } },
      { $group: { _id: "$accountId", at: { $max: "$at" } } },
    ]),
    Test.find({ login: { $in: aliases }, active: true }, { login: 1 }).lean(),
    captureHolds(aliases).catch(() => null),
  ]);
  for (const row of rows) {
    const pool = pools.find((p) => String(p._id) === String(row._pool._id));
    if (!pool) { result.set(key(row.username), { hold: "identity_missing", anchor: null }); continue; }
    // Auto-only: the manual healthy-token CAS already fences these fields.
    // Recheck them here as well before the legacy dead-token branding branch.
    const expected = row._pool;
    if (["clientSecret", "status", "claimedNote"].some((field) => expected[field] !== undefined && expected[field] !== pool[field]) ||
      (expected.claimedAt !== undefined && (expected.claimedAt == null ? null : time(expected.claimedAt)) !== (pool.claimedAt == null ? null : time(pool.claimedAt)))) {
      result.set(key(row.username), { hold: "claim_changed", anchor: null });
      continue;
    }
    const login = key(pool.usernameLower || pool.username);
    const twins = bots.filter((b) => (pool.clientSecret && b.clientSecret === pool.clientSecret) || key(b.login) === login || String(b._id) === String(row.botId));
    const accountIds = new Set([pool, ...twins].map((p) => String(p._id)));
    const accountNames = new Set([login, ...twins.map((b) => key(b.login))]);
    const anchor = newest([
      ...ledgers.filter((l) => l.poolAccountId === String(pool._id) || accountNames.has(key(l.loginLower))).flatMap((l) => [l.soldAt, l.manualDeliveredAt]),
      ...twins.map((b) => b.soldAt),
      ...drops.filter((d) => accountIds.has(String(d._id.account)) || accountNames.has(key(d._id.login))).map((d) => d.at),
      ...spent.filter((s) => accountNames.has(key(s.loginLower))).flatMap((s) => [s.sweptAt, ...(s.history || []).map((h) => h.sweptAt)]),
      ...usage.filter((u) => String(u._id) === String(pool._id)).map((u) => u.at),
    ]);
    const hold = tests.some((t) => accountNames.has(key(t.login))) ? "active_reuse_test" :
      captures === null ? "capture_read_failed" : (captures.find((c) => accountNames.has(key(c.login)))?.kind || "");
    result.set(key(row.username), { anchor, hold });
  }
  return result;
}
function guard(row, evidence, settleDays, now) {
  if (!row || !row.recyclable) return null; // the manual path reports its blocker
  const fact = evidence.get(key(row.username));
  const status = !fact ? "evidence_missing" : fact.hold || (fact.anchor == null ? "no_settle_anchor" :
    now - fact.anchor < settleDays * DAY ? "settling" : "");
  return status ? { login: row.username, recycled: false, status, reason: status.replace(/_/g, " ") } : null;
}
module.exports = { loadEvidence, guard, captureHolds, newest, key, time, DAY, DISCONNECT_DONE };
