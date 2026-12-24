"use strict";
// Tells the owner on Telegram about new campaigns: every Overwatch event, so
// there is time to get ready, and any drop most accounts may be missing. SOOP
// has listed events 2 to 10 days ahead.
//
// Six cases, each said once per campaign. All but the last are guaranteed drops:
//   event    an Overwatch event the bots will farm by themselves
//   blocked  an Overwatch drop no running bot can take
//   renamed  an Overwatch drop SOOP filed under another number: it is farmed,
//            but the code shop files codes by that number
//   unknown  a game never seen before that one-game bots skip: it could be
//            Overwatch under a name nobody has taught ./gameIdentity.js
//   cod      a Call of Duty drop, which the Overwatch-only accounts skip. Its
//            number was stored for a voucher raffle in October 2026, so
//            "unknown" would never fire for it (owner asked 2026-12-25)
//   random   an Overwatch event that promises no reward for watching. No bot
//            farms those (they gave vouchers and coffee so far); the owner
//            decides if one ever holds a game item
const { OVERWATCH, CALL_OF_DUTY, signOf, takes } = require("./gameIdentity");
const { createTelegramSend } = require("./loginAlert");

// Only campaigns first seen this recently: nothing old is announced on a start.
const FRESH_MS = 48 * 3600 * 1000;
const RETRY_MS = 10 * 60000;
const SHOWN = 6; // campaigns named in one message

// A random event that becomes a guaranteed one is a new thing to tell.
const keyOf = (dropsIdx, guaranteed) => String(dropsIdx) + (guaranteed ? "" : ":random");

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
  const steps = c.steps || [];
  return [
    `• ${nameOf(c)}`,
    `  ${start}${c.endAt ? `, ends ${jst(c.endAt)}` : ""}`,
    `  ${names.length} reward${names.length === 1 ? "" : "s"}${steps.length ? ` for ${watchTime(Math.max(...steps))} of watching` : ""}: ` +
      (names.slice(0, 4).join(", ") || "not given") + (names.length > 4 ? ` and ${names.length - 4} more` : ""),
    takers || !c.needsLink ? `  ${takers} of ${accounts(total)} will farm it.` : "  No account will farm it: it needs a linked game account.",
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

function codMessage(found, now) {
  const lines = found.slice(0, SHOWN).map((f) => describeEvent(f, now));
  if (found.length > SHOWN) lines.push(`…and ${found.length - SHOWN} more.`);
  return [
    `SOOP farm: ${found.length === 1 ? "a new Call of Duty drop is" : found.length + " new Call of Duty drops are"} listed`,
    ...lines,
    found.every((f) => f.takers >= f.total)
      ? "The farm joins by itself."
      : "The other accounts are not set to farm Call of Duty. If you want more on it, ask Claude before it starts.",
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

function describeRandom({ c }, now) {
  const names = (c.items || []).map((i) => i.name).filter(Boolean);
  return [
    `• ${nameOf(c)}`,
    `  ${c.startAt ? `Starts ${jst(c.startAt)} (${until(c.startAt, now)})` : "Start not given"}${c.endAt ? `, ends ${jst(c.endAt)}` : ""}`,
    `  Reward: ${names.slice(0, 4).join(", ") || "not given"}${names.length > 4 ? ` and ${names.length - 4} more` : ""}`,
  ].join("\n");
}

function randomMessage(found, now) {
  const lines = found.slice(0, SHOWN).map((f) => describeRandom(f, now));
  if (found.length > SHOWN) lines.push(`…and ${found.length - SHOWN} more.`);
  return [
    `SOOP farm: ${found.length === 1 ? "an Overwatch event" : found.length + " Overwatch events"} with random rewards listed`,
    ...lines,
    `The farm skips ${found.length === 1 ? "it" : "these"}, because watching does not promise a reward. If a reward is a skin or another game item, ask Claude about farming it.`,
  ].join("\n");
}

// campaigns(): every known campaign, normalised · bots(): the active bots
function createDropAlert({ models, send, activity, campaigns, bots, now = Date.now } = {}) {
  const Campaign = () => (models && models.SoopCampaign) || require("../../models/SoopCampaign");
  const send_ = typeof send === "function" ? send : createTelegramSend();
  const settled = new Set(); // keyOf() of what this process looked at or told about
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
    // Random events: the main category only. A Nexon promotion for viewers of 34
    // games, Overwatch among them, is not an Overwatch event (2026-12-24).
    if (!c.guaranteed) return signOf({ ...c, cateNos: [] }, OVERWATCH) ? { ...base, kind: "random" } : null;
    const sign = signOf(c, OVERWATCH);
    if (sign) {
      if (!takers) return { ...base, kind: "blocked" };
      return { ...base, kind: sign === "number" ? "event" : "renamed" };
    }
    // The main category only, as for random events above.
    if (signOf({ ...c, cateNos: [] }, CALL_OF_DUTY)) return { ...base, kind: "cod" };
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
      .find({
        createdAt: { $gte: new Date(at - FRESH_MS) },
        endDate: { $gt: new Date(at) },
        $or: [{ giveCon: "term", dropAlertAt: null }, { giveCon: { $ne: "term" }, randomAlertAt: null }],
      })
      .select("dropsIdx createdAt giveCon")
      .lean();
    const todo = rows.filter((r) => !settled.has(keyOf(r.dropsIdx, r.giveCon === "term")));
    if (!todo.length) return { sent: 0 };
    const byId = new Map(campaigns().map((c) => [String(c.dropsIdx), c]));
    const found = [];
    const fine = [];
    for (const row of todo) {
      const c = byId.get(String(row.dropsIdx));
      // Not in memory yet, or not yet as it was saved: the next pass has it.
      if (!c || c.guaranteed !== (row.giveCon === "term")) continue;
      const hit = await judge(row, c, active);
      if (hit) found.push(hit);
      else fine.push(keyOf(row.dropsIdx, c.guaranteed));
    }
    for (const key of fine) settled.add(key);
    const events = found.filter((f) => f.kind === "event");
    const random = found.filter((f) => f.kind === "random");
    const cod = found.filter((f) => f.kind === "cod");
    const odd = found.filter((f) => !["event", "random", "cod"].includes(f.kind));
    // Apart, so an event is never buried among drops to look at.
    if (events.length) await tell(events, eventMessage(events, at), at);
    if (cod.length) await tell(cod, codMessage(cod, at), at);
    if (odd.length) await tell(odd, message(odd), at);
    if (random.length) await tell(random, randomMessage(random, at), at, "randomAlertAt");
    return { sent: found.length };
  }

  async function tell(found, text, at, stamp = "dropAlertAt") {
    try {
      await send_(text);
    } catch (err) {
      holdUntil = at + RETRY_MS;
      throw err; // not stamped: said on a later pass
    }
    const ids = found.map((f) => String(f.c.dropsIdx));
    for (const f of found) settled.add(keyOf(f.c.dropsIdx, f.c.guaranteed));
    if (activity) activity.add({ level: "warn", kind: "alert", msg: `Told the owner on Telegram about ${ids.length} new drop(s): ${ids.join(", ")}` });
    await Campaign()
      .updateMany({ dropsIdx: { $in: ids } }, { $set: { [stamp]: new Date(at) } })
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

module.exports = { createDropAlert, message, eventMessage, codMessage, randomMessage, FRESH_MS };
