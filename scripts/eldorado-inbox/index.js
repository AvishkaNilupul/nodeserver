// One-shot Eldorado chat session. Runs in the app directory via SSH stdin.
// The saved cookie stays on the host. Unlike the fulfiller we never rotate it.
const { createHash } = require("node:crypto");
const APP_ID = "49mLECOW";
const ORIGIN = "https://www.eldorado.gg";
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const THREAD_LIMIT = 100;
const MESSAGE_LIMIT = 30;

class InboxError extends Error {}
function check(condition, code) {
  if (!condition) throw new InboxError(code);
}

function validate(query) {
  const { days, before, thread, order, waiting, unread, reply, send } = query;
  check(
    Number.isInteger(days) &&
      days >= 1 &&
      days <= 90 &&
      (before === undefined || (!thread && !order && Number.isSafeInteger(before) && before > 0)) &&
      [waiting, unread, thread, order].filter(Boolean).length <= 1 &&
      (thread === undefined || GUID.test(thread)) &&
      (order === undefined || GUID.test(order)) &&
      (reply === undefined ||
        ((thread || order) &&
          typeof reply === "string" &&
          reply.trim() &&
          reply.length <= 2000 &&
          !/[\p{Cc}\p{Cf}]/u.test(reply.replace(/[\n\t\u200d]/g, "")))) &&
      (send === undefined || (reply && /^[0-9a-f]{20}$/.test(send))),
    "invalid",
  );
}

function sellerReader(cookie, axios) {
  check(cookie, "stale");
  const xsrf = /(?:^|;\s*)(?:__Host-)?XSRF-TOKEN=([^;]+)/.exec(cookie)?.[1];
  const headers = {
    Cookie: cookie,
    Origin: ORIGIN,
    Referer: ORIGIN + "/",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    ...(xsrf ? { "X-XSRF-Token": decodeURIComponent(xsrf) } : {}),
  };
  return async (path) => {
    try {
      return (await axios.get(ORIGIN + path, { headers, maxRedirects: 0, timeout: 12000 })).data;
    } catch (e) {
      if ([401, 403].includes(e.response?.status)) throw new InboxError("stale");
      if (e.response?.status === 404) throw new InboxError("not_found");
      throw e;
    }
  };
}

async function connect(get, sdk) {
  const { token } = await get("/api/conversations/me/authorize");
  check(typeof token === "string" && token.split(".").length === 3, "stale");
  // Identity hint only. TalkJS authenticates the original signed JWT.
  const { sub, iss, exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
  check(iss === APP_ID && GUID.test(sub) && exp * 1000 > Date.now(), "stale");
  const session = sdk.getTalkSession({ appId: APP_ID, userId: sub });
  session.setToken(token);
  return { session, me: sub, get };
}

function safeText(raw, limit = 600) {
  const text = String(raw || "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim();
  if (
    /TWITCH DROP ACCOUNT|===\s*ACCOUNT|automatic farming is now running|\b(?:user ?name|login|pass(?:word)?|pwd|pw|token|secret|otp|verification code|2fa code|redeem code|product key)\b\**\s*(?:[:=]| - |is\s)|\bBearer\s+|\beyJ[\w-]+\.[\w-]+\.|\b[\w.-]{3,}:(?!\/\/)\S{5,}|\b(?:[A-Z0-9]{4,6}-){2,4}[A-Z0-9]{4,6}\b/i.test(
      text,
    )
  )
    return "[private details hidden]";
  return text
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/\S+@\S+\.\S+/g, "[email]")
    .slice(0, limit);
}

function message(m, me) {
  const attachment = m.content?.some((block) => block.type !== "text");
  const who =
    m.type === "SystemMessage" || !m.sender?.id ? "system" : m.sender.id === me ? "seller" : "incoming";
  return {
    id: m.id,
    who,
    at: new Date(m.createdAt).toISOString(),
    text: attachment ? "[attachment]" : safeText(m.plaintext) || "[no text]",
    ...(who === "incoming" ? { from: safeText(m.sender.name, 80) } : {}),
  };
}

function linkedOrder(c) {
  // Treat metadata only as a hint. Never follow a chat-supplied URL.
  const match = String(c.custom?.orderUrl || "").match(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i);
  return match?.[0].toLowerCase() || null;
}

function summary(c, me) {
  check(GUID.test(c.id), "unexpected_thread");
  const last = c.lastMessage && message(c.lastMessage, me);
  return {
    thread: c.id,
    order: linkedOrder(c),
    subject: safeText(c.subject, 120),
    unread: c.isUnread,
    unreadCount: c.unreadMessageCount,
    last,
    status: last ? last.who + "_last" : "empty",
  };
}

// The first snapshot may contain only the cached latest message.
// loadMore extends the snapshot in place, newest first, without marking read.
async function windowOf(sub, limit, step, pastEnd = () => false) {
  try {
    await sub.connected;
    for (;;) {
      const { type, latestSnapshot: rows, loadedAll } = sub.state;
      check(type === "active" && Array.isArray(rows), "unavailable");
      const count = rows.length;
      if (loadedAll || count >= limit || pastEnd(rows))
        return { rows: rows.slice(0, limit), more: !loadedAll || count > limit };
      await sub.loadMore(Math.min(step, limit - count));
      check(sub.state.loadedAll || sub.state.latestSnapshot?.length > count, "incomplete");
    }
  } finally {
    sub.unsubscribe();
  }
}

async function list(query, { session, me }) {
  const cutoff = Date.now() - query.days * 86400e3;
  const filter = { hasMessages: true };
  if (query.unread) filter.isUnread = true;
  if (query.before) filter.lastActivityAt = ["<", query.before];
  const sub = session.subscribeConversations({ filter });
  const older = (rows) => rows.some((c) => Math.max(c.joinedAt, c.lastMessage?.createdAt || 0) < cutoff);
  const { rows, more } = await windowOf(sub, THREAD_LIMIT, 30, older);
  const active = rows
    .filter((c) => c.lastMessage?.createdAt >= cutoff && (!query.unread || c.isUnread))
    .map((c) => summary(c, me));
  const limitReached = more && !older(rows);
  const oldest = rows.at(-1);
  const nextBefore = limitReached ? (oldest.lastMessage?.createdAt ?? oldest.joinedAt) : null;
  check(!limitReached || (nextBefore && (!query.before || nextBefore < query.before)), "incomplete");
  const waiting = active.filter((t) => t.status === "incoming_last");
  return {
    status: "ok",
    days: query.days,
    unreadOnly: !!query.unread,
    scanned: rows.length,
    limitReached,
    nextBefore,
    activeCount: active.length,
    incomingLastCount: waiting.length,
    unreadCount: active.filter((t) => t.unread).length,
    threads: query.waiting ? waiting : active,
  };
}

async function orderById(id, { get, me }) {
  check(GUID.test(id), "invalid");
  const order = await get("/api/orders/me/" + id);
  check(
    order?.id?.toLowerCase() === id && order.sellerId === me && GUID.test(order.buyerId),
    "wrong_order",
  );
  check(GUID.test(order.talkJsConversationId), "chat_not_ready");
  return order;
}

async function detail(query, ctx) {
  const { session, me } = ctx;
  let order = query.order && (await orderById(query.order, ctx));
  const id = order ? order.talkJsConversationId : query.thread;
  const ref = session.conversation(id);
  const c = await ref.get();
  check(c && c.id === id, "not_found");
  const info = summary(c, me);
  if (order) {
    check(!info.order || info.order === query.order, "wrong_order");
    info.order = query.order;
  }
  const participants = ref.subscribeParticipants();
  let others, complete;
  try {
    const { latestSnapshot: people, loadedAll } = await participants.connected;
    check(
      people?.some((p) => p.user.id === me),
      "not_found",
    );
    others = people.filter((p) => p.user.id !== me);
    complete = loadedAll;
  } finally {
    participants.unsubscribe();
  }
  info.participants = others.map((p) => safeText(p.user.name, 80));
  const { rows, more } = await windowOf(ref.subscribeMessages(), MESSAGE_LIMIT, MESSAGE_LIMIT);
  info.messages = rows.map((m) => message(m, me)).reverse();
  info.historyLimitReached = more;
  const result = { status: "ok", threads: [info] };
  if (!query.reply) return result;

  // Replies never create a conversation, add participants, or alter an order.
  check(
    c.access === "ReadWrite" &&
      complete &&
      others.length === 1 &&
      GUID.test(others[0].user.id) &&
      rows[0]?.id &&
      c.lastMessage?.id === rows[0].id,
    "cannot_reply",
  );
  if (!order && info.order) order = await orderById(info.order, ctx);
  check(order || c.custom?.category !== "Order", "wrong_order");
  const peer = others[0].user.id;
  if (order) check(order.buyerId === peer && order.talkJsConversationId === id, "wrong_order");
  const latest = rows[0];
  check(latest.sender?.id !== me || latest.plaintext?.trim() !== query.reply, "duplicate");
  const preview = createHash("sha256")
    .update(
      JSON.stringify([
        me,
        id,
        peer,
        info.order,
        latest.id,
        latest.editedAt,
        latest.plaintext,
        query.reply,
      ]),
    )
    .digest("hex")
    .slice(0, 20);
  if (!query.send) {
    return { ...result, status: "preview", preview, draft: safeText(query.reply, 2000) };
  }
  check(query.send === preview, "changed");
  const fresh = await ref.get();
  check(
    fresh?.id === id &&
      fresh.access === "ReadWrite" &&
      fresh.lastMessage?.id === latest.id &&
      fresh.lastMessage.editedAt === latest.editedAt &&
      linkedOrder(fresh) === linkedOrder(c),
    "changed",
  );
  // A timeout after calling send is ambiguous. Never retry automatically.
  ctx.sending = true;
  const sent = await ref.send({ content: [{ type: "text", children: [query.reply] }] });
  const receipt = await sent.get();
  check(
    sent.conversationId === id &&
      receipt?.id === sent.id &&
      receipt.sender?.id === me &&
      receipt.plaintext === query.reply,
    "unconfirmed",
  );
  return {
    status: "sent",
    thread: id,
    order: info.order,
    at: new Date(receipt.createdAt).toISOString(),
  };
}

async function run(query, ctx) {
  validate(query);
  const result = query.thread || query.order ? await detail(query, ctx) : await list(query, ctx);
  return { ...result, checkedAt: new Date().toISOString() };
}

async function main(query, sdk) {
  console.log = console.warn = console.error = console.info = console.debug = () => {};
  let ctx;
  function finish(result, code) {
    process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(code));
  }
  function fail(error) {
    const status = ctx?.sending
      ? "unconfirmed"
      : error instanceof InboxError
        ? error.message
        : "unavailable";
    finish({ status }, 1);
  }
  process.on("uncaughtException", fail);
  setTimeout(() => fail(new InboxError("timeout")), 45000);
  try {
    validate(query);
    require("dotenv").config({ quiet: true });
    const stored = require(require("node:path").resolve("utils/settings")).loadSettings().marketplaces
      ?.eldorado?.cookie;
    check(stored, "stale");
    const cookie = require(require("node:path").resolve("utils/secretBox")).decrypt(stored);
    sdk.registerPolyfills({ WebSocket: require("ws").WebSocket });
    ctx = await connect(sellerReader(cookie, require("axios")), sdk);
    finish(await run(query, ctx), 0);
  } catch (e) {
    fail(e);
  }
}
module.exports = { main, run, validate, connect, sellerReader, safeText };
