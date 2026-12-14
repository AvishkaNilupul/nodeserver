const test = require("node:test");
const assert = require("node:assert/strict");
const { generateSync } = require("otplib");
const { connect, main, run, parseTime, safeText } = require("../scripts/gameflip-inbox");
const { createInbox } = require("../utils/marketInbox");

const now = Date.parse("2026-12-14T00:00:00Z");
const iso = (delta = 0) => new Date(now + delta).toISOString();
const day = 86400e3;
const id = (n) => "50a27fe4-81c5-410d-8763-" + String(n).padStart(12, "0");
const seller = "us-east-1:" + id(7);
const buyer = "us-east-1:" + id(8);
const keys = { apiKey: "mock", apiSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP" };
const recent = { days: 14 };
const open = { ...recent, thread: id(1) };
const reply = "Thanks!\nTry again.";
const draft = { ...open, reply };
const root = "https://production-gameflip.fingershock.com/api/v1/exchange/";
const sale = (n = 1, fields) => ({
  id: id(n),
  buyer,
  seller,
  buyer_name: "Buyer",
  name: "Rewards",
  status: "complete",
  created: iso(-16 * day),
  updated: iso(-n * 1000),
  ...fields,
});
const message = (fields) => ({ id: "m2", owner: buyer, text: "Help?", created: iso(), ...fields });
const before = [message(), message({ id: "m1", owner: seller, text: "Previous", created: iso(-1000) })];
const receipt = message({ id: "m3", owner: seller, text: reply, created: iso(1000) });
const ok = (data, next_page) => ({ status: 200, data: { status: "SUCCESS", data, next_page } });
const failure = (status) =>
  Object.assign(new Error("private"), {
    response: { status, data: { error: { message: "private" } } },
  });
const timeout = Object.assign(new Error("private"), { code: "ETIMEDOUT" });

function fixture(t, responses, saved = keys, expectedBody = { text: reply }) {
  let time = now;
  const calls = [];
  function request(method, url, options, body) {
    calls.push({ method, url, options, body, time });
    const response = responses[calls.length - 1];
    if (response instanceof Error) throw response;
    return response;
  }
  // Check outside the adapter's error boundary, including calls made on
  // failure paths. No swallowed assertion can look like a network error.
  t.after(() => {
    assert.ok(calls.length <= responses.length);
    for (const { method, url, options, body } of calls) {
      assert.ok(url.startsWith(root));
      const path = url.slice(root.length);
      const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
      if (method === "GET") {
        assert.ok(
          path === "as_seller?limit=50" || new RegExp("^" + uuid + "(/message\\?limit=20)?$").test(path),
        );
        assert.equal(body, undefined);
      } else {
        assert.equal(method, "POST");
        assert.equal(path, id(1) + "/message");
        assert.deepEqual(body, expectedBody);
      }
      assert.equal(options.maxRedirects, 0);
      assert.equal(options.params, undefined);
    }
  });
  const http = {
    get: (url, options) => request("GET", url, options),
    post: (url, body, options) => request("POST", url, options, body),
  };
  const clock = () => time;
  const pause = async (ms) => {
    time += ms;
  };
  const api = connect(http, saved, { clock });
  return { http, calls, clock, pause, run: (q) => run(q, api) };
}

test("list opens only the newest three active sales and ignores next_page URLs", async (t) => {
  const page = [
    sale(9, { updated: iso(-14 * day - 1) }),
    sale(4),
    sale(2),
    sale(1, { unread: true }),
    sale(3),
  ];
  const f = fixture(t, [ok(page, "https://other.invalid/"), ok(before), ok([before[1]]), ok([])]);
  const result = await f.run(recent);
  assert.equal(result.limited, true);
  assert.equal(result.checkedAt, iso());
  assert.deepEqual(
    f.calls.map((c) => c.url.slice(root.length)),
    ["as_seller?limit=50", ...[1, 2, 3].map((n) => id(n) + "/message?limit=20")],
  );
  assert.deepEqual(
    result.threads.map((r) => [r.thread, r.status, r.unread]),
    [
      [id(1), "buyer_last", true],
      [id(2), "seller_last", false],
    ],
  );
  const first = result.threads[0];
  assert.equal(first.order, id(1));
  assert.equal(first.buyer, "Buyer");
  assert.equal(first.subject, "Rewards · complete");
  assert.deepEqual(first.last, { who: "buyer", at: iso(), text: "Help?" });
  assert.equal(first.messages, undefined);
});

test("creation fallback includes the cutoff, and buyer last alone never implies unread", async (t) => {
  const row = sale(1, { created: iso(-14 * day), updated: undefined });
  const f = fixture(t, [ok([sale(2, { updated: iso(-15 * day) }), row]), ok(before), ok([row])]);
  const result = await f.run(recent);
  assert.equal(result.threads.length, 1);
  assert.equal(result.limited, false);
  assert.deepEqual((await f.run({ ...recent, unread: true })).threads, []);
  assert.equal(f.calls.length, 3);
});

test("only real ISO instants with offsets are accepted on exchanges and messages", async (t) => {
  assert.equal(parseTime("2026-12-14T09:00:00+09:00"), now);
  for (const bad of ["now", "2026-02-29T00:00:00Z", "2026-12-14 00:00:00Z", "2026-12-14T00:00:00", null])
    assert.throws(() => parseTime(bad), /incomplete/);
  const f = fixture(t, [
    ok([sale(1, { updated: "yesterday" })]),
    ok(sale()),
    ok([message({ created: "soon" })]),
  ]);
  await assert.rejects(f.run(recent), /incomplete/);
  await assert.rejects(f.run(open), /incomplete/);
});

test("auth loads both saved fields and signs each request at its own time", async (t) => {
  const settings = require("../utils/settings");
  const box = require("../utils/secretBox");
  const stored = { apiKey: "encrypted-key", apiSecret: "encrypted-secret" };
  t.mock.method(settings, "loadSettings", () => ({ marketplaces: { gameflip: stored } }));
  const decrypt = t.mock.method(box, "decrypt", (s) =>
    s === stored.apiKey ? keys.apiKey : keys.apiSecret,
  );
  const f = fixture(t, [ok([]), failure(403)]);
  assert.equal((await main(recent, f)).status, "ok");
  await f.pause(30000);
  assert.deepEqual(await main(recent, f), { status: "auth" });
  assert.equal(decrypt.mock.callCount(), 4);
  for (const c of f.calls) {
    const code = generateSync({ secret: keys.apiSecret, epoch: c.time / 1000 });
    assert.equal(c.options.headers.Authorization, "GFAPI mock:" + code);
  }
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[0].options.headers.Authorization, f.calls[1].options.headers.Authorization);
});

test("missing keys never call HTTP and auth or throttling aborts the list immediately", async (t) => {
  for (const saved of [{}, { ...keys, apiSecret: "" }, { ...keys, apiKey: "" }])
    await assert.rejects(fixture(t, [], saved).run(recent), /auth/);
  for (const code of [401, 403, 429]) {
    const f = fixture(t, [ok([sale(), sale(2)]), failure(code)]);
    await assert.rejects(f.run(recent), { message: code === 429 ? "rate_limited" : "auth" });
    assert.equal(f.calls.length, 2);
  }
});

test("real delivery formatting, redemption codes, system messages and media stay masked", async (t) => {
  const { gameflipDeliveryCode } = require("../utils/gameflipFulfiller");
  const text = gameflipDeliveryCode("fakeLogin", "fakePassword");
  assert.match(text, /TWITCH DROP ACCOUNT\n\nLogin: fakeLogin\nPassword: fakePassword/);
  const messages = [
    message({ id: "d", owner: seller, text, created: iso(-1) }),
    message({ id: "s", type: "system", text: "Code: fakeToken", created: iso(-2) }),
    message({ id: "p", text: null, media_id: "fakeMedia", created: iso(-3) }),
  ];
  const page = ok([...messages, message()], "ignored");
  const f = fixture(t, [ok([sale()]), ok(messages), ok(sale()), page, ok(sale()), page]);
  for (const q of [recent, open, draft]) {
    const result = await f.run(q);
    assert.doesNotMatch(JSON.stringify(result), /fakeLogin|fakePassword|fakeToken|fakeMedia/);
    const thread = result.threads[0];
    if (q === recent) assert.equal(thread.last.text, "[private details hidden]");
    else {
      assert.equal(thread.historyLimitReached, true);
      assert.equal(thread.messages[0].text, "[attachment]");
      assert.equal(thread.messages[1].who, "system");
      assert.equal(thread.messages[2].text, "[private details hidden]");
    }
  }
  for (const raw of [
    "1) Reward = fakeValue",
    "login&#58; fakeValue",
    "ABCD-EFGH-1234",
    "Bearer abc",
    "123456",
    "Пароль: secret",
  ])
    assert.equal(safeText(raw), "[private details hidden]");
  assert.equal(safeText("Hi a@example.org https://example.org/private"), "Hi [email] [link]");
});

test("invalid destinations, missing approval, blank, long and contact replies fail before HTTP", async (t) => {
  const f = fixture(t, []);
  for (const q of [
    { ...draft, thread: "../listing" },
    { ...draft, reply: " \t " },
    { ...draft, send: "a".repeat(20) },
    { ...open, send: "b".repeat(20), exchange: sale() },
    { ...draft, exchange: sale() },
  ])
    await assert.rejects(f.run(q), /invalid/);
  for (const text of [
    "abc@example.org",
    "example.com",
    "https://x.com",
    "Discord: me",
    "@buyer",
    "+1 (234) 567-8910",
    "Ｔｅｌｅｇｒａｍ",
  ])
    await assert.rejects(f.run({ ...draft, reply: text }), /contact_details/);
  await assert.rejects(f.run({ ...draft, reply: "x".repeat(1001) }), /too_long/);
  assert.equal(f.calls.length, 0);
});

test("preview checks exchange, participant, audience and the most recent seller text", async (t) => {
  for (const [order, rows, reason] of [
    [sale(2), before, "incomplete"],
    [sale(), [message({ owner: "other" })], "cannot_reply"],
    [sale(), [message({ audience: "support" })], "cannot_reply"],
    [sale(), [message({ sender: seller })], "incomplete"],
    [sale(), [message({ message: "conflicting" })], "incomplete"],
    [sale(), [message({ text: undefined, message: "Hi" }), before[1]], "cannot_reply"],
    [sale(), [message({ exchange_id: id(2) })], "incomplete"],
    [sale(), [message(), message()], "incomplete"],
    [sale(), before, "duplicate"],
  ]) {
    const f = fixture(t, [ok(order), ok(rows)]);
    const input = reason === "duplicate" ? { ...draft, reply: "Previous" } : draft;
    await assert.rejects(f.run(input), { message: reason });
  }
  const f = fixture(t, [ok(sale()), ok(before)]);
  const result = await f.run({ ...draft, reply: "x".repeat(1000) });
  assert.equal(result.status, "preview");
  assert.equal(result.threads[0].replyLimit, 1000);
  assert.match(result.preview, /^[a-f0-9]{20}$/);
});

async function review(f) {
  const { preview, exchange } = await f.run(draft);
  return { ...draft, send: preview, exchange };
}

test("a consistent sender and message schema uses a single message field with no audience", async (t) => {
  const row = message({ owner: undefined, sender: buyer, text: undefined, message: "Help?" });
  const added = { ...row, id: "new", sender: seller, message: reply, created: iso(1) };
  const f = fixture(t, [ok(sale()), ok([row]), ok([row]), ok(null), ok([added, row])], keys, {
    message: reply,
  });
  assert.equal((await f.run(await review(f))).status, "sent");
  assert.equal(f.calls.length, 5);
});

test("changing seller, exchange, latest message or reply invalidates approval before POST", async (t) => {
  for (const change of [{ id: "new" }, { created: iso(1) }, { text: "Changed" }]) {
    const f = fixture(t, [ok(sale()), ok(before), ok([message(change), before[1]])]);
    await assert.rejects(f.run(await review(f)), /changed/);
    assert.ok(f.calls.every((c) => c.method === "GET"));
  }
  for (const change of [{ seller: "other" }, { id: id(2) }, {}]) {
    const f = fixture(t, [ok(sale()), ok(before), ok(before)]);
    const q = await review(f);
    Object.assign(q.exchange, change);
    if (change.id) q.thread = change.id;
    if (!Object.keys(change).length) q.reply = "New reply";
    await assert.rejects(f.run(q), /changed/);
    assert.ok(f.calls.every((c) => c.method === "GET"));
  }
});

test("explicit ticket send rechecks history, posts text once and returns the verified thread", async (t) => {
  const f = fixture(t, [
    ok(sale()),
    ok(before),
    ok(sale()),
    ok(before),
    ok(before),
    ok(receipt),
    ok([receipt, ...before]),
  ]);
  const handle = createInbox({ ...f, worker: (_, q) => f.run(q) });
  const call = (action, input = {}) =>
    handle("gameflip", action, { thread: open.thread, ...input }, "one");
  const { revision, replyLimit } = await call("thread");
  assert.equal(replyLimit, 1000);
  const grant = await call("preview", { revision, reply });
  assert.equal(grant.exchange, undefined);
  assert.equal(f.calls.length, 4);
  const send = () => call("send", { reply, ticket: grant.ticket });
  const result = await send();
  assert.equal(result.sent, true);
  assert.equal(result.at, iso(1000));
  assert.equal(result.thread.last.text, reply.replace("\n", " "));
  assert.notEqual(result.thread.revision, revision);
  assert.doesNotMatch(JSON.stringify(result), /us-east-1/);
  await assert.rejects(send(), { code: "changed" });
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["GET", "GET", "GET", "GET", "GET", "POST", "GET"],
  );
  assert.deepEqual(
    f.calls.slice(-3).map((c) => c.url.slice(root.length)),
    [id(1) + "/message?limit=20", id(1) + "/message", id(1) + "/message?limit=20"],
  );
});

test("missing, repeated, altered, wrong-author or uncertain receipts cannot confirm a send", async (t) => {
  for (const after of [
    ok(before),
    ok([receipt]),
    ok([receipt, { ...receipt, id: "m4" }, ...before]),
    ok([{ ...receipt, text: reply + " " }, ...before]),
    ok([{ ...receipt, owner: buyer }, ...before]),
    ok([{ ...receipt, created: "bad" }, ...before]),
    ok([{ ...receipt, id: "m1" }, before[0]]),
    ok([receipt, message({ text: "edited" })]),
    timeout,
  ]) {
    const f = fixture(t, [ok(sale()), ok(before), ok(before), ok(null), after]);
    await assert.rejects(f.run(await review(f)), /unconfirmed/);
    assert.deepEqual(
      f.calls.map((c) => c.method),
      ["GET", "GET", "GET", "POST", "GET"],
    );
  }
});

test("429 at any stage of send stops immediately, and ambiguous POSTs are never retried", async (t) => {
  for (const [responses, reason] of [
    [[failure(429)], "rate_limited"],
    [[ok(before), failure(429)], "rate_limited"],
    [[ok(before), ok(null), failure(429)], "rate_limited"],
    [[ok(before), failure(401)], "auth"],
    [[ok(before), failure(403)], "auth"],
    [[ok(before), timeout], "unconfirmed"],
    [[ok(before), failure(502)], "unconfirmed"],
  ]) {
    const f = fixture(t, [ok(sale()), ok(before), ...responses]);
    await assert.rejects(f.run(await review(f)), { message: reason });
    assert.equal(f.calls.length, 2 + responses.length);
    assert.ok(f.calls.filter((c) => c.method === "POST").length <= 1);
  }
});
