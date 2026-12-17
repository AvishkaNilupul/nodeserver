const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const axios = require("axios");
const { classify, createFilter } = require("../utils/telegramFilter");

const HOUR = 3600000;
const alarm = "⚠️ Example rent-farm order NOT delivered\norder: A1\nreason: no stock";

test("routine broadcasts stay off the phone, including lane and legacy versions", () => {
  for (const line of [
    "🤖 Auto-farm SKIP (lane) — Demo",
    "🤖 Auto-farm PLAN (dry-run) — Demo",
    "🤖 Auto-farm REUSE (lane) — Demo",
    "🤖 Auto-farm LIVE — Demo",
    "🤖 Auto-farm DONE — Demo",
    "🤖 Auto-farm PROBE ENDED — Demo",
    "🤖 Auto-farm PROBE EXPIRED — Demo",
    "🤖 Auto-farm BACKFILL — Demo",
    "🧹 Auto-farm REPACK — Example",
    "♻️ Auto-farm recycle — 12 sold-out account(s) back to farming.",
    "⏰ Auto-farm — woke 1 finished bot(s) for new campaigns: demo",
    "💤 Auto-farm — parked 1 finished bot(s)",
    "📺 Stream-gate — parked 20 bot(s)",
    "🅿️ Idle-no-campaign — parked 15 bot(s)",
    "📈 Post-event reprice — Demo",
    "🛍 Auto-listed (lane, post-event) — Demo",
    "🛍 Auto-relisted — Demo",
    "📦 Auto-listed EVENT bundle — Demo",
    "🔄 Auto-refill — Demo",
    "🆕 LISTED (auto-farm unclaimed stock)",
    "🆕 ALSO LISTED on XYZ (auto-farm unclaimed stock)",
    "🟣 Twitch campaign watcher is live — tracking 10 active",
    "🎮 Prime Gaming watcher is live — tracking 10",
    "🕹 Epic free-games watcher is live — tracking 1",
    "🧹 No-claim bots organized (≤5 per bot)",
    "📈 No-claim fleet sizing",
    "📦 Account pool check: 3 account(s) hold farmed drops nobody has claimed",
    "🔧 AUTO-HEAL fixed 1 issue(s)\n\n• restored",
    "⚠️ GUARDIAN found 1 new issue(s)\n\n• [low] skipped scan",
    "🔄 test: restarted 2 bot(s) that had died and Docker had not brought back: example",
    "🔄 test/demo thread decay: 10% lost. Auto-restarted to re-spin the dead watch threads",
    "⌛ 3 farming window(s) ended — pulled off the bots:",
    "📅 4 farming window(s) end in the next 3 days:",
    "Epic auto-distributor listed 3 on PlayerAuctions.",
    "🔄 G2G offer moved to another bundle (it keeps its sold count)",
    "🟢 Steam listing is live on Eldorado: Example",
    "PlayerAuctions Epic offer 123 is live with instant delivery at $5",
    "G2G Instant offer 123: 4 Epic accounts loaded into its stock (4 in stock now).",
    "📦 Bulk offer live: Example",
    "Recycler digest — example UTC",
  ])
    assert.equal(classify(line), "mute", line);
});

test("failed steps, partial successes, escalation and unseen alarms stay visible", () => {
  for (const line of [
    alarm,
    "⚠️ Eldorado order 123 is PAID and the bot cannot ship it.",
    "⚠️ PlayerAuctions order 123 is PAID and the bot cannot ship it.",
    "🟠 Test rent-farm order DELIVERED (the buyer has the login) but NOT FARMING",
    "🤖 Auto-farm FAILED — example",
    "🤖 Auto-farm LIVE — example\nIssues: 2 failed",
    "⚠️ Auto-farm lane PAUSED — example",
    "⚠️ Auto-farm STARVED — pool has 0 ready",
    "🧹 No-claim bots organized (≤5 per bot)\n⚠️ 2 error(s): failed",
    "Epic auto-distributor listed 3 on PlayerAuctions. Failed: Eldorado",
    "🔧 AUTO-HEAL fixed 4 issue(s), 1 need(s) a human",
    "🔧 AUTO-HEAL fixed 0 issue(s), 2 escalated (stuck)",
    "⚠️ GUARDIAN found 2 new issue(s)\n\n• [low] one\n• [high] urgent",
    "⚠️ GUARDIAN found 2 new issue(s)\n\n• [low] one\n…and 1 more",
    "🔄 G2G offer moved to another bundle (it keeps its sold count)\nnot on sale yet: check listing",
    "📦 Account pool check: 1 held account(s) had their drops CLAIMED by someone",
    "🛑 Took 1 suspended account(s) off 3 live listing(s) — 1 need(s) a manual look.",
    "⏰ PlayerAuctions cookie expires soon — re-paste to avoid downtime.",
    "⏰ Eldorado login expires in 6 h",
    "🔴 example has not answered since 01:00",
    "🔴 example thread decay: 50%. Auto-restart FAILED",
    "🗄️ Backup problem — storage full",
    "Unknown future alert\nAuto-farm SKIP — example",
  ])
    assert.notEqual(classify(line), "mute", line);
});

function setup(t) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "tg-alert-"));
  const env = { XDG_CACHE_HOME: cache, TG_TOKEN: "fake-bot-test", TG_CHAT_IDS: "1234567" };
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    process.env[key] = env[key];
  }
  const posts = [];
  t.mock.method(axios, "post", async (_url, body) => {
    posts.push(body);
    return { data: { ok: true } };
  });
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(cache, { recursive: true, force: true });
  });
  function reload() {
    delete require.cache[require.resolve("../utils/telegram")];
    return require("../utils/telegram");
  }
  return { cache, posts, reload };
}

test("mute is neither a failure nor a receipt, and never affects sellers or bot replies", async (t) => {
  const { posts, reload } = setup(t);
  const tg = reload();
  const note = "🤖 Auto-farm DONE — sample";
  assert.deepEqual(await tg.sendTelegram(note), {
    configured: true,
    chats: 1,
    sent: 0,
    failed: 0,
    suppressed: 1,
    reasons: [],
  });
  assert.equal(posts.length, 0);
  await tg.sendTelegramToSeller(null, note);
  await tg.sendTelegramToSeller(null, note);
  await tg.sendToChatIds(["1", "1", "2"], note);
  await tg.sendToChat("1", note);
  assert.deepEqual(
    posts.map((p) => p.chat_id),
    ["1234567", "1234567", "1", "2", "1"],
  );
  delete process.env.TG_TOKEN;
  assert.deepEqual(await tg.sendTelegram(note), { configured: false, chats: 0, sent: 0, failed: 0, reasons: [] });
});

test("two identical sales or buyer messages both arrive, as do notices requiring receipts", async (t) => {
  const { posts, reload } = setup(t);
  const tg = reload();
  for (const line of [
    "💰 SOLD (auto-farm unclaimed stock)\nDemo",
    "💰 SOLD on Gameflip\nDemo",
    "💰 Epic account sold on Eldorado: Demo",
    "🛒 SHOP PURCHASE\nExample",
    "📦 RESTOCKED 1 unit(s) — those units sold",
    "Bulk sale: Demo",
    "Bulk pack sold: Demo",
    "🛒 Catalog request REF",
    "💬NEW CHAT MESSAGE\n🤖 Auto-farm SKIP",
    "✅ G2G sold instantly: Epic account Demo",
    "PlayerAuctions sold Epic account: order 123",
    "G2G order 42 needs a screenshot.",
    "⚠️ G2G order 42 needs a look",
    "🚨 G2G paid-order discovery is incomplete — failing for 15 min",
    "🚨 Eldorado paid orders cannot be read — failing for 5 min",
    "⚠️ SOOP farm: its only login can no longer farm.",
    "🛑 Eldorado login reached its 30-day limit",
  ]) {
    const n = posts.length;
    assert.equal((await tg.sendTelegram(line)).sent, 1, line);
    assert.equal((await tg.sendTelegram(line)).sent, 1, line);
    assert.equal(posts.length, n + 2, line);
  }
});

test("one concurrent post per chat, with distinct orders, reasons and campaign starts preserved", async (t) => {
  const { posts, reload } = setup(t);
  const tg = reload();
  const results = await Promise.all(Array.from({ length: 10 }, () => tg.sendTelegram(alarm)));
  assert.equal(posts.length, 1);
  assert.equal(results.filter((r) => r.sent === 1).length, 1);
  assert.equal(results.filter((r) => r.suppressed === 1).length, 9);
  for (const line of [
    alarm.replace("A1", "A2"),
    alarm.replace("no stock", "cannot ship"),
    "🟣 Twitch Drops: new campaign — Example [Test] (upcoming)\nWindow 1",
    "▶️ Twitch Drops: campaign is LIVE — Example [Test]\nWindow 1",
    "🟣 Twitch Drops: new campaign — Example [Test] (upcoming)\nWindow 2",
  ]) {
    assert.equal((await tg.sendTelegram(line)).sent, 1);
    assert.equal((await tg.sendTelegram(line)).suppressed, 1);
  }
  assert.equal(posts.length, 6);
});

test("a partial delivery retries only the missed chat, even after restart", async (t) => {
  const { reload } = setup(t);
  const tg = reload();
  process.env.TG_CHAT_IDS = "1,1, 2";
  const calls = [];
  t.mock.method(console, "error", () => {});
  axios.post.mock.mockImplementation(async (_url, body) => {
    calls.push(body.chat_id);
    if (calls.length === 2) throw Object.assign(new Error("refused"), { response: { status: 403 } });
  });
  assert.deepEqual(await tg.sendTelegram(alarm), {
    configured: true,
    chats: 2,
    sent: 1,
    failed: 1,
    reasons: ["HTTP 403"],
  });
  assert.deepEqual(await reload().sendTelegram(alarm), {
    configured: true,
    chats: 2,
    sent: 1,
    failed: 0,
    suppressed: 1,
    reasons: [],
  });
  assert.deepEqual(calls, ["1", "2", "2"]);
});

test("cooldown uses last success, expires in one hour and persists no message or recipient", async (t) => {
  const { cache } = setup(t);
  let time = 10;
  const file = path.join(cache, "alerts");
  const make = () => createFilter({ file, now: () => time });
  const send = async () => ({ ok: true });
  const f = make();
  assert.ok((await f.deliver("1234567", alarm, send)).ok);
  const raw = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /fake-bot-test|"1234567"|no stock|order/);
  assert.match(JSON.parse(raw)[0][0], /^[a-f0-9]{64}$/);
  time += HOUR - 1;
  assert.ok((await make().deliver("1234567", alarm, send)).suppressed);
  time++;
  assert.ok((await f.deliver("1234567", alarm, send)).ok);
  fs.writeFileSync(file, "{broken");
  assert.ok((await make().deliver("1234567", alarm, send)).ok);
  t.mock.method(console, "warn", () => {});
  const unavailable = createFilter({ file: path.join(file, "not-a-directory") });
  assert.ok((await unavailable.deliver("1234567", alarm, send)).ok);
});

test("watchdog remembers an outage across restarts and re-arms on the first successful probe", async (t) => {
  const { posts, reload } = setup(t);
  let reachable = false;
  const events = [];
  const host = { id: "test", label: "Demo" };
  const hosts = {
    listHosts: () => [host],
    resolveHost: () => host,
    runShell: async (_host, command) => {
      if (!reachable) throw new Error("offline");
      if (command === watcher.PROBE_SCRIPT) return { stdout: "274506ad-5e1e-4ec0-8e05-7110d5cc429b\n15066.21\n" };
      return { stdout: "" };
    },
  };
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(require("../utils/botHosts"), "listHosts", hosts.listHosts);
  t.mock.method(require("../utils/botHosts"), "resolveHost", hosts.resolveHost);
  t.mock.method(require("../utils/botHosts"), "runShell", hosts.runShell);
  t.mock.method(require("../utils/systemLog"), "logEvent", (event) => events.push(event.action));
  t.mock.method(require("../utils/settings"), "getAutoFarm", () => ({
    hostAutoStart: false,
    hostAutoRepair: false,
  }));
  function restart() {
    reload();
    delete require.cache[require.resolve("../utils/hostWatchdog")];
    return require("../utils/hostWatchdog");
  }
  let watcher = restart();
  async function tick(n) {
    for (let i = 0; i < n; i++) {
      const result = await watcher.tick();
      assert.equal(result.test.reachable, reachable, result.test.error);
    }
  }
  axios.post.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error("refused"), { response: { status: 403 } });
  });
  await tick(3);
  assert.equal(posts.length, 0);
  await tick(1);
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /has not answered/);
  assert.match(posts[0].text, /cannot verify farming/);
  assert.deepEqual(events, ["host_unreachable"]);
  watcher = restart();
  await tick(4);
  assert.equal(posts.length, 1);
  watcher = restart();
  reachable = true;
  await tick(2);
  assert.equal(posts.length, 2);
  assert.match(posts[1].text, /is answering again/);
  reachable = false;
  await tick(3);
  assert.equal(posts.length, 3);
  assert.match(posts[2].text, /has not answered/);
});

test("changing timestamps do not repeat an outage or suppress a different host", async (t) => {
  const { posts, reload } = setup(t);
  const tg = reload();
  const a = { incident: "host-down:a" };
  await tg.sendTelegram("down since 10:00", a);
  await tg.sendTelegram("down since 10:02", { incident: "host-down:b" });
  const next = reload();
  assert.equal((await next.sendTelegram("down since 10:37", a)).suppressed, 1);
  assert.equal(next.resolveTelegramIncident(a.incident), true);
  assert.equal(next.resolveTelegramIncident(a.incident), false);
  await next.sendTelegram("down since 10:38", a);
  assert.equal(posts.length, 3);
});
