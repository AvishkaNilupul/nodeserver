const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs"),
  path = require("node:path");
function fixture() {
  const calls = [];
  let key = "";
  const event = { addListener() {} };
  const context = vm.createContext({
    chrome: {
      storage: { local: { get: async () => ({ pairingKey: key }) } },
      runtime: {
        onMessage: event,
        onStartup: event,
        getManifest: () => ({ version: "0.2.2" }),
      },
      alarms: { create() {}, onAlarm: event },
    },
    setInterval() {},
    setTimeout,
    clearTimeout,
    AbortSignal,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        json: async () => ({ success: true, ip: "203.0.113.2" }),
      };
    },
  });
  vm.runInContext(
    fs.readFileSync(
      path.join(__dirname, "../extensions/twitch-capture/background.js"),
      "utf8",
    ),
    context,
  );
  return {
    calls,
    context,
    key: (value) => {
      key = value;
    },
  };
}
test("browser IP checkpoint uses authenticated GET to the owned server without a request body", async () => {
  const f = fixture();
  await Promise.resolve();
  f.key("fixture_pairing_key");
  const ip = await vm.runInContext("exitIp()", f.context);
  assert.equal(ip, "203.0.113.2");
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.calls[0].url,
    "https://redeemhub.lets.game/api/twitch-capture-agent/ip",
  );
  assert.equal(f.calls[0].options.method, "GET");
  assert.equal(f.calls[0].options.body, undefined);
  assert.equal(
    f.calls[0].options.headers.Authorization,
    "Bearer fixture_pairing_key",
  );
  assert.equal(f.calls[0].options.redirect, "error");
});
test("device mutations use JSON POST and are unavailable before pairing", async () => {
  const f = fixture();
  await assert.rejects(
    vm.runInContext('api("/poll", {exitIp:"203.0.113.2"})', f.context),
    /pairing_required/,
  );
  assert.equal(f.calls.length, 0);
  f.key("fixture_pairing_key");
  await vm.runInContext('api("/poll", {exitIp:"203.0.113.2"})', f.context);
  assert.equal(f.calls[0].options.method, "POST");
  assert.equal(JSON.parse(f.calls[0].options.body).exitIp, "203.0.113.2");
});
async function rotationFixture(alwaysFail = false, lostReply = false) {
  let key = "",
    clock = 0,
    probes = 0,
    connects = 0;
  const saved = {},
    results = [],
    event = { addListener() {} };
  const context = vm.createContext({
    Date: { now: () => clock },
    chrome: {
      storage: {
        local: { get: async () => ({ pairingKey: key }) },
        session: {
          get: async () => saved,
          set: async (v) => Object.assign(saved, v),
        },
      },
      runtime: { onMessage: event, onStartup: event },
      alarms: { create() {}, onAlarm: event },
    },
    NordBridge: {
      status: async () => ({ connected: true, countryCode: "JP" }),
      connect: async () => {
        connects++;
        if (lostReply) throw new Error("nord_bridge_reply_lost");
      },
    },
    setInterval() {},
    setTimeout(fn, ms) {
      clock += ms;
      fn();
    },
    clearTimeout() {},
    AbortSignal,
    fetch: async (url, options) => {
      if (url.endsWith("/ip")) {
        if (++probes === 1 || alwaysFail)
          throw new TypeError("Failed to fetch");
        return {
          ok: true,
          json: async () => ({ success: true, ip: "198.51.100.2" }),
        };
      }
      results.push(JSON.parse(options.body));
      return {
        ok: true,
        json: async () => ({ success: true, verified: true }),
      };
    },
  });
  vm.runInContext(
    fs.readFileSync(
      path.join(__dirname, "../extensions/twitch-capture/background.js"),
      "utf8",
    ),
    context,
  );
  await Promise.resolve();
  key = "fixture_pairing_key";
  return { context, results, connects: () => connects, probes: () => probes };
}
test("rotation tolerates sockets dropped by proxy switching and verifies two stable exit reads", async () => {
  const f = await rotationFixture();
  await vm.runInContext(
    'rotateVpn({id:"a".repeat(32),countryCode:"JP"}, "198.51.100.1")',
    f.context,
  );
  assert.equal(f.connects(), 1);
  assert.equal(f.probes(), 3);
  assert.equal(f.results.length, 1);
  assert.equal(f.results[0].ok, true);
  assert.match(
    vm.runInContext("lastRotationStatus", f.context),
    /changed exit verified/,
  );
});
test("an unavailable exit checkpoint stops within its deadline without repeating Nord connect", async () => {
  const f = await rotationFixture(true);
  await vm.runInContext(
    'rotateVpn({id:"a".repeat(32),countryCode:"JP"}, "198.51.100.1")',
    f.context,
  );
  assert.equal(f.connects(), 1);
  assert.equal(f.results[0].ok, false);
  assert.equal(f.results[0].reason, "rotation_exit_unverified");
});
test("a lost connection reply is reconciled with fresh country and exit reads without another command", async () => {
  const f = await rotationFixture(false, true);
  await vm.runInContext(
    'rotateVpn({id:"a".repeat(32),countryCode:"JP"}, "198.51.100.1")',
    f.context,
  );
  assert.equal(f.connects(), 1);
  assert.equal(f.results[0].ok, true);
  assert.equal(f.probes(), 3);
});
test("the active companion marks heartbeat polls as non-dispatching", async () => {
  const f = fixture();
  await Promise.resolve();
  f.key("fixture_pairing_key");
  await vm.runInContext(
    'running=true;active={id:"fixture_job"};tick()',
    f.context,
  );
  const polls = f.calls.filter((c) => c.url.endsWith("/poll"));
  assert.equal(polls.length, 1);
  assert.equal(JSON.parse(polls[0].options.body).heartbeat, true);
});
test("capture closes only its created tab before final cookie cleanup", async () => {
  const f = await rotationFixture();
  const events = [];
  f.context.cleanupEvents = events;
  Object.assign(f.context.chrome, {
    tabs: {
      create: async () => ({ id: 42 }),
      remove: async (id) => events.push("remove:" + id),
      sendMessage: async () => {},
    },
    scripting: { executeScript: async () => {} },
  });
  f.context.chrome.storage.session.remove = async () => {};
  f.context.fetch = async (url) => ({
    ok: true,
    json: async () => ({
      success: true,
      ip: "198.51.100.1",
      login: "fixture",
      cookieCount: 2,
    }),
  });
  vm.runInContext(
    'clearCookies=async()=>cleanupEvents.push("clear");tabLoaded=async()=>{};prepareLoginTab=async()=>{};cookies=async()=>[{name:"login",value:"fixture"},{name:"auth-token",value:"synthetic_auth"}]',
    f.context,
  );
  await vm.runInContext(
    'capture({id:"fixture_job",nonce:"fixture_nonce",login:"fixture",password:"synthetic_password"},"198.51.100.1")',
    f.context,
  );
  assert.deepEqual(events, ["clear", "remove:42", "clear"]);
  assert.match(vm.runInContext("lastStatus", f.context), /Saved fixture/);
});
test("login preparation clears only the target page storage and subscribes before reloading", async () => {
  const f = fixture(),
    events = [];
  let complete;
  f.context.window = {
    localStorage: { clear: () => events.push("local") },
    sessionStorage: { clear: () => events.push("session") },
  };
  f.context.chrome.scripting = {
    executeScript: async (o) => {
      assert.equal(o.target.tabId, 42);
      o.func();
    },
  };
  f.context.chrome.tabs = {
    onUpdated: {
      addListener: (fn) => {
        events.push("listen");
        complete = fn;
      },
      removeListener: () => events.push("unlisten"),
    },
    reload: async (id, options) => {
      assert.equal(id, 42);
      assert.equal(options.bypassCache, true);
      events.push("reload");
      complete(42, { status: "complete" });
    },
  };
  await vm.runInContext("prepareLoginTab(42)", f.context);
  assert.deepEqual(events, [
    "local",
    "session",
    "listen",
    "reload",
    "unlisten",
  ]);
});
test("initial tab load cannot lose completion while its first status read is pending", async () => {
  const f = fixture(),
    listeners = new Set();
  f.context.setTimeout = (fn) => setTimeout(fn, 20);
  f.context.chrome.tabs = {
    onUpdated: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
    get: async () => {
      // Chrome finishes during the asynchronous read, whose snapshot is stale.
      for (const fn of listeners) fn(42, { status: "complete" });
      return { status: "loading" };
    },
  };
  await vm.runInContext("tabLoaded(42)", f.context);
  assert.equal(listeners.size, 0);
});
test("a closed initial tab rejects and removes its load listener", async () => {
  const f = fixture(),
    listeners = new Set();
  f.context.chrome.tabs = {
    onUpdated: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
    get: async () => {
      throw new Error("No tab with id");
    },
  };
  await assert.rejects(
    vm.runInContext("tabLoaded(42)", f.context),
    /login_tab_unavailable/,
  );
  assert.equal(listeners.size, 0);
});
