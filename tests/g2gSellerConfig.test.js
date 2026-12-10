const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const candidate = { userId: "100", apiKey: "example-api-key", apiSecret: "example-api-secret" };
const callback = "https://seller.example/webhooks/g2g/orders";
const encrypt = (value) => "test:" + Buffer.from(value).toString("base64");
const decrypt = (value) => value ? Buffer.from(value.slice(5), "base64").toString() : "";
const savedPair = {
  userId: encrypt(candidate.userId), apiKey: encrypt(candidate.apiKey), apiSecret: encrypt(candidate.apiSecret),
};

function harness(t, { bag, verify = async (keys) => ({ user_id: keys.userId }) } = {}) {
  const previousUrl = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://seller.example/application";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousUrl;
  });
  let current = bag ? { marketplaces: { g2g: { ...bag } } } : {};
  let writes = 0;
  const loadSettings = () => structuredClone(current);
  const updateSettings = async (mutate) => {
    const next = loadSettings();
    mutate(next);
    current = next;
    writes++;
  };
  const storeChecks = [];
  const stubs = {
    "./settings": { loadSettings, updateSettings },
    "./secretBox": { encrypt, decrypt },
    "./g2gOpenApi": { getStore: async (keys) => {
      storeChecks.push({ ...keys });
      return verify(keys);
    } },
  };
  const path = require.resolve("../utils/g2gSellerConfig");
  const prior = require.cache[path];
  const originalLoad = Module._load;
  delete require.cache[path];
  Module._load = function (name, parent, isMain) {
    if (parent?.filename === path && Object.hasOwn(stubs, name)) return stubs[name];
    return originalLoad.call(this, name, parent, isMain);
  };
  let config;
  try {
    config = require(path);
  } finally {
    Module._load = originalLoad;
    if (prior) require.cache[path] = prior;
    else delete require.cache[path];
  }
  return { config, storeChecks, loadSettings, updateSettings, get writes() { return writes; } };
}

test("status exposes configuration flags without any key, cookie or webhook secret", (t) => {
  const bag = {
    userId: encrypt("100"), apiKey: encrypt("old-key"), apiSecret: encrypt("old-secret"),
    webhookSecret: encrypt("old-hook"), cookie: encrypt("example-session"),
  };
  const { config } = harness(t, { bag });
  assert.deepEqual(config.status(), {
    userId: "100", keysPresent: true, keysVerified: false,
    webhookUrl: callback, webhookConfigured: true,
  });
});

test("initial setup stores only a pair verified against G2G", async (t) => {
  const { config, storeChecks, loadSettings } = harness(t);
  await config.saveVerifiedKeys(candidate);
  assert.deepEqual(storeChecks, [candidate]);
  assert.deepEqual(loadSettings().marketplaces.g2g, {
    userId: encrypt(candidate.userId), apiKey: encrypt(candidate.apiKey),
    apiSecret: encrypt(candidate.apiSecret), openApiVerifiedSeller: candidate.userId,
  });
  assert.equal(config.status().keysVerified, true);
  assert.deepEqual(config.getConfig(), { ...candidate, webhookUrl: callback, webhookSecret: "" });
});

test("Test verifies a saved pair, returns store identity, and avoids redundant writes", async (t) => {
  const store = { user_id: candidate.userId, seller_status: "active" };
  const h = harness(t, { bag: { ...savedPair, webhookSecret: encrypt("test-hook") }, verify: async () => store });
  assert.strictEqual(await h.config.verifySavedKeys(), store);
  assert.equal(h.config.status().keysVerified, true);
  assert.equal(h.writes, 1);
  assert.strictEqual(await h.config.verifySavedKeys(), store);
  assert.equal(h.writes, 1);
  assert.deepEqual(h.storeChecks, [candidate, candidate]);
});

test("Test rejects incomplete saved credentials before contacting G2G", async (t) => {
  const h = harness(t, { bag: { userId: savedPair.userId, apiKey: savedPair.apiKey } });
  await assert.rejects(h.config.verifySavedKeys(), { statusCode: 503, code: "G2G_KEYS_MISSING" });
  assert.deepEqual(h.storeChecks, []);
  assert.equal(h.writes, 0);
});

for (const [status, upstreamCode] of [[401, "40100001"], [403, "40300001"]]) {
  test("Test clears prior verification on a signed API denial " + upstreamCode, async (t) => {
    const denial = Object.assign(new Error("Denied"), { status, upstreamCode });
    const h = harness(t, { bag: { ...savedPair, openApiVerifiedSeller: candidate.userId },
      verify: async () => { throw denial; } });
    await assert.rejects(h.config.verifySavedKeys(), denial);
    assert.equal(h.config.status().keysVerified, false);
    assert.deepEqual(h.loadSettings().marketplaces.g2g, savedPair);
    await assert.rejects(h.config.verifySavedKeys(), denial);
    assert.equal(h.writes, 1);
  });
}

test("network outages, rate limits and generic gateway refusals preserve verification", async (t) => {
  let failure;
  const bag = { ...savedPair, openApiVerifiedSeller: candidate.userId };
  const h = harness(t, { bag, verify: async () => { throw failure; } });
  for (const details of [{ code: "ETIMEDOUT" }, { status: 429 }, { status: 502 }, { status: 403, upstreamCode: null }]) {
    failure = Object.assign(new Error("Unavailable"), details);
    await assert.rejects(h.config.verifySavedKeys(), failure);
    assert.deepEqual(h.loadSettings().marketplaces.g2g, bag);
  }
  assert.equal(h.writes, 0);
});

for (const [changedField, denied] of [["userId", false], ["apiKey", true], ["apiSecret", false]]) {
  test("in-flight Test cannot update the verification marker after changing " + changedField, async (t) => {
    let resolveStore, rejectStore;
    const upstream = new Promise((resolve, reject) => { resolveStore = resolve; rejectStore = reject; });
    const bag = denied ? { ...savedPair, openApiVerifiedSeller: candidate.userId } : savedPair;
    const h = harness(t, { bag, verify: () => upstream });
    const checking = h.config.verifySavedKeys();
    assert.deepEqual(h.storeChecks, [candidate]);
    const replacement = { ...bag, [changedField]: encrypt(changedField === "userId" ? "200" : "replacement") };
    await h.updateSettings(settings => { settings.marketplaces.g2g = replacement; });
    if (denied) rejectStore(Object.assign(new Error("Denied"), { status: 401, upstreamCode: "40100001" }));
    else resolveStore({ user_id: candidate.userId });
    await assert.rejects(checking, { statusCode: 409, code: "G2G_KEYS_CHANGED" });
    assert.deepEqual(h.loadSettings().marketplaces.g2g, replacement);
    assert.equal(h.writes, 1);
  });
}

test("a different configured seller is rejected before verification or storage", async (t) => {
  const bag = { userId: encrypt("200"), cookie: encrypt("session") };
  const { config, storeChecks, loadSettings } = harness(t, { bag });
  await assert.rejects(config.saveVerifiedKeys(candidate), { statusCode: 409 });
  assert.deepEqual(storeChecks, []);
  assert.deepEqual(loadSettings().marketplaces.g2g, bag);
});

test("a seller change while verification is in flight preserves the replacement seller", async (t) => {
  let finishVerification;
  const verified = new Promise((resolve) => { finishVerification = resolve; });
  const { config, loadSettings, storeChecks, updateSettings } = harness(t, {
    verify: () => verified,
    bag: { userId: encrypt("100"), cookie: encrypt("previous-session") },
  });
  const pending = config.saveVerifiedKeys(candidate);
  assert.deepEqual(storeChecks, [candidate]);
  const replacement = { userId: encrypt("200"), apiKey: encrypt("other-key"), cookie: encrypt("new-session") };
  await updateSettings((settings) => { settings.marketplaces.g2g = replacement; });
  finishVerification({ user_id: candidate.userId });
  await assert.rejects(pending, { statusCode: 409 });
  assert.deepEqual(loadSettings().marketplaces.g2g, replacement);
});

for (const reason of ["upstream rejected the key", "network timeout"]) {
  test(reason + " preserves every previously saved setting", async (t) => {
    const bag = {
      userId: encrypt("100"), apiKey: encrypt("previous-key"), apiSecret: encrypt("previous-secret"),
      cookie: encrypt("previous-session"), openApiVerifiedSeller: "100", webhookSecret: encrypt("hook"),
    };
    const failure = new Error(reason);
    const { config, storeChecks, loadSettings } = harness(t, {
      bag, verify: async () => { throw failure; },
    });
    await assert.rejects(config.saveVerifiedKeys(candidate), failure);
    assert.deepEqual(storeChecks, [candidate]);
    assert.deepEqual(loadSettings().marketplaces.g2g, bag);
  });
}

test("webhook setup requires verified credentials and derives the callback from the HTTPS origin", async (t) => {
  const { config, loadSettings } = harness(t);
  await assert.rejects(config.saveWebhookSecret("example-hook"), { statusCode: 409 });
  assert.deepEqual(loadSettings(), {});
  await config.saveVerifiedKeys(candidate);
  const before = loadSettings();
  for (const url of ["", "invalid url", "http://seller.example", "https://user:password@seller.example"]) {
    process.env.PUBLIC_BASE_URL = url;
    assert.equal(config.status().webhookUrl, "");
    await assert.rejects(config.saveWebhookSecret("example-hook"), { statusCode: 503 });
    assert.deepEqual(loadSettings(), before);
  }
  process.env.PUBLIC_BASE_URL = "https://seller.example/base/path?source=test#fragment";
  await config.saveWebhookSecret("example-hook");
  assert.equal(config.status().webhookUrl, callback);
  assert.equal(config.status().webhookConfigured, true);
  assert.equal(config.getConfig().webhookSecret, "example-hook");
  assert.equal(loadSettings().marketplaces.g2g.webhookSecret, encrypt("example-hook"));
});
