// Exchange messages only. Never follow redirects or next_page URLs. The
// seller key is shared with order fulfillment, including its rate limit.
const { createHash } = require("node:crypto");
const { generateSync } = require("otplib");
const { gameflipId } = require("../../utils/marketInbox");
const { hasWebAddress } = require("../../utils/g2gChatText");
const { safeText: mask, parseTime: parseTimestamp } = require("../playerauctions-inbox");

const ROOT = "https://production-gameflip.fingershock.com/api/v1/exchange/";
const CHAT_CAP = 3;
const REPLY_LIMIT = 1000;
const hash = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const validId = (id) => typeof id === "string" && gameflipId.test(id);
const nonempty = (s) => typeof s === "string" && !!s.trim();

class InboxError extends Error {}
function check(ok, code = "incomplete") {
  if (!ok) throw new InboxError(code);
}

function validate(q) {
  check(q.days === 14 && q.cursor === undefined && q.page === undefined, "invalid");
  check(q.thread === undefined || (validId(q.thread) && !q.unread), "invalid");
  if (q.reply !== undefined) {
    check(
      q.thread && nonempty(q.reply) && !/[\p{Cc}\p{Cf}]/u.test(q.reply.replace(/[\n\t\u200d]/g, "")),
      "invalid",
    );
    check(q.reply.length <= REPLY_LIMIT, "too_long");
    const text = q.reply.normalize("NFKC").replace(/\u200d/g, "");
    check(
      !hasWebAddress(text) &&
        !/@|(?:https?|tel|mailto):|\b(?:telegram|whats\s*app|discord|skype|wechat|signal|snapchat|instagram)\b|\+?\d(?:[\s().-]*\d){8,}|\b\d{3}[-. ]\d{4}\b/i.test(
          text,
        ),
      "contact_details",
    );
  }
  if (q.send !== undefined)
    check(
      q.reply &&
        typeof q.send === "string" &&
        /^[a-f0-9]{20}$/.test(q.send) &&
        q.exchange?.id === q.thread,
      "invalid",
    );
  else check(q.exchange === undefined, "invalid");
}

function connect(http, keys, { clock = Date.now } = {}) {
  function headers() {
    check(nonempty(keys?.apiKey) && nonempty(keys.apiSecret), "auth");
    try {
      const code = generateSync({ secret: keys.apiSecret, epoch: Math.floor(clock() / 1000) });
      return { Authorization: "GFAPI " + keys.apiKey + ":" + code };
    } catch {
      throw new InboxError("auth");
    }
  }
  async function request(path, body) {
    const options = { headers: headers(), timeout: 8000, maxRedirects: 0 };
    let response;
    try {
      response = body
        ? await http.post(ROOT + path, body, options)
        : await http.get(ROOT + path, options);
    } catch (e) {
      response = e.response;
      if (!response) {
        const timeout = ["ECONNABORTED", "ETIMEDOUT"].includes(e.code);
        throw new InboxError(body ? "unconfirmed" : timeout ? "timeout" : "unavailable");
      }
    }
    const { status, data } = response;
    const code = Number(data?.error?.code);
    if (status === 429 || code === 429) throw new InboxError("rate_limited");
    if ([401, 403].includes(status) || [401, 403].includes(code)) throw new InboxError("auth");
    check(
      status >= 200 && status < 300 && !data?.error && data?.status !== "FAILURE",
      body ? "unconfirmed" : "unavailable",
    );
    return data;
  }
  function path(id) {
    check(validId(id), "invalid");
    return id;
  }
  return {
    clock,
    sales: () => request("as_seller?limit=50"),
    exchange: (id) => request(path(id)),
    messages: (id) => request(path(id) + "/message?limit=20"),
    send: (id, text, field) => {
      check(field === "text" || field === "message", "cannot_reply");
      return request(path(id) + "/message", { [field]: text });
    },
  };
}

function parseTime(value) {
  check(typeof value === "string" && value[10] === "T");
  try {
    return parseTimestamp(value);
  } catch {
    throw new InboxError("incomplete");
  }
}

function safeText(raw) {
  const text = mask(raw);
  // Also catch standalone redemption keys and copied vault lines.
  if (
    /TWITCH DROP ACCOUNT|\b(?:[a-z0-9]{3,8}-){2,}[a-z0-9]{3,8}\b|\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{12,}\b|(?:^|\s)\S+ *[=|] *\S{4,}|\b\d{7,}\b/i.test(
      text,
    )
  )
    return "[private details hidden]";
  return text;
}

// The base client exposes exchange search fields but lazy-loads the
// order page. Keep its assumed response fields isolated here.
function exchange(row, id) {
  check(validId(row?.id) && (!id || row.id === id));
  const { seller, buyer, created, updated } = row;
  check(nonempty(seller) && nonempty(buyer) && seller !== buyer);
  const start = parseTime(created);
  const at = updated == null ? start : Math.max(start, parseTime(updated));
  return {
    id: row.id,
    seller,
    buyer,
    at,
    buyerName:
      safeText(row.buyer_name || row.buyer_display_name || row.buyer_profile?.display_name) ||
      "Gameflip buyer",
    subject: [safeText(row.name), safeText(row.status)].filter(Boolean).join(" · "),
    unread: row.unread === true || (Number.isSafeInteger(row.unread_count) && row.unread_count > 0),
  };
}

async function history(api, order) {
  const page = await api.messages(order.id);
  check(Array.isArray(page?.data) && page.data.length <= 20);
  const ids = new Set();
  const rows = page.data.map((m) => {
    check(nonempty(m?.id) && !ids.has(m.id) && (m.exchange_id == null || m.exchange_id === order.id));
    ids.add(m.id);
    const at = new Date(parseTime(m.created)).toISOString();
    check(m.owner == null || m.sender == null || m.owner === m.sender);
    const owner = m.owner ?? m.sender;
    const system = m.system === true || m.type === "system";
    const who = system
      ? "system"
      : owner === order.seller
        ? "seller"
        : owner === order.buyer
          ? "buyer"
          : "system";
    check(m.text == null || m.message == null);
    const field = typeof m.text === "string" ? "text" : typeof m.message === "string" ? "message" : null;
    const text = field ? m[field] : "";
    check(text || m.media_id || system);
    return {
      id: m.id,
      who,
      at,
      text,
      field,
      media: !!m.media_id,
      audience: m.audience,
      key: [m.id, m.created, text, owner, who, m.media_id, m.audience, field],
    };
  });
  rows.sort((a, b) => a.at.localeCompare(b.at));
  return { rows, limited: !!page.next_page };
}

function describe(order, history, detail) {
  const { rows, limited } = history;
  const messages = rows.map(({ who, at, text, media }) => ({
    who,
    at,
    text: safeText(text) || (media ? "[attachment]" : "[system message]"),
  }));
  const last = messages.at(-1);
  return {
    thread: order.id,
    order: order.id,
    buyer: order.buyerName,
    subject: order.subject,
    unread: order.unread,
    status: last ? last.who + "_last" : "empty",
    last,
    ...(detail
      ? {
          messages,
          historyLimitReached: limited,
          historyHash: hash([order.seller, order.buyer, order.id, rows.map((r) => r.key)]),
          replyLimit: REPLY_LIMIT,
        }
      : {}),
  };
}

async function list(q, api) {
  const now = api.clock();
  const page = await api.sales();
  check(Array.isArray(page?.data));
  const orders = page.data
    .map((row) => exchange(row))
    .filter((order) => order.at >= now - q.days * 86400e3 && order.at <= now)
    .sort((a, b) => b.at - a.at);
  check(new Set(orders.map((o) => o.id)).size === orders.length);
  const threads = [];
  for (const order of orders.slice(0, CHAT_CAP)) {
    if (q.unread && !order.unread) continue;
    const chat = await history(api, order);
    if (chat.rows.length) threads.push(describe(order, chat, false));
  }
  return {
    status: "ok",
    checkedAt: new Date(now).toISOString(),
    threads,
    limited: !!page.next_page || orders.length > CHAT_CAP,
  };
}

async function detail(q, api) {
  const order = q.send ? q.exchange : exchange((await api.exchange(q.thread))?.data, q.thread);
  check(nonempty(order.seller) && nonempty(order.buyer) && order.seller !== order.buyer);
  const before = await history(api, order);
  const thread = describe(order, before, true);
  if (!q.reply) return { status: "ok", threads: [thread] };
  const last = before.rows.at(-1);
  check(last && last.who !== "system", "cannot_reply");
  const seller = before.rows.findLast((r) => r.who === "seller" && r.text);
  check(!seller || seller.text.trim() !== q.reply.trim(), "duplicate");
  // The order composer is in a lazy chunk. Infer the JSON field only
  // from consistent exchange text. The photo client omits audience by
  // default. Do not send if a participant uses an explicit audience.
  const sample = before.rows.findLast((r) => r.who !== "system" && r.text);
  check(
    sample &&
      before.rows.every(
        (r) => r.who === "system" || (r.audience == null && (!r.text || r.field === sample.field)),
      ),
    "cannot_reply",
  );
  const preview = hash([
    order.seller,
    order.id,
    ...last.key,
    order.buyer,
    sample.field,
    thread.historyHash,
    q.reply,
  ]).slice(0, 20);
  if (!q.send) return { status: "preview", threads: [thread], preview, exchange: order };
  check(q.send === preview, "changed");

  await api.send(order.id, q.reply, sample.field);
  try {
    const after = await history(api, order);
    const prior = new Set(before.rows.map((r) => r.id));
    const anchor = after.rows.find((r) => r.id === last.id);
    check(anchor && hash(anchor.key) === hash(last.key));
    const added = after.rows.filter((r) => !prior.has(r.id) && r.who === "seller");
    check(added.length === 1);
    const receipt = added[0];
    check(
      receipt.at >= last.at &&
        receipt.text === q.reply &&
        receipt.field === sample.field &&
        !receipt.media &&
        receipt.audience == null,
    );
    return { status: "sent", at: receipt.at, thread: describe(order, after, true) };
  } catch (e) {
    if (e instanceof InboxError && ["rate_limited", "auth"].includes(e.message)) throw e;
    throw new InboxError("unconfirmed");
  }
}

async function run(q, api) {
  validate(q);
  return q.thread ? detail(q, api) : list(q, api);
}

async function main(query, { http = require("axios"), clock } = {}) {
  try {
    require("dotenv").config({ quiet: true });
    const { loadSettings } = require("../../utils/settings");
    const { decrypt } = require("../../utils/secretBox");
    const saved = loadSettings().marketplaces?.gameflip;
    const keys = { apiKey: decrypt(saved?.apiKey), apiSecret: decrypt(saved?.apiSecret) };
    return await run(query, connect(http, keys, { clock }));
  } catch (e) {
    return {
      status: e instanceof InboxError ? e.message : query.send ? "unconfirmed" : "unavailable",
    };
  }
}
module.exports = { main, connect, run, safeText, parseTime };
