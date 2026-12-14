const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { IncomingMessage, ServerResponse } = require("node:http");
const { PassThrough } = require("node:stream");
const express = require("express");
const { createRouter } = require("../routes/marketInboxRoutes");
const { createInbox, queryFor, InboxError } = require("../utils/marketInbox");
const { g2g } = require("../scripts/market-inbox-worker");

const thread = "a".repeat(16);
const reply = "Here is the next step.";
function fixture() {
  let now = Date.now(),
    count = 0;
  const sends = [];
  const messages = [{ id: "10", who: "buyer", text: "How?", at: new Date(now).toISOString() }];
  const call = createInbox({
    clock: () => now,
    worker: async (market, q) => {
      count++;
      if (q.send) {
        sends.push(q);
        return { status: "sent", at: new Date(now).toISOString() };
      }
      const t = {
        thread,
        last: messages.at(-1),
        buyer: "Sample",
        privateValue: "secret",
        ...(q.thread ? { messages } : {}),
      };
      return { status: q.reply ? "preview" : "ok", threads: [t], preview: "7".repeat(20) };
    },
  });
  const read = () => call("g2g", "thread", { thread }, "one");
  const review = async () =>
    call("g2g", "preview", { thread, reply, revision: (await read()).revision }, "one");
  return { call, read, review, sends, messages, count: () => count, advance: (ms) => (now += ms) };
}

test("only valid platform, scope and bounded reply data reach a worker", () => {
  assert.deepEqual(queryFor("eldorado", "list", { cursor: 123, unread: true }), {
    before: 123,
    days: 90,
    unread: true,
  });
  assert.deepEqual(queryFor("ggsel", "list", { unread: true }), { days: null, page: 1, unread: true });
  assert.deepEqual(queryFor("ggsel", "thread", { thread: "123" }), { days: 14, page: 1, order: 123 });
  assert.deepEqual(queryFor("playerauctions", "list", {}), { days: 14, page: 1 });
  assert.deepEqual(queryFor("playerauctions", "list", { unread: true, cursor: 5 }), {
    days: null,
    page: 5,
    unread: true,
  });
  assert.deepEqual(queryFor("playerauctions", "thread", { thread: "123" }), {
    days: 14,
    page: 1,
    thread: 123,
  });
  for (const args of [
    ["constructor", "list", {}],
    ["ggsel", "__proto__", {}],
    ["g2g", "list", { send: "yes" }],
    ["ggsel", "list", { cursor: 26 }],
    ["ggsel", "thread", { thread: "01" }],
    ["playerauctions", "list", { cursor: 6 }],
    ["playerauctions", "list", { cursor: 1.5 }],
    ["playerauctions", "thread", { thread: "01" }],
    ["playerauctions", "thread", { thread: "1e3" }],
    ["playerauctions", "thread", { thread: "123", isFromSystem: true }],
    ["g2g", "list", []],
    ["eldorado", "thread", { thread: "../test" }],
    ["g2g", "thread", { thread, reply }],
    ...["", "  ", "a".repeat(2001), "bad\u202e", "bad\0"].map((r) => [
      "g2g",
      "preview",
      { thread, reply: r, revision: "a".repeat(64) },
    ]),
  ])
    assert.throws(() => queryFor(...args), { code: "invalid" });
});

test("PlayerAuctions detail invalidates unread lists and binds review to masked history", async () => {
  const market = "playerauctions";
  let lists = 0,
    sends = 0,
    historyHash = "a";
  const call = createInbox({
    worker: async (m, q) => {
      assert.equal(m, market);
      if (!q.thread) {
        lists++;
        return { status: "ok", threads: [], nextPage: 3, unreadNonOrder: 2 };
      }
      assert.equal(q.thread, 123);
      if (q.send) {
        assert.equal(q.send, "f".repeat(20));
        sends++;
        return { status: "sent" };
      }
      const messages = [{ who: "seller", text: "[private details hidden]" }];
      return {
        status: q.reply ? "preview" : "ok",
        preview: "f".repeat(20),
        threads: [{ thread: 123, replyLimit: 300, messages, historyHash }],
      };
    },
  });
  const thread = "123";
  const list = () => call(market, "list", { unread: true }, "one");
  assert.equal((await list()).cursor, 3);
  assert.equal((await list()).unreadNonOrder, 2);
  assert.equal(lists, 1);
  const opened = await call(market, "thread", { thread }, "one");
  assert.equal(opened.replyLimit, 300);
  assert.equal(opened.historyHash, undefined);
  await list();
  assert.equal(lists, 2);
  const review = () => call(market, "preview", { thread, reply, revision: opened.revision }, "one");
  historyHash = "b";
  await assert.rejects(review(), { code: "changed" });
  historyHash = "a";
  const { ticket } = await review();
  const send = () => call(market, "send", { thread, reply, ticket }, "one");
  assert.equal(sends, 0);
  assert.equal((await send()).sent, true);
  await assert.rejects(send(), { code: "changed" });
  assert.equal(sends, 1);
  assert.match(new InboxError("too_long").message, /shorten/i);
});

test("concurrent list requests coalesce, expire, hide worker fields and invalidate on send", async () => {
  const f = fixture();
  const list = () => f.call("g2g", "list", {}, "one");
  const results = await Promise.all([list(), list(), list()]);
  assert.equal(f.count(), 1);
  assert.equal(results[0].threads[0].privateValue, undefined);
  await list();
  assert.equal(f.count(), 1);
  f.advance(25001);
  await list();
  assert.equal(f.count(), 2);
  const { ticket } = await f.review();
  await f.call("g2g", "send", { thread, reply, ticket }, "one");
  await list();
  assert.equal(f.count(), 6);
});

test("approval binds admin session, platform, thread and text, and is spent before dispatch", async () => {
  const { call, review, sends } = fixture();
  const { ticket } = await review();
  const { ticket: other } = await review();
  const body = { thread, reply, ticket };
  await assert.rejects(call("g2g", "send", body, "other"), { code: "changed" });
  await assert.rejects(call("ggsel", "send", { ...body, thread: "123" }, "one"), { code: "changed" });
  await assert.rejects(call("g2g", "send", { ...body, thread: "b".repeat(16) }, "one"), {
    code: "changed",
  });
  await assert.rejects(call("g2g", "send", { ...body, reply: "changed" }, "one"), { code: "changed" });
  assert.equal(sends.length, 0);
  const first = call("g2g", "send", body, "one");
  await assert.rejects(call("g2g", "send", body, "one"), { code: "changed" });
  assert.equal((await first).sent, true);
  await assert.rejects(call("g2g", "send", { ...body, ticket: other }, "one"), { code: "changed" });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].send, "7".repeat(20));
});

test("a changed conversation or expired review requires a new preview", async () => {
  const f = fixture();
  const { revision } = await f.read();
  f.messages.push({ ...f.messages[0], id: "11" });
  await assert.rejects(f.call("g2g", "preview", { thread, revision, reply }, "one"), {
    code: "changed",
  });
  const { ticket } = await f.review();
  f.advance(120001);
  await assert.rejects(f.call("g2g", "send", { thread, reply, ticket }, "one"), { code: "changed" });
  assert.equal(f.sends.length, 0);
});
test("an unavailable source cannot look like an empty inbox or expose the error", async () => {
  const call = createInbox({ worker: async () => ({ status: "private system error" }) });
  await assert.rejects(call("ggsel", "list", {}, "session"), new InboxError("unavailable"));
});

test("HTML and JSON use the admin session and 2FA, protect origin and disable caching", async (t) => {
  const settings = require("../utils/settings");
  t.mock.method(settings, "getRequire2fa", () => true);
  const app = express();
  let admin;
  app.use(express.json(), (req, res, next) => {
    req.session = { admin };
    req.sessionID = "one";
    next();
  });
  app.use(createRouter(fixture().call));
  // Exercise Express (including sendFile) entirely in memory, without a listener.
  const root = "http://inbox.test";
  async function request(url, headers, body) {
    const socket = new PassThrough();
    const req = new IncomingMessage(socket);
    req.method = body ? "POST" : "GET";
    req.url = url;
    req.headers = { host: "inbox.test", ...headers };
    if (body) {
      req.headers["content-length"] = String(Buffer.byteLength(body));
      req.push(body);
    }
    req.push(null);
    req.complete = true;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const done = once(res, "finish");
    app(req, res);
    await done;
    const data = socket.read().toString().split("\r\n\r\n")[1];
    return { status: res.statusCode, headers: res.getHeaders(), json: () => JSON.parse(data) };
  }
  const read = (headers = {}) =>
    request(
      "/market-inbox/g2g/list",
      {
        "content-type": "application/json",
        "x-market-inbox": "1",
        origin: root,
        ...headers,
      },
      JSON.stringify({ input: {} }),
    );
  const page = () => request("/market-inbox.html", { accept: "text/html" });
  assert.equal((await page()).status, 302);
  assert.equal((await read()).status, 401);
  admin = { role: "admin", tfa: true };
  assert.equal((await read()).status, 403);
  assert.equal((await page()).status, 302);
  admin = { role: "superadmin" };
  assert.equal((await read().then((r) => r.json())).code, "enroll_2fa");
  admin.tfa = true;
  assert.equal((await read({ origin: "https://other.example" })).status, 403);
  assert.equal((await read({ "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await read({ "x-market-inbox": "" })).status, 403);
  for (const r of [await page(), await read()]) {
    assert.equal(r.status, 200);
    assert.match(r.headers["cache-control"], /no-store/);
  }
});

function sendbird() {
  const me = { userId: "seller" },
    peer = { userId: "buyer", nickname: "Demo" };
  const last = { messageId: 11, createdAt: Date.now(), message: "Question", sender: peer };
  const history = [last],
    sent = [];
  const channel = {
    memberCount: 2,
    members: [me, peer],
    customType: "dm",
    url: "private",
    unreadMessageCount: 1,
    lastMessage: last,
    createPreviousMessageListQuery: () => ({ load: async () => history.slice() }),
  };
  const group = {
    ...channel,
    isSuper: true,
    url: "group",
    createPreviousMessageListQuery: () => assert.fail("group read"),
  };
  let logins = 0,
    disconnects = 0;
  const reader = {
    ...require("../utils/g2gInbox"),
    openG2gInbox: async () => {
      logins++;
      return {
        sellerId: me.userId,
        sb: {
          groupChannel: {
            createMyGroupChannelListQuery: () => ({ next: async () => [group, channel] }),
            getChannel: async (url) => {
              assert.equal(url, channel.url);
              return channel;
            },
          },
          disconnect: async () => {
            disconnects++;
          },
        },
      };
    },
  };
  const chat = {
    ...require("../utils/g2gChat"),
    sendAndWait: async (c, body) => {
      assert.equal(c, channel);
      sent.push(body);
      return { messageId: 12 };
    },
  };
  return {
    run: (q) => g2g({ days: 14, ...q }, reader, chat),
    channel,
    last,
    history,
    sent,
    me,
    peer,
    connections: () => [logins, disconnects],
  };
}
test("G2G previews only the private DM, checks the latest edit, and verifies an independent receipt", async () => {
  const f = sendbird();
  const list = await f.run({ unread: true });
  assert.equal(list.threads.length, 1);
  const thread = list.threads[0].thread;
  const { preview } = await f.run({ thread, reply });
  assert.match(preview, /^[a-f0-9]{20}$/);
  assert.equal(f.sent.length, 0);
  f.last.updatedAt = Date.now();
  assert.equal((await f.run({ thread, reply, send: preview })).status, "changed");
  assert.equal(f.sent.length, 0);
  const fresh = await f.run({ thread, reply });
  const before = f.connections()[0];
  const original = f.channel.createPreviousMessageListQuery;
  f.channel.createPreviousMessageListQuery = () =>
    f.sent.length
      ? {
          load: async () => [
            ...f.history,
            { messageId: 12, sender: f.me, createdAt: Date.now(), message: reply },
          ],
        }
      : original();
  assert.equal((await f.run({ thread, reply, send: fresh.preview })).status, "sent");
  assert.deepEqual(f.connections(), [before + 2, before + 2]);
  assert.deepEqual(f.sent, [{ message: reply }]);
});
test("G2G refuses changed membership, matching previous replies and missing receipts", async () => {
  const f = sendbird();
  const { thread } = (await f.run({})).threads[0];
  const { preview } = await f.run({ thread, reply });
  f.channel.members = [f.me, { userId: "other" }];
  assert.equal((await f.run({ thread, reply, send: preview })).status, "changed");
  f.channel.members = [f.me, f.peer];
  assert.equal((await f.run({ thread, reply, send: preview })).status, "unconfirmed");
  f.last.sender = f.me;
  f.last.message = reply;
  assert.equal((await f.run({ thread, reply })).status, "duplicate");
  assert.deepEqual(f.sent, [{ message: reply }]);
});

test("a slow seller session does not block another marketplace or allow overlapping worker calls", async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const handle = createInbox({
    worker: async (market) => {
      calls.push(market);
      if (market === "g2g") await gate;
      return { status: "ok", threads: [] };
    },
  });
  const initial = handle("g2g", "list", {}, "one");
  const unread = handle("g2g", "list", { unread: true }, "one");
  await handle("ggsel", "list", {}, "one");
  assert.deepEqual(calls, ["g2g", "ggsel"]);
  release();
  await Promise.all([initial, unread]);
  assert.deepEqual(calls, ["g2g", "ggsel", "g2g"]);
});

const gameflipThread = "e1f01234-4678-4abc-9831-123456789abc";
test("Gameflip accepts only exchange UUIDs and rejects cursors and client-supplied participants", () => {
  const thread = gameflipThread;
  assert.deepEqual(queryFor("gameflip", "thread", { thread }), { thread, days: 14 });
  assert.deepEqual(queryFor("gameflip", "list", { unread: true }), { unread: true, days: 14 });
  for (const value of [
    "123",
    thread + "/message",
    thread.replace("-4abc", "-3abc"),
    thread.replace("-9831", "-7831"),
  ])
    assert.throws(() => queryFor("gameflip", "thread", { thread: value }), { code: "invalid" });
  assert.throws(() => queryFor("gameflip", "list", { cursor: 1 }), { code: "invalid" });
  assert.throws(
    () => queryFor("gameflip", "send", { thread, reply, ticket: "f".repeat(48), exchange: {} }),
    { code: "invalid" },
  );
  assert.throws(
    () =>
      queryFor("gameflip", "preview", {
        thread,
        reply: "x".repeat(1001),
        revision: "a".repeat(64),
      }),
    { code: "too_long" },
  );
});

test("Gameflip shares a 60 s list cache across filters and spaces workers 10 s after completion", async () => {
  let now = 0;
  const calls = [];
  const handle = createInbox({
    clock: () => now,
    pause: async (ms) => {
      now += ms;
    },
    worker: async (market, q) => {
      calls.push([market, now]);
      now += 200;
      if (market !== "gameflip") return { status: "ok", threads: [] };
      const t = { thread: gameflipThread, unread: true };
      if (q.thread) t.messages = [];
      return {
        status: "ok",
        threads: q.thread ? [t] : [t, { thread: gameflipThread.replace("e1f0", "f1f0"), unread: false }],
        limited: true,
      };
    },
  });
  const list = (unread = false) => handle("gameflip", "list", { unread }, "one");
  const open = () => handle("gameflip", "thread", { thread: gameflipThread }, "one");
  const [recent, unread] = await Promise.all([list(), list(true)]);
  assert.equal(recent.threads.length, 2);
  assert.equal(unread.threads.length, 1);
  assert.equal(unread.limited, true);
  assert.equal(recent.cursor, null);
  await handle("ggsel", "list", {}, "one");
  await open();
  await open();
  assert.deepEqual(calls, [
    ["gameflip", 0],
    ["ggsel", 200],
    ["gameflip", 10200],
    ["gameflip", 20400],
  ]);
  now = 60199;
  await list();
  assert.equal(calls.length, 4);
  now++;
  await list(true);
  assert.deepEqual(calls.at(-1), ["gameflip", 60200]);
});

test("Gameflip 429 stops queued work immediately without blocking other markets", async () => {
  const calls = [];
  let now = 0;
  const handle = createInbox({
    clock: () => now,
    pause: async () => assert.fail("must not sleep and retry"),
    worker: async (market) => {
      calls.push(market);
      return market === "gameflip" ? { status: "rate_limited" } : { status: "ok", threads: [] };
    },
  });
  const read = () => handle("gameflip", "thread", { thread: gameflipThread }, "one");
  await Promise.all([read(), read()].map((p) => assert.rejects(p, { code: "rate_limited" })));
  now = 59999;
  await assert.rejects(read(), { code: "rate_limited" });
  await handle("ggsel", "list", {}, "one");
  assert.deepEqual(calls, ["gameflip", "ggsel"]);
  now++;
  await assert.rejects(read(), { code: "rate_limited" });
  assert.deepEqual(calls, ["gameflip", "ggsel", "gameflip"]);
});
