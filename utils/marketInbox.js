const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const digest = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const patterns = {
  g2g: /^[a-f0-9]{16}$/,
  eldorado: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
  ggsel: /^[1-9]\d{0,14}$/,
  playerauctions: /^[1-9]\d{0,14}$/,
  gameflip: /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
};
const errors = {
  invalid: "Check the conversation and reply text.",
  stale: "The saved seller login needs renewal.",
  auth: "The marketplace refused chat access.",
  changed: "The chat or reply changed. Reload the conversation and review again.",
  duplicate: "That text is already the latest seller reply.",
  cannot_reply: "This chat is not available for a private reply.",
  contact_details: "Remove links and contact details before replying.",
  too_long: "Shorten the reply to fit this chat’s character limit.",
  wrong_order: "The conversation and order do not match.",
  chat_not_ready: "This order has no chat yet.",
  not_found: "The chat is no longer available in this inbox.",
  busy: "The inbox is busy. Try again shortly.",
  rate_limited: "The marketplace asked us to slow down. Try again later.",
  incomplete: "The marketplace returned an incomplete history.",
  timeout: "The marketplace took too long to respond.",
  unconfirmed: "Delivery is unconfirmed. Reload and check the conversation before trying again.",
  unavailable: "Could not reach the marketplace. Try again shortly.",
};
class InboxError extends Error {
  constructor(code) {
    if (!Object.hasOwn(errors, code)) code = "unavailable";
    super(errors[code]);
    this.code = code;
  }
}
function ensure(ok, code = "invalid") {
  if (!ok) throw new InboxError(code);
}

// One connection per invocation. No SDK secrets, raw bodies or exception text
// in command arguments, app logs, URLs or error responses.
function invoke(market, query) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/market-inbox-worker.js"], {
      cwd: root,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "",
      failure;
    const timer = setTimeout(() => {
      failure = "timeout";
      child.kill("SIGKILL");
    }, 47000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.length > 1024 * 1024) {
        failure = "unavailable";
        child.kill("SIGKILL");
      }
    });
    child.stdin.on("error", () => {
      failure = "unavailable";
    });
    child.on("error", () => {
      failure = "unavailable";
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!failure && (code === 0 || code === 1))
        try {
          const data = JSON.parse(output);
          // The two CLI adapters exit 1 with a controlled status for refused requests.
          if (code === 0 || Object.hasOwn(errors, data.status)) return resolve(data);
        } catch {
          /* fail closed */
        }
      resolve({ status: query.send ? "unconfirmed" : failure || "unavailable" });
    });
    child.stdin.end(JSON.stringify({ market, query }));
  });
}

function queryFor(market, action, input) {
  ensure(Object.hasOwn(patterns, market) && input && Object.getPrototypeOf(input) === Object.prototype);
  const allowed = {
    list: ["unread", "cursor"],
    thread: ["thread"],
    preview: ["thread", "reply", "revision"],
    send: ["thread", "reply", "ticket"],
  };
  ensure(Object.hasOwn(allowed, action) && Object.keys(input).every((k) => allowed[action].includes(k)));
  const q = { days: 14 };
  const pageLimit = market === "ggsel" ? 25 : market === "playerauctions" ? 5 : 0;
  if (pageLimit) q.page = 1;
  if (action === "list") {
    ensure(input.unread === undefined || typeof input.unread === "boolean");
    if (input.unread) {
      q.unread = true;
      q.days = pageLimit ? null : market === "gameflip" ? 14 : 90;
    }
    if (input.cursor !== undefined) {
      ensure(Number.isSafeInteger(input.cursor) && input.cursor > 0);
      if (market === "eldorado") {
        ensure(input.cursor <= Date.now() + 60000);
        q.before = input.cursor;
      } else if (input.cursor <= pageLimit) q.page = input.cursor;
      else throw new InboxError("invalid");
    }
    return q;
  }
  ensure(typeof input.thread === "string" && patterns[market].test(input.thread));
  if (market === "ggsel") q.order = Number(input.thread);
  else if (market === "playerauctions") q.thread = Number(input.thread);
  else q.thread = input.thread;
  if (action !== "thread") {
    if ((market === "playerauctions" || market === "gameflip") && typeof input.reply === "string")
      ensure(input.reply.trim().length <= 1000, "too_long");
    ensure(
      typeof input.reply === "string" &&
        input.reply.trim() &&
        input.reply.length <= 2000 &&
        !/[\p{Cc}\p{Cf}]/u.test(input.reply.replace(/[\n\t\u200d]/g, "")),
    );
    q.reply = input.reply.trim();
    if (action === "preview")
      ensure(typeof input.revision === "string" && /^[a-f0-9]{64}$/.test(input.revision));
    else ensure(typeof input.ticket === "string" && /^[a-f0-9]{48}$/.test(input.ticket));
  }
  return q;
}

function publicThread(t, market) {
  ensure(t && patterns[market].test(String(t.thread)), "incomplete");
  const thread = String(t.thread);
  const name = t.buyer || t.participants?.join(", ") || t.last?.from || "";
  const last = t.messages?.at(-1) || t.last;
  return {
    market,
    thread,
    order: t.order ? String(t.order) : null,
    product: t.product || null,
    name,
    subject: t.subject || "",
    status: t.status,
    unread: !!t.unread,
    last,
    ...(t.messages
      ? {
          messages: t.messages,
          limited: !!t.historyLimitReached,
          ...(market === "playerauctions" || market === "gameflip" ? { replyLimit: t.replyLimit } : {}),
          revision: digest([
            market,
            thread,
            t.order,
            t.product,
            t.participants,
            t.buyer,
            t.historyHash || last,
          ]),
        }
      : {}),
  };
}

function createInbox({ worker = invoke, clock = Date.now, pause = delay } = {}) {
  const cache = new Map(),
    pending = new Map(),
    tickets = new Map(),
    sending = new Set();
  // One worker at a time per seller session. A slow marketplace must not
  // block the others. Do not queue a write behind a slow request.
  const queues = new Map();
  function invalidate(market) {
    for (const [k, v] of cache) if (v.market === market) cache.delete(k);
  }
  function execute(market, query, expires) {
    const queue = queues.get(market) || { tail: Promise.resolve(), count: 0 };
    ensure(queue.count < (query.send ? 1 : 4), "busy");
    queues.set(market, queue);
    queue.count++;
    const queuedAt = clock();
    const result = queue.tail
      .then(async () => {
        ensure(clock() - queuedAt < 10000, "busy");
        if (market !== "gameflip") return worker(market, query);
        // A throttle also stops the fulfiller. Refuse queued work and
        // fresh requests for a minute instead of retrying a failed call.
        ensure(!queue.throttledUntil || clock() >= queue.throttledUntil, "rate_limited");
        const remaining = (queue.nextRun || 0) - clock();
        if (remaining > 0) await pause(remaining);
        ensure(clock() >= (queue.nextRun || 0), "busy");
        if (query.send) ensure(clock() < expires, "changed");
        try {
          const result = await worker(market, query);
          if (result.status === "rate_limited") queue.throttledUntil = clock() + 60000;
          return result;
        } finally {
          queue.nextRun = clock() + 10000;
        }
      })
      .finally(() => {
        queue.count--;
        // PA detail can mark the conversation read, even during a preview.
        if (market === "playerauctions" && query.thread) invalidate(market);
      });
    queue.tail = result.catch(() => {});
    return result;
  }
  async function list(market, query) {
    // Both Gameflip filters cover the same capped set. Switching tabs must
    // not spend a second set of calls against the fulfiller's key.
    if (market === "gameflip" && query.unread) {
      const recent = await list(market, { days: 14 });
      return { ...recent, threads: recent.threads.filter((t) => t.unread) };
    }
    const key = JSON.stringify([market, query]);
    if (cache.get(key)?.until > clock()) return cache.get(key).data;
    if (pending.has(key)) return pending.get(key);
    const task = execute(market, query)
      .then((r) => {
        ensure(r.status === "ok", r.status);
        ensure(Array.isArray(r.threads), "incomplete");
        const data = {
          market,
          checkedAt: r.checkedAt || new Date(clock()).toISOString(),
          threads: r.threads.map((t) => publicThread(t, market)),
          cursor: r.nextBefore || r.nextPage || null,
          limited: !!r.limited,
          unreadNonOrder: r.unreadNonOrder || 0,
        };
        for (const [k, v] of cache) if (v.until <= clock()) cache.delete(k);
        if (cache.size >= 24) cache.delete(cache.keys().next().value);
        cache.set(key, { data, market, until: clock() + (market === "gameflip" ? 60000 : 25000) });
        return data;
      })
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  return async function handle(market, action, input, session) {
    const q = queryFor(market, action, input);
    if (action === "list") return list(market, q);
    const channel = market + "/" + input.thread;
    const key = digest([session, channel, q.reply]);
    for (const [id, t] of tickets) if (t.until <= clock()) tickets.delete(id);
    if (action === "send") {
      const grant = tickets.get(input.ticket);
      ensure(grant && grant.key === key, "changed");
      ensure(!sending.has(channel), "busy");
      for (const [id, t] of tickets) if (t.channel === channel) tickets.delete(id);
      sending.add(channel);
      try {
        q.send = grant.preview;
        if (market === "gameflip") q.exchange = grant.exchange;
        const r = await execute(market, q, grant.until);
        ensure(r.status === "sent", r.status);
        if (market === "gameflip") {
          ensure(r.thread, "unconfirmed");
          const thread = publicThread(r.thread, market);
          ensure(thread.thread === input.thread && thread.messages, "unconfirmed");
          return { sent: true, at: r.at, thread };
        }
        return { sent: true, at: r.at };
      } finally {
        sending.delete(channel);
        invalidate(market);
      }
    }
    const r = await execute(market, q);
    ensure(r.status === (action === "preview" ? "preview" : "ok"), r.status);
    ensure(r.threads?.length === 1, "not_found");
    const thread = publicThread(r.threads[0], market);
    ensure(thread.thread === input.thread && thread.messages, "changed");
    if (action === "thread") return thread;
    ensure(thread.revision === input.revision && /^[a-f0-9]{20}$/.test(r.preview), "changed");
    ensure(tickets.size < 100, "busy");
    const ticket = randomBytes(24).toString("hex");
    // Only the trusted preview can supply the exchange participants. Reuse
    // them for send so the worker can afford both reads around the POST.
    const grant = { key, channel, preview: r.preview, until: clock() + 120000 };
    if (market === "gameflip") grant.exchange = r.exchange;
    tickets.set(ticket, grant);
    return { ticket, market, thread: thread.thread, name: thread.name, order: thread.order };
  };
}
module.exports = { createInbox, InboxError, queryFor, publicThread, gameflipId: patterns.gameflip };
