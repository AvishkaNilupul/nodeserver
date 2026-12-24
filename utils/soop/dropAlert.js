"use strict";
// Tells the owner on Telegram about a new guaranteed campaign most accounts may
// be missing. SOOP lists an event days ahead, so there is time to act.
//
// Three cases, each said once per campaign:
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

function when(d) {
  if (!d) return "start not given";
  const at = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(d));
  return `starts ${at} JST`;
}

function describe({ c, kind, takers, total }) {
  const name = c.titleRaw && c.titleRaw !== c.title ? `${c.title} (${c.titleRaw})` : c.title;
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
      return sign === "number" ? null : { ...base, kind: "renamed" };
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
    if (!found.length) return { sent: 0 };

    const text = message(found);
    try {
      await send_(text);
    } catch (err) {
      holdUntil = at + RETRY_MS;
      throw err; // nothing stamped: said on a later pass
    }
    const ids = found.map((f) => String(f.c.dropsIdx));
    for (const id of ids) settled.add(id);
    if (activity) activity.add({ level: "warn", kind: "alert", msg: `Told the owner on Telegram about ${ids.length} new drop(s): ${ids.join(", ")}` });
    await Campaign()
      .updateMany({ dropsIdx: { $in: ids } }, { $set: { dropAlertAt: new Date(at) } })
      .catch((err) => console.error("soop drop alert: could not save its stamps:", err.message));
    return { sent: found.length, text };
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

module.exports = { createDropAlert, message, FRESH_MS };
