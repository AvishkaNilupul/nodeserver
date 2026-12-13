const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { run, connect, safeText } = require("../scripts/ggsel-inbox");
const { parse, program } = require("../scripts/ggsel-inbox/cli");

const defaults = { days: 14, page: 1 };
const order = 101;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const draft = { ...defaults, order, reply: "Пример ответа" };

function fixture() {
  const rows = [
    { id_i: order, email: "test@example.invalid", product: 501, cnt_new: null, last_message: iso(now) },
    { id_i: 102, product: 502, last_message: iso(now - 4000) },
    { id_i: 103, product: 503, last_message: iso(now - 86400e3 * 100) },
    { id_i: null, last_message: iso(now) },
  ];
  const histories = new Map(
    rows.slice(0, 3).map((r, i) => [
      r.id_i,
      [
        {
          buyer: i === 1 ? 0 : 1,
          seller: i === 1 ? 0 : 1,
          id: i + 1,
          date_written: r.last_message,
          message: "Sample",
        },
      ],
    ]),
  );
  const sent = [],
    seen = [];
  const api = {
    seller: 99,
    list: async (unread) => ({ cnt_pages: 999, items: unread ? rows.slice(2) : rows }),
    history: async (id) => {
      seen.push(id);
      return histories.get(id);
    },
    send: async (id, message) => {
      sent.push({ id, message });
      histories.get(id).push({ id: 8, buyer: 0, seller: 0, date_written: iso(now + 1000), message });
    },
  };
  return { api, rows, histories, sent, seen };
}

test("list handles null counts, a sentinel page count, hidden emails and both live direction flag pairs", async () => {
  const { api, seen, sent } = fixture();
  const result = await run(defaults, api);
  assert.equal(result.skippedNonOrder, 1);
  assert.equal(result.unreadNonOrder, 1);
  assert.equal(result.unreadOrdersAllTime, 1);
  assert.deepEqual(
    result.threads.map((t) => t.status),
    ["buyer_last", "seller_last"],
  );
  assert.deepEqual(seen, [101, 102]);
  assert.doesNotMatch(JSON.stringify(result), /example.invalid/);
  assert.equal(sent.length, 0);
});

test("waiting includes opened buyer chats and excludes seller-last orders", async () => {
  const { api } = fixture();
  const result = await run({ ...defaults, waiting: true }, api);
  assert.deepEqual(
    result.threads.map((t) => t.order),
    [order],
  );
  assert.equal(result.threads[0].unread, false);
});

test("unread includes old orders and can be narrowed to recent activity", async () => {
  const { api } = fixture();
  const query = parse(["--unread"], () => assert.fail()).query;
  assert.deepEqual(
    (await run(query, api)).threads.map((t) => t.order),
    [103],
  );
  assert.equal((await run({ ...query, days: 14 }, api)).threads.length, 0);
});

test("scans at most 20 histories at a time with deterministic paging", async () => {
  const { api, seen } = fixture();
  const rows = Array.from({ length: 23 }, (_, i) => ({ id_i: 200 + i, last_message: iso(now - i) }));
  api.list = async (u) => ({ items: u ? [] : rows });
  api.history = async (id) => {
    seen.push(id);
    return [{ id, buyer: 1, date_written: iso(now - (id - 200)), message: "OK" }];
  };
  const a = await run(defaults, api);
  assert.equal(a.nextPage, 2);
  assert.equal(seen.length, 20);
  const b = await run({ ...defaults, page: 2 }, api);
  assert.equal(b.nextPage, null);
  assert.equal(new Set(seen).size, 23);
});

test("malformed or repeating list pages never mean zero chats", async () => {
  const { api } = fixture();
  api.list = async (unread) => ({ items: unread ? [{ id_i: 42, last_message: iso(now) }] : [] });
  await assert.rejects(run(defaults, api), /incomplete/);
  api.list = async () => ({ items: [{ id: 42, last_message: iso(now) }] });
  await assert.rejects(run(defaults, api), /unexpected_response/);
  api.list = async () => ({ errors: ["denied"] });
  await assert.rejects(run(defaults, api), /unexpected_response/);
  api.list = async () => ({
    items: Array.from({ length: 100 }, (_, i) => ({ id_i: i + 1, last_message: iso(now) })),
  });
  await assert.rejects(run(defaults, api), /incomplete/);
});

test("reply needs one valid invoice, stdin text and an explicit valid preview code to send", () => {
  for (const args of [
    ["--order", "1e4"],
    ["--order", "-1"],
    ["--order", "0"],
    ["--order", "101", "--thread", "102"],
    ["--send", "abc"],
    ["--order", "101", "--send", "abc"],
    ["--page", "3", "--thread", "101"],
    ["--unread", "--waiting"],
    ["--days", "91"],
    ["--order", "101", "--reply", "--send", "e".repeat(20)],
    ["--reply"],
    ["--order", "20", "--order", "21"],
  ])
    assert.throws(() => parse(args, () => "sample"));
  for (const str of [
    "  ",
    "x".repeat(2001),
    "https://example.invalid",
    "example@example.invalid",
    "a\x1bb",
  ])
    assert.throws(() => parse(["--order", "101", "--reply"], () => str));
  const parsed = parse(["--thread", "101", "--reply"], () => draft.reply + "\n");
  assert.deepEqual(parsed.query, draft);
  assert.ok(!program(draft).includes(draft.reply));
});

test("no history request or send for an unlisted or non-order destination", async () => {
  const { api, sent, seen } = fixture();
  await assert.rejects(run({ ...draft, order: 550 }, api), /not_found/);
  assert.deepEqual([seen, sent], [[], []]);
});

test("redacts delivery details, signed attachment URLs and deleted messages", async () => {
  for (const raw of [
    "Пароль: hidden",
    "Username: hidden",
    "Password: hidden",
    "login3:secret",
    "Bearer hidden",
  ])
    assert.equal(safeText(raw), "[private details hidden]");
  const { api, histories } = fixture();
  const rows = histories.get(order);
  rows[0].is_img = 1;
  rows[0].url = "https://example.invalid/private";
  rows[0].message = "private";
  rows.push({ ...rows[0], id: 9, deleted: 1 });
  const result = await run({ ...defaults, order }, api);
  assert.deepEqual(
    result.threads[0].messages.map((m) => m.text),
    ["[attachment]", "[deleted]"],
  );
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("preview never sends, confirmed reply verifies a new message by id, author and body", async () => {
  const { api, sent } = fixture();
  const a = await run(draft, api);
  assert.equal(a.status, "preview");
  assert.equal(sent.length, 0);
  const b = await run({ ...draft, send: a.preview }, api);
  assert.equal(b.status, "sent");
  assert.equal(b.messageId, 8);
  assert.deepEqual(sent, [{ id: order, message: draft.reply }]);
});

test("changed conversation, seller, recipient, or text invalidates approval", async () => {
  const { api, rows, histories, sent } = fixture();
  const send = (await run(draft, api)).preview;
  const q = { ...draft, send };
  await assert.rejects(run({ ...q, reply: "other" }, api), /changed/);
  await assert.rejects(run(q, { ...api, seller: 88 }), /changed/);
  await assert.rejects(run({ ...q, order: 102 }, api), /changed/);
  histories.get(order)[0].id = 12;
  await assert.rejects(run(q, api), /changed/);
  histories.get(order)[0].id = 1;
  rows[0].email = "changed@example.invalid";
  await assert.rejects(run(q, api), /changed/);
  assert.equal(sent.length, 0);
});

test("duplicate seller messages and inconsistent history cannot be sent", async () => {
  const { api, rows } = fixture();
  await assert.rejects(run({ ...draft, order: 102, reply: "Sample" }, api), /duplicate/);
  rows[0].last_message = iso(now + 5000);
  await assert.rejects(run(draft, api), /changed/);
});

test("no retry if the send times out or read-back fails", async () => {
  for (const error of [true, false]) {
    const { api } = fixture();
    let tries = 0;
    api.send = async () => {
      tries++;
      if (error) throw new Error("timeout");
    };
    const send = (await run(draft, api)).preview;
    await assert.rejects(run({ ...draft, send }, api), /unconfirmed/);
    assert.equal(tries, 1);
  }
});

test("seller authentication, paced reads and send use only the scoped GGSel API", async () => {
  const calls = [],
    pauses = [];
  const http = {
    async get(url, options) {
      calls.push({ url, options });
      if (url.endsWith("/offers")) return { data: { data: [{ id: 555, status: "active" }] } };
      if (url.endsWith("/products/555/data")) return { data: { product: { seller: { id: 99 } } } };
      return { data: [] };
    },
    async post(url, body, options) {
      calls.push({ url, body, options });
      if (url.endsWith("/apilogin")) return { data: { token: "mock-token", retval: 0, seller_id: 99 } };
      return { status: 200, data: {} };
    },
  };
  const api = await connect(http, "mock-key", { pause: async (n) => pauses.push(n) });
  await api.list(false, 1);
  await api.list(true, 1);
  await api.history(order);
  await api.send(order, draft.reply);
  assert.ok(
    calls.every(
      (c) => c.url.startsWith("https://seller.ggsel.com/api_sellers/") && c.options.maxRedirects === 0,
    ),
  );
  assert.equal(calls[0].options.headers.Authorization, "mock-key");
  assert.ok(calls.slice(1).every((c) => !c.options.headers.Authorization));
  const auth = calls[2].body;
  assert.equal(
    auth.sign,
    createHash("sha256")
      .update("mock-key" + auth.timestamp)
      .digest("hex"),
  );
  assert.equal(calls[3].options.params.filter_new, 0);
  assert.equal(calls[4].options.params.filter_new, 1);
  assert.deepEqual(calls[5].options.params, {
    id_i: order,
    invoice_id: order,
    id_po: 0,
    token: "mock-token",
  });
  assert.deepEqual(calls[6].options.params, calls[5].options.params);
  assert.deepEqual(calls[6].body, { message: draft.reply, files: [] });
  assert.equal(pauses.length, 4);
});

test("refused key or mismatched seller stops before reading private data", async () => {
  for (const data of [{ retval: 1 }, { retval: 0, token: "mock", seller_id: 22 }]) {
    const fake = { post: async () => ({ data }) };
    await assert.rejects(connect(fake, "mock", { sellerId: 11 }), /auth/);
  }
});
