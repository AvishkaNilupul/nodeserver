"use strict";
const { AbortSignal } = globalThis;
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createClient,
  DEFAULT_CLIENT_ID,
} = require("../utils/twitchConnections");
const {
  parseArgs,
  parseCredentials,
} = require("../scripts/twitch-connections");

const TOKEN = "synthetic_token_1234567890";
const SESSION = "synthetic_session_9876543210";
const target = {
  login: "test_account",
  publisherClientId: "publisher123",
  gameId: "488552",
  campaignId: "campaign-123",
};
const app = {
  clientID: target.publisherClientId,
  clientName: "Test Publisher",
  createdAt: null,
};
const other = {
  clientID: "other123",
  clientName: "Other App",
  createdAt: null,
};

function fixture(overrides = {}) {
  const calls = [];
  let removed = false;
  const state = { connected: true, ...overrides };
  const request = async (req) => {
    calls.push(req);
    if (state.throwError) throw new Error("secret " + TOKEN);
    if (state.httpStatus) return { status: state.httpStatus, body: TOKEN };
    if (req.url.endsWith("/oauth2/validate")) {
      return {
        status: state.sessionStatus || 200,
        body:
          state.sessionRaw ||
          JSON.stringify({
            user_id: state.sessionUserId || "12345",
            login: state.sessionLogin || target.login,
            client_id: state.sessionClientId || "web_client_123",
          }),
      };
    }
    if (req.method === "DELETE") {
      if (state.deleteStatus)
        return { status: state.deleteStatus, body: TOKEN };
      removed = true;
      if (state.deleteError) throw new Error(TOKEN);
      return { status: 204, body: "" };
    }
    if (removed && state.verificationError) throw new Error(TOKEN);
    if (state.raw) return { status: 200, body: state.raw };
    if (
      state.gqlError &&
      (state.gqlErrorsRemaining === undefined || state.gqlErrorsRemaining-- > 0)
    )
      return { status: 200, body: { errors: [{ message: state.gqlError }] } };
    const body = JSON.parse(req.body);
    const user = {
      id: state.userId || "12345",
      login: state.login || target.login,
    };
    if (body.query.includes("clientAuthorizations")) {
      user.clientAuthorizations =
        state.apps === undefined
          ? removed
            ? state.afterApps || [other]
            : [app, other]
          : state.apps;
    } else if (body.query.includes("gameEventDrops")) {
      user.inventory = {
        dropCampaignsInProgress: [],
        gameEventDrops: state.inventoryRows || [
          {
            id: "drop-1",
            game: {
              id: target.gameId,
              displayName: "Overwatch",
            },
            isConnected: removed ? !!state.stillConnected : state.connected,
          },
        ],
      };
    } else {
      user.dropCampaign = {
        id: target.campaignId,
        game: { id: state.gameId || target.gameId, displayName: "Overwatch" },
        self: state.missingSelf
          ? {}
          : {
              isAccountConnected: removed
                ? !!state.stillConnected
                : state.connected,
            },
      };
    }
    return {
      status: 200,
      body: JSON.stringify({ data: { currentUser: user } }),
    };
  };
  return {
    state,
    calls,
    client: createClient({
      token: TOKEN,
      request,
      readDelay: async (ms) => {
        (state.delays ||= []).push(ms);
      },
      ...(state.useSession ? { sessionToken: SESSION } : {}),
    }),
  };
}

test("list returns identity and apps without exposing a token", async () => {
  const f = fixture();
  const result = await f.client.list(target);
  assert.equal(result.userId, "12345");
  assert.deepEqual(result.apps, [app, other]);
  assert(!JSON.stringify(result).includes(TOKEN));
  assert.equal(f.calls[0].headers.Authorization, "OAuth " + TOKEN);
  assert.equal(f.calls[0].headers["Client-Id"], DEFAULT_CLIENT_ID);
});

test("disconnect defaults to preview and makes no DELETE", async () => {
  const f = fixture();
  const result = await f.client.disconnect(target);
  assert.equal(result.dryRun, true);
  assert.equal(result.publisherName, app.clientName);
  assert.equal(f.calls.length, 2);
  assert(f.calls.every((c) => c.method === "POST"));
});

test("explicit execution deletes exactly one app and verifies the link", async () => {
  const f = fixture();
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.verified, true);
  assert.equal(result.accepted, true);
  assert.equal(result.reuseAllowed, false);
  assert(!JSON.stringify(result).includes(TOKEN));
  const deletes = f.calls.filter((c) => c.method === "DELETE");
  assert.equal(deletes.length, 1);
  assert.equal(
    deletes[0].url,
    "https://id.twitch.tv/oauth2/authorization/publisher123",
  );
  assert.deepEqual(deletes[0].headers, {
    Authorization: "OAuth " + TOKEN,
    Origin: "https://www.twitch.tv",
    Referer: "https://www.twitch.tv/",
  });
  assert.equal(deletes[0].body, undefined);
});

test("truthy values cannot enable a write", async () => {
  const f = fixture();
  await f.client.disconnect(target, { execute: "true" });
  assert(f.calls.every((c) => c.method !== "DELETE"));
});

for (const [name, changes, code] of [
  ["wrong login", { login: "someone_else" }, "identity_mismatch"],
  ["wrong user id", {}, "identity_mismatch"],
  ["unknown app list", { apps: null }, "missing_app_list"],
  ["duplicate apps", { apps: [app, app] }, "duplicate_app_id"],
  ["missing publisher", { apps: [other] }, "publisher_not_connected"],
  ["wrong game", { gameId: "9999" }, "campaign_mismatch"],
  ["missing connection boolean", { missingSelf: true }, "unknown_link_state"],
  ["already disconnected", { connected: false }, "campaign_not_connected"],
]) {
  test(name + " blocks a DELETE", async () => {
    const f = fixture(changes);
    const selected =
      name === "wrong user id" ? { ...target, userId: "9999" } : target;
    await assert.rejects(f.client.disconnect(selected, { execute: true }), {
      code,
    });
    assert(f.calls.every((c) => c.method !== "DELETE"));
  });
}

test("scanner's own app cannot be revoked", async () => {
  const f = fixture();
  await assert.rejects(
    f.client.disconnect(
      { ...target, publisherClientId: DEFAULT_CLIENT_ID },
      { execute: true },
    ),
    { code: "cannot_revoke_scanner_app" },
  );
  assert.equal(f.calls.length, 0);
});

for (const value of ["../other", "https://other.example", "bad\nheader", ""]) {
  test("invalid target id is rejected: " + JSON.stringify(value), async () => {
    const f = fixture();
    await assert.rejects(
      f.client.disconnect(
        { ...target, publisherClientId: value },
        { execute: true },
      ),
      { code: "invalid_publisher_id" },
    );
    assert.equal(f.calls.length, 0);
  });
}

test("unrelated app changes invalidate verification", async () => {
  const f = fixture({ afterApps: [] });
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.verified, false);
  assert.equal(result.reason, "other_apps_changed");
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
});

test("a stale connected campaign invalidates verification", async () => {
  const f = fixture({ stillConnected: true });
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.verified, false);
  assert.equal(result.reason, "game_still_connected");
  assert.equal(result.authorizationRemoved, true);
  assert.equal(result.otherAppsUnchanged, true);
  assert.equal(result.linkDisconnected, false);
  assert.equal(result.reuseAllowed, false);
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
});

test("an ended campaign can be verified using the same claimed inventory rows", async () => {
  const f = fixture();
  const result = await f.client.disconnect(
    { ...target, campaignId: undefined },
    { execute: true },
  );
  assert.equal(result.verified, true);
  assert.deepEqual(result.before.link.inventoryDropIds, ["drop-1"]);
  assert.deepEqual(result.after.link.inventoryDropIds, ["drop-1"]);
});

test("missing, mixed and unknown inventory link states block disconnect", async () => {
  const row = { id: "drop-1", game: { id: target.gameId } };
  for (const inventoryRows of [
    [],
    [row],
    [
      { ...row, isConnected: true },
      { ...row, id: "drop-2", isConnected: false },
    ],
  ]) {
    const f = fixture({ inventoryRows });
    await assert.rejects(
      f.client.disconnect(
        { ...target, campaignId: undefined },
        { execute: true },
      ),
    );
    assert(f.calls.every((c) => c.method !== "DELETE"));
  }
});

test("claimed drops identify their game through benefit.game when game is null", async () => {
  const f = fixture({
    inventoryRows: [
      {
        id: "drop-1",
        game: null,
        benefit: { game: { id: target.gameId, displayName: "Overwatch" } },
        isConnected: true,
      },
    ],
  });
  const result = await f.client.prepare({ ...target, campaignId: undefined });
  assert.equal(result.before.link.gameId, target.gameId);
  assert.equal(result.before.link.connected, true);
});

test("losing inventory rows cannot establish a disconnect", async () => {
  const f = fixture();
  const result = await f.client.disconnect(
    { ...target, campaignId: undefined },
    { execute: true },
  );
  f.state.inventoryRows = [
    { id: "different-drop", game: { id: target.gameId }, isConnected: false },
  ];
  const later = await f.client.verify(result);
  assert.equal(later.verified, false);
  assert.equal(later.reason, "inventory_changed");
});

test("a DELETE timeout is recorded as ambiguous and is never retried", async () => {
  const f = fixture({ deleteError: true });
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.attempted, true);
  assert.equal(result.accepted, null);
  assert.equal(result.reason, "transport_failed");
  assert.equal(result.verified, false);
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
  assert(!JSON.stringify(result).includes(TOKEN));
});

test("a denied DELETE is not confused with a successful disconnect or dead token", async () => {
  const f = fixture({ deleteStatus: 403 });
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.accepted, false);
  assert.equal(result.status, 403);
  assert.equal(result.reason, "access_denied");
  assert.equal(result.verified, false);
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
  const later = await f.client.verify(result);
  assert.equal(later.reason, "publisher_still_connected");
});

test("accepted DELETE followed by failed verification stays inconclusive", async () => {
  const f = fixture({ verificationError: true });
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.accepted, true);
  assert.equal(result.verified, false);
  assert.equal(result.reason, "transport_failed");
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
});

test("delayed verification detects a relink without another DELETE", async () => {
  const f = fixture();
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.verified, true);
  f.state.afterApps = [app, other];
  f.state.stillConnected = true;
  const later = await f.client.verify(result);
  assert.equal(later.verified, false);
  assert.equal(later.reason, "publisher_still_connected");
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
});

for (const [status, code] of [
  [401, "token_invalid"],
  [403, "access_denied"],
  [429, "rate_limited"],
  [500, "http_failed"],
]) {
  test(
    "HTTP " + status + " is classified and its body is withheld",
    async () => {
      const f = fixture({ httpStatus: status });
      await assert.rejects(
        f.client.list(),
        (e) =>
          e.code === code &&
          e.status === status &&
          !JSON.stringify(e).includes(TOKEN) &&
          !e.stack.includes(TOKEN),
      );
      assert.equal(f.calls.length, 1);
    },
  );
}

test("transport errors never expose headers or tokens", async () => {
  const f = fixture({ throwError: true });
  await assert.rejects(
    f.client.list(),
    (e) => e.code === "transport_failed" && !e.stack.includes(TOKEN),
  );
});

test("integrity failures do not become a dead-token verdict", async () => {
  const f = fixture({ gqlError: "failed integrity check " + TOKEN });
  await assert.rejects(f.client.list(), { code: "integrity_failed" });
});

test("malformed and empty responses cannot prove an empty connection list", async () => {
  for (const raw of [
    "not json " + TOKEN,
    "{}",
    "[]",
    '{"data":{"currentUser":null}}',
  ]) {
    const f = fixture({ raw });
    await assert.rejects(f.client.list());
  }
});

test("real transport sends OAuth headers, forbids redirects and sets a timeout", async () => {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          data: {
            currentUser: {
              id: "12345",
              login: target.login,
              clientAuthorizations: [],
            },
          },
        }),
    };
  };
  try {
    await createClient({ token: "OAuth " + TOKEN }).list(target);
    assert.equal(calls[0].options.headers.Authorization, "OAuth " + TOKEN);
    assert.equal(calls[0].options.redirect, "error");
    assert(calls[0].options.signal instanceof AbortSignal);
  } finally {
    global.fetch = original;
  }
});

test("CLI requires a login and a complete disconnect target", () => {
  assert.throws(() => parseArgs([]), /login_required/);
  assert.throws(
    () => parseArgs(["--login", "test_account", "--disconnect"]),
    /target_fields_required/,
  );
  assert.throws(() => parseArgs(["--token", TOKEN]), /invalid_arguments/);
  assert.equal(parseArgs(["--login", "test_account"]).execute, false);
  assert.equal(
    parseArgs([
      "--login",
      "test_account",
      "--publisher-id",
      "publisher123",
      "--campaign-id",
      "campaign-123",
      "--game-id",
      "488552",
      "--disconnect",
    ]).execute,
    true,
  );
});

test("separate session credential is validated against the same account before DELETE", async () => {
  const f = fixture({ useSession: true });
  const result = await f.client.disconnect(target, { execute: true });
  assert.equal(result.verified, true);
  assert.deepEqual(result.sessionIdentity, {
    userId: "12345",
    clientId: "web_client_123",
  });
  const write = f.calls.findIndex((c) => c.method === "DELETE");
  const validation = f.calls.findIndex((c) => c.method === "GET");
  assert(validation < write);
  assert.equal(f.calls[validation].headers.Authorization, "OAuth " + SESSION);
  assert.equal(f.calls[write].headers.Authorization, "OAuth " + SESSION);
  assert(
    f.calls
      .filter((c) => c.method === "POST")
      .every((c) => c.headers.Authorization === "OAuth " + TOKEN),
  );
  assert(!JSON.stringify(result).includes(SESSION));
  assert(!JSON.stringify(result).includes(TOKEN));
});

for (const [name, state, code] of [
  ["other login", { sessionLogin: "other_account" }, "identity_mismatch"],
  ["other numeric identity", { sessionUserId: "99999" }, "identity_mismatch"],
  ["expired session", { sessionStatus: 401 }, "token_invalid"],
  [
    "malformed session response",
    { sessionRaw: "invalid " + SESSION },
    "invalid_session_response",
  ],
  [
    "missing session identity",
    { sessionRaw: "{}" },
    "missing_session_identity",
  ],
  [
    "the session's own grant",
    { sessionClientId: target.publisherClientId },
    "cannot_revoke_session_app",
  ],
]) {
  test(name + " cannot authorize the disconnect", async () => {
    const f = fixture({ ...state, useSession: true });
    await assert.rejects(
      f.client.disconnect(target, { execute: true }),
      (e) => e.code === code && !e.stack.includes(SESSION),
    );
    assert(f.calls.every((c) => c.method !== "DELETE"));
  });
}

test("preview verifies the session identity without sending a DELETE", async () => {
  const f = fixture({ useSession: true });
  const result = await f.client.disconnect(target);
  assert.equal(result.dryRun, true);
  assert(result.sessionIdentity);
  assert(f.calls.every((c) => c.method !== "DELETE"));
});

test("credential JSON accepts only the two token fields and keeps parse errors opaque", () => {
  assert.deepEqual(parseCredentials(TOKEN), { token: TOKEN });
  assert.deepEqual(
    parseCredentials(
      JSON.stringify({ token: TOKEN, sessionToken: SESSION }),
      true,
    ),
    { token: TOKEN, sessionToken: SESSION },
  );
  for (const raw of [
    "bad " + SESSION,
    "[]",
    "null",
    JSON.stringify({ token: TOKEN, password: SESSION }),
    JSON.stringify({ token: TOKEN, sessionToken: 123 }),
  ]) {
    assert.throws(
      () => parseCredentials(raw, true),
      (e) =>
        e.message === "invalid_credentials_json" && !e.stack.includes(SESSION),
    );
  }
  assert.equal(
    parseArgs(["--login", "test_account", "--credentials-json"])
      .credentialsJson,
    true,
  );
});

test("durable plan callback finishes before DELETE and can prevent it", async () => {
  const f = fixture({ useSession: true });
  await assert.rejects(
    f.client.disconnect(target, {
      execute: true,
      onPrepared: async (plan) => {
        assert.equal(plan.before.link.connected, true);
        assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 0);
        throw new Error("durable_store_unavailable");
      },
    }),
    /durable_store_unavailable/,
  );
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 0);
});

test("service errors back off only GraphQL reads", async () => {
  const f = fixture({ gqlError: "service error", gqlErrorsRemaining: 2 });
  await f.client.list(target);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.state.delays, [1000, 2000]);
  assert.equal(f.calls.filter((x) => x.method === "DELETE").length, 0);
});
test("exhausted service errors are bounded and symbolic", async () => {
  const f = fixture({ gqlError: "service error" });
  await assert.rejects(f.client.list(target), {
    code: "graphql_service_unavailable",
  });
  assert.equal(f.calls.length, 3);
});
test("integrity and unknown GraphQL failures never become read retries", async () => {
  for (const msg of ["integrity check failed", "unknown error"]) {
    const f = fixture({ gqlError: msg });
    await assert.rejects(f.client.list(target));
    assert.equal(f.calls.length, 1);
  }
});
test("local raw inventory is identity checked and contains no session credential", async () => {
  const f = fixture();
  const r = await f.client.claimInventory(target);
  assert.equal(r.login, target.login);
  assert.ok(Array.isArray(r.inventory.gameEventDrops));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test("an explicit null active-campaign list is a complete empty list, not missing inventory", async () => {
  const raw = JSON.stringify({
    data: {
      currentUser: {
        id: "12345",
        login: target.login,
        inventory: { gameEventDrops: [], dropCampaignsInProgress: null },
      },
    },
  });
  const f = fixture({ raw });
  assert.deepEqual(
    (await f.client.claimInventory(target)).inventory.dropCampaignsInProgress,
    [],
  );
});
test("an absent or malformed active-campaign list still cannot pass claim inventory", async () => {
  for (const progress of [undefined, {}, "unknown"]) {
    const inventory = { gameEventDrops: [] };
    if (progress !== undefined) inventory.dropCampaignsInProgress = progress;
    const f = fixture({
      raw: JSON.stringify({
        data: { currentUser: { id: "12345", login: target.login, inventory } },
      }),
    });
    await assert.rejects(f.client.claimInventory(target), {
      code: "missing_inventory",
    });
  }
});
