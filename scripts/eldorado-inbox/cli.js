const { readFileSync } = require("node:fs");
const { request } = require("../inbox-ssh");
const { parseArgs } = require("node:util");
const { validate } = require("./index");

const usage = `eldorado-inbox [--days 1..90] [--waiting | --unread] [--before MS] [--json]
eldorado-inbox (--thread UUID | --order UUID) [--reply | --send PREVIEW] [--json]

Reads 100 chats per page (default 14 days), or 30 messages for a specific chat.
--before takes the nextBefore timestamp from the previous page, in UTC milliseconds.
--waiting shows incoming last messages, including already opened chats.
--unread searches unread chats only. Times are in Japan, JSON times in UTC.
--reply reads text from stdin and previews it. To send, supply the same text
on stdin with --send and the preview code. A changed thread needs a new preview.`;

function parse(argv, input) {
  const { values, tokens } = parseArgs({
    args: argv,
    tokens: true,
    options: {
      days: { type: "string" },
      before: { type: "string" },
      waiting: { type: "boolean" },
      unread: { type: "boolean" },
      thread: { type: "string" },
      order: { type: "string" },
      json: { type: "boolean" },
      reply: { type: "boolean" },
      send: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return { help: true };
  const { json, reply, days, ...query } = values;
  if (
    tokens.length !== Object.keys(values).length ||
    (query.send !== undefined && reply) ||
    (days !== undefined && (query.thread || query.order || !/^[1-9]\d?$/.test(days)))
  )
    throw new Error();
  query.days = Number(days || 14);
  if (query.before !== undefined) query.before = Number(query.before);
  if (query.order) query.order = query.order.toLowerCase();
  if (query.thread) query.thread = query.thread.toLowerCase();
  if (reply || query.send !== undefined) query.reply = input().replace(/\r\n/g, "\n").trim();
  validate(query);
  return { query, json };
}

// Send the locally pinned SDK and worker to node over stdin. No remote files,
// shell arguments containing chat text, or marketplace credentials on the Mac.
function program(query) {
  const sdk = readFileSync(require.resolve("@talkjs/core"), "utf8");
  const worker = readFileSync(require.resolve("./index"), "utf8");
  const data = Buffer.from(JSON.stringify(query)).toString("base64");
  return `const sdk = (() => { const exports = {};\n${sdk}\nreturn exports; })();\n${worker}\nmain(JSON.parse(Buffer.from("${data}", "base64")), sdk);\n`;
}

const time = (iso) => new Date(iso).toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" });
const failures = {
  stale: "Saved Eldorado session unavailable. Retry after normal renewal.",
  connection_failed: "No inbox result. Check the SSH connection.",
  incomplete: "TalkJS returned an incomplete page. Retry the read.",
  cannot_reply: "Reply unavailable. Check that this is a writable one-to-one chat.",
  wrong_order: "Order and conversation identities could not be matched.",
  chat_not_ready: "This order has no chat yet.",
  changed: "Conversation or draft changed. Preview again.",
  not_found: "Chat or order not found for this seller.",
  unconfirmed: "Send unconfirmed. Check the thread before trying again.",
  timeout: "Inbox read timed out.",
};

function display(data) {
  if (data.status === "sent") return console.log("Verified sent", time(data.at), "JST", data.thread);
  if (data.scanned !== undefined) {
    console.log(
      time(data.checkedAt),
      "JST |",
      data.days,
      "days |",
      data.activeCount,
      data.unreadOnly ? "recent unread" : "recent",
      "|",
      data.incomingLastCount,
      "incoming last |",
      data.unreadCount,
      "unread",
    );
    if (data.limitReached) console.log("Earlier chats available. Add --before", data.nextBefore);
  }
  for (const t of data.threads) {
    console.log(
      "\n" + (t.subject || "Eldorado"),
      t.status,
      t.unread ? "(unread)" : "",
      "--thread",
      t.thread,
    );
    if (t.order) console.log("  --order", t.order);
    if (t.participants) console.log("  With", t.participants.join(", "), "| JST");
    if (t.historyLimitReached) console.log("  Earlier messages omitted.");
    for (const m of t.messages || [t.last]) console.log(" ", time(m.at), m.from || m.who, m.text);
  }
  if (data.status === "preview") {
    console.log("\nDraft (not sent)", data.draft);
    console.log("To send, repeat the same input with --send", data.preview, "in place of --reply.");
  }
}

function main(target) {
  let args;
  try {
    args = parse(process.argv.slice(2), () => readFileSync(0, "utf8"));
  } catch {
    console.error("Invalid request. A reply needs 1 to 2,000 characters.\n" + usage);
    process.exitCode = 2;
    return;
  }
  if (args.help) return console.log(usage);
  let data;
  try {
    data = request(target(), args.query, program);
  } catch (e) {
    console.error(
      e.code === "MODULE_NOT_FOUND"
        ? "Run npm ci --prefix scripts/eldorado-inbox"
        : "Cannot start the inbox. Check the local production access reference.",
    );
    process.exitCode = 1;
    return;
  }
  const success = ["ok", "preview", "sent"].includes(data.status);
  if (!success) process.exitCode = 1;
  if (args.json) console.log(JSON.stringify(data));
  else if (success) display(data);
  else console.error(failures[data.status] || "Eldorado inbox unavailable. No result.");
}
module.exports = { main, parse, program };
