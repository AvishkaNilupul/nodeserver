// A short-lived child isolates each marketplace SDK and its sockets from the
// order fulfiller. Only sanitized JSON goes back to the admin process.
const { createHash } = require("node:crypto");
const { safeText } = require("./eldorado-inbox");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const handle = (url) => hash(url).slice(0, 16);
const problem = (status) => ({ status });

function describe(channel, seller, messages, reader, detailed) {
  const peer = channel.members.find((m) => String(m.userId) !== seller);
  const people = messages.filter((m) => m.who !== "system");
  const last = people.at(-1) || messages.at(-1);
  const item = reader.threadItem({ messages: people, buyer: peer.nickname, buyerId: peer.userId });
  const status = item?.meta.spam
    ? "promotion"
    : reader.weAreBuyer(people)
      ? "purchase"
      : last.who + "_last";
  const mentions = people.flatMap((m) => m.text.match(/\b\d{13}[A-Z0-9]{4}-\d{1,3}\b/g) || []);
  const clean = (m) => ({ ...m, text: /^\[file:/i.test(m.text) ? "[attachment]" : safeText(m.text) });
  return {
    thread: handle(channel.url),
    buyer: safeText(peer.nickname, 80) || "G2G buyer",
    status,
    order: mentions.at(-1) || null,
    unread: Number(channel.unreadMessageCount) > 0,
    last: clean(last),
    ...(detailed ? { messages: messages.map(clean), historyLimitReached: messages.length >= 30 } : {}),
  };
}

async function g2g(q, reader = require("../utils/g2gInbox"), chat = require("../utils/g2gChat")) {
  const login = await reader.openG2gInbox({ waitMs: 0 });
  if (!login.sb) return problem("stale");
  const { sb, sellerId: seller } = login;
  let sent;
  try {
    const channels = await sb.groupChannel
      .createMyGroupChannelListQuery({
        includeEmpty: false,
        customTypesFilter: ["dm"],
        order: "latest_last_message",
        limit: 100,
      })
      .next();
    const threads = [];
    for (const c of channels) {
      if (!reader.isPrivateDm(c, seller) || !c.url || c.members?.length !== 2) continue;
      const peer = c.members.find((m) => String(m.userId) !== seller);
      if (!peer?.userId || !chat.pickDmChannel([c], seller, peer.userId)) continue;
      if (
        q.thread
          ? handle(c.url) !== q.thread
          : !c.lastMessage ||
            c.lastMessage.createdAt < Date.now() - q.days * 86400e3 ||
            (q.unread && !c.unreadMessageCount)
      )
        continue;
      const raw = await c.createPreviousMessageListQuery({ limit: 30 }).load();
      if (!raw?.length) return problem("incomplete");
      const messages = raw
        .map((m) => reader.toMessage(m, seller))
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(a.id) - Number(b.id));
      const info = describe(c, seller, messages, reader, !!q.thread);
      threads.push(info);
      if (!q.reply) continue;
      if (!q.thread || info.thread !== q.thread) return problem("invalid");
      const last = messages.at(-1);
      if (!last.id || last.id !== String(c.lastMessage?.messageId)) return problem("changed");
      const latest = raw.find((m) => String(m.messageId) === last.id);
      if (!latest || !latest.messageId) return problem("changed");
      if (last.who === "seller" && latest.message?.trim() === q.reply) return problem("duplicate");
      if (require("../utils/g2gChatText").hasWebAddress(q.reply)) return problem("contact_details");
      const preview = hash(
        JSON.stringify([seller, peer.userId, c.url, last.id, latest.updatedAt, latest.message, q.reply]),
      ).slice(0, 20);
      if (!q.send) return { status: "preview", threads, preview };
      if (q.send !== preview) return problem("changed");
      // Only this verified private DM. No opening a channel or order work.
      const ack = await chat.sendAndWait(c, { message: q.reply });
      sent = { id: String(ack?.messageId || ""), peer: peer.userId, url: c.url };
      break;
    }
    if (!sent)
      return q.thread && !threads.length
        ? problem("not_found")
        : { status: "ok", threads, limited: channels.length === 100 };
  } finally {
    await sb.disconnect().catch(() => {});
  }
  // A fresh connection avoids the optimistic local echo from Sendbird.
  const verify = await reader.openG2gInbox({ waitMs: 0 });
  if (!verify.sb) return problem("unconfirmed");
  try {
    if (verify.sellerId !== seller || !sent.id) return problem("unconfirmed");
    const c = await verify.sb.groupChannel.getChannel(sent.url);
    if (
      c.url !== sent.url ||
      !reader.isPrivateDm(c, seller) ||
      !chat.pickDmChannel([c], seller, sent.peer)
    )
      return problem("unconfirmed");
    const history = await c.createPreviousMessageListQuery({ limit: 20 }).load();
    const receipt = history.find(
      (m) =>
        String(m.messageId) === sent.id && String(m.sender?.userId) === seller && m.message === q.reply,
    );
    return receipt
      ? { status: "sent", at: new Date(receipt.createdAt).toISOString() }
      : problem("unconfirmed");
  } finally {
    await verify.sb.disconnect().catch(() => {});
  }
}

async function main() {
  console.log = console.info = console.warn = console.error = console.debug = () => {};
  let sending = false;
  const finish = (data) => process.stdout.write(JSON.stringify(data) + "\n", () => process.exit(0));
  const fail = () => finish(problem(sending ? "unconfirmed" : "unavailable"));
  process.on("uncaughtException", fail);
  try {
    let body = "";
    for await (const chunk of process.stdin) body += chunk;
    const { market, query } = JSON.parse(body);
    sending = !!query.send;
    if (market === "eldorado") {
      const sdk = require(require.resolve("@talkjs/core", { paths: [__dirname + "/eldorado-inbox"] }));
      return await require("./eldorado-inbox").main(query, sdk);
    }
    if (market === "ggsel") return await require("./ggsel-inbox").main(query);
    if (market === "playerauctions") return finish(await require("./playerauctions-inbox").main(query));
    if (market === "gameflip") return finish(await require("./gameflip-inbox").main(query));
    if (market !== "g2g") return finish(problem("invalid"));
    require("dotenv").config({ quiet: true });
    finish(await g2g(query));
  } catch {
    fail();
  }
}
if (require.main === module) main();
module.exports = { g2g };
