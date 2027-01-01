// Code shop — default buyer texts (contract 02-ENGINE.md, texts.js).
//
// Pure: builds the title, description, delivery message and cover texts of a
// product from its slots and its game's guide (games.js). No database, no
// network, no logging. The owner may edit any of it before approving; the
// text guard checks the result at publish time.
//
// Every text names the event the codes come from by its START DATE only
// (eventDates.js) and says how long the codes stay valid: a reward of one
// event redeems once per account, so a buyer must be able to tell which of
// our bundles share an event. Nothing says where the codes come from.

const DAY_MS = 24 * 60 * 60 * 1000;
const TITLE_MAX = 160;
const DESCRIPTION_MAX = 2000;
// A use-by date at most this far away reads as a warning ("REDEEM BY ...");
// a later one as a promise ("VALID UNTIL ...").
const REDEEM_BY_WINDOW_MS = 60 * DAY_MS;
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTHS_SHORT = MONTHS.map((m) => m.slice(0, 3));
// More event dates than this print as a range ("8 to 20 October 2026").
const EVENT_LIST_MAX = 3;
// A reward a buyer may think stacks (a box, a pack): named in the
// once-per-account line so nobody buys two expecting two.
const STACKABLE_RE = /\b(?:loot\s*box(?:es)?|box(?:es)?|crates?|chests?|capsules?|packs?|packages?)\b/i;

// The default source words (01-DATA.md, config DEFAULTS.sourceWords). Used
// only when ./config cannot be loaded at call time.
const FALLBACK_SOURCE_WORDS = [
  "soop",
  "afreeca",
  "korea",
  "\\bkr\\b",
  "translated",
  "official [^.\\n]*event",
  "stage\\s*\\d",
  "kakao",
];

// A label is one line of the unit text ("1) Label = CODE"): printable ASCII only.
const LABEL_RE = /^[\x20-\x7E]+$/;

function toMs(v) {
  if (v == null || v === "") return null;
  const t = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

// The date a buyer is told to redeem by: the UTC calendar day of useBy - 24 h,
// so it is on or before the real last day in every time zone.
// e.g. 2026-10-22T14:59Z -> "21 October 2026". Unknown useBy -> "".
function redeemByText(useBy) {
  const ms = toMs(useBy);
  if (ms == null) return "";
  const d = new Date(ms - DAY_MS);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// Event dates as buyer text. One UTC calendar day per event, oldest first;
// the month is printed after the last day of each month, the year after the
// last day of each year:
//   long:  "11 October 2026", "8, 9 and 10 October 2026", "30 September and 2 October 2026"
//   short: "11 Oct 2026",     "8, 9, 10 Oct 2026",        "30 Sep, 2 Oct 2026"
// More than EVENT_LIST_MAX days: the first and last ("8 to 20 October 2026" /
// "8-20 Oct 2026"). Nothing known -> "".
// Unique UTC calendar days of `dates`, oldest first: [{ y, m, d }].
function eventDays(dates) {
  const seen = new Set();
  const days = [];
  for (const v of Array.isArray(dates) ? dates : dates == null ? [] : [dates]) {
    const ms = toMs(v);
    if (ms == null) continue;
    const t = new Date(ms);
    const day = { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() };
    const key = `${day.y}-${day.m}-${day.d}`;
    if (seen.has(key)) continue;
    seen.add(key);
    days.push(day);
  }
  return days.sort((a, b) => a.y - b.y || a.m - b.m || a.d - b.d);
}

function eventDatesText(dates, { short = false } = {}) {
  const days = eventDays(dates);
  if (!days.length) return "";
  const names = short ? MONTHS_SHORT : MONTHS;
  const render = (list) =>
    list.map((x, i) => {
      const next = list[i + 1];
      let out = String(x.d);
      if (!next || next.m !== x.m || next.y !== x.y) out += " " + names[x.m];
      if (!next || next.y !== x.y) out += " " + x.y;
      return out;
    });
  if (days.length > EVENT_LIST_MAX) {
    const [a, b] = render([days[0], days[days.length - 1]]);
    return short ? `${a}-${b}` : `${a} to ${b}`;
  }
  const parts = render(days);
  if (parts.length === 1 || short) return parts.join(", ");
  return parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
}

function defaultSourceWords() {
  // Lazy: config.js may not exist yet (or fail to load); the label check must
  // still work, so fall back to the documented list.
  try {
    const cfg = require("./config");
    const list = cfg && cfg.DEFAULTS && cfg.DEFAULTS.sourceWords;
    if (Array.isArray(list)) return list;
  } catch (_) {
    // fall through
  }
  return FALLBACK_SOURCE_WORDS;
}

let compiled = { key: null, re: null };
function sourceWordRe(list) {
  const sources = (Array.isArray(list) ? list : []).filter((s) => {
    if (typeof s !== "string" || s === "") return false;
    try {
      new RegExp(s, "i");
      return true;
    } catch (_) {
      return false; // a bad source is skipped, as the text guard does
    }
  });
  const key = sources.join("\u0000");
  if (compiled.key !== key) {
    compiled = { key, re: sources.length ? new RegExp(sources.map((s) => `(?:${s})`).join("|"), "i") : null };
  }
  return compiled.re;
}

// The label a slot gets by default: the reward's English name when it is
// plain ASCII and says nothing about where it came from, else "" (the owner
// writes one). `sourceWords` overrides the default list (e.g. the config's).
// Latin letters with accents fold to plain ASCII ("Skål Spray" -> "Skal Spray",
// the spelling the hand-made bundles already used); other scripts stay empty.
function foldAccents(s) {
  return s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

function defaultLabel(row, { sourceWords } = {}) {
  const name = row && typeof row.name === "string" ? foldAccents(row.name).trim() : "";
  if (!name || !LABEL_RE.test(name)) return "";
  const re = sourceWordRe(Array.isArray(sourceWords) ? sourceWords : defaultSourceWords());
  return re && re.test(name) ? "" : name;
}

// Labels of one event's rewards, decided once for the whole group so every
// bundle of the event names a reward the same way (owner 2026-11-01: an event
// with three "1 Esports Loot Box" rewards read as one reward three times, and
// "when lootboxes are showing put which event this is from"):
// - a box/pack label loses a leading "1 " ("1 Esports Loot Box" -> "Esports Loot Box");
// - a label two or more rewards share is numbered in earned order: "#1", "#2", "#3";
// - a box/pack label names its event by start date: "(Event 30 Oct 2026)" —
//   the date only, never the campaign title (it names the source).
// `slots`: [{ slotKey, label }] in earned order; `eventStart`: Date/ms or null.
// -> Map(slotKey -> label). A blank label stays blank (it still needs a name),
// and a label that would pass LIMIT_LABEL keeps fewer of the additions.
const LIMIT_LABEL = 80;
const LEADING_ONE_RE = /^1\s+(?=\S)/;
const EVENT_SUFFIX_RE = /\s*\(Events? [^()]*\)$/;

function rewardLabels(slots, { eventStart = null } = {}) {
  const list = (Array.isArray(slots) ? slots : []).filter((s) => s && s.slotKey);
  const base = list.map((s) => {
    const l = String(s.label || "").trim();
    return STACKABLE_RE.test(l) ? l.replace(LEADING_ONE_RE, "") : l;
  });
  const total = new Map();
  for (const b of base) if (b) total.set(b.toLowerCase(), (total.get(b.toLowerCase()) || 0) + 1);
  const seen = new Map();
  const event = eventDatesText(eventStart == null ? [] : [eventStart], { short: true });
  const out = new Map();
  list.forEach((s, i) => {
    const b = base[i];
    if (!b) {
      out.set(s.slotKey, "");
      return;
    }
    const k = b.toLowerCase();
    const nth = (seen.get(k) || 0) + 1;
    seen.set(k, nth);
    const numbered = total.get(k) > 1 ? `${b} #${nth}` : b;
    const full = event && STACKABLE_RE.test(b) ? `${numbered} (Event ${event})` : numbered;
    out.set(s.slotKey, [full, numbered, b].find((l) => l.length <= LIMIT_LABEL) || b);
  });
  return out;
}

// The rewards as the title shows them (owner 2026-11-01: "skins first"):
// skins, then boxes/packs, then the rest, each tier in the bundle's order. A
// reward the bundle holds more than once (the numbered "Esports Loot Box #1",
// "#2", "#3") is shown once as "3x Esports Loot Box". `dropEvent`: the title
// names the event itself, so a label's own "(Event ...)" is left out.
// Only the title changes: the description and the delivered code lines keep
// the bundle's order and every label whole.
const SKIN_RE = /\b(?:skins?|outfits?|costumes?)\b/i;
const NUMBER_RE = /\s+#\d+(?=(?:\s*\(Events? [^()]*\))?$)/;

function titleItems(labels, { dropEvent = false } = {}) {
  const items = [];
  const byKey = new Map();
  for (const raw of labels) {
    const label = dropEvent ? raw.replace(EVENT_SUFFIX_RE, "") : raw;
    const base = label.replace(NUMBER_RE, "");
    const key = base.toLowerCase();
    const seen = byKey.get(key);
    if (seen) {
      seen.count += 1;
      continue;
    }
    const item = { label, base, count: 1, at: items.length };
    byKey.set(key, item);
    items.push(item);
  }
  const tier = (l) => (SKIN_RE.test(l) ? 0 : STACKABLE_RE.test(l) ? 1 : 2);
  return items
    .sort((a, b) => tier(a.base) - tier(b.base) || a.at - b.at)
    .map((it) => (it.count > 1 ? `${it.count}x ${it.base}` : it.label));
}

// The event part sits right after the game and the count: a market with a
// shorter title (fitTitle) drops parts from the END, so it keeps this one.
// `n` = codes in the bundle; `items` = the rewards as titleItems shows them.
function buildTitle(display, items, eventPart = "", n = items.length) {
  const join = (parts) => parts.filter(Boolean).join(" | ");
  const shapes =
    n === 1
      ? [(seg) => [display, eventPart, seg, "Redeem Code", "Instant Auto Delivery"]]
      : [
          (seg) => [display, `${n} Codes Bundle`, eventPart, seg, "Redeem Codes", "Instant Auto Delivery"],
          // "N Codes Bundle" already says codes: "Redeem Codes" goes before a reward does.
          (seg) => [display, `${n} Codes Bundle`, eventPart, seg, "Instant Auto Delivery"],
        ];
  // Too long: drop rewards from the end and say there is more.
  const m = items.length;
  for (let k = m; k >= 1; k--) {
    const seg = items.slice(0, k).join(" + ") + (k < m ? " + more" : "");
    for (const shape of shapes) {
      const title = join(shape(seg));
      if (title.length <= TITLE_MAX) return title;
    }
  }
  // Not even one reward fits: leave them all out (the description lists them).
  const bare = join(shapes[0](""));
  return bare.length <= TITLE_MAX ? bare : bare.slice(0, TITLE_MAX).trimEnd();
}

const TIKTOK_SLOT_RE = /^\d+:tiktok-/;

// A TikTok bundle, or a game whose codes each unlock several named items: buyers search for the
// items, so all of them go in the title and the event date only if it still
// fits. null when even the items alone are too long.
function itemsTitle(display, items, n, eventPart = "") {
  const head = [display, `${n} Redeem Codes`, items.join(" + ")];
  for (const tail of [[eventPart, "Instant Auto Delivery"], [eventPart], []]) {
    const title = [...head, ...tail].filter(Boolean).join(" | ");
    if (title.length <= TITLE_MAX) return title;
  }
  return null;
}

// Owner 2027-01-01: a broadcast-event bundle (both farms, so the same rewards
// get the same title and the duplicate-title check still catches a twin) that
// would end in "+ more" names every item instead. The event date always stays:
// weekly events repeat the same rewards. Too long -> the item names get
// shorter in the title only; still too long -> as many short names as fit.
const EVENT_SLOT_RE = /^\d+:(?:chzzk-)?\d+:/;

const WATCH_RE = /^(?:Reward for watching (?:for )?a total of (\d+) min|(\d+) min Watch Reward)$/i;

function shorterLabels(labels) {
  // "Reward for watching a total of 15 min", "... 30 min" -> "Watch Rewards 15 + 30 min".
  const watch = labels.map((l) => WATCH_RE.exec(l));
  if (labels.length > 1 && watch.every(Boolean)) return [`Watch Rewards ${watch.map((m) => m[1] || m[2]).join(" + ")} min`];
  const short = labels.map((l) => l
    .replace(EVENT_SUFFIX_RE, "")
    .replace(/^(?:OWCS )?World Finals\s+(?:Guangzhoun?\s+)?(?:20\d\d\s+)?(?=\S)/i, "")
    .replace(/\bNameCard\b/i, "Name Card")
    .replace(/^(\d+) x (?=\S)/i, "$1x ")
    .replace(/ x (\d+)$/i, " x$1")
    .replace(/^(\d+ Cheer) Event Currency Icon(?:_Day [\d&]+)?$/i, "$1"));
  // "OWCS Home X Skin" + "OWCS Away X Skin" -> "OWCS Home + Away X Skin".
  const HOME_AWAY = /^OWCS (Home|Away) (.+ Skin)$/i;
  const sides = new Map();
  for (const l of short) {
    const m = HOME_AWAY.exec(l);
    if (m) sides.set(m[2].toLowerCase(), (sides.get(m[2].toLowerCase()) || new Set()).add(m[1].toLowerCase()));
  }
  return short.flatMap((l) => {
    const m = HOME_AWAY.exec(l);
    if (!m || sides.get(m[2].toLowerCase()).size < 2) return [l];
    return m[1].toLowerCase() === "home" ? [`OWCS Home + Away ${m[2]}`] : [];
  });
}

function eventBundleTitle(display, labels, n, eventPart) {
  const head = [display, `${n} Redeem Codes`];
  const day = eventPart.replace(/ \d{4}$/, "");
  const full = titleItems(labels, { dropEvent: !!eventPart });
  const short = titleItems(shorterLabels(labels));
  for (const items of [full, short]) {
    for (const tail of [[eventPart, "Instant Auto Delivery"], [eventPart], [day]]) {
      const title = [...head, items.join(" + "), ...tail].filter(Boolean).join(" | ");
      if (title.length <= TITLE_MAX) return title;
    }
  }
  return buildTitle(display, short, eventPart, n);
}

// The once-per-account line names a box or pack reward when there is one, and
// a second line says what a buyer sees when the account already got it: the
// redeem page answers "not eligible" (a buyer's own words, 2026-10-19).
function stackableNote(labels) {
  const hits = labels.filter((l) => STACKABLE_RE.test(l));
  if (!hits.length) return "";
  return hits.length === 1 ? ` - that includes the ${hits[0]}` : " - that includes boxes and packs";
}

function stackableLine(labels, accountWord) {
  const hits = labels.filter((l) => STACKABLE_RE.test(l));
  if (!hits.length) return "";
  const what = hits.length === 1 ? `this event's ${hits[0]}` : "one of this event's boxes or packs";
  return `- If this ${accountWord} account already got ${what} (from another bundle or any other way), that code will be refused as not eligible.`;
}

// Lines that may go, in this order, when the description is still over the
// limit after every good-to-know line went (a very large bundle). The
// once-per-account rule itself always stays.
const OPTIONAL_LINES = ["already", "more", "delivery", "own"];

function buildDescription({ display, labels, guide, redeemBy, validUntil, eventLong, eventCount }) {
  const n = labels.length;
  const one = n === 1;
  const many = eventCount > 1;
  const facts = guide.eligibilityNotice ? [guide.eligibilityNotice] : [];
  if (eventLong) {
    facts.push(
      many
        ? `EVENTS: ${eventLong} - each code is from one of these events.`
        : `EVENT: ${eventLong} - ${one ? "the code is" : "every code in this bundle is"} from this event.`,
    );
  }
  const stops = `the ${one ? "code stops" : "codes stop"} working after that date.`;
  if (redeemBy) facts.push(`REDEEM BY ${redeemBy} - ${stops}`);
  else if (validUntil) facts.push(`VALID UNTIL ${validUntil} - ${stops}`);
  const optional = {
    already: !eventLong
      ? "- Already have one of these rewards? A reward the account already has will not be added again."
      : many
        ? "- Already have a bundle from any of these events? Compare the reward lists: a reward the account already has will not be added again."
        : `- Already have a bundle from the event of ${eventLong}? Compare the reward lists: a reward the account already has will not be added again.`,
    more: one
      ? "- Want this reward on more than one account? Buy one code per account."
      : "- Want these rewards on more than one account? Buy one bundle per account.",
    delivery: "- Instant automatic delivery in the order chat, 24/7",
    own: `- Redeem on your OWN ${guide.accountWord} account - no account sharing, no login details needed`,
  };
  const dropped = new Set();
  const opt = (k) => (dropped.has(k) ? [] : [optional[k]]);
  const headLines = () => [
    `${display} - Code Bundle (${n} redeem ${one ? "code" : "codes"})`,
    "",
    ...(facts.length ? [...facts, ""] : []),
    one ? "YOU RECEIVE 1 UNUSED REDEEM CODE:" : `YOU RECEIVE ${n} UNUSED REDEEM CODES - ONE OF EACH:`,
    ...labels.map((label) => `- ${label}`),
    "",
    "ONE OF EACH REWARD PER ACCOUNT",
    `- A reward from one event can be redeemed only once per ${guide.accountWord} account${stackableNote(labels)}. ` +
      "Two codes for the same reward will not both work on one account.",
    ...[stackableLine(labels, guide.accountWord)].filter(Boolean),
    ...opt("already"),
    ...(guide.eligibilityNotice ? [] : opt("more")),
    "",
    one ? "- 1 unit = 1 redeem code" : `- This is a bundle: 1 unit = all ${n} codes`,
    ...opt("delivery"),
    ...opt("own"),
    "",
    "HOW TO REDEEM",
    ...guide.howTo,
  ];
  const good = [...guide.goodToKnow];
  const render = () => {
    const head = headLines();
    return (good.length ? [...head, "", "GOOD TO KNOW", ...good] : head).join("\n");
  };
  let text = render();
  // Over the limit: the good-to-know lines go first, from the end; then the
  // optional lines above. Still over -> returned as is (the text guard refuses it).
  while (text.length > DESCRIPTION_MAX && good.length) {
    good.pop();
    text = render();
  }
  for (const k of OPTIONAL_LINES) {
    if (text.length <= DESCRIPTION_MAX) break;
    dropped.add(k);
    text = render();
  }
  return text;
}

// The default texts of a product. `now` (ms or Date, default the clock)
// decides whether the use-by date reads as a warning or a promise.
// `eventStarts`: one entry per event its codes come from (eventDates.eventStarts:
// a Date, or null when unknown); no date at all -> no event is named.
function defaultTexts({ slots, guide, useBy, now, eventStarts, cfg } = {}) {
  const packs = require("./giveaways");
  const pack = slots?.length === 1 && packs.profileForSlot(slots[0], cfg);
  if (pack) return packs.copy(pack);
  const g = guide || require("./games").GUIDES.default;
  const labels = (Array.isArray(slots) ? slots : []).map((s) => String((s && s.label) || "").trim());
  const n = labels.length;
  const display = String(g.displayName || "").trim();
  const nowMs = toMs(now) ?? Date.now();
  const useByMs = toMs(useBy);
  const useByText = useByMs != null ? redeemByText(useByMs) : "";
  const near = useByMs != null && useByMs - nowMs <= REDEEM_BY_WINDOW_MS;
  const redeemBy = near ? useByText : "";
  const validUntil = near ? "" : useByText;
  // One entry per event (eventDates.eventStarts): a Date, or null when that
  // event has none. Two events on one day are still two events.
  const events = Array.isArray(eventStarts) ? eventStarts : eventStarts == null ? [] : [eventStarts];
  const eventLong = eventDatesText(events);
  const eventShort = eventDatesText(events, { short: true });
  const eventCount = eventLong ? Math.max(events.length, eventDays(events).length) : 0;
  const eventPart = eventShort ? `${eventCount > 1 ? "Events" : "Event"} ${eventShort}` : "";
  const notes = [
    eventLong ? `${eventCount > 1 ? "events" : "event"} ${eventLong}` : "",
    useByText ? `redeem by ${useByText}` : "",
  ].filter(Boolean);

  // The title names the event once up front, so a box label's own
  // "(Event ...)" (rewardLabels) is left out of it to save room.
  const titleLabels = g.titleLabel && n > 1 ? labels.map(g.titleLabel) : labels;
  const items = titleItems(titleLabels, { dropEvent: !!eventPart });

  const shopTitle = () => {
    const title = buildTitle(display, items, eventPart, n);
    const cut = n > 1 && !title.includes(items.join(" + "));
    return cut && !g.itemLabels && slots.every((s) => EVENT_SLOT_RE.test(String((s && s.slotKey) || "")))
      ? eventBundleTitle(display, labels, n, eventPart)
      : title;
  };

  if (g.owCodes) {
    const facts = [
      eventLong && (eventCount > 1
        ? `EVENTS: ${eventLong} - each code is from one of these events.`
        : `EVENT: ${eventLong} - ${n === 1 ? "the code is" : "every code in this bundle is"} from this event.`),
      useByText && (near ? "REDEEM BY " : "VALID UNTIL ") + useByText,
    ].filter(Boolean);
    return {
      title: shopTitle(),
      ...require("./owBundle").copy({ labels, display, facts, eventShort, useByText, one: n === 1 }),
    };
  }
  let named = [];
  if (n > 1 && g.itemLabels) named = [...new Set(labels.flatMap(g.itemLabels))];
  else if (n > 1 && slots.every((s) => TIKTOK_SLOT_RE.test(String((s && s.slotKey) || "")))) {
    // Owner 2026-12-31: a TikTok bundle names every item instead of "+ more".
    // A plain "1x " says nothing in a title and costs room.
    named = titleItems(labels.map((l) => l.replace(/^1x\s+(?=\S)/i, "")), { dropEvent: !!eventPart });
  }
  return {
    title: (named.length && itemsTitle(display, named, n, eventPart)) || shopTitle(),
    description: buildDescription({ display, labels, guide: g, redeemBy, validUntil, eventLong, eventCount }),
    deliveryTemplate:
      `Thank you for your order! Your ${display} code bundle` +
      (notes.length ? ` (${notes.join(", ")})` : "") +
      `:\n{password}\n\n${g.deliveryHelp}`,
    coverTitle: `${display} Code Bundle`,
    coverServiceText: `${n} Redeem Code${n > 1 ? "s" : ""}`,
    coverBullets: [
      "Instant Automatic Delivery",
      n > 1 ? `${n} Codes - One of Each` : "1 Redeem Code",
      "Redeem on Your Own Account",
    ],
  };
}

// A title for a market that allows fewer characters than ours (PlayerAuctions:
// 150). Parts separated by " | " are dropped from the end while at least two
// are left; only then is it cut, at a word.
function fitTitle(title, max) {
  let t = String(title || "").trim();
  if (t.length <= max) return t;
  const parts = t.split(" | ");
  while (parts.length > 2 && parts.join(" | ").length > max) parts.pop();
  t = parts.join(" | ");
  if (t.length <= max) return t;
  const cut = t.lastIndexOf(" ", max);
  return t.slice(0, cut > 0 ? cut : max).replace(/[\s|+-]+$/, "");
}

// The redeem guide for a market's offer-instruction field (PlayerAuctions:
// 500 characters, shown beside the order): the how-to lines, then good-to-know
// lines while they fit. Plain lines from games.js, so nothing new to guard.
function marketInstruction(guide, max) {
  const g = guide || {};
  if (g.owCodes && max >= 500) return require("./owBundle").INSTRUCTION;
  const how = Array.isArray(g.howTo) ? g.howTo : [];
  const good = Array.isArray(g.goodToKnow) ? g.goodToKnow : [];
  const lines = ["HOW TO REDEEM", ...how];
  let text = lines.join("\n");
  if (text.length > max) return text.slice(0, max).replace(/\s+\S*$/, "");
  for (const line of good) {
    const next = text + "\n" + line;
    if (next.length > max) break;
    text = next;
  }
  return text;
}

module.exports = {
  defaultTexts,
  eventDatesText,
  fitTitle,
  marketInstruction,
  redeemByText,
  defaultLabel,
  rewardLabels,
  TITLE_MAX,
  DESCRIPTION_MAX,
  REDEEM_BY_WINDOW_MS,
  FALLBACK_SOURCE_WORDS,
};
