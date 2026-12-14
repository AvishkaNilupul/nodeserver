const test = require("node:test");
const assert = require("node:assert/strict");
const {
  main,
  run,
  connect,
  tokenExpiry,
  parseTime,
  safeText,
} = require("../scripts/playerauctions-inbox");
const { deliveryMessages } = require("../utils/playerauctionsCopy");
const { createInbox } = require("../utils/marketInbox");

const now = Date.parse("2026-12-14T00:00:00Z");
const iso = (offset = 0) => new Date(now + offset).toISOString();
const recent = { page: 1, days: 14 };
const unread = { page: 1, days: null, unread: true };
const open = { ...recent, thread: 42 };
const reply = "Thanks & welcome!\nTry again.";
const draft = { ...open, reply };
const url = "https://user-api.playerauctions.com/api";
const jwt = (ms) =>
  "head." + Buffer.from(JSON.stringify({ exp: ms / 1000 })).toString("base64url") + ".sig";
const cookie = (ms = now + 600000) =>
  "Production_refresh_token=" + jwt(now + 86400e3) + "; Production_access_token=" + jwt(ms);
const ok = (data) => ({
  status: 200,
  data: { isSuccess: true, data },
  headers: { "set-cookie": ["ignored=1"] },
});
const failure = (status, data) => Object.assign(new Error("private"), { response: { status, data } });
const timeout = Object.assign(new Error("private"), { code: "ECONNABORTED" });
const item = (id, fields) => ({
  id,
  memberName: "Buyer",
  subject: "Help &amp; advice",
  sendTimeString: iso(),
  unRead: false,
  isFromSystem: false,
  ...fields,
});
const comment = (memberName, content, time = 0) => ({
  memberName,
  content,
  sendTimeString: iso(time),
});
const receipt = () => comment("Store", "<p>Thanks &amp; welcome!<br>Try again.</p>", 1000);
function thread() {
  return {
    id: 42,
    sellerName: "Store",
    buyerName: "Buyer",
    orderId: 12345678,
    isBuy: false,
    comments: [comment("Store", "<b>Previous</b>", -1000), comment("Buyer", "What next?")],
  };
}

function fixture(responses, saved = cookie()) {
  const calls = [];
  let time = now;
  const clock = () => time;
  const pause = async (ms) => {
    time += ms;
  };
  async function request(method, path, options, form) {
    calls.push({ method, path, options, form, time });
    const response = responses[calls.length - 1];
    if (response instanceof Error) throw response;
    if (!response) throw new Error("Unexpected call");
    return response;
  }
  const http = {
    get: (path, options) => request("GET", path, options),
    post: (path, form, options) => request("POST", path, options, form),
  };
  const api = connect(http, saved, { clock, pause });
  return { calls, http, clock, pause, run: (q) => run(q, api) };
}

test("Recent reads only inbox rows, skips system messages and filters by 14 days", async () => {
  const items = [
    item(42, { unRead: true }),
    item(41, { isFromSystem: true, unRead: true }),
    item(40, { isFromSystem: true }),
    item(39, { subject: "Login: hidden", sendTimeString: iso(-14 * 86400e3) }),
    item(38, { sendTimeString: iso(-14 * 86400e3 - 1) }),
  ];
  const f = fixture([ok({ count: items.length, items })]);
  const result = await f.run(recent);
  assert.equal(result.unreadNonOrder, 1);
  assert.equal(result.nextPage, null);
  assert.deepEqual(
    result.threads.map((t) => [t.thread, t.status, t.unread]),
    [
      [42, "buyer_last", true],
      [39, "seen", false],
    ],
  );
  assert.deepEqual(result.threads[0].last, { text: "Help & advice", at: iso() });
  assert.equal(result.threads[0].buyer, "Buyer");
  assert.doesNotMatch(JSON.stringify(result), /Login:/);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.method, "GET");
  assert.equal(call.path, url + "/Messages/inbox");
  assert.deepEqual(call.options.params, {
    pageIndex: 1,
    pageSize: 50,
    sortField: "sendTimeString",
    sortOrder: "desc",
  });
  assert.equal(call.options.headers.Origin, "https://member.playerauctions.com");
  assert.equal(call.options.headers.Referer, "https://member.playerauctions.com/");
  assert.equal(call.options.maxRedirects, 0);
});

function page(index, fields = {}) {
  return ok({
    count: 251,
    items: Array.from({ length: 50 }, (_, i) =>
      item(index * 50 - i, {
        sendTimeString: iso(-100 * 86400e3),
        ...fields[i],
      }),
    ),
  });
}

test("Unread skips empty pages, resumes with a page cursor and stops at 250 rows", async () => {
  const f = fixture([
    page(1, { 1: { unRead: true, isFromSystem: true } }),
    page(2, { 4: { unRead: true } }),
    page(3),
    page(4),
    page(5),
  ]);
  const first = await f.run(unread);
  assert.deepEqual(
    first.threads.map((t) => t.thread),
    [96],
  );
  assert.equal(first.unreadNonOrder, 1);
  assert.equal(first.nextPage, 3);
  const rest = await f.run({ ...unread, page: first.nextPage });
  assert.equal(rest.limited, true);
  assert.equal(rest.nextPage, null);
  assert.deepEqual(
    f.calls.map((c) => c.options.params.pageIndex),
    [1, 2, 3, 4, 5],
  );
  assert.ok(f.calls.every((c) => c.path === url + "/Messages/inbox"));
  await assert.rejects(f.run({ ...unread, page: 6 }), /invalid/);
});

test("sendTimeString needs an explicit offset and a real date on rows and comments", async () => {
  assert.equal(parseTime("2026-12-14T09:00:00+09:00"), now);
  assert.equal(parseTime("2026-12-13 18:30:00.250-05:30"), now + 250);
  for (const s of [
    "12/14/26",
    "2026-12-14 00:00:00",
    "2026-02-29T12:00:00Z",
    "2026-12-14T24:00:00Z",
    null,
  ])
    assert.throws(() => parseTime(s), /incomplete/);
  const bad = thread();
  bad.comments[0].sendTimeString = "yesterday";
  const f = fixture([
    ok({ count: 1, items: [item(1, { sendTimeString: "now" })] }),
    ok(bad),
    ok({ count: 3, items: [] }),
  ]);
  await assert.rejects(f.run(recent), /incomplete/);
  await assert.rejects(f.run(draft), /incomplete/);
  await assert.rejects(f.run(unread), /incomplete/);
});

test("PA's own zone-less times read as US Pacific, daylight saving included", async () => {
  const at = (s) => new Date(parseTime(s)).toISOString();
  assert.equal(parseTime("Dec-13-2026 04:00:00 PM"), now);
  assert.equal(at("Dec-14-2026 12:00:00 AM"), "2026-12-14T08:00:00.000Z");
  assert.equal(at("Dec-14-2026 12:30:05 PM"), "2026-12-14T20:30:05.000Z");
  assert.equal(at("Jul-01-2026 05:00:00 PM"), "2026-07-02T00:00:00.000Z");
  assert.equal(at("Mar-08-2026 03:30:00 AM"), "2026-03-08T10:30:00.000Z");
  assert.equal(at("Mar-07-2026 11:30:00 PM"), "2026-03-08T07:30:00.000Z");
  assert.equal(at("Nov-01-2026 12:30:00 AM"), "2026-11-01T07:30:00.000Z");
  for (const s of [
    "Feb-29-2026 01:00:00 PM",
    "Dec-14-2026 13:00:00 PM",
    "Dec-14-2026 00:00:00 AM",
    "Dez-14-2026 01:00:00 PM",
    "Dec-14-2026 01:00:00",
    "dec-14-2026 01:00:00 PM",
  ])
    assert.throws(() => parseTime(s), /incomplete/, s);
  const paTime = "Dec-13-2026 03:59:00 PM";
  const live = thread();
  live.comments = live.comments.map((c) => ({ ...c, sendTimeString: paTime }));
  const f = fixture([ok({ count: 1, items: [item(1, { sendTimeString: paTime })] }), ok(live)]);
  assert.equal((await f.run(recent)).threads[0].last.at, "2026-12-13T23:59:00.000Z");
  assert.equal((await f.run(open)).threads[0].messages[0].at, "2026-12-13T23:59:00.000Z");
});

test("a pre-sale offer question opens without an order; an order thread must name one", async () => {
  const offer = { ...thread(), objectIdType: "offer", orderId: 0 };
  const f = fixture([
    ok(offer),
    ok({ ...offer, orderId: null }),
    ok({ ...thread(), objectIdType: "order", orderId: 0 }),
    ok({ ...thread(), objectIdType: "Order", orderId: null }),
  ]);
  assert.equal((await f.run(open)).threads[0].order, null);
  assert.equal((await f.run(open)).threads[0].order, null);
  await assert.rejects(f.run(open), /incomplete/);
  await assert.rejects(f.run(open), /incomplete/);
});

test("missing, malformed, expired and nearly expired access JWTs never reach HTTP", async () => {
  assert.deepEqual(tokenExpiry(cookie()), { access: now + 600000, refresh: now + 86400e3 });
  for (const saved of ["", "Production_access_token=a.b.c", cookie(now - 1000), cookie(now + 30000)]) {
    const f = fixture([], saved);
    await assert.rejects(f.run(recent), /stale/);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture([page(1), page(2), page(3)], cookie(now + 31000));
  await assert.rejects(f.run(unread), /stale/);
  assert.equal(f.calls.length, 3);
});

test("401 returns stale from the stored cookie with no retry, refresh or settings write", async (t) => {
  const settings = require("../utils/settings");
  const box = require("../utils/secretBox");
  const saved = { marketplaces: { playerauctions: { cookie: "encrypted" } } };
  t.mock.method(settings, "loadSettings", () => saved);
  const decrypt = t.mock.method(box, "decrypt", (s) => (s === "encrypted" ? cookie() : ""));
  const save = t.mock.method(settings, "saveSettings", () => assert.fail());
  const update = t.mock.method(settings, "updateSettings", () => assert.fail());
  const error = failure(401, "private");
  error.response.headers = { "set-cookie": ["Production_access_token=revoked"] };
  const f = fixture([error]);
  assert.deepEqual(await main(recent, f), { status: "stale" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, url + "/Messages/inbox");
  assert.equal(f.calls[0].options.headers.Cookie, cookie());
  assert.equal(decrypt.mock.callCount(), 1);
  assert.equal(save.mock.callCount() + update.mock.callCount(), 0);
  assert.equal(saved.marketplaces.playerauctions.cookie, "encrypted");
});

test("Cloudflare, suspension, refused envelopes and transport failures have controlled statuses", async () => {
  for (const [response, status] of [
    [failure(403, "<title>Just a moment...</title>"), "rate_limited"],
    [{ status: 200, data: "<html>Just a moment</html>" }, "rate_limited"],
    [failure(429), "rate_limited"],
    [failure(403), "auth"],
    [{ status: 200, data: { isSuccess: false, code: 6 } }, "auth"],
    [{ status: 200, data: { isSuccess: false, message: "private" } }, "unavailable"],
    [timeout, "timeout"],
    [failure(500), "unavailable"],
  ]) {
    const f = fixture([response]);
    await assert.rejects(f.run(recent), { message: status });
    assert.equal(f.calls.length, 1);
  }
});

test("PA account, chunked and code-shop deliveries never expose credentials in detail or preview", async () => {
  const { suppliedMessages } = require("../utils/playerauctionsFulfiller");
  const stock = require("../utils/suppliedStock");
  const accounts = Array.from({ length: 15 }, (_, i) => ({
    login: "fakeLogin" + i,
    password: "fakePassword" + i,
  }));
  const password = accounts.map((_, i) => i + 1 + ") Reward = fakeCodeValue" + i).join("\n");
  const codes = suppliedMessages(stock, [{ login: "bundle", password }], {
    deliveryTemplate: "Items\n{password}",
  });
  assert.ok(codes.length > 1);
  const raw = [
    ...deliveryMessages(accounts[0]),
    ...deliveryMessages(accounts.slice(0, 2), { kind: "unclaimed" }),
    ...deliveryMessages(accounts, { kind: "farm", days: 14 }),
    ...codes,
  ];
  assert.match(raw.join("\n"), /fakeLogin0 \/ fakePassword0/);
  assert.match(raw.join("\n"), /Reward = fakeCodeValue14/);
  const data = thread();
  data.comments.unshift(...raw.map((s) => comment("Store", s.replace(/\n/g, "<br />"), -2000)));
  const f = fixture([ok(data), ok(data)]);
  for (const q of [open, draft]) {
    const result = await f.run(q);
    assert.doesNotMatch(JSON.stringify(result), /fakeLogin|fakePassword|fakeCodeValue/);
    assert.ok(result.threads[0].messages.some((m) => m.text === "[private details hidden]"));
  }
  for (const s of [
    "<b>Login</b>&#58; private",
    "Code: private",
    "1) x &#61; private",
    "Bearer private",
    "Пароль: private",
  ])
    assert.equal(safeText(s), "[private details hidden]");
  assert.equal(
    safeText("<p>Hello &amp; help<br/>a@example.org https://example.org/secret</p>"),
    "Hello & help [email] [link]",
  );
  assert.equal(safeText("Not on my battle.net account yet"), "Not on my battle.net account yet");
});

test("detail and preview validate recipients, per-thread limits and the latest seller text", async () => {
  const other = { ...thread(), isBuy: true };
  const f = fixture([
    ok(thread()),
    ok(other),
    ok(thread()),
    ok(other),
    ok(thread()),
    ok({ ...thread(), isFromSystem: true }),
  ]);
  assert.equal((await f.run(open)).threads[0].replyLimit, 1000);
  assert.equal((await f.run(open)).threads[0].replyLimit, 300);
  assert.equal((await f.run({ ...draft, reply: "x".repeat(1000) })).status, "preview");
  await assert.rejects(f.run({ ...draft, reply: "x".repeat(301) }), /too_long/);
  await assert.rejects(f.run({ ...draft, reply: "Previous" }), /duplicate/);
  await assert.rejects(f.run(draft), /cannot_reply/);
  assert.ok(f.calls.every((c) => c.method === "GET"));
});

test("invalid destination, empty text, contact details and unreviewed writes stop before HTTP", async () => {
  const f = fixture([]);
  for (const q of [
    { ...draft, reply: " " },
    { ...draft, thread: 0 },
    { ...draft, send: "yes" },
    { ...open, send: "a".repeat(20) },
  ])
    await assert.rejects(f.run(q), /invalid/);
  for (const text of [
    "example.com",
    "https://example.org",
    "name@example.org",
    "Discord: test",
    "@user",
    "+1 (222) 333-4444",
  ])
    await assert.rejects(f.run({ ...draft, reply: text }), /contact_details/);
  await assert.rejects(f.run({ ...draft, reply: "x".repeat(1001) }), /too_long/);
  assert.equal(f.calls.length, 0);
});

test("preview binds the seller, order, count, last comment and reply before any POST", async () => {
  const original = thread();
  const changes = [
    { sellerName: "Other" },
    { orderId: 123 },
    { comments: original.comments.slice(1) },
    ...[{ content: "Changed" }, { memberName: "Store" }, { sendTimeString: iso(5) }].map((fields) => ({
      comments: [original.comments[0], { ...original.comments[1], ...fields }],
    })),
  ];
  const f = fixture([ok(original), ok(original), ...changes.map((c) => ok({ ...original, ...c }))]);
  const { preview } = await f.run(draft);
  assert.match(preview, /^[a-f0-9]{20}$/);
  await assert.rejects(f.run({ ...draft, reply: "Other", send: preview }), /changed/);
  for (let i = 0; i < changes.length; i++)
    await assert.rejects(f.run({ ...draft, send: preview }), /changed/);
  assert.ok(f.calls.every((c) => c.method === "GET"));
});

test("only explicit Send posts multipart id and content once, then reads back a new seller reply", async () => {
  const after = thread();
  after.comments.push(receipt());
  const f = fixture([ok(thread()), ok(thread()), ok(thread()), ok(null), ok(after)]);
  const call = createInbox({ worker: (_, q) => f.run(q), clock: f.clock });
  const action = (name, input = {}) => call("playerauctions", name, { thread: "42", ...input }, "one");
  const { revision } = await action("thread");
  const { ticket } = await action("preview", { revision, reply });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(await action("send", { ticket, reply }), { sent: true, at: iso(1000) });
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["GET", "GET", "GET", "POST", "GET"],
  );
  for (const [i, c] of f.calls.entries()) {
    assert.equal(c.options.headers.Cookie, cookie());
    assert.equal(c.options.maxRedirects, 0);
    if (i) assert.ok(c.time - f.calls[i - 1].time >= 300);
    if (c.method === "GET") {
      assert.equal(c.path, url + "/messages/detail");
      assert.deepEqual(c.options.params, { id: 42, isFromSystem: false });
    } else {
      assert.equal(c.path, url + "/messages/reply");
      assert.ok(c.form instanceof globalThis.FormData);
      assert.deepEqual(
        [...c.form],
        [
          ["id", "42"],
          ["content", reply],
        ],
      );
    }
  }
});

test("a refused or uncertain POST is never retried", async () => {
  for (const [response, message] of [
    [timeout, "unconfirmed"],
    [failure(502), "unconfirmed"],
    [{ status: 200, data: {} }, "unconfirmed"],
    [{ status: 200, data: { isSuccess: false, code: 6 } }, "auth"],
    [{ status: 200, data: { isSuccess: false, code: 400 } }, "unavailable"],
  ]) {
    const f = fixture([ok(thread()), ok(thread()), response]);
    const { preview } = await f.run(draft);
    await assert.rejects(f.run({ ...draft, send: preview }), { message });
    assert.deepEqual(
      f.calls.map((c) => c.method),
      ["GET", "GET", "POST"],
    );
  }
});

test("missing, ambiguous, edited, wrong-author or inaccessible read-back stays unconfirmed", async () => {
  const data = thread();
  const after = (...extra) => ok({ ...data, comments: [...data.comments, ...extra] });
  for (const result of [
    after(),
    after(receipt(), receipt()),
    after({ ...receipt(), content: reply + " " }),
    after({ ...receipt(), memberName: "Buyer" }),
    ok({ ...data, comments: [receipt()] }),
    ok({ ...data, orderId: 999, comments: [...data.comments, receipt()] }),
    ok({ ...data, comments: [data.comments[0], comment("Buyer", "edited"), receipt()] }),
    failure(401),
    timeout,
  ]) {
    const f = fixture([ok(data), ok(data), ok(null), result]);
    const { preview } = await f.run(draft);
    await assert.rejects(f.run({ ...draft, send: preview }), /unconfirmed/);
    assert.deepEqual(
      f.calls.map((c) => c.method),
      ["GET", "GET", "POST", "GET"],
    );
  }
});
