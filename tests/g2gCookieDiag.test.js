const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const secret = "SECRETVALUE123";
const now = Date.UTC(2030, 0, 1);
const payload = Buffer.from(JSON.stringify({ exp: now / 1000 })).toString("base64url");
const token = "header." + payload + "." + secret;
const cookie = "refresh_token=old-" + secret;

function loadG2G(post) {
  const keys = { userId: "123", cookie };
  const settings = { marketplaces: { g2g: keys } };
  const deps = {
    axios: { post },
    "./settings": {
      loadSettings: () => settings,
      updateSettings: async (mutate) => mutate(settings),
    },
    "./secretBox": { encrypt: (v) => v, decrypt: (v) => v },
    "./g2gSessionLock": {
      withG2gSessionLock: (work) => work({ assertOwned: async () => {} }),
    },
  };
  const path = require.resolve("../utils/marketplaces");
  const load = Module._load;
  delete require.cache[path];
  try {
    Module._load = function (name, parent, isMain) {
      if (parent?.filename === path && Object.hasOwn(deps, name)) return deps[name];
      return load.call(this, name, parent, isMain);
    };
    return { mp: require(path), keys };
  } finally {
    Module._load = load;
    delete require.cache[path];
  }
}

test("cookie descriptions use the original jar and report lifetimes and clearing", () => {
  const { mp } = loadG2G();
  const prior = new Map([["sid", secret + "=old"]]);
  const headers = [
    "sid=" + secret + "=new; max-age=8100; Expires=Wed, 02 Jan 2030 00:00:00 GMT",
    "sid=" + secret + "=old; Path=/",
    "fresh=" + secret + "; eXpIrEs=Tue, 01 Jan 2030 02:00:00 GMT",
    "empty=; Path=/",
    "removed=" + secret + "; Max-Age=0",
    "negative=" + secret + "; Max-Age=-1",
    "expired=" + secret + "; Expires=Mon, 31 Dec 2029 23:59:59 GMT",
    secret, // A malformed line has no name to log.
  ];
  assert.equal(mp.g2gDescribeSetCookie(headers, prior, now),
    "sid[8100s rotated], sid[session same], fresh[7200s new], empty[session new cleared], " +
    "removed[0s new cleared], negative[-1s new cleared], expired[-1s new cleared], invalid");
  assert.deepEqual([...prior], [["sid", secret + "=old"]]);
  assert.equal(mp.g2gDescribeSetCookie(undefined, prior), "none");
});

test("a successful exchange logs exactly the expiry and cookie metadata", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  const { mp, keys } = loadG2G(async () => ({
    data: { payload: { accessToken: token } },
    headers: { "set-cookie": ["refresh_token=" + secret + "; Max-Age=8100"] },
  }));
  assert.equal(await mp.g2gRefreshAccess(), token);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[
    "g2g cookie diag: ok exp=2030-01-01T00:00:00.000Z set-cookie=refresh_token[8100s rotated]",
  ]]);
  assert.equal(error.mock.callCount(), 0);
  assert.equal(keys.cookie, "refresh_token=" + secret);
});

for (const status of [401, 200]) {
  test("HTTP " + status + " rejection logs only the upstream metadata, once across cooldown", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const error = t.mock.method(console, "error", () => {});
    const response = {
      status,
      data: { code: 4001, message: secret },
      headers: { "set-cookie": "refresh_token=" + secret + "; Max-Age=0" },
    };
    const { mp, keys } = loadG2G(async () => {
      if (status === 401) throw Object.assign(new Error(secret), { response });
      return response;
    });
    await assert.rejects(mp.g2gRefreshAccess(), { status: 440 });
    await assert.rejects(mp.g2gRefreshAccess(), { status: 440 });
    assert.deepEqual(error.mock.calls.map((call) => call.arguments), [[
      "g2g cookie diag: refused " + status + " 4001 exp=- set-cookie=refresh_token[0s rotated cleared]",
    ]]);
    assert.equal(log.mock.callCount(), 0);
    assert.equal(keys.cookie, cookie);
  });
}

test("logging failures preserve both the renewal result and the refusal", async (t) => {
  const fail = () => { throw new Error("log unavailable"); };
  t.mock.method(console, "log", fail);
  t.mock.method(console, "error", fail);
  const success = loadG2G(async () => ({ data: { access_token: token } }));
  assert.equal(await success.mp.g2gRefreshAccess(), token);
  const refusal = loadG2G(async () => ({ status: 200, data: { code: 4401 } }));
  await assert.rejects(refusal.mp.g2gRefreshAccess(), { status: 440 });
});

test("a network failure with no response is logged as no-response, not a refusal", async (t) => {
  const error = t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  const { mp, keys } = loadG2G(async () => {
    throw Object.assign(new Error("socket hang up " + secret), { code: "ECONNRESET" });
  });
  await assert.rejects(mp.g2gRefreshAccess());
  assert.deepEqual(error.mock.calls.map((call) => call.arguments[0]).filter((l) => String(l).startsWith("g2g cookie diag:")),
    ["g2g cookie diag: no-response exp=- set-cookie=none"]);
  for (const call of error.mock.calls) assert.ok(!String(call.arguments[0]).includes(secret));
  assert.equal(keys.cookie, cookie);
});
