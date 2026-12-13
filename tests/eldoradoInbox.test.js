const { test } = require("node:test");
const assert = require("node:assert/strict");
const { run, connect, sellerReader, safeText } = require("../scripts/eldorado-inbox");
const { parse } = require("../scripts/eldorado-inbox/cli");

const uuid = (n) => "00000000-0000-0000-0000-" + String(n).padStart(12, "0");
const me = uuid(1),
  peer = uuid(2),
  thread = uuid(3),
  order = uuid(4);
const days = 14;
const now = Date.now();

function subscription(all, initial = all.length) {
  const state = {
    type: "active",
    latestSnapshot: all.slice(0, initial),
    loadedAll: initial >= all.length,
  };
  return {
    connected: Promise.resolve(state),
    state,
    async loadMore(n) {
      state.latestSnapshot = all.slice(0, state.latestSnapshot.length + n);
      state.loadedAll = state.latestSnapshot.length === all.length;
    },
    unsubscribe() {
      this.closed = true;
    },
  };
}

function fixture() {
  const messages = [
    {
      id: "m1",
      type: "UserMessage",
      sender: { id: peer, name: "Example" },
      createdAt: now,
      plaintext: "How do I link?",
    },
    {
      id: "m0",
      type: "UserMessage",
      sender: { id: me },
      createdAt: now - 1,
      plaintext: "Username: private\nPassword: hidden",
    },
  ];
  const conversation = {
    id: thread,
    lastMessage: messages[0],
    access: "ReadWrite",
    isUnread: true,
    unreadMessageCount: 1,
    custom: { category: "Order", orderUrl: "/orders/" + order },
    joinedAt: now - 10,
  };
  const people = [{ user: { id: me } }, { user: { id: peer, name: "Example" } }];
  const record = { id: order, talkJsConversationId: thread, buyerId: peer, sellerId: me };
  const sent = [];
  const ref = {
    get: async () => conversation,
    subscribeMessages: () => subscription(messages, 1),
    subscribeParticipants: () => subscription(people),
    send: async (payload) => {
      sent.push(payload);
      return {
        id: "m2",
        conversationId: thread,
        get: async () => ({
          id: "m2",
          sender: { id: me },
          createdAt: now,
          plaintext: payload.content[0].children[0],
        }),
      };
    },
  };
  const ctx = {
    me,
    get: async (path) => {
      assert.equal(path, "/api/orders/me/" + order);
      return record;
    },
    session: {
      conversation(id) {
        assert.equal(id, thread);
        return ref;
      },
      subscribeConversations() {
        return subscription([conversation]);
      },
    },
  };
  return { ctx, conversation, people, messages, record, sent, ref };
}

test("validates input before contacting the server and keeps reply text off argv", () => {
  for (const args of [
    ["--days", "91"],
    ["--days", "1", "--days", "3"],
    ["--before", "-1"],
    ["--order", "wrong"],
    ["--thread", thread, "--order", order],
    ["--thread", thread, "--waiting"],
    ["--waiting", "--unread"],
    ["--reply"],
    ["--send", "a".repeat(20)],
    ["--thread", thread, "--send", "bad"],
    ["--order", order, "--send", "b".repeat(20), "--reply"],
    ["--reply", "hello"],
  ])
    assert.throws(() => parse(args, () => "draft"));
  for (const body of [" ", "x".repeat(2001), "bad\x1btext"])
    assert.throws(() => parse(["--order", order, "--reply"], () => body));
  const { query } = parse(["--order", order, "--reply"], () => "hi\r\nthere\n");
  assert.deepEqual(query, { days, order, reply: "hi\nthere" });
});

test("access is GET only with redirect and renewal disabled on stale sessions", async () => {
  let calls = 0;
  const get = sellerReader("test=x; __Host-XSRF-TOKEN=a%2Fb", {
    get: async (url, opts) => {
      calls++;
      assert.equal(url, "https://www.eldorado.gg/api/conversations/me/authorize");
      assert.equal(opts.maxRedirects, 0);
      assert.equal(opts.headers["X-XSRF-Token"], "a/b");
      throw { response: { status: 401 } };
    },
  });
  await assert.rejects(connect(get, {}), /stale/);
  assert.equal(calls, 1);
});

test("uses only the authorized TalkJS seller identity and rejects expired sessions", async () => {
  const token = (exp) =>
    "x." + Buffer.from(JSON.stringify({ sub: me, exp, iss: "49mLECOW" })).toString("base64url") + ".z";
  const valid = token(now / 1000 + 600);
  const sdk = {
    getTalkSession({ userId }) {
      assert.equal(userId, me);
      return { setToken: (t) => assert.equal(t, valid) };
    },
  };
  assert.equal((await connect(async () => ({ token: valid }), sdk)).me, me);
  await assert.rejects(
    connect(async () => ({ token: token(1) }), sdk),
    /stale/,
  );
});

test("waiting includes opened incoming chats, excludes seller and system, and stops at the age boundary", async () => {
  const { ctx, conversation: c, messages, sent } = fixture();
  const sub = subscription(
    [
      { ...c, isUnread: false },
      { ...c, id: uuid(10), lastMessage: messages[1] },
      { ...c, id: uuid(11), lastMessage: { type: "SystemMessage", createdAt: now } },
      { ...c, id: uuid(12), joinedAt: 1, lastMessage: { ...messages[0], createdAt: 2 } },
    ],
    1,
  );
  ctx.session.subscribeConversations = () => sub;
  const result = await run({ days, waiting: true }, ctx);
  assert.equal(result.activeCount, 3);
  assert.equal(result.threads.length, 1);
  assert.equal(result.threads[0].thread, thread);
  assert.equal(result.threads[0].unread, false);
  assert.ok(sub.closed);
  assert.equal(sent.length, 0);
});

test("unread is filtered at the source and pagination gives the next cutoff", async () => {
  const { ctx, conversation: c } = fixture();
  const before = now + 50;
  ctx.session.subscribeConversations = ({ filter }) => {
    assert.deepEqual(filter, { hasMessages: true, isUnread: true, lastActivityAt: ["<", before] });
    return subscription(
      Array.from({ length: 122 }, (_, i) => ({
        ...c,
        id: uuid(100 + i),
        lastMessage: { ...c.lastMessage, createdAt: now - i },
      })),
      20,
    );
  };
  const result = await run({ days, before, unread: true }, ctx);
  assert.equal(result.threads.length, 100);
  assert.equal(result.nextBefore, now - 99);
  assert.equal(result.limitReached, true);
});

test("stalled pagination surfaces an error instead of empty success", async () => {
  const { ctx } = fixture();
  const sub = subscription([{}], 0);
  sub.loadMore = () => {};
  ctx.session.subscribeConversations = () => sub;
  await assert.rejects(run({ days }, ctx), /incomplete/);
  assert.ok(sub.closed);
});

test("order lookup fetches older messages, hides delivery data and leaves the thread alone", async () => {
  const { ctx, sent } = fixture();
  const data = await run({ days, order }, ctx);
  assert.deepEqual(
    data.threads[0].messages.map((m) => m.who),
    ["seller", "incoming"],
  );
  assert.equal(data.threads[0].messages[0].text, "[private details hidden]");
  assert.equal(data.threads[0].last.text, "How do I link?");
  assert.deepEqual(sent, []);
  assert.doesNotMatch(JSON.stringify(data), /Username|Password/);
});

test("redacts private messages, links, control characters and attachment URLs", async () => {
  for (const s of [
    "Password: test",
    "foo1:secret",
    "TWITCH DROP ACCOUNT",
    "Username = test",
    "Bearer test",
  ])
    assert.equal(safeText(s), "[private details hidden]");
  assert.equal(safeText("ask x@example.org https://example.com\u202e"), "ask [email] [link]");
  const { ctx, messages } = fixture();
  messages[0].content = [{ type: "image", url: "secret" }];
  assert.equal((await run({ days }, ctx)).threads[0].last.text, "[attachment]");
});

test("unavailable order conversations never get created", async () => {
  const { ctx, record } = fixture();
  record.talkJsConversationId = null;
  await assert.rejects(run({ days, order }, ctx), /chat_not_ready/);
});

test("a matched preview sends one plain-text message and checks its receipt", async () => {
  const { ctx, sent } = fixture();
  const query = { days, thread, reply: "Hi\nHow can I help?" };
  const preview = await run(query, ctx);
  assert.equal(preview.status, "preview");
  assert.equal(sent.length, 0);
  const result = await run({ ...query, send: preview.preview }, ctx);
  assert.equal(result.status, "sent");
  assert.deepEqual(sent, [{ content: [{ type: "text", children: [query.reply] }] }]);
});

test("a different draft, new message, group chat, or mismatched buyer blocks sending", async () => {
  const { ctx, record, sent, messages, people, conversation } = fixture();
  const query = { days, thread, reply: "Example" };
  const send = (await run(query, ctx)).preview;
  await assert.rejects(run({ ...query, send, reply: "Changed" }, ctx), /changed/);
  messages[0].id = "changed";
  await assert.rejects(run({ ...query, send }, ctx), /changed/);
  people.push({ user: { id: uuid(8) } });
  await assert.rejects(run({ ...query, send }, ctx), /cannot_reply/);
  people.pop();
  record.buyerId = uuid(5);
  await assert.rejects(run({ ...query, send }, ctx), /wrong_order/);
  record.buyerId = peer;
  conversation.access = "Read";
  await assert.rejects(run({ ...query, send }, ctx), /cannot_reply/);
  assert.equal(sent.length, 0);
});

test("post-send uncertainty is never retried", async () => {
  const { ctx, ref } = fixture();
  const query = { days, order, reply: "Example" };
  const send = (await run(query, ctx)).preview;
  let attempts = 0;
  ref.send = async () => {
    attempts++;
    throw new Error("timeout");
  };
  await assert.rejects(run({ ...query, send }, ctx), /timeout/);
  assert.equal(ctx.sending, true);
  assert.equal(attempts, 1);
});

test("a private inquiry without an order can be previewed without an order request", async () => {
  const { ctx, sent, conversation } = fixture();
  conversation.custom = {};
  ctx.get = () => assert.fail("Unexpected order lookup");
  const data = await run({ days, thread, reply: "Example" }, ctx);
  assert.equal(data.status, "preview");
  assert.equal(data.threads[0].order, null);
  assert.equal(sent.length, 0);
});

test("a changed conversation on the final read prevents a send", async () => {
  const { ctx, sent, conversation, ref } = fixture();
  const query = { days, thread, reply: "Example" };
  const send = (await run(query, ctx)).preview;
  let calls = 0;
  ref.get = async () => (++calls === 1 ? conversation : { ...conversation, lastMessage: { id: "new" } });
  await assert.rejects(run({ ...query, send }, ctx), /changed/);
  assert.equal(sent.length, 0);
});

test("an unexpected receipt is never reported as a verified send", async () => {
  const { ctx, ref } = fixture();
  const query = { days, thread, reply: "Example" };
  const send = (await run(query, ctx)).preview;
  ref.send = async () => ({
    id: "m2",
    conversationId: thread,
    get: async () => ({ id: "m2", sender: { id: peer }, plaintext: query.reply, createdAt: now }),
  });
  await assert.rejects(run({ ...query, send }, ctx), /unconfirmed/);
});
