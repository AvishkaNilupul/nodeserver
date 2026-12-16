"use strict";

// Twitch Settings' own connections API. No database writes and no background
// runner: a caller must select one exact publisher grant and game.
const GQL_URL = "https://gql.twitch.tv/gql";
const AUTH_URL = "https://id.twitch.tv/oauth2/authorization/";
const VALIDATE_URL = "https://id.twitch.tv/oauth2/validate";
const DEFAULT_CLIENT_ID = "kd1unb4b3q4t58fwlpcbzcbnm76a8fp";
const LIST_QUERY = `query Settings_Connections_OtherConnectionsList {
  currentUser { id login clientAuthorizations { clientID clientName createdAt } }
}`;
const CAMPAIGN_QUERY = `query ConnectionCampaign($id: ID!) {
  currentUser { id login dropCampaign(id: $id) {
    id game { id displayName } self { isAccountConnected }
  } }
}`;
const INVENTORY_QUERY = `query ConnectionInventory {
  currentUser { id login inventory {
    gameEventDrops { id isConnected game { id displayName }
      benefit { game { id displayName } } }
  } }
}`;
const CLAIM_QUERY = `query LocalClaimInventory { currentUser { id login inventory {
 gameEventDrops { id name lastAwardedAt totalCount isConnected requiredAccountLink
   game { id displayName } benefit { id name game { id displayName } } }
 dropCampaignsInProgress { id name game { id displayName } self { isAccountConnected }
   timeBasedDrops { id name self { isClaimed } benefitEdges { benefit { id name game { id displayName } } } } }
} } }`;

class ConnectionError extends Error {
  constructor(code, status) {
    super(code);
    this.name = "ConnectionError";
    this.code = code;
    if (Number.isInteger(status)) this.status = status;
  }
}

function requireValue(ok, code) {
  if (!ok) throw new ConnectionError(code);
}

function identifier(value, code) {
  requireValue(
    typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value),
    code,
  );
  return value;
}

async function httpRequest({ url, method, headers, body }) {
  // Do not follow redirects carrying account credentials to another location.
  const response = await globalThis.fetch(url, {
    method,
    headers,
    body,
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(20000),
  });
  return { status: response.status, body: await response.text() };
}

function sameApps(expected, observed) {
  return (
    expected.length === observed.length &&
    expected.every((id) => observed.some((app) => app.clientID === id))
  );
}

function verifyObserved(plan, after) {
  requireValue(
    after &&
      after.login === plan.target.login &&
      after.userId === plan.target.userId,
    "identity_mismatch",
  );
  requireValue(
    Array.isArray(after.apps) &&
      after.apps.length <= 200 &&
      after.apps.every((a) => typeof a?.clientID === "string"),
    "invalid_app_list",
  );
  requireValue(
    new Set(after.apps.map((a) => a.clientID)).size === after.apps.length,
    "duplicate_app_id",
  );
  requireValue(
    after.link?.gameId === plan.target.gameId &&
      typeof after.link.connected === "boolean",
    "unknown_link_state",
  );
  if (plan.before.link.inventoryDropIds)
    requireValue(
      Array.isArray(after.link.inventoryDropIds) &&
        after.link.inventoryDropIds.length <= 2000 &&
        after.link.inventoryDropIds.every((id) => typeof id === "string") &&
        new Set(after.link.inventoryDropIds).size ===
          after.link.inventoryDropIds.length,
      "invalid_reward_ids",
    );
  const remaining = plan.before.apps
    .filter((a) => a.clientID !== plan.target.publisherClientId)
    .map((a) => a.clientID);
  const sameInventory =
    !plan.before.link.inventoryDropIds ||
    JSON.stringify(plan.before.link.inventoryDropIds) ===
      JSON.stringify(after.link.inventoryDropIds);
  const authorizationRemoved = !after.apps.some(
    (app) => app.clientID === plan.target.publisherClientId,
  );
  const otherAppsUnchanged = sameApps(
    remaining,
    after.apps.filter((app) => app.clientID !== plan.target.publisherClientId),
  );
  const linkDisconnected = after.link.connected === false;
  const verified =
    authorizationRemoved &&
    otherAppsUnchanged &&
    sameInventory &&
    linkDisconnected;
  return {
    verified,
    authorizationRemoved,
    otherAppsUnchanged,
    linkDisconnected,
    inventoryStable: sameInventory,
    after,
    reason: verified
      ? "disconnected"
      : !authorizationRemoved
        ? "publisher_still_connected"
        : !otherAppsUnchanged
          ? "other_apps_changed"
          : !sameInventory
            ? "inventory_changed"
            : "game_still_connected",
    // Twitch-only evidence does not establish publisher-side delivery behavior.
    reuseAllowed: false,
  };
}

function createClient({
  token,
  sessionToken,
  clientId = DEFAULT_CLIENT_ID,
  request = httpRequest,
  now = () => new Date(),
  readDelay = (ms) =>
    new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
}) {
  token =
    typeof token === "string"
      ? token.trim().replace(/^(OAuth|Bearer)\s+/i, "")
      : "";
  requireValue(/^[a-zA-Z0-9_-]{10,512}$/.test(token), "invalid_token");
  if (sessionToken !== undefined) {
    sessionToken =
      typeof sessionToken === "string"
        ? sessionToken.trim().replace(/^(OAuth|Bearer)\s+/i, "")
        : "";
    requireValue(
      /^[a-zA-Z0-9_-]{10,512}$/.test(sessionToken),
      "invalid_session_token",
    );
  }
  identifier(clientId, "invalid_client_id");

  async function call(url, method, payload, credential = token) {
    let response;
    try {
      response = await request({
        url,
        method,
        headers: {
          Authorization: "OAuth " + credential,
          Origin: "https://www.twitch.tv",
          Referer: "https://www.twitch.tv/",
          ...(payload
            ? { "Client-Id": clientId, "Content-Type": "application/json" }
            : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
    } catch {
      // Fetch/axios/SSH error objects can contain credentials. Never propagate.
      throw new ConnectionError("transport_failed");
    }
    const status = response?.status;
    requireValue(Number.isInteger(status), "invalid_http_response");
    if (status < 200 || status >= 300) {
      const code =
        status === 401
          ? "token_invalid"
          : status === 403
            ? "access_denied"
            : status === 429
              ? "rate_limited"
              : "http_failed";
      throw new ConnectionError(code, status);
    }
    return response.body;
  }

  async function gql(query, variables = {}) {
    let parsed;
    for (let attempt = 0; attempt < 3; attempt++) {
      const body = await call(GQL_URL, "POST", { query, variables });
      try {
        parsed = typeof body === "string" ? JSON.parse(body) : body;
      } catch {
        throw new ConnectionError("invalid_json");
      }
      requireValue(parsed && !Array.isArray(parsed), "invalid_gql_response");
      if (
        !parsed.errors?.length ||
        !parsed.errors.every((e) => /^service error$/i.test(e?.message || ""))
      )
        break;
      requireValue(attempt < 2, "graphql_service_unavailable");
      await readDelay((attempt + 1) * 1000);
    }
    requireValue(parsed && !Array.isArray(parsed), "invalid_gql_response");
    if (parsed.errors?.length) {
      throw new ConnectionError(
        parsed.errors.some((e) => /integrity/i.test(e?.message || ""))
          ? "integrity_failed"
          : "graphql_failed",
      );
    }
    const user = parsed.data?.currentUser;
    requireValue(
      user &&
        typeof user.id === "string" &&
        /^\d+$/.test(user.id) &&
        typeof user.login === "string" &&
        /^[a-z0-9_]{1,25}$/i.test(user.login),
      "missing_identity",
    );
    return user;
  }

  function identity(user, expected) {
    requireValue(
      expected && typeof expected.login === "string",
      "expected_login_required",
    );
    requireValue(
      user.login.toLowerCase() === expected.login.toLowerCase(),
      "identity_mismatch",
    );
    if (expected.userId)
      requireValue(user.id === expected.userId, "identity_mismatch");
  }

  async function list(expected) {
    const user = await gql(LIST_QUERY);
    if (expected) identity(user, expected);
    requireValue(Array.isArray(user.clientAuthorizations), "missing_app_list");
    const apps = user.clientAuthorizations.map((app) => {
      identifier(app?.clientID, "invalid_app_id");
      requireValue(typeof app.clientName === "string", "invalid_app_name");
      return {
        clientID: app.clientID,
        clientName: app.clientName,
        createdAt: app.createdAt || null,
      };
    });
    requireValue(
      new Set(apps.map((a) => a.clientID)).size === apps.length,
      "duplicate_app_id",
    );
    return {
      userId: user.id,
      login: user.login,
      observedAt: now().toISOString(),
      apps,
    };
  }

  async function campaign(expected, campaignId, gameId) {
    identifier(campaignId, "invalid_campaign_id");
    identifier(gameId, "invalid_game_id");
    const user = await gql(CAMPAIGN_QUERY, { id: campaignId });
    identity(user, expected);
    const row = user.dropCampaign;
    requireValue(
      row?.id === campaignId && row.game?.id === gameId,
      "campaign_mismatch",
    );
    requireValue(
      typeof row.self?.isAccountConnected === "boolean",
      "unknown_link_state",
    );
    return {
      campaignId,
      gameId,
      game: row.game.displayName,
      connected: row.self.isAccountConnected,
      observedAt: now().toISOString(),
    };
  }

  async function inventory(expected, gameId) {
    identifier(gameId, "invalid_game_id");
    const user = await gql(INVENTORY_QUERY);
    identity(user, expected);
    requireValue(
      Array.isArray(user.inventory?.gameEventDrops),
      "missing_inventory",
    );
    const rows = user.inventory.gameEventDrops
      .map((row) => ({ ...row, game: row?.benefit?.game || row?.game }))
      .filter((row) => row.game?.id === gameId);
    requireValue(rows.length > 0, "missing_game_inventory");
    requireValue(
      rows.every(
        (row) =>
          typeof row.isConnected === "boolean" && typeof row.id === "string",
      ),
      "unknown_link_state",
    );
    requireValue(
      rows.every((row) => row.isConnected === rows[0].isConnected),
      "conflicting_link_state",
    );
    const inventoryDropIds = rows.map((row) => row.id).sort();
    requireValue(
      new Set(inventoryDropIds).size === inventoryDropIds.length,
      "duplicate_drop_id",
    );
    return {
      gameId,
      game: rows[0].game.displayName,
      connected: rows[0].isConnected,
      inventoryDropIds,
      observedAt: now().toISOString(),
    };
  }

  async function games(expected) {
    const user = await gql(INVENTORY_QUERY);
    identity(user, expected);
    requireValue(
      Array.isArray(user.inventory?.gameEventDrops),
      "missing_inventory",
    );
    const grouped = new Map();
    for (const drop of user.inventory.gameEventDrops) {
      const game = drop.benefit?.game || drop.game;
      if (!game?.id) continue;
      identifier(game.id, "invalid_game_id");
      const row = grouped.get(game.id) || {
        gameId: game.id,
        game: game.displayName || game.id,
        rewardCount: 0,
        states: [],
      };
      row.rewardCount++;
      row.states.push(drop.isConnected);
      grouped.set(game.id, row);
    }
    return [...grouped.values()]
      .map(({ states, ...row }) => ({
        ...row,
        connected: states.every((v) => v === true)
          ? true
          : states.every((v) => v === false)
            ? false
            : null,
      }))
      .sort((a, b) => a.game.localeCompare(b.game));
  }
  async function claimInventory(expected) {
    const user = await gql(CLAIM_QUERY);
    identity(user, expected);
    requireValue(
      Array.isArray(user.inventory?.gameEventDrops) &&
        Object.hasOwn(user.inventory, "dropCampaignsInProgress") &&
        (user.inventory.dropCampaignsInProgress === null ||
          Array.isArray(user.inventory.dropCampaignsInProgress)),
      "missing_inventory",
    );
    return {
      userId: user.id,
      login: user.login,
      inventory: {
        ...user.inventory,
        dropCampaignsInProgress: user.inventory.dropCampaignsInProgress ?? [],
      },
    };
  }

  async function observe(target) {
    const connections = await list(target);
    const expected = { ...target, userId: connections.userId };
    const link = target.campaignId
      ? await campaign(expected, target.campaignId, target.gameId)
      : await inventory(expected, target.gameId);
    return { ...connections, link };
  }

  async function validateSession(expected) {
    const raw = await call(VALIDATE_URL, "GET", undefined, sessionToken);
    let data;
    try {
      data = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      throw new ConnectionError("invalid_session_response");
    }
    requireValue(
      data &&
        typeof data.user_id === "string" &&
        /^\d+$/.test(data.user_id) &&
        typeof data.login === "string",
      "missing_session_identity",
    );
    identifier(data.client_id, "missing_session_client_id");
    identity({ id: data.user_id, login: data.login }, expected);
    return { userId: data.user_id, clientId: data.client_id };
  }

  async function prepare(target) {
    identifier(target.publisherClientId, "invalid_publisher_id");
    requireValue(
      target.publisherClientId !== clientId,
      "cannot_revoke_scanner_app",
    );
    const before = await observe(target);
    const app = before.apps.find(
      (a) => a.clientID === target.publisherClientId,
    );
    requireValue(app, "publisher_not_connected");
    requireValue(before.link.connected === true, "campaign_not_connected");
    const sessionIdentity = sessionToken
      ? await validateSession({ login: before.login, userId: before.userId })
      : undefined;
    requireValue(
      sessionIdentity?.clientId !== target.publisherClientId,
      "cannot_revoke_session_app",
    );
    return {
      target: {
        login: before.login,
        userId: before.userId,
        publisherClientId: app.clientID,
        campaignId: target.campaignId,
        gameId: target.gameId,
      },
      publisherName: app.clientName,
      before,
      dryRun: true,
      ...(sessionIdentity ? { sessionIdentity } : {}),
    };
  }

  async function verify(plan) {
    const after = await observe(plan.target);
    return verifyObserved(plan, after);
  }

  async function disconnect(target, { execute = false, onPrepared } = {}) {
    // Rebuild the plan immediately before the write; never accept a stale plan.
    const plan = await prepare(target);
    if (execute !== true) return plan;
    // The durable caller must save the exact fresh plan before any mutation.
    if (onPrepared) await onPrepared(plan);
    try {
      await call(
        AUTH_URL + encodeURIComponent(plan.target.publisherClientId),
        "DELETE",
        undefined,
        sessionToken || token,
      );
    } catch (error) {
      // A timed-out request may have reached Twitch. Record ambiguity; do not
      // invite callers to treat it as a safe retry or a failed token scan.
      return {
        ...plan,
        dryRun: false,
        attempted: true,
        accepted: error.code === "transport_failed" ? null : false,
        verified: false,
        reason: error.code || "disconnect_failed",
        ...(error.status ? { status: error.status } : {}),
        reuseAllowed: false,
      };
    }
    // Never retry a DELETE automatically, even if verification is inconclusive.
    try {
      return {
        ...plan,
        dryRun: false,
        attempted: true,
        accepted: true,
        ...(await verify(plan)),
      };
    } catch (error) {
      return {
        ...plan,
        dryRun: false,
        attempted: true,
        accepted: true,
        verified: false,
        reason: error.code || "verification_failed",
        reuseAllowed: false,
      };
    }
  }

  return {
    list,
    games,
    claimInventory,
    campaign,
    inventory,
    observe,
    prepare,
    verify,
    disconnect,
  };
}

const connectionExports = {
  verifyObserved,
  createClient,
  ConnectionError,
  DEFAULT_CLIENT_ID,
  LIST_QUERY,
  CAMPAIGN_QUERY,
  INVENTORY_QUERY,
};

if (typeof module !== "undefined" && module.exports)
  module.exports = connectionExports;
else globalThis.TwitchConnections = connectionExports;
