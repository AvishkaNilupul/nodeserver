// G2G's new website (~2026-12-01) moved the seller login into cookies. The
// browser renews through POST www.g2g.com/api/authenticate-user with every
// g2g.com cookie and gets {payload:{accessToken}}; the old trio alone is
// refused by both that route and sls /user/refresh_access (prod, 2026-12-04:
// HTTP 401 code 4001 plus Set-Cookie Max-Age=0 on the six login cookies).
// These tests pin the cookie-line path the connector now prefers.
//
// No network and no DB: axios, utils/settings and utils/secretBox are replaced
// at require time (same harness as tests/g2g.test.js).
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const SELLER = "5700688";

function jwt(secondsFromNow, extra) {
  const body = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsFromNow, ...(extra || {}) }),
  ).toString("base64");
  return "hdr." + body + ".sig";
}

const STALE_TOKEN = jwt(-60);
const FRESH_TOKEN = jwt(900, { sub: SELLER });

const COOKIE =
  "G2GSSRSESID=ssr-1; refresh_token=5700688.rt-cookie; active_device_token=adt-cookie; " +
  "long_lived_token=llt-cookie; G2GSESID_V4=v4-1; S3ID=s3; S3RM=s3rm";

function okBody(payload, headers) {
  return { data: { code: 2000, payload }, headers: headers || {} };
}

function httpError(status, data) {
  const e = new Error("Request failed with status code " + status);
  e.response = { status, data, headers: {} };
  return e;
}

function loadG2G({ respond, keys, beforeUpdate } = {}) {
  const calls = [];
  const store = {
    marketplaces: {
      g2g: {
        userId: SELLER,
        accessToken: STALE_TOKEN,
        refreshToken: "rt-original",
        activeDeviceToken: "adt-original",
        ...(keys || {}),
      },
    },
  };
  const record = async (call) => {
    calls.push(call);
    if (!respond) return okBody({});
    return respond(call, calls.length);
  };
  const fakeAxios = async (cfg) =>
    record({
      method: String(cfg.method || "get").toLowerCase(),
      url: cfg.url,
      params: cfg.params || {},
      body: cfg.data,
      headers: cfg.headers || {},
      transport: { httpAgent: cfg.httpAgent, httpsAgent: cfg.httpsAgent, proxy: cfg.proxy },
    });
  for (const verb of ["get", "post", "put", "patch", "delete"]) {
    fakeAxios[verb] = async (url, a, b) => {
      const cfg = (verb === "get" || verb === "delete" ? a : b) || {};
      return record({
        method: verb,
        url,
        params: cfg.params || {},
        body: verb === "get" || verb === "delete" ? undefined : a,
        headers: cfg.headers || {},
        transport: { httpAgent: cfg.httpAgent, httpsAgent: cfg.httpsAgent, proxy: cfg.proxy },
      });
    };
  }
  const mpPath = require.resolve("../utils/marketplaces");
  const settingsPath = require.resolve("../utils/settings");
  const secretPath = require.resolve("../utils/secretBox");
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "axios") return fakeAxios;
    if (request === "./g2gSessionLock") return { withG2gSessionLock: fn => fn({assertOwned: async () => {}}) };
    try {
      const file = Module._resolveFilename(request, parent, isMain);
      if (file === settingsPath) {
        return { loadSettings: () => store, saveSettings: async () => {}, updateSettings: async mutate => { if(beforeUpdate) await beforeUpdate(store); mutate(store); } };
      }
      if (file === secretPath) {
        const same = (v) => (v == null ? "" : String(v));
        return { encrypt: same, decrypt: same, isEncrypted: () => false };
      }
    } catch {
      /* not resolvable — fall through */
    }
    return origLoad.apply(this, arguments);
  };
  delete require.cache[mpPath];
  delete require.cache[settingsPath];
  delete require.cache[secretPath];
  let mp;
  try {
    mp = require(mpPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[mpPath];
    delete require.cache[settingsPath];
    delete require.cache[secretPath];
  }
  return { mp, calls, store, g2g: () => store.marketplaces.g2g };
}

const AUTH_URL = "https://www.g2g.com/api/authenticate-user";
const isAuth = (c) => c.url === AUTH_URL;

/* ------------------------- 1. the renewal request ------------------------ */

test("with a cookie line stored, renewal goes to /api/authenticate-user, never refresh_access", async () => {
  const { mp, calls, g2g } = loadG2G({
    keys: { cookie: COOKIE },
    respond: (c) => (isAuth(c) ? okBody({ accessToken: FRESH_TOKEN }) : okBody({})),
  });

  assert.strictEqual(await mp.g2gRefreshAccess(), FRESH_TOKEN);
  assert.strictEqual(calls.length, 1);
  const c = calls[0];
  assert.strictEqual(c.method, "post");
  assert.strictEqual(c.url, AUTH_URL);
  // Akamai answers 411 to a POST without Content-Length: the body must be "".
  assert.strictEqual(c.body, "");
  assert.strictEqual(c.headers.Cookie, COOKIE, "the whole stored line, untouched");
  assert.strictEqual(c.headers.Origin, "https://www.g2g.com");
  assert.ok(!calls.some((x) => /refresh_access/.test(x.url)));
  assert.strictEqual(g2g().accessToken, FRESH_TOKEN);
  assert.strictEqual(g2g().cookie, COOKIE, "no Set-Cookie, so the line is left alone");
});

test("without a cookie line the old trio path is still used", async () => {
  const { mp, calls } = loadG2G({
    respond: () => okBody({ access_token: FRESH_TOKEN }),
  });
  await mp.g2gRefreshAccess();
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].url, /sls\.g2g\.com\/user\/refresh_access$/);
});

/* ---------------------- 2. cookies G2G sends back ------------------------ */

test("a successful renewal folds Set-Cookie back in: replaced, added and expired cookies", async () => {
  const { mp, g2g } = loadG2G({
    keys: { cookie: COOKIE },
    respond: () =>
      okBody(
        { accessToken: FRESH_TOKEN },
        {
          "set-cookie": [
            "G2GSSRSESID=ssr-2; Domain=.g2g.com; Path=/; HttpOnly; Secure",
            "refresh_token=5700688.rt-rotated; Domain=.g2g.com; Path=/",
            "NEWONE=n1; Path=/",
            "S3RM=; Max-Age=0; Domain=.g2g.com; Path=/",
            "S3ID=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
          ],
        },
      ),
  });

  await mp.g2gRefreshAccess();
  const jar = new Map(g2g().cookie.split("; ").map((p) => p.split("=")));
  assert.strictEqual(jar.get("G2GSSRSESID"), "ssr-2");
  assert.strictEqual(jar.get("refresh_token"), "5700688.rt-rotated");
  assert.strictEqual(jar.get("NEWONE"), "n1");
  assert.ok(!jar.has("S3RM"), "Max-Age=0 removes the cookie");
  assert.ok(!jar.has("S3ID"), "an expired cookie is removed");
  assert.strictEqual(jar.get("G2GSESID_V4"), "v4-1", "untouched cookies stay");
  // The trio follows the cookie line, so the fallback path and `configured`
  // never point at a session the cookie line has already moved past.
  assert.strictEqual(g2g().refreshToken, "5700688.rt-rotated");
  assert.strictEqual(g2g().activeDeviceToken, "adt-cookie");
  assert.strictEqual(g2g().accessToken, FRESH_TOKEN);
});

/* ------------------------ 3. a refused session -------------------------- */

test("a refused cookie session is the 440 sentinel, keeps the stored line and cools down", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { mp, calls, g2g } = loadG2G({
    keys: { cookie: COOKIE },
    respond: (c) => {
      if (isAuth(c)) {
        const e = httpError(401, { code: 4001, messages: [{ text: "private response message" }], payload: {} });
        e.response.headers = {
          "set-cookie": [
            "refresh_token=; Max-Age=0; Domain=.g2g.com; Path=/",
            "G2GSSRSESID=; Max-Age=0; Domain=.g2g.com; Path=/; HttpOnly",
          ],
        };
        throw e;
      }
      return okBody({});
    },
  });

  const lastRejection = {
    mode: "cookie", httpStatus: 401, apiCode: 4001, rejectedAt: new Date(now).toISOString(),
  };
  const retryAt = new Date(now + 10 * 60 * 1000).toISOString();
  await assert.rejects(mp.g2gRefreshAccess(), (err) => {
    assert.strictEqual(err.status, 440);
    assert.deepStrictEqual(err.g2gSession, { source: "upstream", lastRejection, retryAt });
    assert.match(err.message, /^G2G refresh failed \(HTTP 401, G2G code 4001\): upstream cookie rejection/);
    assert.match(err.message, /Sign in.*cookie line.*Marketplace keys > G2G/);
    assert.doesNotMatch(err.message, /private response message|ssr-1|G2GSSRSESID|refresh_token|HTTP 440/);
    return true;
  });
  // The logout Set-Cookie of a refused session must never wipe what is stored.
  assert.strictEqual(g2g().cookie, COOKIE);
  assert.strictEqual(g2g().refreshToken, "rt-original");

  // Inside the cooldown nothing goes out.
  now += 60 * 1000;
  await assert.rejects(mp.g2gRefreshAccess(), (err) => {
    assert.strictEqual(err.status, 440);
    assert.deepStrictEqual(err.g2gSession, { source: "cooldown", lastRejection, retryAt });
    assert.match(err.message, /^G2G refresh failed \(local cooldown\): no renewal sent/);
    assert.ok(err.message.includes(retryAt));
    assert.match(err.message, /Last upstream cookie rejection \(HTTP 401, G2G code 4001\)/);
    return true;
  });
  assert.strictEqual(calls.filter(isAuth).length, 1);

  // A new paste is tried at once, cooldown or not.
  await mp.setKeys("g2g", { cookie: COOKIE.replace("ssr-1", "ssr-9") });
  await assert.rejects(mp.g2gRefreshAccess(), { status: 440 });
  assert.strictEqual(calls.filter(isAuth).length, 2);

  now += 11 * 60 * 1000;
  await assert.rejects(mp.g2gRefreshAccess(), { status: 440 });
  assert.strictEqual(calls.filter(isAuth).length, 3);
});

test("both in-band session rejection codes preserve the actual HTTP 200 response", async () => {
  for (const code of [4001, 4401]) {
    const { mp } = loadG2G({
      keys: { cookie: COOKIE },
      respond: () => ({ status: 200, data: { code, messages: [{ text: "private response message" }], payload: {} } }),
    });
    await assert.rejects(mp.g2gRefreshAccess(), (err) => {
      assert.strictEqual(err.status, 440);
      assert.strictEqual(err.g2gSession.source, "upstream");
      assert.strictEqual(err.g2gSession.lastRejection.httpStatus, 200);
      assert.strictEqual(err.g2gSession.lastRejection.apiCode, code);
      assert.ok(err.message.startsWith(`G2G refresh failed (HTTP 200, G2G code ${code}): upstream cookie rejection`));
      assert.doesNotMatch(err.message, /private response message|HTTP 440/);
      return true;
    });
  }
});

test("a cookie HTTP 440 reports the wire status and omits unrecognized response details", async () => {
  const { mp } = loadG2G({
    keys: { cookie: COOKIE },
    respond() { throw httpError(440, { code: "private response detail" }); },
  });
  await assert.rejects(mp.g2gRefreshAccess(), (err) => {
    assert.strictEqual(err.status, 440);
    assert.strictEqual(err.g2gSession.source, "upstream");
    assert.strictEqual(err.g2gSession.lastRejection.httpStatus, 440);
    assert.strictEqual(err.g2gSession.lastRejection.apiCode, null);
    assert.match(err.message, /^G2G refresh failed \(HTTP 440\): upstream cookie rejection/);
    assert.doesNotMatch(err.message, /private response detail/);
    return true;
  });
});

/* -------------------- 4. seller calls on top of it ----------------------- */

test("a seller call with a stale token renews via the cookie line and retries with the raw token", async () => {
  const { mp, calls } = loadG2G({
    keys: { cookie: COOKIE },
    respond: (c) => {
      if (isAuth(c)) return okBody({ accessToken: FRESH_TOKEN });
      if (c.headers.authorization === STALE_TOKEN) throw httpError(401, { message: "Unauthorized" });
      return okBody({ preparing: 2, delivering: 1 });
    },
  });

  const r = await mp.g2gTest();
  assert.match(r.detail, /Connected as seller 5700688/);
  const seller = calls.filter((c) => !isAuth(c));
  assert.strictEqual(seller.length, 2);
  assert.strictEqual(seller[1].headers.authorization, FRESH_TOKEN, "raw token, no Bearer");
  assert.strictEqual(calls.filter(isAuth).length, 1);
});

test("the refresher renews a near-expiry token with only a cookie line stored", async () => {
  const { mp, calls } = loadG2G({
    keys: { cookie: COOKIE, refreshToken: "" },
    respond: () => okBody({ accessToken: FRESH_TOKEN }),
  });
  assert.strictEqual(await mp.g2gEnsureFreshToken(), true);
  assert.strictEqual(calls.filter(isAuth).length, 1);
});

/* ------------------------- 5. what a paste stores ------------------------ */

test("pasting the cookie line alone fills the seller id and the trio", async () => {
  const { mp, g2g } = loadG2G({
    keys: { userId: "", refreshToken: "", activeDeviceToken: "", accessToken: "" },
  });
  assert.strictEqual(mp.keyStatus().g2g.configured, false);

  await mp.setKeys("g2g", { cookie: "cookie: " + COOKIE.replace(/; /g, ";\n ") + "\n" });

  assert.strictEqual(g2g().cookie, COOKIE, "prefix and line breaks are cleaned up");
  assert.strictEqual(g2g().userId, SELLER);
  assert.strictEqual(g2g().refreshToken, "5700688.rt-cookie");
  assert.strictEqual(g2g().activeDeviceToken, "adt-cookie");
  assert.strictEqual(g2g().longLivedToken, "llt-cookie");
  const st = mp.keyStatus().g2g;
  assert.strictEqual(st.configured, true);
  assert.ok(st.fields.cookie, "the masked cookie is shown as saved");
  assert.ok(!st.fields.cookie.includes("rt-cookie"), "only a masked value leaves the server");
});

test("values typed in their own boxes win over the ones read from the cookie line", async () => {
  const { mp, g2g } = loadG2G();
  await mp.setKeys("g2g", { cookie: COOKIE, userId: "123", activeDeviceToken: "typed-adt" });
  assert.strictEqual(g2g().userId, "123");
  assert.strictEqual(g2g().activeDeviceToken, "typed-adt");
  assert.strictEqual(g2g().refreshToken, "5700688.rt-cookie");
});

test("a cookie-editor JSON export is turned into a header, other domains dropped", () => {
  const { mp } = loadG2G();
  const json = JSON.stringify([
    { name: "refresh_token", value: "5700688.x", domain: ".g2g.com" },
    { name: "G2GSSRSESID", value: "s", domain: "www.g2g.com" },
    { name: "_ga", value: "tracker", domain: ".google.com" },
  ]);
  assert.strictEqual(mp.g2gNormalizeCookie(json), "refresh_token=5700688.x; G2GSSRSESID=s");
  assert.strictEqual(mp.g2gNormalizeCookie('"a=1; b=2"'), "a=1; b=2");
});

test('configured login egress applies to renewal while seller order reads stay direct', async () => {
  const original = process.env.G2G_AUTH_PROXY_URL;
  process.env.G2G_AUTH_PROXY_URL = 'socks5h://127.0.0.1:1080';
  try {
    const { mp, calls } = loadG2G({
      keys: { cookie: COOKIE },
      respond: c => isAuth(c)
        ? okBody({ accessToken: FRESH_TOKEN })
        : c.headers.authorization === STALE_TOKEN
          ? Promise.reject(httpError(401, {}))
          : okBody({ preparing: 0, delivering: 0 }),
    });
    await mp.g2gOrderCounts();
    const auth = calls.find(isAuth);
    assert.ok(auth.transport.httpsAgent);
    assert.strictEqual(auth.transport.httpAgent, auth.transport.httpsAgent);
    assert.strictEqual(auth.transport.proxy, false);
    assert.ok(calls.filter(c => !isAuth(c)).every(c => !c.transport.httpsAgent));
  } finally {
    if (original === undefined) delete process.env.G2G_AUTH_PROXY_URL;
    else process.env.G2G_AUTH_PROXY_URL = original;
  }
});

test('invalid login egress refuses renewal without an unproxied fallback', async () => {
  const original = process.env.G2G_AUTH_PROXY_URL;
  process.env.G2G_AUTH_PROXY_URL = 'invalid-proxy-url';
  try {
    const { mp, calls } = loadG2G({ keys: { cookie: COOKIE } });
    await assert.rejects(mp.g2gRefreshAccess(), /proxy configuration is invalid/);
    assert.strictEqual(calls.length, 0);
  } finally {
    if (original === undefined) delete process.env.G2G_AUTH_PROXY_URL;
    else process.env.G2G_AUTH_PROXY_URL = original;
  }
});

test("an operator login saved after HTTP but before the settings commit defeats the stale rotation atomically", async () => {
  const { mp, g2g } = loadG2G({
    keys: { cookie: COOKIE },
    respond: () =>
      okBody(
        { accessToken: FRESH_TOKEN },
        { "set-cookie": ["refresh_token=5700688.old-response; Path=/"] },
      ),
    beforeUpdate: (store) => {
      store.marketplaces.g2g.cookie = "G2GSSRSESID=new-operator-login";
      store.marketplaces.g2g.accessToken = "new-operator-token";
    },
  });
  await assert.rejects(mp.g2gRefreshAccess(), /session changed during refresh/);
  assert.equal(g2g().cookie, "G2GSSRSESID=new-operator-login");
  assert.equal(g2g().accessToken, "new-operator-token");
});
test("a 401 for an old access token reuses another process replacement without rotating login again", async () => {
  let current;
  const { mp, calls, g2g } = loadG2G({
    keys: { cookie: COOKIE },
    respond: (call) => {
      if (isAuth(call))
        throw Error("must not renew an already rotated session");
      if (call.headers.authorization === STALE_TOKEN) {
        current().accessToken = FRESH_TOKEN;
        throw httpError(401, { message: "expired" });
      }
      assert.equal(call.headers.authorization, FRESH_TOKEN);
      return okBody({ preparing: 0 });
    },
  });
  current = g2g;
  await mp.g2gOrderCounts();
  assert.equal(calls.length, 2);
});

test("a seller ID and cookie can read orders without separate legacy credentials", async () => {
  const keys = {
    cookie: "G2GSSRSESID=test-session",
    refreshToken: "",
    activeDeviceToken: "",
    accessToken: "",
  };
  const { mp, calls } = loadG2G({
    keys,
    respond: (c) => isAuth(c) ? okBody({ accessToken: FRESH_TOKEN }) : okBody({ preparing: 0 }),
  });
  assert.equal(mp.keyStatus().g2g.configured, true);
  assert.deepEqual(await mp.g2gOrderCounts(), { preparing: 0 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].params.seller_id, SELLER);

  const missingSeller = loadG2G({ keys: { ...keys, userId: "" } });
  assert.equal(missingSeller.mp.keyStatus().g2g.configured, false);
  await assert.rejects(missingSeller.mp.g2gOrderCounts(), /not configured/);
  assert.equal(missingSeller.calls.length, 0);
});


test("seller mode uses the website refresh with raw authorization and rotates both representations", async () => {
  const previous = process.env.G2G_AUTH_MODE;
  process.env.G2G_AUTH_MODE = "seller";
  try {
    const { mp, calls, g2g } = loadG2G({
      keys: { cookie: COOKIE, longLivedToken: "long-original" },
      respond: (call) => {
        assert.ok(call.url.endsWith("/user/refresh_access"));
        assert.equal(call.headers.authorization, STALE_TOKEN);
        assert.equal(call.body.refresh_token, "rt-original");
        assert.equal(call.body.long_lived_token, "long-original");
        return okBody({ access_token: FRESH_TOKEN, refresh_token: "5700688.rotated",
          active_device_token: "device-rotated", long_lived_token: "long-rotated" });
      },
    });
    assert.equal(await mp.g2gRefreshAccess(), FRESH_TOKEN);
    assert.equal(calls.length, 1);
    assert.equal(g2g().refreshToken, "5700688.rotated");
    assert.equal(g2g().longLivedToken, "long-rotated");
    assert.match(g2g().cookie, /refresh_token=5700688.rotated/);
    assert.match(g2g().cookie, /active_device_token=device-rotated/);
    assert.match(g2g().cookie, /long_lived_token=long-rotated/);
    assert.match(g2g().cookie, /S3RM=s3rm/);
  } finally {
    if (previous === undefined) delete process.env.G2G_AUTH_MODE;
    else process.env.G2G_AUTH_MODE = previous;
  }
});

test("invalid seller renewal configuration fails before sending any request", async () => {
  const previous = process.env.G2G_AUTH_MODE;
  try {
    for (const [mode, keys, message] of [
      ["typo", {cookie: COOKIE}, /mode is invalid/],
      ["seller", {cookie: COOKIE, refreshToken: ""}, /requires refresh and device/],
    ]) {
      process.env.G2G_AUTH_MODE = mode;
      const {mp, calls} = loadG2G({keys});
      await assert.rejects(mp.g2gRefreshAccess(), message);
      assert.equal(calls.length, 0);
    }
  } finally {
    if (previous === undefined) delete process.env.G2G_AUTH_MODE;
    else process.env.G2G_AUTH_MODE = previous;
  }
});

test("seller rejection never falls back to SSR or writes rotated credentials", async () => {
  const previous = process.env.G2G_AUTH_MODE;
  process.env.G2G_AUTH_MODE = "seller";
  try {
    const {mp, calls, g2g} = loadG2G({ keys: {cookie: COOKIE},
      respond: () => { throw httpError(440, {code: 4401}); } });
    await assert.rejects(mp.g2gRefreshAccess(), /upstream legacy rejection/);
    await assert.rejects(mp.g2gRefreshAccess(), /local cooldown/);
    assert.equal(calls.length, 1);
    assert.equal(g2g().cookie, COOKIE);
    assert.equal(g2g().accessToken, STALE_TOKEN);
  } finally {
    if (previous === undefined) delete process.env.G2G_AUTH_MODE;
    else process.env.G2G_AUTH_MODE = previous;
  }
});


test("seller 401/4001 and in-band refusal codes enter cooldown without another request", async () => {
  const previous = process.env.G2G_AUTH_MODE;
  process.env.G2G_AUTH_MODE = "seller";
  try {
    for (const reply of [
      () => { throw httpError(401, {code:4001}); },
      () => { throw httpError(403, {code:4401}); },
      () => ({status:200, data:{code:4001}}),
      () => ({status:200, data:{code:4401}}),
      () => ({status:200, data:{messages:[{code:4401}]}}),
    ]) {
      const {mp,calls,g2g} = loadG2G({keys:{cookie:COOKIE},respond:reply});
      await assert.rejects(mp.g2gRefreshAccess(), /upstream legacy rejection/);
      await assert.rejects(mp.g2gRefreshAccess(), /local cooldown/);
      assert.equal(calls.length, 1);
      assert.equal(g2g().cookie, COOKIE);
      assert.equal(g2g().accessToken, STALE_TOKEN);
    }
  } finally {
    if (previous === undefined) delete process.env.G2G_AUTH_MODE;
    else process.env.G2G_AUTH_MODE = previous;
  }
});


test("seller renewal omits cookies and sends configurable Chrome headers only to auth", async () => {
  const names = ["G2G_AUTH_MODE", "G2G_AUTH_USER_AGENT", "G2G_AUTH_SEC_CH_UA", "G2G_AUTH_SEC_CH_UA_MOBILE", "G2G_AUTH_SEC_CH_UA_PLATFORM", "G2G_AUTH_SEC_FETCH_DEST", "G2G_AUTH_SEC_FETCH_MODE", "G2G_AUTH_SEC_FETCH_SITE", "G2G_AUTH_ACCEPT_LANGUAGE", "G2G_AUTH_PRIORITY"];
  const previous = Object.fromEntries(names.map(k => [k,process.env[k]]));
  Object.assign(process.env, {G2G_AUTH_MODE:"seller", G2G_AUTH_USER_AGENT:"Fixture Chrome Mac", G2G_AUTH_SEC_CH_UA:'"Chromium";v="158"', G2G_AUTH_SEC_CH_UA_MOBILE:"?0", G2G_AUTH_SEC_CH_UA_PLATFORM:'"macOS"',G2G_AUTH_SEC_FETCH_DEST:"empty",G2G_AUTH_SEC_FETCH_MODE:"cors",G2G_AUTH_SEC_FETCH_SITE:"same-site",G2G_AUTH_ACCEPT_LANGUAGE:"en-US,en-GB;q=0.9,en;q=0.8",G2G_AUTH_PRIORITY:"u=1, i"});
  try {
    const {mp,calls} = loadG2G({keys:{cookie:COOKIE},respond:call => call.url.endsWith("/user/refresh_access") ? okBody({access_token:FRESH_TOKEN}) : okBody({preparing:0})});
    await mp.g2gRefreshAccess();
    assert.equal(calls[0].headers.Cookie,undefined);
    assert.equal(calls[0].headers.Accept,"application/json, text/plain, */*");
    assert.equal(calls[0].headers["sec-fetch-dest"],"empty");
    assert.equal(calls[0].headers["sec-fetch-mode"],"cors");
    assert.equal(calls[0].headers["sec-fetch-site"],"same-site");
    assert.equal(calls[0].headers["accept-language"],process.env.G2G_AUTH_ACCEPT_LANGUAGE);
    assert.equal(calls[0].headers.priority,"u=1, i");
    assert.equal(calls[0].headers["User-Agent"],"Fixture Chrome Mac");
    assert.equal(calls[0].headers["sec-ch-ua"],process.env.G2G_AUTH_SEC_CH_UA);
    assert.equal(calls[0].headers["sec-ch-ua-mobile"],"?0");
    assert.equal(calls[0].headers["sec-ch-ua-platform"],'"macOS"');
    await mp.g2gOrderCounts();
    assert.equal(calls[1].headers.Cookie,undefined);
    assert.equal(calls[1].headers["sec-ch-ua"],undefined);
  } finally {for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
});
