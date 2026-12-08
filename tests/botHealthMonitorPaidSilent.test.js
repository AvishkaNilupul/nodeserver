const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const Module = require("node:module");
const sift = require("sift"); // The query matcher bundled with mongoose.
const { LOG_SCAN_AWK, parseLogScan, paidSilentVerdict } = require("../utils/botHealthMonitor");

const HOUR = 3600000;
const NOW = Date.parse("2026-12-08T12:00:00Z");
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19);

test("USER rows belong to their container and preserve the existing scan fields", () => {
  const scans = parseLogScan([
    "SCAN|twitchbotx1|2026-12-01T12:00:00", "FIRST|2026-12-08T06:00:00",
    "USERS|2", "JSON|3", "CREDIT|120|2|1", "JPATH|1|$.b", "JPATH|2|$.a",
    "SHAPE| new shape", "USER|MiXeD", "USER|two", "END|twitchbotx1",
    "USER|outside", "SCAN|twitchbotx2|", "USERS|0", "END|twitchbotx2",
  ].join("\n"));
  assert.deepEqual(scans.twitchbotx1, {
    startedAt: "2026-12-01T12:00:00", first: "2026-12-08T06:00:00",
    active: 2, jsonErrors: 3, watchedSec: 120, creditedMin: 2, watchers: 1,
    jsonPaths: [{ count: 2, path: "$.a" }, { count: 1, path: "$.b" }],
    shapes: ["new shape"], users: ["mixed", "two"],
  });
  assert.deepEqual(scans.twitchbotx2.users, []);
});

test("local awk preserves the old output bytes and appends each distinct username once", () => {
  const input = [
    "2026-12-08T06:00:00Z [TwitchUser - One] 12/30 minutes watched",
    "2026-12-08T06:01:00Z [TwitchUser - One] 13/30 minutes watched",
    "2026-12-08T06:02:00Z [TwitchUser - two_2] JsonException Path: $.list[4] |",
    "2026-12-08T06:03:00Z Twitch response shape changed: a|b",
  ].join("\n") + "\n";
  const out = execFileSync("awk", ["-v", "st=2026-12-01", "-v", "cs=2026-12-08", LOG_SCAN_AWK], {
    input, encoding: "utf8",
  });
  const legacy = "FIRST|2026-12-08T06:00:00\nUSERS|2\nJSON|1\nCREDIT|60|1|1\nJPATH|1|$.list[N]\nSHAPE|: a/b\n";
  assert.equal(out.slice(0, legacy.length), legacy);
  assert.deepEqual(out.slice(legacy.length).trimEnd().split("\n").sort(), ["USER|One", "USER|two_2"]);
});

function judge(over = {}) {
  return paidSilentVerdict({
    enabledLogins: ["Free", "paId", "PAID"], activeUsers: ["bystander"],
    paidLogins: ["PAid", "disabled"], uptimeMs: 6 * HOUR, coverageMs: 5 * HOUR,
    now: NOW, mode: "restart", ...over,
  });
}

test("uptime and coverage must both be known and long enough", () => {
  for (const uptimeMs of [null, NaN, 6 * HOUR - 1]) assert.equal(judge({ uptimeMs }).reason, "uptime");
  for (const coverageMs of [null, NaN, 5 * HOUR - 1]) assert.equal(judge({ coverageMs }).reason, "coverage");
});

test("only paid, enabled, silent logins count, case-insensitively and once", () => {
  assert.deepEqual(judge(), { action: "restart", silent: ["paid"], reason: "paid threads silent" });
  assert.equal(judge({ activeUsers: ["PAID"] }).action, "none"); // Free is still silent.
  assert.equal(judge({ activeUsers: ["FREE", "PaId"] }).action, "none");
  assert.equal(judge({ paidLogins: [] }).action, "none");
  assert.equal(judge({ mode: "alert" }).action, "alert");
});

test("cooldown and a surviving silent login suppress further restarts", () => {
  const state = { lastRestartAt: NOW - 6 * HOUR + 1, restartedLogins: ["paid", "other"] };
  assert.equal(judge({ state }).reason, "cooldown");
  state.lastRestartAt--;
  assert.equal(judge({ state }).action, "alert");
  state.lastPersistentAlertAt = NOW;
  assert.equal(judge({ state, now: NOW + 24 * HOUR - 1 }).action, "none");
  assert.equal(judge({ state, now: NOW + 24 * HOUR }).action, "alert");
  assert.equal(judge({ state, enabledLogins: ["disabled"] }).action, "restart");
});

// As in renterExpirySweep.test.js, replace the monitor's dependencies at its
// require boundary. Each harness loads a fresh copy with its own in-memory state.
function harness(t, { configs, aggregate, env = {} }) {
  for (const [name, value] of Object.entries({
    BOT_DECAY_DISABLED: "0", BOT_DECAY_ACTION: "restart", BOT_CREDIT_CHECK_DISABLED: "1",
    BOT_PAID_SILENT_DISABLED: "0", BOT_PAID_SILENT_ACTION: "restart", ...env,
  })) {
    setEnv(t, name, value);
  }
  const host = { id: "fixture", label: "Fixture" };
  const events = [], messages = [], restarts = [];
  const path = require.resolve("../utils/botHealthMonitor");
  const names = Object.keys(configs);
  const firstStart = NOW - 48 * HOUR;
  const starts = Object.fromEntries(names.map((name) => [name, firstStart]));
  const active = Object.fromEntries(names.map((name) => [name, ["watcher"]]));
  let now = NOW;
  let queries = 0;
  const fakes = {
    "./botHosts": {
      shq: (s) => "'" + s + "'",
      dockerPs: async () => Object.fromEntries(names.map((name) => [name, { state: "running", status: "Up 2 days" }])),
      readFiles: async (_host, files) => Object.fromEntries(files.map((file, i) => [file, {
        ok: true, text: JSON.stringify({ TwitchSettings: { TwitchUsers: configs[names[i]] } }),
      }])),
      runShell: async () => ({ stdout: names.map((name) => [
        "SCAN|" + name + "|" + stamp(starts[name]), "FIRST|" + stamp(now - 6 * HOUR),
        "USERS|" + active[name].length, ...active[name].map((s) => "USER|" + s), "END|" + name,
      ].join("\n")).join("\n") }),
      dockerContainer: async (h, verb, name) => {
        assert.equal(h, host);
        assert.equal(verb, "restart");
        restarts.push(name);
        starts[name] = now;
      },
    },
    "./systemLog": { logEvent: (e) => events.push(e) },
    "./telegram": { sendTelegram: async (s) => messages.push(s) },
    "../models/Renter": { collection: { name: "renters" } },
    "../models/RenterAccount": { collection: { name: "renteraccounts" } },
    "../models/FarmServiceOrder": { aggregate: (pipeline) => { queries++; return aggregate(pipeline); } },
  };
  const load = Module._load;
  t.mock.method(Module, "_load", function (request, parent, isMain) {
    if (parent?.filename === path && Object.hasOwn(fakes, request)) return fakes[request];
    return load.call(this, request, parent, isMain);
  });
  const original = require.cache[path];
  delete require.cache[path];
  t.after(() => { require.cache[path] = original; });
  const monitor = require(path);
  return {
    active, starts, events, messages, restarts, queryCount: () => queries,
    async scan(at = NOW) { now = at; await monitor.decayScanHost(host, at); },
  };
}

function setEnv(t, name, value) {
  const old = process.env[name];
  if (value == null) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (old == null) delete process.env[name];
    else process.env[name] = old;
  });
}

const seat = (Login) => ({ Login, Enabled: true, ClientSecret: "fixture-secret" });

test("one projected query per host selects delivered seats and live direct leases", async (t) => {
  const before = new Date(NOW - 1), at = new Date(NOW), after = new Date(NOW + 1);
  const configs = {
    twitchbotx1: [seat("MarketSeat"), seat("directone"), { ...seat("disabled"), Enabled: false }],
    twitchbotx2: [seat("stock"), seat("expired"), { Login: "implicit" }],
  };
  function aggregate([orders, unwind, orderSeat, fields, union]) {
    const accounts = [{ login: "marketseat", farmUntil: after }, { login: "expired", farmUntil: at }];
    const order = { state: "delivered", accounts };
    assert.equal(sift(orders.$match)(order), true);
    for (const state of ["sent", "cancelled", "claimed", "failed"]) {
      assert.equal(sift(orders.$match)({ ...order, state }), false);
    }
    assert.deepEqual(unwind, { $unwind: "$accounts" });
    const live = accounts.filter((account) => sift(orderSeat.$match)({ accounts: account }));
    assert.deepEqual(live.map((a) => a.login), ["marketseat"]);
    assert.deepEqual(fields.$project, { _id: 0, login: "$accounts.login", market: 1, orderId: 1 });
    assert.equal(union.$unionWith.coll, "renters");
    const [renters, join, unwindSeat, directFields] = union.$unionWith.pipeline;
    const eligible = sift(renters.$match);
    const renter = { status: "active", usernameLower: "fixture", accessStart: at, accessEnd: after };
    assert.ok(eligible(renter));
    assert.ok(eligible({ ...renter, accessStart: null, accessEnd: null }));
    for (const changes of [{ status: "suspended" }, { accessStart: after }, { accessEnd: at },
      { botStoppedAt: before }, { usernameLower: "operator-selffarm" }]) {
      assert.equal(eligible({ ...renter, ...changes }), false);
    }
    const { pipeline, ...joinFields } = join.$lookup;
    assert.deepEqual(joinFields, { from: "renteraccounts", localField: "_id", foreignField: "renter", as: "seats" });
    const liveSeat = sift(pipeline[0].$match);
    const direct = { host: "fixture", farmUntil: null };
    assert.ok(liveSeat(direct));
    assert.ok(liveSeat({ ...direct, farmUntil: after }));
    for (const changes of [{ host: "elsewhere" }, { farmUntil: at }, { farmEndedAt: before }]) {
      assert.equal(liveSeat({ ...direct, ...changes }), false);
    }
    assert.deepEqual(pipeline[1].$project, { _id: 0, login: 1 });
    assert.deepEqual(unwindSeat, { $unwind: "$seats" });
    assert.deepEqual(directFields.$project, { _id: 0, login: "$seats.login", leaseId: "$_id" });
    return [
      ...live.map(({ login }) => ({ login, market: "eldorado", orderId: "abcd1234-private-suffix" })),
      ...["DirectOne", "implicit", "disabled"].map((login) => ({ login, leaseId: "12345678abcdef" })),
    ];
  }
  const h = harness(t, { configs, aggregate, env: { BOT_PAID_SILENT_ACTION: null } });
  await h.scan();
  assert.equal(h.queryCount(), 1);
  assert.deepEqual(h.restarts, []);
  assert.equal(h.messages.length, 1);
  assert.deepEqual(h.events, [{
    category: "bots", action: "paid_silent_alert", actor: "healthMonitor", severity: "error",
    host: "fixture", container: "twitchbotx1", detail: h.messages[0],
  }]);
  assert.match(h.messages[0], /2 paid accounts silent/);
  assert.match(h.messages[0], /Direct lease — directone \(12345678\)/);
  assert.match(h.messages[0], /eldorado order — marketseat \(abcd1234\)/);
  assert.match(h.messages[0], /Drop progress is kept by Twitch/);
  assert.doesNotMatch(h.messages[0], /fixture-secret|private-suffix|stock|expired|implicit|disabled/);
});

test("hourly passes restart once, alert daily while still silent, and re-arm on recovery", async (t) => {
  const name = "twitchbotx3";
  const h = harness(t, {
    configs: { [name]: [seat("Titan")] },
    aggregate: () => [{ login: "titan", market: "eldorado", orderId: "a1b2c3d4-demo" }],
    env: { BOT_DECAY_DISABLED: "1" },
  });
  for (const hours of [0, 1, 6, 7, 29, 30]) await h.scan(NOW + hours * HOUR);
  assert.deepEqual(h.restarts, [name]);
  assert.deepEqual(h.events.map((e) => e.action), ["paid_silent_restart", "paid_silent_alert", "paid_silent_alert"]);
  assert.equal(h.messages.length, 3);
  assert.match(h.messages[1], /Still silent after a restart, probably a dead token or a config problem/);
  h.active[name] = ["TITAN"];
  await h.scan(NOW + 31 * HOUR);
  h.active[name] = [];
  await h.scan(NOW + 32 * HOUR);
  assert.deepEqual(h.restarts, [name, name]);
});

test("a full container fits in one Telegram with a short order ID for every silent seat", async (t) => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    login: "long_fake_account_" + i, orderId: String(i).padStart(8, "0") + "-long",
    market: i % 2 ? "eldorado" : "playerauctions",
  }));
  const h = harness(t, {
    configs: { twitchbotx1: rows.map(({ login }) => seat(login)) },
    aggregate: () => rows, env: { BOT_DECAY_DISABLED: "1", BOT_PAID_SILENT_ACTION: "alert" },
  });
  await h.scan();
  assert.equal(h.messages.length, 1);
  assert.ok(h.messages[0].length <= 4096);
  const [head, ...lines] = h.messages[0].split("\n");
  assert.match(head, /200 paid accounts silent/);
  const refs = new Map(lines.map((line) => line.split(" order — ")));
  for (const { orderId, market } of rows) assert.ok(refs.get(market).split(", ").includes(orderId.slice(0, 8)));
});

test("a ratio restart takes precedence and the paid disable switch skips the lookup", async (t) => {
  for (const disabled of ["0", "1"]) {
    await t.test("BOT_PAID_SILENT_DISABLED=" + disabled, async (t) => {
      const name = "twitchbotx1";
      const h = harness(t, {
        configs: { [name]: Array.from({ length: 25 }, (_, i) => seat("acct" + i)) },
        aggregate: () => [{ login: "acct1", orderId: "abcd1234" }],
        env: { BOT_PAID_SILENT_DISABLED: disabled },
      });
      await h.scan();
      assert.equal(h.queryCount(), disabled === "1" ? 0 : 1);
      assert.deepEqual(h.restarts, [name]);
      assert.deepEqual(h.events.map((e) => e.action), ["stall_restart"]);
      assert.equal(h.messages.length, 1);
    });
  }
});
