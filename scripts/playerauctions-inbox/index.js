// The fulfiller owns the rotating PA session. This worker only reads a
// snapshot of its cookie and never follows redirects or adopts Set-Cookie.
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { safeText: mask } = require("../ggsel-inbox");
const { hasWebAddress } = require("../../utils/g2gChatText");
const ROOT = "https://user-api.playerauctions.com/api";
const SITE = "https://member.playerauctions.com";
const SIZE = 50;
const PAGES = 5;
const validId = (id) => Number.isSafeInteger(id) && id > 0 && id < 1e15;
const hash = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

class InboxError extends Error {}
function check(ok, code = "incomplete") {
  if (!ok) throw new InboxError(code);
}

function validate(q) {
  check(validId(q.page) && q.page <= PAGES, "invalid");
  check(q.unread === true ? q.days === null : q.days === 14 && !q.unread, "invalid");
  check(q.thread === undefined || (validId(q.thread) && !q.unread && q.page === 1), "invalid");
  if (q.reply !== undefined) {
    check(
      q.thread &&
        typeof q.reply === "string" &&
        q.reply.trim() &&
        !/[\p{Cc}\p{Cf}]/u.test(q.reply.replace(/[\n\t\u200d]/g, "")),
      "invalid",
    );
    check(q.reply.length <= 1000, "too_long");
    const text = q.reply.normalize("NFKC").replace(/\u200d/g, "");
    check(
      !hasWebAddress(text) &&
        !/@|(?:https?|tel|mailto):|\b(?:telegram|whats\s*app|discord|skype|wechat|signal)\b|\+?\d(?:[ ().-]*\d){8,}|\b\d{3}[-. ]\d{4}\b/i.test(
          text,
        ),
      "contact_details",
    );
  }
  if (q.send !== undefined)
    check(q.reply && typeof q.send === "string" && /^[a-f0-9]{20}$/.test(q.send), "invalid");
}

function tokenExpiry(cookie) {
  function expiry(name) {
    const pair = String(cookie || "")
      .split(/;\s*/)
      .find((p) => p.startsWith(name + "="));
    const token = pair?.slice(name.length + 1);
    if (!token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
    try {
      const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      return Number.isSafeInteger(exp) ? exp * 1000 : null;
    } catch {
      return null;
    }
  }
  return { access: expiry("Production_access_token"), refresh: expiry("Production_refresh_token") };
}

function connect(http, cookie, { clock = Date.now, pause = delay } = {}) {
  const expires = tokenExpiry(cookie);
  const headers = {
    Cookie: cookie,
    Origin: SITE,
    Referer: SITE + "/",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  };
  async function request(path, params, form) {
    // Include the first call because adjacent jobs use separate workers.
    await pause(300);
    check(expires.access > clock() + 30000, "stale");
    const opts = { headers, params, timeout: 8000, maxRedirects: 0 };
    let response;
    try {
      response = form ? await http.post(ROOT + path, form, opts) : await http.get(ROOT + path, opts);
    } catch (e) {
      response = e.response;
      if (!response) {
        const timeout = ["ECONNABORTED", "ETIMEDOUT"].includes(e.code);
        throw new InboxError(form ? "unconfirmed" : timeout ? "timeout" : "unavailable");
      }
    }
    const { status, data } = response;
    if (status === 429 || (typeof data === "string" && /just a moment/i.test(data)))
      throw new InboxError("rate_limited");
    check(status !== 401, "stale");
    check(status !== 403 && Number(data?.code) !== 6, "auth");
    check(data?.isSuccess !== false, form && status >= 500 ? "unconfirmed" : "unavailable");
    check(
      status >= 200 && status < 300 && data?.isSuccess === true,
      form ? "unconfirmed" : "unavailable",
    );
    return data.data;
  }
  return {
    clock,
    list: (pageIndex) =>
      request("/Messages/inbox", {
        pageIndex,
        pageSize: SIZE,
        sortField: "sendTimeString",
        sortOrder: "desc",
      }),
    detail: (id) => request("/messages/detail", { id, isFromSystem: false }),
    send(id, text) {
      const form = new globalThis.FormData();
      form.append("id", String(id));
      form.append("content", text);
      return request("/messages/reply", undefined, form);
    },
  };
}

// PA sends inbox rows and comments as "Dec-13-2026 10:41:22 PM" with no zone
// (seen live 2026-12-14). PA labels its own server times "(PST)", so the wall
// time is read as US Pacific, daylight saving included. Never let the host's
// local time zone supply the missing offset.
const PA_ZONE = "America/Los_Angeles";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const zoneClock = new Intl.DateTimeFormat("en-US", {
  timeZone: PA_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});
// How far PA's wall clock is ahead of UTC at instant ms (negative: behind).
function zoneOffset(ms) {
  const p = Object.fromEntries(zoneClock.formatToParts(ms).map((x) => [x.type, x.value]));
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

function parsePaTime(value) {
  const match = /^([A-Z][a-z]{2})-(\d\d?)-(\d{4}) (0?[1-9]|1[0-2]):([0-5]\d):([0-5]\d) ([AP]M)$/.exec(value);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]);
  check(month >= 0);
  const [year, day, minute, second] = [+match[3], +match[2], +match[5], +match[6]];
  const hour = (+match[4] % 12) + (match[7] === "PM" ? 12 : 0);
  const wall = Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(wall);
  check(date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day);
  // Two passes settle the offset across a daylight-saving change.
  let ms = wall - zoneOffset(wall);
  ms = wall - zoneOffset(ms);
  return ms;
}

function parseTime(value) {
  check(typeof value === "string");
  const pa = parsePaTime(value);
  if (pa !== null) return pa;
  const match =
    /^(\d{4}-\d\d-\d\d)[T ]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(
      value,
    );
  check(match);
  const day = Date.parse(match[1] + "T00:00:00Z");
  check(Number.isFinite(day) && new Date(day).toISOString().startsWith(match[1]));
  const ms = Date.parse(value.replace(" ", "T"));
  check(Number.isFinite(ms));
  return ms;
}

const entities = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
  colon: ":",
  sol: "/",
  equals: "=",
};
function plain(raw) {
  return String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/<br\s*\/?>|<\/(?:div|p)>\s*(?=<(?:div|p)\b)/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|quot|apos|lt|gt|nbsp|colon|sol|equals|#\d+|#x[\da-f]+);/gi, (_, name) => {
      if (name[0] !== "#") return entities[name.toLowerCase()];
      const n = Number(name.slice(1).replace(/^x/i, "0x"));
      return n <= 0x10ffff ? String.fromCodePoint(n) : "\ufffd";
    });
}

function safeText(raw) {
  const text = plain(raw)
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "");
  // PA packs multiple accounts as "1) login / password" and code units
  // as "1) Label = CODE". Continuation messages may have no header at all.
  if (
    /\baccounts(?:\s+\d+-\d+ of \d+)?:|\d+\)[^\n]*[=/]|\b(?:codes?|pin|verification code)\s*(?:[:=]|is\s)|\b\d{6}\b/i.test(
      text,
    )
  )
    return "[private details hidden]";
  // mask() hides scheme and www links (where tokens live); a bare site name a
  // buyer mentions, such as battle.net, stays readable.
  return mask(text);
}

async function list(q, api) {
  const now = api.clock();
  const since = q.unread ? -Infinity : now - q.days * 86400e3;
  const threads = [];
  const seen = new Set();
  let unreadNonOrder = 0;
  let page = q.page;
  // There is no unread filter on the API. Scan past empty filtered pages
  // only, then let the next cursor resume at the next untouched inbox page.
  for (;;) {
    const data = await api.list(page);
    check(Number.isSafeInteger(data?.count) && data.count >= 0 && Array.isArray(data.items));
    const offset = (page - 1) * SIZE;
    check(data.items.length === Math.min(SIZE, Math.max(0, data.count - offset)));
    let older = false;
    for (const row of data.items) {
      check(typeof row?.unRead === "boolean" && typeof row.isFromSystem === "boolean");
      if (row.isFromSystem) {
        if (row.unRead) unreadNonOrder++;
        continue;
      }
      check(validId(row.id) && !seen.has(row.id));
      seen.add(row.id);
      const at = parseTime(row.sendTimeString);
      if (at < since) {
        older = true;
        continue;
      }
      check(!older); // An unsorted page cannot establish the 14-day cutoff.
      if (q.unread && !row.unRead) continue;
      const subject = safeText(row.subject);
      threads.push({
        thread: row.id,
        buyer: safeText(row.memberName),
        subject,
        unread: row.unRead,
        status: row.unRead ? "buyer_last" : "seen",
        last: { at: new Date(at).toISOString(), text: subject },
      });
    }
    const more = !older && offset + SIZE < data.count;
    if (threads.length || !more || page === PAGES)
      return {
        status: "ok",
        checkedAt: new Date(now).toISOString(),
        threads,
        unreadNonOrder,
        nextPage: more && page < PAGES ? page + 1 : null,
        limited: more && page === PAGES,
      };
    page++;
  }
}

async function history(api, id) {
  const data = await api.detail(id);
  check(data && (data.id == null || String(data.id) === String(id)));
  check(!data.isFromSystem, "cannot_reply");
  const { sellerName, buyerName, orderId, comments } = data;
  check(
    typeof sellerName === "string" &&
      sellerName.trim() &&
      typeof buyerName === "string" &&
      buyerName.trim() &&
      buyerName !== sellerName,
  );
  // A question asked on an offer before any sale has no order yet.
  const hasOrder = validId(orderId) || (typeof orderId === "string" && /^[1-9]\d{0,14}$/.test(orderId));
  // PA spells the type "order" (seen live 2026-12-14); compare case-blind.
  const isOrder = String(data.objectIdType || "").toLowerCase() === "order";
  check(hasOrder || ((orderId == null || orderId === 0) && !isOrder));
  check(Array.isArray(comments) && comments.length);
  const rows = comments.map((c) => {
    check(typeof c?.memberName === "string" && typeof c.content === "string");
    const who = c.memberName === sellerName ? "seller" : c.memberName === buyerName ? "buyer" : "system";
    const at = new Date(parseTime(c.sendTimeString)).toISOString();
    return {
      who,
      at,
      content: c.content,
      key: [c.memberName, c.sendTimeString, c.content],
    };
  });
  // Preserve the API's order for comments within the same timestamp.
  rows.sort((a, b) => a.at.localeCompare(b.at));
  const replyLimit = data.isBuy === false ? 1000 : 300;
  const order = hasOrder ? String(orderId) : null;
  const identity = [sellerName, buyerName, id, order, replyLimit];
  return { identity, rows, replyLimit, orderId: order, buyerName, subject: data.subject };
}

async function detail(q, api) {
  const before = await history(api, q.thread);
  const { identity, rows, replyLimit, orderId, buyerName, subject } = before;
  const last = rows.at(-1);
  const state = [...identity, rows.length, ...last.key];
  const messages = rows.slice(-30).map(({ who, at, content }) => ({
    who,
    at,
    text: safeText(content) || "[attachment]",
  }));
  const thread = {
    thread: q.thread,
    order: orderId,
    buyer: safeText(buyerName),
    subject: safeText(subject),
    unread: false,
    status: last.who + "_last",
    last: messages.at(-1),
    messages,
    historyLimitReached: rows.length > 30,
    historyHash: hash(state),
    replyLimit,
  };
  if (!q.reply) return { status: "ok", threads: [thread] };
  check(last.who !== "system", "cannot_reply");
  check(q.reply.length <= replyLimit, "too_long");
  const seller = rows.findLast((r) => r.who === "seller");
  check(!seller || plain(seller.content).trim() !== q.reply.trim(), "duplicate");
  const preview = hash([...state, q.reply]).slice(0, 20);
  if (!q.send) return { status: "preview", threads: [thread], preview };
  check(q.send === preview, "changed");

  await api.send(q.thread, q.reply);
  // PA supplies no stable comment id. Confirm the original prefix in this
  // same conversation before considering any subsequent seller messages.
  try {
    const after = await history(api, q.thread);
    check(hash(identity) === hash(after.identity));
    const prefix = (history) => history.slice(0, rows.length).map((r) => r.key);
    check(hash(prefix(rows)) === hash(prefix(after.rows)));
    const added = after.rows.slice(rows.length).filter((r) => r.who === "seller");
    check(added.length === 1 && plain(added[0].content) === q.reply);
    return { status: "sent", at: added[0].at };
  } catch {
    throw new InboxError("unconfirmed");
  }
}

async function run(q, api) {
  validate(q);
  return q.thread ? detail(q, api) : list(q, api);
}

async function main(query, { http = require("axios"), clock, pause } = {}) {
  try {
    require("dotenv").config({ quiet: true });
    const { loadSettings } = require("../../utils/settings");
    const { decrypt } = require("../../utils/secretBox");
    const cookie = decrypt(loadSettings().marketplaces?.playerauctions?.cookie || "");
    return await run(query, connect(http, cookie, { clock, pause }));
  } catch (e) {
    return {
      status: e instanceof InboxError ? e.message : query.send ? "unconfirmed" : "unavailable",
    };
  }
}
module.exports = { main, validate, run, connect, tokenExpiry, parseTime, safeText };
