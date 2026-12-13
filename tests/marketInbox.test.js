/* global fetch */
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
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
  for (const args of [
    ["constructor", "list", {}],
    ["ggsel", "__proto__", {}],
    ["g2g", "list", { send: "yes" }],
    ["ggsel", "list", { cursor: 26 }],
    ["ggsel", "thread", { thread: "01" }],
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
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const root = "http://127.0.0.1:" + server.address().port;
  const read = (headers = {}) =>
    fetch(root + "/market-inbox/g2g/list", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Market-Inbox": "1", Origin: root, ...headers },
      body: JSON.stringify({ input: {} }),
    });
  const page = () =>
    fetch(root + "/market-inbox.html", { redirect: "manual", headers: { Accept: "text/html" } });
  assert.equal((await page()).status, 302);
  assert.equal((await read()).status, 401);
  admin = { role: "admin", tfa: true };
  assert.equal((await read()).status, 403);
  assert.equal((await page()).status, 302);
  admin = { role: "superadmin" };
  assert.equal((await read().then((r) => r.json())).code, "enroll_2fa");
  admin.tfa = true;
  assert.equal((await read({ Origin: "https://other.example" })).status, 403);
  assert.equal((await read({ "Sec-Fetch-Site": "same-site" })).status, 403);
  assert.equal((await read({ "X-Market-Inbox": "" })).status, 403);
  for (const r of [await page(), await read()]) {
    assert.equal(r.status, 200);
    assert.match(r.headers.get("Cache-Control"), /no-store/);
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
