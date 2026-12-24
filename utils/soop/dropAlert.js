"use strict";
// Tells the owner on Telegram about new guaranteed campaigns: every Overwatch
// event, so there is time to get ready, and any drop most accounts may be
// missing. SOOP has listed events 2 to 10 days ahead.
//
// Four cases, each said once per campaign:
//   event    an Overwatch event the bots will farm by themselves
//   blocked  an Overwatch drop no running bot can take
//   renamed  an Overwatch drop SOOP filed under another number: it is farmed,
//            but the code shop files codes by that number
//   unknown  a game never seen before that one-game bots skip: it could be
//            Overwatch under a name nobody has taught ./gameIdentity.js
const { OVERWATCH, signOf, takes } = require("./gameIdentity");
const { createTelegramSend } = require("./loginAlert");

// Only campaigns first seen this recently: nothing old is announced on a start.
const FRESH_MS = 48 * 3600 * 1000;
const RETRY_MS = 10 * 60000;
const SHOWN = 6; // campaigns named in one message

const ms = (d) => (d ? new Date(d).getTime() : 0);
const accounts = (n) => `${n} account${n === 1 ? "" : "s"}`;

const jst = (d) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(d)) + " JST";
const when = (d) => (d ? `starts ${jst(d)}` : "start not given");
const nameOf = (c) => (c.titleRaw && c.titleRaw !== c.title ? `${c.title} (${c.titleRaw})` : c.title);

// "in 6 days" · "in 5 hours" · "already running"
function until(d, now) {
  const hours = Math.round((ms(d) - now) / 3600000);
  if (ms(d) <= now) return "already running";
  if (hours < 1) return "within the hour";
  if (hours < 48) return `in ${hours} hour${hours === 1 ? "" : "s"}`;
  return `in ${Math.round(hours / 24)} days`;
}

function watchTime(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} h` : "", m ? `${m} min` : ""].filter(Boolean).join(" ");
}

function describeEvent({ c, takers, total }, now) {
  const names = (c.items || []).map((i) => i.name).filter(Boolean);
  const start = c.startAt ? `Starts ${jst(c.startAt)} (${until(c.startAt, now)})` : "Start not given";
  return [
    `• ${nameOf(c)}`,
    `  ${start}${c.endAt ? `, ends ${jst(c.endAt)}` : ""}`,
    `  ${names.length} reward${names.length === 1 ? "" : "s"} for ${watchTime(Math.max(...c.steps))} of watching: ` +
      names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : ""),
    `  ${takers} of ${accounts(total)} will farm it.`,
  ].join("\n");
}

function eventMessage(found, now) {
  const lines = found.slice(0, SHOWN).map((f) => describeEvent(f, now));
  if (found.length > SHOWN) lines.push(`…and ${found.length - SHOWN} more.`);
  return [
    `SOOP farm: ${found.length === 1 ? "a new Overwatch event is" : found.length + " new Overwatch events are"} listed`,
    ...lines,
    "The farm joins by itself. Ask Claude for a readiness check before it starts.",
  ].join("\n");
}

function describe({ c, kind, takers, total }) {
  const name = nameOf(c);
  const items = (c.items || []).slice(0, 3).map((i) => i.name).filter(Boolean).join(", ");
  const why =
    kind === "blocked"
      ? "Looks like Overwatch, but no running bot can take it" + (c.needsLink ? ": it needs a linked game account." : ".")
      : kind === "renamed"
        ? `Looks like Overwatch under another game number. ${accounts(takers)} of ${total} will farm it; check that its codes reach the shop.`
        : `A game not seen before. ${accounts(takers)} of ${total} will farm it.`;
  return [`• ${name}`, `  Game ${c.gameNo || "not given"}, ${when(c.startAt)}${items ? `, rewards: ${items}` : ""}`, `  ${why}`].join("\n");
}

function message(found) {
  const lines = found.slice(0, SHOWN).map(describe);
  if (found.length > SHOWN) lines.push(`…and ${found.length - SHOWN} more.`);
  if (found.some((f) => f.kind === "unknown")) lines.push("If one of these is really Overwatch, the Overwatch bot has to be told before it starts.");
  return [`SOOP farm: ${found.length === 1 ? "a new drop needs" : found.length + " new drops need"} a look`, ...lines].join("\n");
}

// campaigns(): every known campaign, normalised · bots(): the active bots
function createDropAlert({ models, send, activity, campaigns, bots, now = Date.now } = {}) {
  const Campaign = () => (models && models.SoopCampaign) || require("../../models/SoopCampaign");
  const send_ = typeof send === "function" ? send : createTelegramSend();
  const settled = new Set(); // dropsIdx looked at or told about by this process
  let holdUntil = 0;
  let running = null;

  // Has this game been around since before the campaign turned up?
  async function seenBefore(gameNo, before) {
    if (!gameNo) return false;
    return !!(await Campaign().exists({ gameNo, createdAt: { $lt: before } }));
  }

  async function judge(row, c, active) {
    const able = (b) => takes(b, c) && (c.steps || []).length > 0 && (!b.codesOnly || !c.needsLink);
    const count = (list) => new Set(list.flatMap((b) => b.accountIds)).size;
    const takers = count(active.filter(able));
    const base = { c, takers, total: count(active) };
    const sign = signOf(c, OVERWATCH);
    if (sign) {
      if (!takers) return { ...base, kind: "blocked" };
      return { ...base, kind: sign === "number" ? "event" : "renamed" };
    }
    if (takers >= base.total) return null; // every account farms it anyway
    // An hour's grace: the days of one event are listed minutes apart.
    return (await seenBefore(c.gameNo, new Date(ms(row.createdAt) - 3600 * 1000))) ? null : { ...base, kind: "unknown" };
  }

  async function doPass() {
    const at = now();
    if (at < holdUntil) return { sent: 0 };
    const active = bots();
    if (!active.length) return { sent: 0 };
    const rows = await Campaign()
      .find({ giveCon: "term", createdAt: { $gte: new Date(at - FRESH_MS) }, endDate: { $gt: new Date(at) }, dropAlertAt: null })
      .select("dropsIdx createdAt")
      .lean();
    const todo = rows.filter((r) => !settled.has(String(r.dropsIdx)));
    if (!todo.length) return { sent: 0 };
    const byId = new Map(campaigns().map((c) => [String(c.dropsIdx), c]));
    const found = [];
    const fine = [];
    for (const row of todo) {
      const c = byId.get(String(row.dropsIdx));
      if (!c) continue; // not in memory yet: the next pass has it
      const hit = await judge(row, c, active);
      if (hit) found.push(hit);
      else fine.push(String(row.dropsIdx));
    }
    for (const id of fine) settled.add(id);
    const events = found.filter((f) => f.kind === "event");
    const odd = found.filter((f) => f.kind !== "event");
    // Two messages, so an event is never buried among drops to look at.
    if (events.length) await tell(events, eventMessage(events, at), at);
    if (odd.length) await tell(odd, message(odd), at);
    return { sent: found.length };
  }

  async function tell(found, text, at) {
    try {
      await send_(text);
    } catch (err) {
      holdUntil = at + RETRY_MS;
      throw err; // not stamped: said on a later pass
    }
    const ids = found.map((f) => String(f.c.dropsIdx));
    for (const id of ids) settled.add(id);
    if (activity) activity.add({ level: "warn", kind: "alert", msg: `Told the owner on Telegram about ${ids.length} new drop(s): ${ids.join(", ")}` });
    await Campaign()
      .updateMany({ dropsIdx: { $in: ids } }, { $set: { dropAlertAt: new Date(at) } })
      .catch((err) => console.error("soop drop alert: could not save its stamps:", err.message));
  }

  function pass() {
    if (!running) {
      running = doPass().finally(() => {
        running = null;
      });
    }
    return running;
  }

  return { pass };
}

module.exports = { createDropAlert, message, eventMessage, FRESH_MS };
