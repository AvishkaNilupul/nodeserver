// GGSel chat reader for the complaint sweep (utils/ggselInbox.js).
//
// WHY IT EXISTS
// GGSel refunds a buyer itself when the order chat goes unanswered: Support
// writes after ~12 h, gives 3 h, then refunds. Three orders (2026-09-22,
// 2026-09-23 and 2026-12-10) went that way while the sweep
// reported GGSel as "no message API wired". These tests pin the read-only
// contract, the reply-clock severities and the once-only Telegram alerts.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const inbox = require("../utils/ggselInbox");

const NOW = Date.parse("2026-12-13T02:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3600e3).toISOString();

function chat({ id = 40000001, order = 60000001, author = "buyer", h = 3, text = "не работает", msgId = 900, image = false, email = "samplebuyer@example.com" } = {}) {
  return {
    id,
    order_id: order,
    offer: { id: 100000001, title: "Active Matter Twitch Drops (14 Items) — Camouflage: Pawtern + Beacon +12 more" },
    buyer: { email },
    is_unread: true,
    unread_count: 1,
    last_message: { id: msgId, text, author, has_image: image, created_at: hoursAgo(h) },
    last_message_at: hoursAgo(h),
    created_at: hoursAgo(h + 5),
  };
}

// --- chatItem -------------------------------------------------------------------

test("a chat where we, Support or nobody spoke last is not waiting on us", () => {
  assert.equal(inbox.chatItem(chat({ author: "seller" }), { now: NOW }), null);
  assert.equal(inbox.chatItem(chat({ author: "support" }), { now: NOW }), null);
  assert.equal(inbox.chatItem({ id: 1, last_message: null }, { now: NOW }), null);
  assert.equal(inbox.chatItem(null, { now: NOW }), null);
});

test("a fresh buyer message is urgent and says how long is left before GGSel steps in", () => {
  const it = inbox.chatItem(chat({ h: 3 }), { now: NOW });
  assert.equal(it.severity, "urgent");
  assert.equal(it.platform, "ggsel");
  assert.equal(it.kind, "buyer-message");
  assert.equal(it.key, "ggsel:chat:40000001:900");
  assert.equal(it.meta.orderId, 60000001);
  assert.equal(it.meta.offerId, 100000001);
  assert.equal(it.meta.pastReplyWindow, false);
  assert.match(it.meta.clock, /reply within 9 h/);
  assert.match(it.subject, /order 60000001/);
  assert.match(it.subject, /\(3h\)/);
});

test("past 12 h it is still urgent and flagged as a refund risk", () => {
  const it = inbox.chatItem(chat({ h: 30 }), { now: NOW });
  assert.equal(it.severity, "urgent");
  assert.equal(it.meta.pastReplyWindow, true);
  assert.match(it.meta.clock, /refund risk/);
});

test("older buyer-last chats fall to warn, then info, so September threads never shout", () => {
  assert.equal(inbox.chatItem(chat({ h: 5 * 24 }), { now: NOW }).severity, "warn");
  assert.equal(inbox.chatItem(chat({ h: 80 * 24 }), { now: NOW }).severity, "info");
});

test("a new buyer message makes a new key, so it is reported again", () => {
  const a = inbox.chatItem(chat({ msgId: 900 }), { now: NOW });
  const b = inbox.chatItem(chat({ msgId: 901 }), { now: NOW });
  assert.notEqual(a.key, b.key);
});

test("buyer e-mail is masked and a pasted password is scrubbed before it reaches the report", () => {
  const it = inbox.chatItem(chat({ text: "Login: SampleLogin01 Password: hunter2secret" }), { now: NOW });
  assert.equal(it.meta.buyer, "sa***@example.com");
  assert.ok(!JSON.stringify(it).includes("samplebuyer"));
  assert.ok(!it.body.includes("hunter2secret"));
});

test("an image-only message still shows up", () => {
  const it = inbox.chatItem(chat({ text: "", image: true }), { now: NOW });
  assert.equal(it.body, "[Image]");
});

test("maskEmail keeps the domain only", () => {
  assert.equal(inbox.maskEmail("otherbuyer@example.org"), "ot***@example.org");
  assert.equal(inbox.maskEmail("a@b.c"), "a***@b.c");
  assert.equal(inbox.maskEmail(""), "");
  assert.equal(inbox.maskEmail("nonsense"), "***");
});

// --- systemItem -----------------------------------------------------------------

function support(text, { h = 2, author = "support", kind = "support" } = {}) {
  return { id: 20000001, kind, is_read_only: false, last_message: { id: 77, text, author, has_image: false, created_at: hoursAgo(h) } };
}

test("a Support request is urgent: GGSel gives 3 h", () => {
  const it = inbox.systemItem(
    support("The buyer of order 60000002 wrote to you more than 12 hours ago, has not received a reply and is asking for a refund."),
    { now: NOW },
  );
  assert.equal(it.severity, "urgent");
  assert.equal(it.kind, "admin-request");
  assert.equal(it.meta.orderId, "60000002");
  assert.match(it.subject, /3 h to respond/);
});

test("GGSel's own-refund notice is reported as warn, in English or Russian", () => {
  const en = inbox.systemItem(support("60000002 - we were forced to issue a refund to the buyer ourselves because the order processing did not comply with the platform's rules."), { now: NOW });
  assert.equal(en.severity, "warn");
  assert.equal(en.kind, "platform-refund");
  assert.match(en.subject, /refunded order 60000002/);
  const ru = inbox.systemItem(support("60000003 - мы были вынуждены оформить возврат средств покупателю"), { now: NOW });
  assert.equal(ru.kind, "platform-refund");
});

test("Notifications, our own last word and week-old Support messages are left out", () => {
  assert.equal(inbox.systemItem(support("Figma category changed", { kind: "notifications", author: "notifications" }), { now: NOW }), null);
  assert.equal(inbox.systemItem(support("all has been solved", { author: "seller" }), { now: NOW }), null);
  assert.equal(inbox.systemItem(support("old request", { h: 8 * 24 }), { now: NOW }), null);
});

// --- readGgselInbox -------------------------------------------------------------

function fakeHttp(routes) {
  const calls = [];
  const http = {};
  for (const m of ["get", "post", "put", "patch", "delete"]) {
    http[m] = async (url, a, b) => {
      calls.push({ method: m, url, opts: m === "get" ? a : b, body: m === "get" ? undefined : a });
      const r = routes(m, url, m === "get" ? a : b);
      if (r instanceof Error) throw r;
      return r;
    };
  }
  return { http, calls };
}
const httpError = (status) => Object.assign(new Error("Request failed with status code " + status), { response: { status } });
const noStored = { loadSettings: () => ({}), decrypt: (v) => v };

test("reads buyer chats and system chats with two GETs and nothing else", async () => {
  const { http, calls } = fakeHttp((m, url) => {
    if (url.endsWith("/chats/system")) return { data: { data: [support("hi")] } };
    if (url.endsWith("/chats")) return { data: { data: [chat()], pagination: { unread_chats_count: 3 } } };
    return httpError(404);
  });
  const res = await inbox.readGgselInbox({ deps: { http, env: { GGSEL_CHAT_API_KEY: "chat-key" }, ...noStored } });
  assert.equal(res.status, "ok");
  assert.equal(res.chats.length, 1);
  assert.equal(res.system.length, 1);
  assert.equal(res.unreadChats, 3);
  assert.equal(res.keySource, "GGSEL_CHAT_API_KEY");
  assert.deepEqual(calls.map((c) => c.method), ["get", "get"]);
  assert.equal(calls[0].url, inbox.GG_API + "/chats");
  assert.equal(calls[0].opts.params.limit, 50);
  assert.equal(calls[0].opts.headers.Authorization, "chat-key");
  assert.equal(calls[1].url, inbox.GG_API + "/chats/system");
});

test("falls back to the stored GGSel apiKey when no chat key is set", async () => {
  const { http, calls } = fakeHttp(() => ({ data: { data: [] } }));
  const res = await inbox.readGgselInbox({
    deps: { http, env: {}, loadSettings: () => ({ marketplaces: { ggsel: { apiKey: "enc:site-key" } } }), decrypt: (v) => v.replace("enc:", "") },
  });
  assert.equal(res.status, "ok");
  assert.equal(res.keySource, "stored apiKey");
  assert.equal(calls[0].opts.headers.Authorization, "site-key");
});

test("no key at all is a skipped source, not an error", async () => {
  const { http, calls } = fakeHttp(() => ({ data: { data: [] } }));
  const res = await inbox.readGgselInbox({ deps: { http, env: {}, ...noStored } });
  assert.equal(res.status, "skipped");
  assert.equal(calls.length, 0);
});

test("a refused key is a gap that names the missing \"View chats\" permission", async () => {
  for (const st of [401, 403]) {
    const { http } = fakeHttp(() => httpError(st));
    const res = await inbox.readGgselInbox({ deps: { http, env: { GGSEL_CHAT_API_KEY: "k" }, ...noStored } });
    assert.equal(res.status, "gap");
    assert.match(res.detail, /View chats/);
    assert.match(res.detail, /GGSEL_CHAT_API_KEY/);
  }
});

test("a 422 on limit 50 is retried once with 20", async () => {
  const { http, calls } = fakeHttp((m, url, opts) => {
    if (url.endsWith("/chats") && opts.params.limit === 50) return httpError(422);
    return { data: { data: [] } };
  });
  const res = await inbox.readGgselInbox({ deps: { http, env: { GGSEL_CHAT_API_KEY: "k" }, ...noStored } });
  assert.equal(res.status, "ok");
  assert.deepEqual(calls.filter((c) => c.url.endsWith("/chats")).map((c) => c.opts.params.limit), [50, 20]);
});

test("a failed system-chat read still reports the buyer chats", async () => {
  const { http } = fakeHttp((m, url) => (url.endsWith("/system") ? httpError(500) : { data: { data: [chat()] } }));
  const res = await inbox.readGgselInbox({ deps: { http, env: { GGSEL_CHAT_API_KEY: "k" }, ...noStored } });
  assert.equal(res.status, "ok");
  assert.equal(res.chats.length, 1);
  assert.deepEqual(res.system, []);
  assert.match(res.systemError, /HTTP 500/);
});

test("rate limiting and an unknown shape are errors, never an empty inbox", async () => {
  let { http } = fakeHttp(() => httpError(429));
  let res = await inbox.readGgselInbox({ deps: { http, env: { GGSEL_CHAT_API_KEY: "k" }, ...noStored } });
  assert.equal(res.status, "error");
  assert.match(res.detail, /429/);
  ({ http } = fakeHttp(() => ({ data: { weird: true } })));
  res = await inbox.readGgselInbox({ deps: { http, env: { GGSEL_CHAT_API_KEY: "k" }, ...noStored } });
  assert.equal(res.status, "error");
  assert.match(res.detail, /shape/);
});

test("the module has no way to send a message or mark a chat read", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "utils", "ggselInbox.js"), "utf8");
  const code = src.replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\.(post|put|patch|delete)\s*\(/);
  assert.doesNotMatch(code, /\/read\b/);
  assert.doesNotMatch(code, /\/messages\b/);
});

// --- planAlerts -----------------------------------------------------------------

test("an urgent GGSel buyer is announced once, then once more at 8 h", () => {
  const first = inbox.planAlerts([inbox.chatItem(chat({ h: 2 }), { now: NOW })], {}, { now: NOW });
  assert.equal(first.lines.length, 1);
  assert.match(first.lines[0], /order 60000001/);

  const later = NOW + 3 * 3600e3; // 5 h old: nothing new to say
  const again = inbox.planAlerts([inbox.chatItem(chat({ h: 2 }), { now: later })], first.sent, { now: later });
  assert.equal(again.lines.length, 0);

  const late = NOW + 7 * 3600e3; // 9 h old: the reminder
  const third = inbox.planAlerts([inbox.chatItem(chat({ h: 2 }), { now: late })], again.sent, { now: late });
  assert.equal(third.lines.length, 1);
  assert.match(third.lines[0], /still unanswered/);

  const later2 = NOW + 9 * 3600e3;
  const fourth = inbox.planAlerts([inbox.chatItem(chat({ h: 2 }), { now: later2 })], third.sent, { now: later2 });
  assert.equal(fourth.lines.length, 0);
});

test("first seen already past 8 h: one line, no second reminder", () => {
  const a = inbox.planAlerts([inbox.chatItem(chat({ h: 10 }), { now: NOW })], {}, { now: NOW });
  assert.equal(a.lines.length, 1);
  const b = inbox.planAlerts([inbox.chatItem(chat({ h: 10 }), { now: NOW + 3600e3 })], a.sent, { now: NOW + 3600e3 });
  assert.equal(b.lines.length, 0);
});

test("only urgent GGSel items alert", () => {
  const items = [
    inbox.chatItem(chat({ h: 5 * 24 }), { now: NOW }), // warn
    { key: "g2g:thread:x:1", severity: "urgent", platform: "g2g", kind: "buyer-message", meta: {} },
    inbox.systemItem(support("60000002 - we were forced to issue a refund to the buyer ourselves"), { now: NOW }), // warn
  ];
  assert.equal(inbox.planAlerts(items, {}, { now: NOW }).lines.length, 0);
  const req = inbox.systemItem(support("Please reply to the buyer of order 60000002"), { now: NOW });
  assert.equal(inbox.planAlerts([req], {}, { now: NOW }).lines.length, 1);
});

test("alert state forgets a chat two weeks after it was last seen", () => {
  const old = { "ggsel:chat:1:1": { new: new Date(NOW - 20 * 864e5).toISOString(), seen: new Date(NOW - 15 * 864e5).toISOString() } };
  const recent = { "ggsel:chat:2:2": { new: new Date(NOW - 3 * 864e5).toISOString(), seen: new Date(NOW - 2 * 864e5).toISOString() } };
  const out = inbox.planAlerts([], { ...old, ...recent }, { now: NOW });
  assert.deepEqual(Object.keys(out.sent), ["ggsel:chat:2:2"]);
});

test("alertText is empty with nothing to say and names the reply clock otherwise", () => {
  assert.equal(inbox.alertText([]), "");
  const t = inbox.alertText(["• order 1 — 2h"]);
  assert.match(t, /GGSel chat needs a reply \(1\)/);
  assert.match(t, /12 h/);
  assert.ok(!/https?:\/\//.test(t));
});
