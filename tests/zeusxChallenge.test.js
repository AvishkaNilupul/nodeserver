const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { connectorChecks } = require("../utils/systemHealthConnectors");

const offerPath = "/v1/offer/test-offer";
const togglePath = offerPath + "/toggle-offer-hidden";
const challengeHtml =
  "<!doctype html><html><title>Just a moment...</title></html>";
const originalKeys = {
  accessToken: "test-access",
  refreshToken: "test-refresh",
};

function success(data) {
  return { status: 200, data: { isSuccess: true, data } };
}

function refused(data, headers) {
  const err = new Error("Request failed with status code 403");
  err.response = { status: 403, data, headers };
  return err;
}

function challenge() {
  return refused(challengeHtml, {
    "cf-mitigated": "challenge",
    "content-type": "text/html",
  });
}

// Load the real connector against queued HTTP replies and an in-memory key store.
// Unexpected requests are recorded before they fail, including blind toggle retries.
function fixture(...replies) {
  const calls = [];
  const http = {};
  for (const method of ["get", "put", "post", "delete", "patch"]) {
    http[method] = async (url) => {
      calls.push([method, new URL(url).pathname]);
      assert.ok(replies.length, "unexpected request: " + method + " " + url);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    };
  }
  const store = { marketplaces: { zeusx: { ...originalKeys } } };
  const settings = { loadSettings: () => store, saveSettings: test.mock.fn() };
  const secretBox = { decrypt: (v) => v, encrypt: (v) => v };
  const target = require.resolve("../utils/marketplaces");
  const previous = require.cache[target];
  const originalLoad = Module._load;
  delete require.cache[target];
  try {
    Module._load = function (id, parent, isMain) {
      if (parent && parent.filename === target) {
        if (id === "axios") return http;
        if (id === "./settings") return settings;
        if (id === "./secretBox") return secretBox;
      }
      return originalLoad.call(this, id, parent, isMain);
    };
    return { mp: require(target), calls, store, settings };
  } finally {
    Module._load = originalLoad;
    if (previous) require.cache[target] = previous;
    else delete require.cache[target];
  }
}

test("a Cloudflare challenge and a ZeusX session refusal remain distinguishable", async () => {
  const authError = refused(
    { error: { description: "Invalid token" } },
    { "content-type": "application/json", server: "cloudflare" },
  );
  const { mp } = fixture(challenge(), authError);
  await assert.rejects(mp.zeusxTest(), { code: "ZEUSX_EDGE_CHALLENGE" });
  await assert.rejects(mp.zeusxTest(), (err) => {
    assert.equal(err.status, 403);
    assert.notEqual(err.code, "ZEUSX_EDGE_CHALLENGE");
    assert.match(err.message, /Invalid token/);
    return true;
  });
});

test("a 200 login response must identify the seller", async () => {
  const { mp } = fixture(
    {
      status: 200,
      data: challengeHtml,
      headers: { "content-type": "text/html" },
    },
    success({}),
    success({ id: "account-1", username: "Test Seller" }),
  );
  await assert.rejects(mp.zeusxTest());
  await assert.rejects(mp.zeusxTest());
  assert.deepEqual(await mp.zeusxTest(), {
    ok: true,
    detail: "Signed in as Test Seller",
  });
});

test("listings distinguish an empty sales page from a malformed reply", async () => {
  const salesPage = { sales: [{ id: "test-offer" }], total: 1 };
  const { mp } = fixture(
    success({}),
    success({ sales: [] }),
    success(salesPage),
  );
  await assert.rejects(mp.zeusxMyListings(0), {
    code: "ZEUSX_INVALID_RESPONSE",
  });
  assert.deepEqual(await mp.zeusxMyListings(0), { sales: [] });
  assert.deepEqual(await mp.zeusxMyListings(0), salesPage);
});

test("an update cannot overwrite offer details after an empty pre-read", async () => {
  const { mp, calls } = fixture(success({}));
  await assert.rejects(mp.zeusxUpdateOffer("test-offer", { priceUsd: 2 }), {
    code: "ZEUSX_INVALID_RESPONSE",
  });
  assert.deepEqual(calls, [["get", offerPath]]);
});

for (const [action, desired] of [
  ["zeusxDelist", true],
  ["zeusxRelist", false],
]) {
  test(
    action +
      " requires a readable, unambiguous visibility value before toggling",
    async () => {
      for (const read of [
        challenge(),
        new Error("connection reset"),
        success({}),
        success({ is_hidden: "unknown" }),
      ]) {
        const { mp, calls } = fixture(read);
        await assert.rejects(mp[action]("test-offer"));
        assert.deepEqual(calls, [["get", offerPath]]);
      }
    },
  );

  test(
    action +
      " leaves a matching state alone and toggles the opposite state exactly once",
    async () => {
      const { mp, calls } = fixture(
        success({ id: "test-offer", is_hidden: desired }),
        success({ id: "test-offer", is_hidden: !desired }),
        { status: 204, data: "" },
      );
      await mp[action]("test-offer");
      assert.deepEqual(calls, [["get", offerPath]]);
      await mp[action]("test-offer");
      assert.deepEqual(calls, [
        ["get", offerPath],
        ["get", offerPath],
        ["put", togglePath],
      ]);
    },
  );
}

test("a challenged refresh preserves the stored token pair", async () => {
  const { mp, calls, store, settings } = fixture(challenge());
  await assert.rejects(mp.zeusxRefreshAccessToken(), {
    code: "ZEUSX_EDGE_CHALLENGE",
  });
  assert.deepEqual(calls, [["post", "/v1/user/exchange-token"]]);
  assert.deepEqual(store.marketplaces.zeusx, originalKeys);
  assert.equal(settings.saveSettings.mock.callCount(), 0);
});

test("successful refresh accepts both token response formats and keeps an unrotated refresh token", async () => {
  for (const response of [
    success({ access_token: "new-access" }),
    {
      status: 200,
      data: { access_token: "new-access", refresh_token: "new-refresh" },
    },
  ]) {
    const { mp, settings, store } = fixture(response);
    assert.equal(await mp.zeusxRefreshAccessToken(), "new-access");
    assert.deepEqual(store.marketplaces.zeusx, {
      accessToken: "new-access",
      refreshToken: response.data.refresh_token || originalKeys.refreshToken,
    });
    assert.equal(settings.saveSettings.mock.callCount(), 1);
  }
});

test("the health check distinguishes an edge challenge, a maintenance page and refused credentials", async () => {
  const maintenance = refused(
    "<!doctype html><html><title>Maintenance</title></html>",
    { "content-type": "text/html" },
  );
  const authError = refused(
    { message: "Invalid token" },
    { "content-type": "application/json" },
  );
  for (const [reply, status, summary] of [
    [challenge(), "unknown", /Cloudflare/i],
    [maintenance, "unknown", /unexpected.*response/i],
    [authError, "fail", /authenticat/i],
  ]) {
    const { mp, calls } = fixture(reply);
    const rows = await connectorChecks({
      markets: ["zeusx"],
      marketplaces: mp,
      liveOfferCounts: async () => ({ zeusx: 4 }),
      sleep: async () => {},
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, status);
    assert.match(rows[0].summary, summary);
    assert.deepEqual(calls, [["get", "/v1/user/me"]]);
  }
});
