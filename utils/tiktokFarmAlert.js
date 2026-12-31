// Tells the owner on Telegram when the TikTok farm needs somebody, and when it
// is well again.
//
// Until 2026-12-31 nothing did: the farm ran on one MacBook that slept ~41 h in
// a week, and 24 codes reached their deadline waiting for a review nobody had
// heard about.
//
// Every pass reads the database, so nothing depends on having seen an event.
// Each problem is one TikTokFarmState row: `since` when it was first seen,
// `toldAt` once Telegram TOOK the message. A send that fails leaves toldAt
// empty and the next pass tries again; a restart repeats nothing.
const { eligibility, parseReward } = require("./tiktokRewards");

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const PASS_MS = 5 * MIN;
const FIRST_PASS_MS = 3 * MIN;
const STOPPED_MS = 15 * MIN; // no account in contact (the backup takes over after ~5 min)
const SILENT_MS = 30 * MIN; // one account quiet while others work
const BLIND_MS = 3 * HOUR; // in contact, but no event list read
const BACKUP_MS = HOUR; // the backup computer quiet
const MAIN_MS = DAY; // the main computer quiet: it sleeps most nights
const LEAD_MS = 36 * HOUR; // the shop takes a code off sale this long before its deadline
const SOON_MS = 3 * DAY; // second reminder, counted from the last day it can be sold
const PREFIX = "problem:";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const age = (ms) => (ms < 2 * HOUR ? plural(Math.max(1, Math.round(ms / MIN)), "minute") : ms < 2 * DAY ? plural(Math.round(ms / HOUR), "hour") : plural(Math.round(ms / DAY), "day"));
const day = (at) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const time = (value) => (value ? new Date(value).getTime() : 0);
const slots = (rows) => rows.map((r) => r.account.replace("tiktok-", "")).join(", ");

// Pure: what is wrong now. facts = { accounts, hosts, rewards, reviews }, times in ms.
// Each problem: { key, hold? } plus text, or group with entry / line. `unknown` lists keys this pass
// cannot judge, so their rows are left as they are.
function findProblems(facts, { now, upSince }) {
  const problems = [], unknown = new Set();
  const { accounts, hosts, rewards, reviews } = facts;
  const up = now - upSince; // silence from before this server started proves nothing
  const quiet = (a) => now - Math.max(time(a.lastHeartbeatAt), 0);
  const newest = Math.min(...accounts.map(quiet));
  const stopped = accounts.length > 0 && newest >= STOPPED_MS;
  if (up < STOPPED_MS) unknown.add("stopped");
  else if (stopped) problems.push({ key: "stopped",
    text: `⚠️ TikTok farm has stopped. No MacBook has been in contact for ${age(newest)}, so no rewards are being collected.\nFix: open the main MacBook, or check that the backup MacBook Air M1 is on and online.` });

  const each = (list, name, hold, line) => {
    for (const a of list) problems.push({ key: `${name}:${a.account}`, group: name, account: a.account, hold, line });
  };
  if (up < SILENT_MS || stopped) for (const a of accounts) unknown.add("silent:" + a.account);
  else each(accounts.filter((a) => quiet(a) >= SILENT_MS), "silent", 0,
    (l) => `⚠️ TikTok farm: account ${slots(l)} stopped answering while the others still work.`);
  // A scan in progress overwrites the last result, so it says nothing either way.
  for (const a of accounts) if (a.lastResult === "Scan started") unknown.add("session:" + a.account);
  const out = accounts.filter((a) => a.lastResult === "Sign-in check needed");
  each(out, "session", 25 * MIN,
    (l) => `⚠️ TikTok farm: account ${slots(l)} is signed out and collects nothing.\nFix: it needs a new sign-in from the TikTok page (Accounts).`);
  for (const a of accounts) if (quiet(a) >= STOPPED_MS) unknown.add("blind:" + a.account);
  each(accounts.filter((a) => quiet(a) < STOPPED_MS && !out.includes(a) && now - time(a.lastCatalog?.updatedAt) >= BLIND_MS), "blind", 45 * MIN,
    (l) => `⚠️ TikTok farm: account ${slots(l)} is online but cannot read the list of events, so it may miss rewards. TikTok may have changed something.`);

  const main = hosts.main, backup = hosts.backup;
  if (backup) {
    if (up < BACKUP_MS) unknown.add("backup");
    else if (now - time(backup.at) >= BACKUP_MS) problems.push({ key: "backup",
      text: `⚠️ TikTok farm: the backup MacBook Air M1 has been silent for ${age(now - time(backup.at))}. The farm now depends on the main MacBook staying awake.` });
    const held = backup.data?.accounts || {};
    if (now - time(backup.at) >= BACKUP_MS || up < BACKUP_MS) for (const a of accounts) unknown.add("uncovered:" + a.account);
    else each(accounts.filter((a) => now - (held[a.account] || 0) >= BACKUP_MS), "uncovered", HOUR,
      (l) => `⚠️ TikTok farm: account ${slots(l)} is not on the backup MacBook Air M1, so it stops whenever the main MacBook sleeps.\nAsk Claude to copy it over.`);
    if (up < STOPPED_MS || stopped) unknown.add("main");
    else if (main && now - time(main.at) >= MAIN_MS) problems.push({ key: "main",
      text: `ℹ️ TikTok farm: the main MacBook has been away for ${age(now - time(main.at))}. The backup MacBook Air M1 is doing all the work.` });
  }

  // Codes the shop will not sell until somebody has checked the reward.
  const waiting = new Map();
  for (const r of rewards) {
    const reward = r.reward, reason = r.rewardBlocked ? "Its details changed after the first check" : eligibility(reward);
    if (!reason || !parseReward(reward) || reward.useBy - LEAD_MS <= now) continue;
    const key = `${reward.gameId}:${reward.campaign}:${reward.task}`;
    const entry = waiting.get(key) || { game: reward.gameName, count: 0, useBy: reward.useBy,
      items: reward.items.map((i) => `${i.count}x ${i.name}`).join(" + ").slice(0, 120) };
    entry.count++;
    entry.useBy = Math.min(entry.useBy, reward.useBy);
    waiting.set(key, entry);
  }
  for (const [key, w] of waiting) {
    const last = w.useBy - LEAD_MS;
    problems.push({ key: "reward:" + key, group: "reward", hold: 30 * MIN,
      entry: `• ${w.game}: ${plural(w.count, "code")} (${w.items}), can be sold until ${day(last)}` });
    if (last - now <= SOON_MS) problems.push({ key: "reward-soon:" + key, group: "reward-soon",
      entry: `• ${w.game}: ${plural(w.count, "code")} (${w.items}), last day ${day(last)}` });
  }
  for (const r of reviews) problems.push({ key: "claim:" + r._id, group: "claim",
    entry: `• account ${r.account.replace("tiktok-", "")}, ${r.eventName || "unnamed event"}` });
  return { problems, unknown };
}

const LISTS = {
  reward: (n) => `🔎 TikTok: ${plural(n, "new reward")} collected, but not on sale until checked. Ask Claude to review:`,
  "reward-soon": () => "⏰ TikTok: still not checked, and almost too late to sell. Ask Claude to review:",
  claim: (n) => `🔎 TikTok: ${plural(n, "claim")} ended without a clear answer. No code was saved. See the Activity tab:`,
};

// One message per kind of problem, however many accounts or rewards it is about.
function compose(due) {
  const messages = [], groups = new Map();
  for (const p of due) {
    if (!p.group) messages.push({ text: p.text, keys: [p.key] });
    else groups.set(p.group, [...(groups.get(p.group) || []), p]);
  }
  for (const [name, list] of groups) messages.push({ keys: list.map((p) => p.key),
    text: LISTS[name] ? [LISTS[name](list.length), ...list.slice(0, 15).map((p) => p.entry),
      ...(list.length > 15 ? [`and ${list.length - 15} more`] : [])].join("\n") : list[0].line(list) });
  return messages;
}

const BACK = {
  stopped: () => "✅ TikTok farm is working again.",
  backup: () => "✅ TikTok farm: the backup MacBook Air M1 is ready again.",
  main: () => "✅ TikTok farm: the main MacBook is back.",
  silent: (l) => `✅ TikTok farm: account ${slots(l)} is answering again.`,
  session: (l) => `✅ TikTok farm: account ${slots(l)} is signed in again.`,
  blind: (l) => `✅ TikTok farm: account ${slots(l)} can read events again.`,
  uncovered: (l) => `✅ TikTok farm: account ${slots(l)} is now covered by the backup MacBook.`,
};

function createFarmAlert({ models = {}, send, now = Date.now, upSince = now() } = {}) {
  const State = () => models.TikTokFarmState || require("../models/TikTokFarmState");
  const Run = () => models.TikTokFarmRun || require("../models/TikTokFarmRun");
  const Schedule = () => models.TikTokFarmSchedule || require("../models/TikTokFarmSchedule");
  const send_ = send || require("./soop/loginAlert").createTelegramSend();
  let running = null, timer = null;

  async function facts() {
    const [accounts, rows, rewards, reviews] = await Promise.all([
      Schedule().find({ enabled: true, retiredAt: null }).select("account lastHeartbeatAt lastResult lastCatalog.updatedAt").sort({ account: 1 }).lean(),
      State().find({ key: /^host:/ }).lean(),
      Run().find({ state: "completed", code: { $exists: true }, "reward.useBy": { $gt: now() } }).select("reward rewardBlocked").lean(),
      Run().find({ state: "review", updatedAt: { $gt: new Date(now() - 30 * DAY) } }).select("account eventName").lean(),
    ]);
    return { accounts, rewards, reviews, hosts: Object.fromEntries(rows.map((r) => [r.key.slice(5), r])) };
  }

  // What is wrong now, for the system health page.
  const look = async () => findProblems(await facts(), { now: now(), upSince });

  async function pass() {
    const { problems, unknown } = await look();
    const saved = new Map((await State().find({ key: { $regex: "^" + PREFIX } }).lean()).map((r) => [r.key.slice(PREFIX.length), r]));
    const due = [], current = new Set(problems.map((p) => p.key));
    for (const p of problems) {
      let row = saved.get(p.key);
      if (!row) {
        row = { since: new Date(now()) };
        await State().updateOne({ key: PREFIX + p.key }, { $setOnInsert: { since: row.since } }, { upsert: true });
      }
      if (!row.toldAt && now() - time(row.since) >= (p.hold || 0)) due.push(p);
    }
    const errors = [];
    for (const message of compose(due)) {
      try { await send_(message.text); } catch (err) { errors.push(err); continue; }
      await State().updateMany({ key: { $in: message.keys.map((k) => PREFIX + k) } }, { $set: { toldAt: new Date(now()) } });
    }
    // Gone: say so if the owner was told, then forget it, so the next one is news.
    const over = new Map();
    for (const [key, row] of saved) {
      if (current.has(key) || unknown.has(key)) continue;
      const name = key.split(":")[0];
      if (row.toldAt && BACK[name]) over.set(name, [...(over.get(name) || []), key]);
      else await State().deleteOne({ key: PREFIX + key });
    }
    for (const [name, keys] of over) {
      try { await send_(BACK[name](keys.map((k) => ({ account: k.split(":")[1] || "" })))); } catch (err) { errors.push(err); continue; }
      await State().deleteMany({ key: { $in: keys.map((k) => PREFIX + k) } });
    }
    await State().updateOne({ key: "alert-pass" }, { $set: { at: new Date(now()) } }, { upsert: true });
    if (errors.length) throw errors[0];
    return { problems: problems.length, told: due.length };
  }

  function runOnce() {
    if (!running) running = pass().finally(() => { running = null; });
    return running;
  }
  function start() {
    if (timer) return;
    const go = () => runOnce().catch((err) => console.error("[tiktok-alert]", err.message));
    timer = setTimeout(() => { go(); timer = setInterval(go, PASS_MS); timer.unref(); }, FIRST_PASS_MS);
    timer.unref();
  }
  return { start, runOnce, look };
}

let shared;
const farmAlert = () => (shared ||= createFarmAlert());
module.exports = { createFarmAlert, findProblems, compose, farmAlert, PASS_MS };
