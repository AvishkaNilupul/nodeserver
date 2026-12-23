// GGSel's existing "Communication with Buyer" key is for the v1 seller API.
// Its /debates/v2 is still part of v1. It addresses chats by seller invoice.
// https://seller.ggsel.com/docs/en/list-of-messages
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const ROOT = "https://seller.ggsel.com/api_sellers";
const PER_PAGE = 20;
const LIST_SIZE = 100;
const LIST_PAGES = 5;
const validId = (n) => Number.isSafeInteger(n) && n > 0;
const hash = (s) => createHash("sha256").update(s).digest("hex");

class InboxError extends Error {}
function check(ok, code = "unexpected_response") {
  if (!ok) throw new InboxError(code);
}

function validate(q) {
  check(
    q.order === undefined || (validId(q.order) && !q.unread && !q.waiting && q.page === 1),
    "invalid",
  );
  check(validId(q.page) && q.page <= (LIST_SIZE * LIST_PAGES) / PER_PAGE, "invalid");
  check((q.unread && q.days === null) || (validId(q.days) && q.days <= 90), "invalid");
  check(!(q.waiting && q.unread), "invalid");
  if (q.reply !== undefined) {
    check(
      q.order &&
        typeof q.reply === "string" &&
        q.reply.trim() &&
        q.reply.length <= 2000 &&
        !/[\p{Cc}\p{Cf}]/u.test(q.reply.replace(/[\n\t\u200d]/g, "")),
      "invalid",
    );
    check(!/(?:https?:\/\/|www\.|\S+@\S+\.\S+)/i.test(q.reply), "contact_details");
  }
  if (q.send !== undefined) check(q.reply && /^[a-f0-9]{20}$/.test(q.send), "invalid");
}

// Resolve our seller from our own offer, never from a buyer-supplied id. The
// saved marketplace key, login token and raw customer data stay on the host.
async function connect(http, key, { pause = delay, sellerId } = {}) {
  check(key, "no_key");
  const opts = {
    timeout: 10000,
    maxRedirects: 0,
    headers: { Accept: "application/json", locale: "en" },
  };
  let seller = Number(sellerId);
  if (!sellerId) {
    const { data } = await http.get(ROOT + "/v2/offers", {
      ...opts,
      headers: { ...opts.headers, Authorization: key },
      params: { limit: 10 },
    });
    const offers = data?.data;
    check(Array.isArray(offers) && offers.length, "no_seller");
    const offer = offers.find((o) => String(o.status).toLowerCase() === "active") || offers[0];
    check(validId(offer.id), "no_seller");
    await pause(650);
    const product = await http.get(ROOT + "/api/products/" + offer.id + "/data", {
      ...opts,
      params: { lang: "en", currency: "RUB" },
    });
    seller = Number(product.data?.product?.seller?.id);
  }
  check(validId(seller), "no_seller");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const { data: auth } = await http.post(
    ROOT + "/api/apilogin",
    { seller_id: seller, timestamp, sign: hash(key + timestamp) },
    opts,
  );
  check(auth?.token && Number(auth.retval) === 0 && Number(auth.seller_id) === seller, "auth");
  const endpoint = ROOT + "/api/debates/v2";
  const query = (params) => ({ ...opts, params: { ...params, token: auth.token } });
  const invoice = (id) => ({ id_i: id, invoice_id: id, id_po: 0 });
  return {
    seller,
    async list(unread, page) {
      await pause(650);
      return (
        await http.get(
          endpoint + "/chats",
          query({ filter_new: unread ? 1 : 0, page, pagesize: LIST_SIZE }),
        )
      ).data;
    },
    async history(id) {
      await pause(650);
      return (await http.get(endpoint, query(invoice(id)))).data;
    },
    async send(id, message) {
      const res = await http.post(endpoint, { message, files: [] }, query(invoice(id)));
      check(
        res.status === 200 && (res.data?.retval == null || Number(res.data.retval) === 0),
        "unconfirmed",
      );
    },
  };
}

function safeText(raw) {
  const text = String(raw || "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim();
  if (
    /(?:user ?name|login|pass(?:word)?|pwd|pw|token|secret|otp|2fa code|activation code|логин|пароль|код доступа)\**\s*(?:[:=]| - |is\s)|\bBearer\s+|\beyJ[\w-]+\.[\w-]+\.|\b[\w.-]{3,}:(?!\/\/)\S{5,}|\b(?:[A-Z0-9]{4,6}-){2,4}[A-Z0-9]{4,6}\b/i.test(
      text,
    )
  )
    return "[private details hidden]";
  return text
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/\S+@\S+\.\S+/g, "[email]")
    .slice(0, 2000);
}

// Live v1 data had cnt_pages=999 even for a short page, null cnt_new, and
// last_message was a timestamp. Use the two list filters for unread state.
async function collect(api, unread) {
  const orders = new Map();
  let skipped = 0;
  for (let page = 1; page <= LIST_PAGES; page++) {
    const result = await api.list(unread, page);
    check(Array.isArray(result?.items));
    const before = orders.size;
    for (const row of result.items) {
      if (row.id_i === null || row.id_i === 0) {
        skipped++;
        continue;
      }
      check(validId(row.id_i) && Number.isFinite(Date.parse(row.last_message)));
      const prior = orders.get(row.id_i);
      if (!prior || Date.parse(row.last_message) > Date.parse(prior.last_message))
        orders.set(row.id_i, row);
    }
    if (result.items.length < LIST_SIZE) return { orders, skipped };
    check(orders.size > before, "incomplete");
  }
  throw new InboxError("incomplete");
}

async function history(api, row) {
  const messages = await api.history(row.id_i);
  check(Array.isArray(messages) && messages.length, "incomplete");
  const ids = new Set();
  for (const m of messages) {
    check(validId(m.id) && !ids.has(m.id) && Number.isFinite(Date.parse(m.date_written)));
    ids.add(m.id);
  }
  messages.sort((a, b) => a.id - b.id);
  return messages;
}

// The live API returned buyer/seller 1/1 for incoming and 0/0 for our own
// verified replies. The buyer flag alone tracks direction on this endpoint.
function author(m) {
  if (m.deleted) return "deleted";
  return m.buyer === 1 ? "buyer" : m.buyer === 0 ? "seller" : "unknown";
}

function view(m) {
  const text = m.deleted ? "[deleted]" : m.is_file || m.is_img ? "[attachment]" : safeText(m.message);
  return { id: m.id, who: author(m), at: new Date(m.date_written).toISOString(), text };
}

function summary(row, messages, unread) {
  const last = view(messages.at(-1));
  return {
    order: row.id_i,
    thread: row.id_i,
    product: validId(row.product) ? row.product : null,
    unread,
    status: last.who + "_last",
    last,
  };
}

async function detail(q, api, row, unread) {
  const messages = await history(api, row);
  const last = messages.at(-1);
  const thread = {
    ...summary(row, messages, unread),
    messages: messages.slice(-30).map(view),
    historyLimitReached: messages.length > 30,
  };
  const result = { status: "ok", threads: [thread] };
  if (!q.reply) return result;
  check(
    ["seller", "buyer"].includes(author(last)) &&
      row.id_i === q.order &&
      Math.abs(Date.parse(row.last_message) - Date.parse(last.date_written)) < 1000,
    "changed",
  );
  check(author(last) !== "seller" || String(last.message).trim() !== q.reply, "duplicate");
  const preview = hash(
    JSON.stringify([
      api.seller,
      row.id_i,
      row.product,
      row.email,
      last.id,
      last.buyer,
      last.message,
      last.date_written,
      q.reply,
    ]),
  ).slice(0, 20);
  if (!q.send) return { ...result, status: "preview", preview, draft: safeText(q.reply) };
  check(q.send === preview, "changed");

  // No automatic retries. Only report success after reading back a new seller
  // message in this exact invoice with the requested text.
  try {
    await api.send(q.order, q.reply);
    const after = await history(api, row);
    const matches = after.filter(
      (m) => m.id > last.id && author(m) === "seller" && m.message === q.reply,
    );
    check(matches.length === 1, "unconfirmed");
    return { status: "sent", order: q.order, messageId: matches[0].id, at: view(matches[0]).at };
  } catch {
    throw new InboxError("unconfirmed");
  }
}

async function run(q, api) {
  validate(q);
  const unread = await collect(api, true);
  const list = q.unread ? unread : await collect(api, false);
  // A partial "all" page must never make existing unread orders disappear.
  for (const id of unread.orders.keys()) check(list.orders.has(id), "incomplete");
  if (q.order) {
    const row = list.orders.get(q.order);
    check(row, "not_found");
    return detail(q, api, row, unread.orders.has(row.id_i));
  }
  const since = q.days ? Date.now() - q.days * 86400e3 : 0;
  const active = [...list.orders.values()]
    .filter((x) => Date.parse(x.last_message) >= since)
    .sort((a, b) => Date.parse(b.last_message) - Date.parse(a.last_message) || b.id_i - a.id_i);
  const offset = (q.page - 1) * PER_PAGE;
  const page = active.slice(offset, offset + PER_PAGE);
  const threads = [];
  for (const row of page) {
    const messages = await history(api, row);
    threads.push(summary(row, messages, unread.orders.has(row.id_i)));
  }
  const waiting = threads.filter((t) => t.status === "buyer_last");
  return {
    status: "ok",
    checkedAt: new Date().toISOString(),
    days: q.days,
    page: q.page,
    nextPage: offset + page.length < active.length ? q.page + 1 : null,
    orderChats: active.length,
    scanned: page.length,
    buyerLastOnPage: waiting.length,
    unreadOrdersAllTime: unread.orders.size,
    skippedNonOrder: list.skipped,
    unreadNonOrder: unread.skipped,
    threads: q.waiting ? waiting : threads,
  };
}

async function main(query) {
  console.log = console.info = console.debug = console.warn = console.error = () => {};
  const finish = (data, code) =>
    process.stdout.write(JSON.stringify(data) + "\n", () => process.exit(code));
  const fail = (e) => {
    const status =
      e instanceof InboxError
        ? e.message
        : [401, 403].includes(e.response?.status)
          ? "auth"
          : e.response?.status === 429
            ? "rate_limited"
            : "unavailable";
    finish({ status }, 1);
  };
  process.on("uncaughtException", fail);
  setTimeout(() => fail(new InboxError(query.send ? "unconfirmed" : "timeout")), 45000);
  try {
    validate(query);
    require("dotenv").config({ quiet: true });
    const stored = require(require("node:path").resolve("utils/settings")).loadSettings().marketplaces
      ?.ggsel?.apiKey;
    check(stored, "no_key");
    const key = require(require("node:path").resolve("utils/secretBox")).decrypt(stored);
    const api = await connect(require("axios"), key, { sellerId: process.env.GGSEL_SELLER_ID });
    finish(await run(query, api), 0);
  } catch (e) {
    fail(e);
  }
}
module.exports = { main, validate, run, connect, safeText };
