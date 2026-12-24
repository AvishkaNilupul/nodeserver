const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createPrivateCapture,
} = require("../extensions/twitch-capture/private-session");

function fixture() {
  const state = {
    allowed: true,
    windows: [],
    records: [],
    created: 0,
    regularCookieReads: 0,
    ip: "198.51.100.1",
    closeFails: false,
    loaded: false,
  };
  const chrome = {
    extension: { isAllowedIncognitoAccess: async () => state.allowed },
    windows: {
      getAll: async () => structuredClone(state.windows),
      create: async (options) => {
        assert.equal(options.incognito, true);
        state.created++;
        const window = {
          id: 7,
          incognito: true,
          tabs: [{ id: 41, incognito: true, url: options.url }],
        };
        state.windows.push(window);
        return structuredClone(window);
      },
      remove: async (id) => {
        if (state.closeFails) throw Error("browser unavailable");
        state.windows = state.windows.filter((window) => window.id !== id);
      },
    },
    tabs: {
      remove: async (id) => {
        for (const window of state.windows)
          window.tabs = window.tabs.filter((tab) => tab.id !== id);
      },
    },
    cookies: {
      getAllCookieStores: async () => {
        assert.equal(state.loaded, true);
        return [
          { id: "regular", tabIds: [1] },
          { id: "private", tabIds: [41] },
        ];
      },
      getAll: async () => {
        state.regularCookieReads++;
        throw Error("regular jar must not be read");
      },
      remove: async () => {
        throw Error("cookie deletion must not be used");
      },
    },
    scripting: {
      executeScript: async ({ target, args }) => {
        assert.deepEqual(args, ["fixture_pairing_key"]);
        assert.equal(target.tabId, 41);
        return [{ result: state.ip }];
      },
    },
  };
  const helper = createPrivateCapture(
    chrome,
    async (operation) => operation,
    async () => {
      state.loaded = true;
    },
    async () => "fixture_pairing_key",
  );
  const open = () =>
    helper.open("198.51.100.1", async (context) =>
      state.records.push(structuredClone(context)),
    );
  return { state, chrome, helper, open };
}

test("fresh sessions use the private tab store and leave regular cookies untouched", async () => {
  const f = fixture(),
    context = await f.open();
  assert.equal(context.cookieStoreId, "private");
  assert.equal(f.state.records[0].windowId, 7);
  assert.equal(f.state.records[0].cookieStoreId, null);
  await f.helper.verify(context, "198.51.100.1");
  await f.helper.close(context);
  assert.equal(f.state.windows.length, 0);
  assert.equal(f.state.regularCookieReads, 0);
  await f.open();
  assert.equal(f.state.created, 2);
});

test("permission denial and pre-existing private windows prevent session creation", async () => {
  const f = fixture();
  f.state.allowed = false;
  await assert.rejects(f.open(), /incognito_permission_required/);
  f.state.allowed = true;
  f.state.windows = [{ id: 9, incognito: true, tabs: [] }];
  await assert.rejects(f.open(), /private_session_in_use/);
  assert.equal(f.state.created, 0);
});

test("private exit mismatch fails verification before any login", async () => {
  const f = fixture(),
    context = await f.open();
  f.state.ip = "198.51.100.2";
  await assert.rejects(
    f.helper.verify(context, "198.51.100.1"),
    /private_exit_mismatch/,
  );
});

test("a navigated probe or newly added private window invalidates the proof", async () => {
  const f = fixture(),
    context = await f.open();
  f.state.windows[0].tabs[0].url = "https://example.com/";
  await assert.rejects(
    f.helper.verify(context, "198.51.100.1"),
    /private_session_unavailable/,
  );
  f.state.windows.push({ id: 9, incognito: true, tabs: [] });
  await assert.rejects(
    f.helper.verify(context, "198.51.100.1"),
    /private_session_in_use/,
  );
});

test("cleanup preserves an operator-added tab and refuses to certify an empty session", async () => {
  const f = fixture(),
    context = await f.open();
  context.tabId = 42;
  f.state.windows[0].tabs.push(
    { id: 42, incognito: true },
    { id: 99, incognito: true },
  );
  await assert.rejects(
    f.helper.close(context),
    /private_session_cleanup_failed/,
  );
  assert.deepEqual(
    f.state.windows[0].tabs.map((tab) => tab.id),
    [99],
  );
});

test("another private window retaining the cookie store blocks successful cleanup", async () => {
  const f = fixture(),
    context = await f.open();
  f.state.windows.push({
    id: 9,
    incognito: true,
    tabs: [{ id: 99, incognito: true }],
  });
  await assert.rejects(
    f.helper.close(context),
    /private_session_cleanup_failed/,
  );
  assert.deepEqual(
    f.state.windows.map((window) => window.id),
    [9],
  );
});

test("interrupted creation without recorded IDs cannot close an unknown private window", async () => {
  const f = fixture();
  f.state.windows.push({
    id: 9,
    incognito: true,
    tabs: [{ id: 99, incognito: true }],
  });
  await assert.rejects(f.helper.close(null), /private_session_cleanup_failed/);
  assert.equal(f.state.windows.length, 1);
});

test("failed window close remains a cleanup failure and retains recovery information", async () => {
  const f = fixture(),
    context = await f.open();
  f.state.closeFails = true;
  await assert.rejects(f.helper.close(context), /browser unavailable/);
  assert.equal(f.state.windows[0].id, context.windowId);
  assert.equal(f.state.records.at(-1).cookieStoreId, "private");
});

test("the private probe authenticates only to the existing server and keeps its key out of URLs and saved markers", async () => {
  const f = fixture(),
    context = await f.open(),
    previousFetch = global.fetch,
    requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ success: true, ip: f.state.ip }) };
  };
  f.chrome.scripting.executeScript = async ({ func, args }) => [
    { result: await func(...args) },
  ];
  try {
    await f.helper.verify(context, f.state.ip);
  } finally {
    global.fetch = previousFetch;
  }
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    "https://redeemhub.lets.game/api/twitch-capture-agent/ip",
  );
  assert.equal(
    requests[0].options.headers.Authorization,
    "Bearer fixture_pairing_key",
  );
  assert.equal(requests[0].options.credentials, "omit");
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(requests[0].options.body, undefined);
  assert.ok(!JSON.stringify(f.state.records).includes("fixture_pairing_key"));
});

test("window-close confirmation tolerates a transient closing snapshot without a second close", async () => {
  const f = fixture(),
    context = await f.open(),
    getAll = f.chrome.windows.getAll;
  let stale = null,
    removes = 0;
  f.chrome.windows.remove = async () => {
    removes++;
    stale = structuredClone(f.state.windows);
    f.state.windows = [];
  };
  f.chrome.windows.getAll = async () => {
    if (stale) {
      const value = stale;
      stale = null;
      return value;
    }
    return getAll();
  };
  await f.helper.close(context);
  assert.equal(removes, 1);
  assert.equal(f.state.windows.length, 0);
});

test("revoked incognito access cannot falsely certify that an invisible private window was closed", async () => {
  const f = fixture(),
    context = await f.open();
  f.state.allowed = false;
  await assert.rejects(
    f.helper.close(context),
    /private_session_cleanup_failed/,
  );
  assert.equal(f.state.windows.length, 1);
});
