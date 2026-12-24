"use strict";
// What sells on Plati, in the order worth listing. Read 2026-12-23 from Plati's
// public search (664 "twitch drops" products, total sales per product) and the
// dated reviews of the store that makes 94% of those sales. `reviews30d` is how
// many of its last-30-day reviews were for the game: a floor for real sales,
// and the only recent signal Plati shows.
//
// `ru`: the name Russian buyers type, put in the Russian title next to the
// English one. `rule`: a linking limit of the game itself that a buyer must
// know BEFORE paying, because a delivered account cannot be un-used.
const GAMES = [
  { game: "Path of Exile 2", ru: "Путь изгнания 2", reviews30d: 46 },
  { game: "Rust", ru: "Раст", reviews30d: 42, rule: "steam" },
  { game: "Hunt: Showdown 1896", ru: "Хант Шоудаун", reviews30d: 33 },
  { game: "Warframe", ru: "Варфрейм", reviews30d: 33 },
  { game: "Rocket League", ru: "Рокет Лига", reviews30d: 22, rule: "epic365" },
  { game: "Marvel Rivals", ru: "Марвел Райвалс", reviews30d: 21 },
  { game: "The Outlast Trials", ru: "Аутласт Триалс", reviews30d: 8 },
  { game: "ARC Raiders", ru: "Арк Райдерс", reviews30d: 2 },
  { game: "THE FINALS", ru: "Финалс", reviews30d: 1 },
  { game: "Fishing Planet", ru: "Фишинг Планет", reviews30d: 1 },
  { game: "Fortnite", ru: "Фортнайт", reviews30d: 1 },
  // No recent review seen, but a sales record on Plati (lifetime units).
  { game: "Escape from Tarkov", ru: "Тарков", reviews30d: 0 },
  { game: "Apex Legends", ru: "Апекс", reviews30d: 0 },
  { game: "Throne and Liberty", ru: "Трон и Либерти", reviews30d: 0 },
  { game: "UFL", ru: "УФЛ", reviews30d: 0 },
  { game: "Phasmophobia", ru: "Фазмофобия", reviews30d: 0 },
  { game: "MARVEL Contest of Champions", ru: "Марвел Битва Чемпионов", reviews30d: 0 },
  { game: "Sea of Thieves", ru: "Море Воров", reviews30d: 0 },
  { game: "Dead by Daylight", ru: "Дед бай Дейлайт", reviews30d: 0 },
  { game: "Dark and Darker", ru: "Дарк энд Даркер", reviews30d: 0 },
  { game: "Halo Infinite", ru: "Хало", reviews30d: 0 },
  { game: "Once Human", ru: "Ванс Хьюман", reviews30d: 0 },
  { game: "Arena Breakout: Infinite", ru: "Арена Брейкаут", reviews30d: 0 },
  { game: "Black Desert", ru: "Блэк Дезерт", reviews30d: 0 },
];

// Never on Plati, whatever the stock says. Overwatch and Rainbow Six ACCOUNTS
// sell on Eldorado only (owner, 2026-10-11); Overwatch codes are another product.
const NEVER = [/overwatch/i, /rainbow six/i, /call of duty/i];

const RULES = {
  epic365: {
    en: "Epic Games allows one Twitch link per 365 days. Make sure no Twitch account is linked to your Epic account now, or the link will be refused.",
    ru: "Epic Games разрешает привязать Twitch только один раз в 365 дней. Убедитесь, что к вашему аккаунту Epic сейчас не привязан другой Twitch, иначе привязка не пройдёт.",
  },
  steam: {
    en: "Steam version only: the items go to the Steam account you link, and you must own the game.",
    ru: "Только для Steam: предметы придут на привязанный аккаунт Steam, игра должна быть куплена.",
  },
};

const key = (s) => String(s || "").toLowerCase().replace(/[™®]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const BY_KEY = new Map(GAMES.map((g, i) => [key(g.game), { ...g, order: i }]));
const infoFor = (game) => BY_KEY.get(key(game)) || null;
const neverList = (game) => NEVER.some((re) => re.test(String(game || "")));

module.exports = { GAMES, NEVER, RULES, key, infoFor, neverList };
