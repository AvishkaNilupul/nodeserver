"use strict";
// Run every five minutes under flock; progress comes only from the M1 report.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DEFAULT_DIR, createStore } = require("../utils/rewardsStudio");
const URL = "https://redeemhub.lets.game/rewards-studio";
const terminal = new Set(["completed", "checked", "needs_attention"]);
const day = at => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
const hour = at => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", hourCycle: "h23" }).format(new Date(at)));
const value = x => Number.isInteger(x) ? String(x) : "unknown";
// Task counters and relative expiry labels change each day; the native quest
// URL identifies the offer so those changes do not create repeat alerts.
const offerKey = item => crypto.createHash("sha256").update(item.url).digest("hex");
function freshOffers(snapshot, now) {
  const o = snapshot.offers;
  return o?.status === "checked" && o.lastSuccessAt && +now - Date.parse(o.lastSuccessAt) <= 36 * 3600000 ? o.items : [];
}
function offerLines(items) {
  if (!items.length) return "";
  return "\nFree offers / quests to review:\n" + items.map(item => item.title + "\n" + item.url).join("\n") + "\nEligibility, expiry and renewal terms need checking. Nitro activation still waits for Gold.\n";
}
function streak(snapshot, name) {
  const s = snapshot.progress.streaks[name];
  return s ? `${value(s.days)}/${value(s.target)}` : "unknown";
}
function plan(snapshot, state, now = new Date(), setup = false) {
  if (state.pending) return state.pending;
  if (!snapshot) return null;
  const today = day(now), r = snapshot.runner, p = snapshot.progress;
  if (setup) {
    if (state.initialized) return null;
    return { key: "setup", kind: "setup", day: today, points: p.availablePoints, delivered: [], text:
      `Rewards Studio — Telegram enabled\nCurrent balance: ${value(p.availablePoints)} points\nBing Search: ${streak(snapshot, "Bing Search Streak")}\nDaily Set: ${streak(snapshot, "Daily Set Streak")}\nA summary will follow each daily run, starting with the next run. A missed run or sign-in problem will be reported too.\n${URL}` };
  }
  if (!state.initialized) throw new Error("Run --setup before scheduling notifications");
  const stored = (snapshot.rewards || []).filter(row => !(state.seenRewards || []).includes(row.id)).slice(0, 5);
  if (stored.length) return { key: "rewards:" + stored.map(r => r.id).join(":"), kind: "rewards", rewardIds: stored.map(r => r.id), day: today, delivered: [], text:
    "Rewards Studio — reward saved on server\n" + stored.map(r => r.title).join("\n") + "\nStored encrypted. Open the reward vault to view it.\n" + URL };
  const fresh = Number.isFinite(Date.parse(snapshot.receivedAt)) && +now - Date.parse(snapshot.receivedAt) <= 15 * 60000;
  const finishedToday = fresh && r.lastAttemptAt && day(r.lastAttemptAt) === today && r.lastCheckedAt &&
    Date.parse(r.lastCheckedAt) >= Date.parse(r.lastAttemptAt) && terminal.has(r.status);
  if (finishedToday && state.summaryDay !== today) {
    const found = freshOffers(snapshot, now).slice(0, 3);
    const delta = Number.isInteger(p.availablePoints) && Number.isInteger(state.points) ? p.availablePoints - state.points : null;
    const attention = r.status === "needs_attention" || r.needsSession || r.needsBingSession;
    return { key: `summary:${today}`, kind: "summary", day: today, points: p.availablePoints, offerKeys: found.map(offerKey), delivered: [], text:
      `Rewards Studio — ${today}\n${attention ? "Run needs attention; progress may be incomplete." : "Daily run checked."}\nBalance: ${value(p.availablePoints)} points\nBalance change since last report: ${delta === null ? "unknown" : (delta >= 0 ? "+" : "") + delta} points\nLevel: ${p.level || "unknown"} (${value(p.qualifyingPoints)}/750 monthly points)\nGold activities: ${value(p.levelUpCompleted)}/2\nBing Search: ${streak(snapshot, "Bing Search Streak")}\nDaily Set: ${streak(snapshot, "Daily Set Streak")}\nNitro: ${value(p.nitro.completedTasks)}/${value(p.nitro.taskCount)} tasks; ${value(p.nitro.searchDays)}/5 search days; ${value(p.nitro.months)}-month offer\n${r.needsSession || r.needsBingSession ? "Browser sign-in needs attention.\n" : ""}${offerLines(found)}${URL}` };
  }
  const found = fresh ? freshOffers(snapshot, now).filter(item => !(state.seenOffers || []).includes(offerKey(item))).slice(0, 3) : [];
  if (found.length) return { key: "offers:" + found.map(offerKey).join(":"), kind: "offers", offerKeys: found.map(offerKey), day: today, delivered: [], text: "Rewards Studio — offers spotted\n" + offerLines(found) + URL };
  if (hour(now) >= 21 && state.summaryDay !== today && state.alertDay !== today && state.setupDay !== today) {
    return { key: `attention:${today}`, kind: "attention", day: today, delivered: [], text:
      `Rewards Studio — daily run not confirmed (${today})\n${!fresh ? "M1 has not sent a recent status report. Check power, sleep and internet." : r.needsSession || r.needsBingSession ? "The browser sign-in needs attention." : !r.enabled ? "The daily routine is paused." : "No finished daily run has been reported yet. Check the dashboard."}\nNo new points assumed.\n${URL}` };
  }
  return null;
}
function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}
async function deliver(event, state, recipients, send, persist) {
  state.pending = event;
  persist(state);
  const ids = [...new Set(recipients.filter(Boolean))];
  if (!ids.length) throw new Error("Telegram recipient is not configured");
  for (const id of ids) {
    const key = crypto.createHash("sha256").update(String(id)).digest("hex");
    if (event.delivered.includes(key)) continue;
    const result = await send(id, event.text);
    if (!result?.ok) throw new Error("Telegram delivery not acknowledged; retry pending");
    event.delivered.push(key);
    persist(state);
  }
  if (event.kind === "setup") Object.assign(state, { initialized: true, setupDay: event.day, summaryDay: event.day, points: event.points });
  if (event.kind === "summary") Object.assign(state, { summaryDay: event.day, points: event.points });
  if (event.kind === "attention") state.alertDay = event.day;
  if (event.offerKeys) state.seenOffers = [...new Set([...(state.seenOffers || []), ...event.offerKeys])].slice(-120);
  if (event.rewardIds) state.seenRewards = [...new Set([...(state.seenRewards || []), ...event.rewardIds])].slice(-500);
  state.lastDeliveredKey = event.key;
  state.lastDeliveredAt = new Date().toISOString();
  delete state.pending;
  persist(state);
}
async function main() {
  require("dotenv").config({ quiet: true });
  const telegram = require("../utils/telegram");
  const file = path.join(DEFAULT_DIR, "telegram-state.json");
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
  const snapshot = createStore().read();
  if (snapshot) snapshot.rewards = require("../utils/rewardsVault").createVault().list();
  const event = plan(snapshot, state, new Date(), process.argv.includes("--setup"));
  if (!event) return;
  await deliver(event, state, telegram.getSuperChatIds(), telegram.sendToChat, s => save(file, s));
  console.log("Rewards Telegram delivered: " + event.key);
}
if (require.main === module) main().catch(() => { console.error("Rewards Telegram failed; inspect private state and retry on next check"); process.exitCode = 1; });
module.exports = { plan, deliver, day };
