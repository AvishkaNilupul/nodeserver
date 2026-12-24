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
      path.join(__dirname, "../extensions/twitch-capture/private-session.js"),
      "utf8",
    ),
    context,
  );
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
      if (ms >= 5000) return 1; // API responses resolve before their watchdogs.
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
      path.join(__dirname, "../extensions/twitch-capture/private-session.js"),
      "utf8",
    ),
    context,
  );
  vm.runInContext(
    fs.readFileSync(
      path.join(__dirname, "../extensions/twitch-capture/background.js"),
      "utf8",
    ),
    context,
  );
  await new Promise(setImmediate); // Drain the initial unpaired startup tick.
  key = "fixture_pairing_key";
  // Fault tests below exercise capture/commit recovery with a private-session
  // adapter. Real Chrome window/store/probe behavior has its own fixture suite.
  vm.runInContext(
    `
    privateCapture.open = async (_ip, record) => {
      const value = { windowId: 7, probeTabId: 41, tabId: null, cookieStoreId: "private" };
      await record(value); return value;
    };
    privateCapture.verify = async () => {};
    privateCapture.close = async (context) => {
      let failure;
      try { await closeCaptureTab(context?.tabId); } catch (error) { failure = error; }
      await clearCookies();
      if (failure) throw failure;
    };
  `,
    context,
  );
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
      get: async () => ({ id: 42 }),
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
  assert.deepEqual(events, ["remove:42", "clear"]);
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
test("stubborn cookies stop cleanup after two removal attempts", async () => {
  const f = fixture();
  let removals = 0,
    reads = 0;
  f.context.chrome.cookies = {
    getAll: async () => {
      reads++;
      return [
        { name: "login", domain: ".twitch.tv", path: "/", value: "fixture" },
      ];
    },
    remove: async () => {
      removals++;
      throw new Error("cookie API unavailable");
    },
  };
  await assert.rejects(
    vm.runInContext("clearCookies()", f.context),
    /cookie_cleanup_failed/,
  );
  assert.equal(removals, 2);
  assert.equal(reads, 3);
});
test("cleanup retries one transient removal failure and verifies the empty jar", async () => {
  const f = fixture();
  let removals = 0,
    jar = [
      { name: "login", domain: ".twitch.tv", path: "/", value: "fixture" },
    ];
  f.context.chrome.cookies = {
    getAll: async () => jar,
    remove: async () => {
      if (++removals === 1) throw new Error("temporary");
      jar = [];
    },
  };
  await vm.runInContext("clearCookies()", f.context);
  assert.equal(removals, 2);
});
test("read retries stop at three network failures and do not retry authorization or rate limits", async () => {
  for (const status of [0, 401, 429]) {
    const f = fixture();
    await Promise.resolve();
    f.key("fixture_pairing_key");
    f.context.setTimeout = (fn, ms) => {
      if (ms < 5000) fn();
      return 1;
    };
    let requests = 0;
    f.context.fetch = async () => {
      requests++;
      if (!status) throw new TypeError("Failed to fetch");
      return {
        ok: false,
        status,
        json: async () => ({ success: false, error: "request_denied" }),
      };
    };
    await assert.rejects(
      vm.runInContext('apiRead("/jobs/fixture/checkpoint")', f.context),
    );
    assert.equal(requests, status ? 1 : 3);
  }
});
async function captureFaultFixture() {
  const f = await rotationFixture(),
    events = [],
    saved = {},
    requests = [];
  let outcome = "saved";
  f.context.chrome.runtime.getManifest = () => ({ version: "0.2.6" });
  f.context.chrome.storage.session = {
    get: async () => ({ ...saved }),
    set: async (v) => Object.assign(saved, v),
    remove: async (keys) => {
      for (const key of [].concat(keys)) delete saved[key];
    },
  };
  f.context.chrome.tabs = {
    get: async () => ({ id: 42 }),
    create: async () => {
      events.push("create");
      return { id: 42 };
    },
    remove: async (id) => events.push("close:" + id),
    sendMessage: async () => events.push("submit"),
  };
  f.context.chrome.scripting = { executeScript: async () => {} };
  f.context.fetch = async (url, options) => {
    requests.push({ url, method: options.method });
    if (url.endsWith("/ip"))
      return {
        ok: true,
        json: async () => ({ success: true, ip: "198.51.100.1" }),
      };
    if (url.endsWith("/capture")) throw new TypeError("Lost reply");
    if (url.endsWith("/checkpoint")) {
      if (outcome === "offline") throw new TypeError("Failed to fetch");
      return {
        ok: true,
        json: async () => ({
          success: true,
          job: {
            state: outcome === "active" ? "logging_in" : "captured",
            active: outcome === "active",
            holdReleased: outcome !== "active",
          },
        }),
      };
    }
    if (url.endsWith("/failed") && outcome === "offline")
      throw new TypeError("Failed to fetch");
    return {
      ok: true,
      json: async () => ({ success: true, command: "paused" }),
    };
  };
  f.context.events = events;
  vm.runInContext(
    'clearCookies=async()=>events.push("clear");tabLoaded=async()=>{};prepareLoginTab=async()=>{};cookies=async()=>[{name:"login",value:"fixture"},{name:"auth-token",value:"synthetic_auth"}]',
    f.context,
  );
  return {
    ...f,
    events,
    saved,
    requests,
    outcome: (v) => {
      outcome = v;
    },
  };
}
const captureCall =
  'capture({id:"fixture_job",nonce:"fixture_nonce",login:"fixture",password:"synthetic_password"},"198.51.100.1")';
test("a lost save reply is reconciled by one read without repeating upload or login", async () => {
  const f = await captureFaultFixture();
  await vm.runInContext(captureCall, f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/capture")).length, 1);
  assert.equal(
    f.requests.filter((r) => r.url.endsWith("/checkpoint")).length,
    1,
  );
  assert.equal(f.requests.filter((r) => r.url.endsWith("/failed")).length, 0);
  assert.equal(f.events.filter((x) => x === "submit").length, 1);
  assert.match(vm.runInContext("lastStatus", f.context), /server confirmed/);
  assert.equal(f.saved.active, undefined);
});
test("an uncertain save stops locally without racing its commit or retrying mutations", async () => {
  const f = await captureFaultFixture();
  f.outcome("offline");
  await vm.runInContext(captureCall, f.context);
  for (let i = 0; i < 4; i++) await vm.runInContext("tick()", f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/capture")).length, 1);
  assert.equal(
    f.requests.filter((r) => r.url.endsWith("/checkpoint")).length,
    3,
  );
  assert.equal(f.requests.filter((r) => r.url.endsWith("/failed")).length, 0);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/stop")).length, 1);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 0);
  assert.equal(f.saved.halt.reason, "capture_result_uncertain");
});
test("a failed login notification is sent once before local review blocks further work", async () => {
  const f = await captureFaultFixture();
  f.outcome("offline");
  f.context.chrome.tabs.sendMessage = async () => {
    throw new Error("tab closed");
  };
  await vm.runInContext(captureCall, f.context);
  for (let i = 0; i < 3; i++) await vm.runInContext("tick()", f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/failed")).length, 1);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/capture")).length, 0);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/stop")).length, 1);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 0);
});
test("failed final cleanup blocks all later credential polls", async () => {
  const f = await captureFaultFixture();
  vm.runInContext(
    'clearCookies=async()=>{throw Error("cookie_cleanup_failed")}',
    f.context,
  );
  await vm.runInContext(captureCall, f.context);
  for (let i = 0; i < 4; i++) await vm.runInContext("tick()", f.context);
  assert.equal(f.saved.halt.reason, "cookie_cleanup_failed");
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 0);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/stop")).length, 1);
});
test("an interrupted worker preserves the hold and requires a closed job before local recovery", async () => {
  const f = await captureFaultFixture();
  f.outcome("active");
  f.saved.active = { id: "fixture_job", login: "fixture", tabId: 42 };
  await vm.runInContext("tick()", f.context);
  assert.equal(f.saved.halt.reason, "capture_interrupted");
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 0);
  assert.equal(f.events.filter((x) => x === "submit").length, 0);
  await vm.runInContext("tick()", f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/stop")).length, 1);
  f.outcome("saved");
  await vm.runInContext("tick(true)", f.context);
  assert.equal(f.saved.halt, undefined);
  assert.equal(f.saved.active, undefined);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 0);
  await vm.runInContext("tick()", f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 1);
});
test("simultaneous ticks lock before the asynchronous pairing read", async () => {
  const f = await captureFaultFixture();
  let resolve,
    reads = 0;
  f.context.chrome.storage.local.get = () => {
    reads++;
    if (reads > 1)
      return Promise.resolve({ pairingKey: "fixture_pairing_key" });
    return new Promise((r) => {
      resolve = r;
    });
  };
  const first = vm.runInContext("tick()", f.context);
  await vm.runInContext("tick()", f.context);
  resolve({ pairingKey: "fixture_pairing_key" });
  await first;
  assert.equal(reads, 3); // One dispatch tick plus keys for IP and poll requests.
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 1);
});
test("an empty login cookie jar ends at its deadline after one submission", async () => {
  const f = await captureFaultFixture();
  vm.runInContext("cookies=async()=>[]", f.context);
  await vm.runInContext(captureCall, f.context);
  assert.equal(f.events.filter((x) => x === "submit").length, 1);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/failed")).length, 1);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/capture")).length, 0);
  assert.match(vm.runInContext("lastStatus", f.context), /login timeout/);
  assert.equal(vm.runInContext("active", f.context), null);
});
test("failed tab closure still attempts cookie cleanup and prevents the next login", async () => {
  const f = await captureFaultFixture();
  f.context.chrome.tabs.remove = async () => {
    throw new Error("browser unavailable");
  };
  await vm.runInContext(captureCall, f.context);
  assert.equal(f.events.filter((x) => x === "clear").length, 1);
  assert.equal(f.saved.halt.reason, "capture_cleanup_failed");
  await vm.runInContext("tick()", f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/poll")).length, 0);
});
test("a lost credential response ends in review rather than repeated credential polls", async () => {
  const f = await captureFaultFixture();
  const baseFetch = f.context.fetch;
  let polls = 0;
  f.context.fetch = async (url, options) => {
    if (!url.endsWith("/poll")) return baseFetch(url, options);
    polls++;
    if (polls === 1) throw new TypeError("Lost credential reply");
    return {
      ok: true,
      json: async () => ({
        success: true,
        command: "wait_active",
        job: { _id: "fixture_job", active: true },
      }),
    };
  };
  for (let i = 0; i < 4; i++) await vm.runInContext("tick()", f.context);
  assert.equal(polls, 2);
  assert.equal(f.events.filter((x) => x === "submit").length, 0);
  assert.equal(f.saved.halt.reason, "capture_interrupted");
  assert.equal(f.requests.filter((r) => r.url.endsWith("/stop")).length, 1);
});
test("an unavailable pairing-key read times out before any request is sent", async () => {
  const f = fixture();
  await new Promise(setImmediate);
  f.context.chrome.storage.local.get = () => new Promise(() => {});
  f.context.setTimeout = (fn) => {
    fn();
    return 1;
  };
  await assert.rejects(
    vm.runInContext('api("/poll", {})', f.context),
    /local_state_unavailable/,
  );
  assert.equal(f.calls.length, 0);
});
test("account failure is reported only after verified cleanup and then continues", async () => {
  const f = await captureFaultFixture(),
    original = f.context.fetch;
  let body;
  f.context.chrome.tabs.sendMessage = async () => {
    throw new Error("username_rejected");
  };
  f.context.fetch = async (url, options) => {
    if (!url.endsWith("/failed")) return original(url, options);
    f.events.push("failure reported");
    body = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({ success: true, skipped: true, continuing: true }),
    };
  };
  await vm.runInContext(captureCall, f.context);
  assert.equal(body.cleanupVerified, true);
  assert.equal(body.reason, "username_rejected");
  assert.deepEqual(f.events, [
    "create",
    "close:42",
    "clear",
    "failure reported",
  ]);
  assert.match(
    vm.runInContext("lastStatus", f.context),
    /Skipped fixture.*Continuing queue/,
  );
  assert.equal(f.saved.active, undefined);
  assert.equal(f.saved.halt, undefined);
});
test("cleanup failure cannot publish a skippable outcome", async () => {
  const f = await captureFaultFixture();
  f.context.chrome.tabs.sendMessage = async () => {
    throw new Error("username_rejected");
  };
  vm.runInContext(
    'clearCookies=async()=>{throw Error("cookie_cleanup_failed")}',
    f.context,
  );
  await vm.runInContext(captureCall, f.context);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/failed")).length, 0);
  assert.equal(f.requests.filter((r) => r.url.endsWith("/stop")).length, 1);
  assert.equal(f.saved.halt.reason, "cookie_cleanup_failed");
  assert.ok(f.saved.active);
});

test("local disconnect completes before browser cleanup and slot completion", async () => {
  const f = await captureFaultFixture();
  const original = f.context.fetch;
  f.context.fetch = async (url, options) => {
    if (url.endsWith("/capture")) {
      f.events.push("save");
      return {
        ok: true,
        json: async () => ({
          success: true,
          localDisconnect: true,
          login: "fixture",
          cookieCount: 12,
        }),
      };
    }
    if (url.endsWith("/local/finish")) {
      f.events.push("finish");
      return {
        ok: true,
        json: async () => ({ success: true, finished: true }),
      };
    }
    return original(url, options);
  };
  f.context.disconnectOnMac = async () => f.events.push("disconnect_verified");
  await vm.runInContext(captureCall, f.context);
  assert.ok(f.events.indexOf("save") < f.events.indexOf("disconnect_verified"));
  assert.ok(
    f.events.indexOf("disconnect_verified") < f.events.indexOf("close:42"),
  );
  assert.ok(f.events.indexOf("close:42") < f.events.lastIndexOf("clear"));
  assert.ok(f.events.lastIndexOf("clear") < f.events.indexOf("finish"));
});
test("an uncertain local disconnect stops dispatch after cleanup and never finishes the slot", async () => {
  const f = await captureFaultFixture();
  const original = f.context.fetch;
  f.context.fetch = async (url, options) => {
    if (url.endsWith("/capture"))
      return {
        ok: true,
        json: async () => ({
          success: true,
          localDisconnect: true,
          login: "fixture",
          cookieCount: 12,
        }),
      };
    return original(url, options);
  };
  f.context.disconnectOnMac = async () => {
    throw Error("uncertain");
  };
  await vm.runInContext(captureCall, f.context);
  assert.ok(f.events.includes("close:42"));
  assert.equal(f.requests.filter((x) => x.url.endsWith("/stop")).length, 1);
  assert.equal(
    f.requests.filter((x) => x.url.endsWith("/local/finish")).length,
    0,
  );
});

test("private exit failure prevents sending credentials and does not upload a jar", async () => {
  const f = await captureFaultFixture();
  f.context.privateProofFails = true;
  vm.runInContext(
    'privateCapture.verify=async()=>{throw Error("private_exit_mismatch")}',
    f.context,
  );
  await vm.runInContext(captureCall, f.context);
  assert.equal(f.events.filter((x) => x === "submit").length, 0);
  assert.equal(f.requests.filter((x) => x.url.endsWith("/capture")).length, 0);
  assert.equal(f.requests.filter((x) => x.url.endsWith("/failed")).length, 1);
});

test("capture polls only its explicitly selected private cookie store", async () => {
  const f = await captureFaultFixture();
  f.context.storeReads = [];
  vm.runInContext(
    'cookies=async(storeId)=>{storeReads.push(storeId);return [{name:"login",value:"fixture"},{name:"auth-token",value:"synthetic_auth"}]}',
    f.context,
  );
  await vm.runInContext(captureCall, f.context);
  assert.ok(f.context.storeReads.length >= 2);
  assert.ok(f.context.storeReads.every((storeId) => storeId === "private"));
});

test("an active login stops when heartbeat observes a lost VPN or changed exit", async () => {
  const f = await captureFaultFixture();
  vm.runInContext(
    'running=true;active={id:"fixture_job",vpnRequired:true,vpnCountry:"JP",expectedIp:"198.51.100.9"}',
    f.context,
  );
  await vm.runInContext("tick()", f.context);
  assert.equal(
    vm.runInContext("active.failure", f.context),
    "capture_vpn_not_ready",
  );
  assert.equal(f.events.filter((x) => x === "submit").length, 0);
});

test("a late failure from a previous heartbeat cannot stop the next account", async () => {
  const f = await captureFaultFixture();
  let rejectProbe;
  f.context.fetch = () =>
    new Promise((_resolve, reject) => {
      rejectProbe = reject;
    });
  vm.runInContext(
    'running=true;active={id:"old_job",vpnRequired:true}',
    f.context,
  );
  const heartbeat = vm.runInContext("tick()", f.context);
  await new Promise(setImmediate);
  vm.runInContext('active={id:"new_job",vpnRequired:true}', f.context);
  rejectProbe(new TypeError("network unavailable"));
  await heartbeat;
  assert.equal(vm.runInContext("active.id", f.context), "new_job");
  assert.equal(vm.runInContext("active.failure", f.context), undefined);
});

test("unknown capture errors retain the failure stage without reflecting raw error contents", async () => {
  const f = await captureFaultFixture();
  f.context.chrome.scripting.executeScript = async () => {
    throw Error("untrusted error body");
  };
  await vm.runInContext(captureCall, f.context);
  const detail = vm.runInContext("lastCaptureError", f.context);
  assert.match(detail, /capture_failed during preparing login page/);
  assert.ok(!detail.includes("untrusted error body"));
});
