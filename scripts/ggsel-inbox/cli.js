const { readFileSync } = require("node:fs");
const { parseArgs } = require("node:util");
const { request } = require("../inbox-ssh");
const { validate } = require("./index");

const usage = `ggsel-inbox [--days 1..90] [--waiting | --unread] [--page N] [--json]
ggsel-inbox (--thread ORDER | --order ORDER) [--reply | --send PREVIEW] [--json]

Buyer order chats only. Default 14 days. --unread includes older unread orders
unless --days is supplied. --waiting filters each page by the last author.
--thread and --order use the invoice number. Times are in Japan, JSON in UTC.
--reply previews text from stdin. To send the same draft, use --send with
its preview code in place of --reply. No automatic sends or retries.`;

function number(value) {
  if (!/^[1-9]\d*$/.test(value)) throw new Error();
  return Number(value);
}
function parse(args, input) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      days: { type: "string" },
      page: { type: "string" },
      order: { type: "string" },
      thread: { type: "string" },
      waiting: { type: "boolean" },
      unread: { type: "boolean" },
      json: { type: "boolean" },
      reply: { type: "boolean" },
      send: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return { help: true };
  const { order, thread, days, page, reply, send, json, ...q } = values;
  if (
    tokens.length !== Object.keys(values).length ||
    (reply && send !== undefined) ||
    (order !== undefined && thread !== undefined)
  )
    throw new Error();
  if (order !== undefined || thread !== undefined) {
    if (days !== undefined || page !== undefined) throw new Error();
    q.order = number(order ?? thread);
  }
  q.page = number(page ?? "1");
  q.days = days === undefined && q.unread ? null : number(days ?? "14");
  if (reply || send !== undefined) {
    if (!q.order) throw new Error();
    q.reply = input().replace(/\r\n/g, "\n").trim();
    if (send !== undefined) q.send = send;
  }
  validate(q);
  return { query: q, json };
}

function program(query) {
  const worker = readFileSync(require.resolve("./index"), "utf8");
  const data = Buffer.from(JSON.stringify(query)).toString("base64");
  return `${worker}\nmain(JSON.parse(Buffer.from("${data}", "base64")));\n`;
}

const errors = {
  no_key: "GGSel key missing on the server.",
  no_seller: "Cannot identify this GGSel seller. Check the seller ID and offer access.",
  auth: "GGSel refused access. Check Communication with Buyer permission.",
  rate_limited: "GGSel rate limited this request. Read stopped.",
  connection_failed: "SSH unavailable. No result.",
  not_found: "Order absent from the seller's buyer chat list.",
  incomplete: "Incomplete chat data. No reliable result.",
  changed: "Draft or conversation changed. Preview again.",
  duplicate: "That text is already the latest seller reply.",
  unconfirmed: "Send unconfirmed. Recheck the order before another attempt.",
};

const time = (at) => new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" });
function display(data) {
  if (data.status === "sent")
    return console.log("Verified sent", data.order, data.messageId, time(data.at), "JST");
  if (data.scanned !== undefined) {
    console.log(
      "GGSel orders |",
      data.days ? data.days + " days" : "all dates",
      "|",
      data.orderChats,
      "matched |",
      data.scanned,
      "on page",
      data.page,
      "|",
      data.buyerLastOnPage,
      "buyer last |",
      data.unreadOrdersAllTime,
      "unread orders across all dates",
    );
    if (data.skippedNonOrder || data.unreadNonOrder)
      console.log("Excluded non-order chats.", data.unreadNonOrder, "unread.");
    if (data.nextPage) console.log("More orders available. Use --page", data.nextPage);
  }
  for (const t of data.threads) {
    console.log(
      "\n--order",
      t.order,
      t.status,
      t.unread ? "(unread)" : "",
      "product",
      t.product || "unknown",
    );
    if (t.historyLimitReached) console.log("  Showing the latest 30 messages.");
    for (const m of t.messages || [t.last]) console.log(" ", time(m.at), "JST", m.who, m.text);
  }
  if (data.status === "preview") {
    console.log("\nDraft (not sent)", data.draft);
    console.log("Use the same text with --send", data.preview, "in place of --reply.");
  }
}

function main(target) {
  let args;
  try {
    args = parse(process.argv.slice(2), () => readFileSync(0, "utf8"));
  } catch (e) {
    console.error(
      e.message === "contact_details"
        ? "Remove links and email addresses from the reply."
        : "Invalid request. Replies take 1 to 2,000 characters.\n" + usage,
    );
    process.exitCode = 2;
    return;
  }
  if (args.help) return console.log(usage);
  let result;
  try {
    result = request(target(), args.query, program);
  } catch {
    console.error("Check the local inbox launcher and server access reference.");
    process.exitCode = 1;
    return;
  }
  const success = ["ok", "preview", "sent"].includes(result.status);
  if (!success) process.exitCode = 1;
  if (args.json) console.log(JSON.stringify(result));
  else if (success) display(result);
  else console.error(errors[result.status] || "GGSel inbox unavailable. No result.");
}
module.exports = { main, parse, program };
