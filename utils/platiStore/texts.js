"use strict";
// Buyer text for Plati, written in both languages (most buyers there read
// Russian; the old lister machine-translated the description and left the title
// in English). Item names stay English: that is how the game shows them.
const { infoFor, RULES } = require("./games");

// Plati cuts a name after 85 characters without saying so (measured
// 2026-12-23: ours came back cut, and the longest of 2,301 names there is 85).
const TITLE_MAX = 85;
const DESC_MAX = 5000;
const clean = (v) => String(v || "").replace(/[\p{Cc}\s]+/gu, " ").trim();

// 1 награда, 2 награды, 5 наград, 21 награда
function plural(n, one, few, many) {
  const a = n % 100;
  const b = n % 10;
  if (a > 10 && a < 20) return many;
  return b === 1 ? one : b > 1 && b < 5 ? few : many;
}

// The first wording that fits whole; the last one is cut only if none does.
function fitTitle(options) {
  const list = options.filter(Boolean).map(clean);
  return list.find((t) => t.length <= TITLE_MAX) || list[list.length - 1].slice(0, TITLE_MAX).trim();
}

// "A + B + more", with as many whole names as asked for.
function some(names, k, more, open) {
  return names.slice(0, k).join(" + ") + (k < names.length || open ? " + " + more : "");
}

function countOf(set) {
  return (set.items || []).reduce((n, i) => n + Math.max(1, Number(i.qty) || 1), 0);
}

function itemLines(items) {
  const by = new Map();
  for (const i of items || []) {
    const name = clean(i.name) || "Reward";
    by.set(name, (by.get(name) || 0) + Math.max(1, Number(i.qty) || 1));
  }
  return [...by].map(([name, n]) => "• " + (n > 1 ? n + "× " : "") + name);
}

function accountTexts(set) {
  const game = clean(set.items[0].game);
  const info = infoFor(game);
  const n = countOf(set);
  const lines = itemLines(set.items);
  const names = lines.map((l) => l.slice(2));
  const ruName = info && info.ru ? game + " (" + info.ru + ")" : game;
  const cnt = `${n} ${n === 1 ? "reward" : "rewards"}`;
  const cntRu = `${n} ${plural(n, "награда", "награды", "наград")}`;
  const title = fitTitle([
    names.length > 1 && `${game} ⚡ Twitch Drops • ${cnt} • ${some(names, 2, "more")} • Instant delivery`,
    `${game} ⚡ Twitch Drops • ${cnt} • ${some(names, 1, "more")} • Instant delivery`,
    `${game} ⚡ Twitch Drops • ${cnt} • Instant delivery`,
    `${game} ⚡ Twitch Drops • ${cnt}`,
  ]);
  // One or two rewards: the names sell it. More: the number does.
  const titleRu = fitTitle([
    names.length < 3 && `${ruName} ⚡ Твич Дропсы • ${some(names, 2)} • Автовыдача`,
    names.length < 3 && `${game} ⚡ Твич Дропсы • ${some(names, 2)} • Автовыдача`,
    `${ruName} ⚡ Twitch Drops / Твич Дропсы • ${cntRu} • Автовыдача`,
    `${game} ⚡ Twitch Drops / Твич Дропсы • ${cntRu} • Автовыдача`,
    `${game} ⚡ Твич Дропсы • ${cntRu} • Автовыдача`,
    `${game} ⚡ Твич Дропсы • ${cntRu}`,
  ]);
  const rule = info && info.rule ? RULES[info.rule] : null;
  const en = [
    `${game} Twitch Drops: ${n} ${n === 1 ? "reward" : "rewards"}`,
    "",
    "WHAT YOU GET",
    "A Twitch account (login and password) with every reward below already earned and not yet used. You link it to your own game account and the rewards arrive in your game.",
    "",
    "REWARDS",
    ...lines,
    "",
    "HOW IT WORKS",
    "1. Pay: the login arrives at once, day or night.",
    "2. Log in on twitch.tv and open twitch.tv/drops/inventory.",
    "3. Press Connect next to the reward and sign in to YOUR game account.",
    "4. Start the game and collect the rewards.",
    "",
    "PLEASE READ BEFORE BUYING",
    ...(rule ? ["• " + rule.en] : []),
    "• Each reward works once per game account. If you already have it, it cannot be added again.",
    "• Unlink any other Twitch account from your game account first.",
    "• Link the account within 3 days after buying: Twitch removes old rewards.",
    "• Every purchase is a different account.",
    "",
    "Something not working? Write to me in the order chat with a screenshot and I will help.",
  ];
  const ru = [
    `${ruName}: Твич Дропсы, ${n} ${plural(n, "награда", "награды", "наград")}`,
    "",
    "ЧТО ВЫ ПОЛУЧИТЕ",
    "Аккаунт Twitch (логин и пароль), на котором уже получены и ещё не использованы все награды из списка. Вы привязываете его к своему игровому аккаунту, и награды приходят к вам в игру.",
    "",
    "НАГРАДЫ",
    ...lines,
    "",
    "КАК ЭТО РАБОТАЕТ",
    "1. Оплатите: данные приходят сразу, в любое время суток.",
    "2. Войдите на twitch.tv и откройте twitch.tv/drops/inventory.",
    "3. Нажмите Connect (Подключить) рядом с наградой и войдите в СВОЙ игровой аккаунт.",
    "4. Запустите игру и заберите награды.",
    "",
    "ПРОЧИТАЙТЕ ПЕРЕД ПОКУПКОЙ",
    ...(rule ? ["• " + rule.ru] : []),
    "• Каждая награда выдаётся один раз на игровой аккаунт. Если она у вас уже есть, получить её повторно нельзя.",
    "• Сначала отвяжите от игрового аккаунта другой Twitch, если он привязан.",
    "• Привяжите аккаунт в течение 3 дней после покупки: Twitch удаляет старые награды.",
    "• Каждая покупка — это другой аккаунт.",
    "",
    "Что-то не получается? Напишите в чат заказа и приложите скриншот, я помогу.",
  ];
  return {
    title,
    titleRu,
    description: en.join("\n").slice(0, DESC_MAX),
    descriptionRu: ru.join("\n").slice(0, DESC_MAX),
  };
}

// Code bundles. The English text is the code shop's own, already approved text;
// only the Russian side is written here. It never says where the codes are from.
function codeTexts(product) {
  const t = product.texts || {};
  const n = (product.slots || []).length;
  const word = plural(n, "код", "кода", "кодов");
  const event = /\bEvent (\d{1,2}) (\w{3})\w* (\d{4})/i.exec(t.title || "");
  const MON = { jan: "января", feb: "февраля", mar: "марта", apr: "апреля", may: "мая", jun: "июня", jul: "июля", aug: "августа", sep: "сентября", oct: "октября", nov: "ноября", dec: "декабря" };
  const until = /(?:REDEEM BY|VALID UNTIL) (\d{1,2}) (\w{3})\w* (\d{4})/i.exec(t.description || "");
  const date = (m) => (m && MON[m[2].toLowerCase()] ? `${m[1]} ${MON[m[2].toLowerCase()]} ${m[3]}` : "");
  // Labels come from the title so both languages promise the same highlights.
  const parts = String(t.title || "").split("|").map(clean).filter(Boolean);
  const shown = parts
    .filter((p) => !/codes? bundle|^event |redeem codes?|delivery|^overwatch 2$/i.test(p))
    .flatMap((p) => p.split(" + ")).map(clean).filter(Boolean);
  const names = shown.filter((x) => !/^more$/i.test(x));
  const open = names.length < shown.length;
  const when = date(event);
  const short = when && `${event[1].padStart(2, "0")}.${String(Object.keys(MON).indexOf(event[2].toLowerCase()) + 1).padStart(2, "0")}.${event[3]}`;
  const wordings = (heads, more) => [
    ...heads.flatMap((h) => names.map((_, i) => h.filter(Boolean).join(" | ") + " | " + some(names, names.length - i, more, open))),
    heads[0].filter(Boolean).join(" | "),
    heads[heads.length - 1].filter(Boolean).join(" | "),
  ];
  const title = fitTitle(wordings([
    ["Overwatch 2", `${n} Redeem ${n === 1 ? "Code" : "Codes"}`, when && `Event ${event[1]} ${event[2]} ${event[3]}`],
    ["Overwatch 2", `${n} ${n === 1 ? "Code" : "Codes"}`, when && `Event ${event[1]} ${event[2]} ${event[3]}`],
  ], "more"));
  const titleRu = fitTitle(wordings([
    ["Overwatch 2 (Овервотч)", `${n} ${word} Battle.net`, short && "событие " + short],
    ["Overwatch 2", `${n} ${word} Battle.net`, short && "событие " + short],
    ["Overwatch 2", `${n} ${word}`, short && "событие " + short],
  ], "ещё"));
  const by = date(until);
  const ru = [
    `Overwatch 2: ${n} ${word} активации`,
    ...(when ? [`СОБЫТИЕ: ${when}. Все коды набора от этого события.`] : []),
    ...(by ? [`АКТИВИРОВАТЬ ДО: ${by}`] : []),
    "",
    "ПРОВЕРЬТЕ ПЕРЕД ПОКУПКОЙ",
    "Сверьте дату события и список наград. Каждая награда выдаётся один раз на аккаунт Battle.net. Если вы уже получали эти награды, код может не сработать, это касается и лутбоксов.",
    "Один набор на один аккаунт. Для второго набора нужен другой аккаунт.",
    "",
    `ВЫ ПОЛУЧИТЕ ${n} ${plural(n, "НЕИСПОЛЬЗОВАННЫЙ КОД", "НЕИСПОЛЬЗОВАННЫХ КОДА", "НЕИСПОЛЬЗОВАННЫХ КОДОВ")}`,
    ...(product.slots || []).map((s) => "• " + clean(s.label)),
    "",
    "КАК АКТИВИРОВАТЬ",
    "Войдите в свой аккаунт Battle.net, откройте battle.net/redeem и введите каждый код отдельно, вместе с дефисами. Награды появятся в Overwatch 2. Логин и пароль никому передавать не нужно.",
    "Если код не сработал, напишите в чат заказа название награды и точный текст ошибки. Сам код не показывайте.",
  ];
  return {
    title,
    titleRu,
    description: String(t.description || "").slice(0, DESC_MAX),
    descriptionRu: ru.join("\n").slice(0, DESC_MAX),
  };
}

const CODE_NOTE_RU =
  "\n\nРУССКИЙ\nВойдите в свой аккаунт Battle.net, откройте battle.net/redeem и введите каждый код отдельно, вместе с дефисами. Каждая награда выдаётся один раз на аккаунт. Если код не сработал, напишите в чат заказа название награды и точный текст ошибки, сам код не показывайте.";

module.exports = { accountTexts, codeTexts, CODE_NOTE_RU, countOf, plural, TITLE_MAX };
