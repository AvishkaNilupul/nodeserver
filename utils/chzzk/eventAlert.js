"use strict";
// Tells the owner on Telegram, once, when CHZZK runs an Overwatch or Call of
// Duty event with guaranteed codes. Those are the codes that sold out here
// (2026-10), so it is the moment to decide about more logins.
//
// Time is short: CHZZK lists a campaign only once it has started, events run 3
// to 7 days, and the codes go first come, first served.
//
// Not announced: raffles (CODE_LOTTERY; most Overwatch ones pay Nexon Cash) and
// rewards put straight into a game account (IN_APP), which leave no code to sell.
const { gameOf } = require("./games");
const { translate } = require("../soop/i18n");

const ms = (d) => (d ? new Date(d).getTime() : 0);
const jst = (d) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(d)) + " JST";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function span(msLeft) {
  const hours = Math.max(1, Math.round(msLeft / 3600000));
  return hours < 48 ? plural(hours, "hour") : plural(Math.round(hours / 24), "day");
}

function watchTime(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} h` : "", m ? `${m} min` : ""].filter(Boolean).join(" ");
}

const english = (raw) => translate(String(raw || ""));
const codesOf = (camp) => (camp.rewards || []).filter((r) => r && r.rewardType === "CODE_FIRST_COME");

function whoFarms(camp, codes, { ready, total }) {
  if (camp.needsLink) return "No login can farm it: it needs a linked game account.";
  if (codes.every((r) => r.remaining === 0)) return "All its codes are already gone.";
  if (camp.enabled === false) return "The farm skips it: this event is switched off in the panel.";
  return `${ready} of ${plural(total, "login")} can farm it. One login earns one set.`;
}

function message(camp, game, logins, now) {
  const codes = codesOf(camp);
  const title = english(camp.title);
  const names = codes.map((r) => english(r.title)).filter(Boolean);
  const minutes = Math.max(0, ...codes.map((r) => Number(r.minutes) || 0));
  const left = codes.map((r) => r.remaining).filter((n) => typeof n === "number");
  const started = ms(camp.startAt) <= now;
  return [
    `CHZZK farm: a new ${game} event ${started ? "is running" : "is listed"}`,
    `• ${title}${title === camp.title ? "" : ` (${camp.title})`}`,
    `  ${camp.startAt ? `${started ? "Started" : "Starts"} ${jst(camp.startAt)}` : "Start not given"}, ends ${jst(camp.endAt)} (in ${span(ms(camp.endAt) - now)})`,
    `  ${plural(codes.length, "code")}${minutes ? ` for ${watchTime(minutes)} of watching` : ""}: ` +
      (names.slice(0, 5).join(", ") || "not named") + (names.length > 5 ? ` and ${names.length - 5} more` : ""),
    ...(left.length ? [`  Codes left: ${left.map((n) => n.toLocaleString("en-US")).join(" / ")}`] : []),
    `  ${whoFarms(camp, codes, logins)}`,
    ...(camp.needsLink || codes.every((r) => r.remaining === 0)
      ? []
      : ["Codes go first come, first served. If you want more logins on it, ask Claude soon."]),
  ].join("\n");
}

function createEventAlert({ Campaign, Account, send, activity, now = Date.now }) {
  const told = new Set(); // so a stamp that could not be saved never repeats a message

  async function pass() {
    const at = now();
    const rows = await Campaign.find({ eventAlertAt: null, endAt: { $gt: new Date(at) } }).lean();
    const due = rows
      .filter((c) => !told.has(c.campaignNo) && codesOf(c).length > 0)
      .map((c) => ({ c, game: gameOf(c) }))
      .filter((x) => x.game);
    if (!due.length) return { sent: 0 };
    const mine = { sold: { $ne: true } };
    const logins = {
      total: await Account.countDocuments(mine),
      ready: await Account.countDocuments({ ...mine, paused: { $ne: true }, status: "ok" }),
    };
    for (const { c, game } of due) {
      await send(message(c, game, logins, at)); // throws when Telegram took none: tried again next pass
      told.add(c.campaignNo);
      activity.add({ level: "info", kind: "alert", msg: `Told the owner on Telegram about ${game} event ${c.campaignNo}` });
      await Campaign.updateOne({ campaignNo: c.campaignNo }, { $set: { eventAlertAt: new Date(at) } });
    }
    return { sent: due.length };
  }

  return { pass };
}

module.exports = { createEventAlert, message };
