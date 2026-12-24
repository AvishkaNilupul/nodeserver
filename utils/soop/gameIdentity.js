"use strict";
// Which game a SOOP drop campaign is for, and which campaigns a bot takes.
//
// The game number alone decided this until 2026-12-24. A bot set to one game
// would then sleep through a campaign SOOP filed under another number, and the
// title cannot be trusted to say so: "2026 WORLD FINALS DAY 3" and "Stage 3
// 인게임 아이템 드롭스 (PLAYOFFS ~ ASIA)" were both Overwatch and neither names
// it. So a game may list further signs, and any one of them is enough. A wrong
// yes costs some watch time; a wrong no costs the event.
//
// Pure functions over the Campaign shape of ./normalize.js. The bots
// (./farmBots.js), the sessions (../soopWorker.js) and the panel
// (../soopFarm.js) all decide through here, so they cannot disagree.

const OVERWATCH = "12";
const CALL_OF_DUTY = "445"; // Modern Warfare 4's number, the only one SOOP has used (2026-10-17)

const SIGNS = {
  [OVERWATCH]: {
    cateNos: ["00040058"], // SOOP's 오버워치 category
    channels: ["owesports"], // the official channel: on every campaign that lists channels
    words: /over\s*watch|오버\s*워치|옵치|OWCS|OWWC/i,
    title: /\bOW2?\b/, // capitals only, and only in the title
  },
  // No bot is set to it; the owner is told about its drops (./dropAlert.js).
  [CALL_OF_DUTY]: {
    cateNos: ["00040426", "00040108", "00360103"], // Modern Warfare 4, Call of Duty, Mobile
    channels: [],
    words: /call\s*of\s*duty|콜\s*오브\s*듀티|콜옵|war\s*zone|워존|black\s*ops|블랙\s*옵스|modern\s*warfare|모던\s*워페어/i,
    title: /\bCOD\b|\bMW\s?4\b|\bBO\s?7\b/,
  },
};

// How a campaign is known to be `gameNo`'s: "number" | "category" | "channel" |
// "name", or null when nothing says so.
function signOf(c, gameNo) {
  if (!c || gameNo === undefined || gameNo === null || gameNo === "") return null;
  if (String(c.gameNo) === String(gameNo)) return "number";
  const s = SIGNS[String(gameNo)];
  if (!s) return null;
  if ([c.cateNo, ...(c.cateNos || [])].some((n) => s.cateNos.includes(String(n)))) return "category";
  if ((c.channels || []).some((ch) => s.channels.includes(String(ch.id).toLowerCase()))) return "channel";
  const titles = [c.title, c.titleRaw].map((t) => String(t || ""));
  if (titles.some((t) => s.title.test(t))) return "name";
  const texts = [...titles, c.cateName, ...(c.items || []).flatMap((i) => [i.name, i.nameRaw])];
  return texts.some((t) => s.words.test(String(t || ""))) ? "name" : null;
}

// plan: a bot, or the plan a session was given ({ mode, gameNo, priorityGameNo }).
// A pinned campaign ("campaign" mode) is found by its id, never through here.
const takes = (plan, c) => !!c.guaranteed && (plan.mode === "auto" || signOf(c, plan.gameNo) !== null);

// The game a plan farms ahead of anything else, or null.
const firstGame = (plan) => plan.priorityGameNo || (plan.mode === "game" ? plan.gameNo : null) || null;

// 0: that game by its number · 1: that game by another sign · 2: anything else.
// The number comes first, so a drop that merely mentions Overwatch never holds
// an account back from a real one that is live at the same time.
function rankOf(plan, c) {
  const sign = signOf(c, firstGame(plan));
  return sign === "number" ? 0 : sign ? 1 : 2;
}

module.exports = { OVERWATCH, CALL_OF_DUTY, signOf, takes, firstGame, rankOf };
