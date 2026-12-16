"use strict";
async function localTwitchRequest(tabId, req) {
  const url = new URL(req.url);
  if (
    !(
      (url.origin === "https://gql.twitch.tv" &&
        url.pathname === "/gql" &&
        req.method === "POST") ||
      (url.origin === "https://id.twitch.tv" &&
        ((url.pathname === "/oauth2/validate" && req.method === "GET") ||
          (url.pathname.startsWith("/oauth2/authorization/") &&
            req.method === "DELETE")))
    )
  )
    throw new Error("local_request_denied");
  // All Twitch traffic uses the signed-in tab's network context in this profile.
  // The extension stores no request credentials and never retries a mutation.
  await wait(750);
  const replies = await withDeadline(
    chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: async (request) => {
        const headers = Object.fromEntries(
          Object.entries(request.headers).filter(
            ([key]) => !["origin", "referer"].includes(key.toLowerCase()),
          ),
        );
        const response = await fetch(request.url, {
          method: request.method,
          headers,
          ...(request.body ? { body: request.body } : {}),
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        });
        const body = await response.text();
        if (body.length > 1000000) throw new Error("response_too_large");
        return { status: response.status, body };
      },
      args: [req],
    }),
    "local_request_timeout",
    25000,
  );
  if (!Number.isInteger(replies?.[0]?.result?.status))
    throw new Error("local_request_failed");
  return replies[0].result;
}
async function disconnectOnMac(job, initialIp, tabId, token) {
  const client = globalThis.TwitchConnections.createClient({
    token,
    sessionToken: token,
    clientId: "kimne78kx3ncx6brgo4mv6wki5h1ko",
    request: (r) => localTwitchRequest(tabId, r),
  });
  const expected = { login: job.login, userId: job.userId };
  const localApi = (action, data = {}) =>
    api(
      "/jobs/" + job.id + "/local/" + action,
      { nonce: job.nonce, ...data },
      "POST",
      60000,
    );
  let permitSent = false;
  try {
    lastStatus = "Saved cookies. Checking Blizzard on this Mac: " + job.login;
    const grants = await client.list(expected);
    const publishers = grants.apps.filter(
      (a) => a.clientName === "Blizzard Battle.Net",
    );
    if (publishers.length === 0) throw new Error("publisher_not_connected");
    if (publishers.length !== 1)
      throw new Error("publisher_connection_ambiguous");
    const target = {
      ...expected,
      gameId: "515025",
      publisherClientId: publishers[0].clientID,
    };
    const plan = await client.prepare(target);
    const prepared = await localApi("prepare", {
      plan,
      inventory: await client.claimInventory(expected),
    });
    let freshPlan;
    const result = await client.disconnect(target, {
      execute: true,
      onPrepared: async (fresh) => {
        freshPlan = fresh;
        if ((await exitIp()) !== initialIp)
          throw new Error("local_exit_changed");
        const inventory = await client.claimInventory(expected);
        permitSent = true;
        const permit = await localApi("permit", {
          testId: prepared.testId,
          plan: fresh,
          inventory,
        });
        if (!permit.permitted) throw new Error("local_permit_denied");
        await withDeadline(
          chrome.storage.session.set({
            active: { id: job.id, login: job.login, tabId, localAttempt: true },
          }),
          "local_state_unavailable",
        );
        lastStatus = "Disconnecting Blizzard on this Mac: " + job.login;
      },
    });
    let proof = result;
    for (let attempt = 0; attempt < 12; attempt++) {
      if (proof?.after) {
        let saved;
        try {
          saved = await localApi("result", {
            testId: prepared.testId,
            after: proof.after,
          });
        } catch (error) {
          const checkpoint = (await apiRead("/jobs/" + job.id + "/checkpoint"))
            .job;
          if (checkpoint.localOutcome === "verified") return;
          throw error;
        }
        if (saved.verified) {
          lastStatus = "Verified Blizzard disconnect on this Mac: " + job.login;
          return;
        }
      }
      if (attempt === 11) break;
      lastStatus = "Waiting for Twitch to confirm the disconnect: " + job.login;
      await wait(15000);
      if ((await exitIp()) !== initialIp) throw new Error("local_exit_changed");
      try {
        proof = await client.verify(freshPlan);
      } catch (error) {
        if (
          ![
            "graphql_failed",
            "graphql_service_unavailable",
            "transport_failed",
          ].includes(error.code)
        )
          throw error;
        proof = null;
      }
    }
    throw new Error("local_verification_requires_review");
  } catch (error) {
    if (
      !permitSent &&
      /^(?:custody_blocked_[a-z_]+|sold_[a-z_]+|sale_under_seven_days|publisher_not_connected|campaign_not_connected|publisher_connection_ambiguous)$/.test(
        error.message || "",
      )
    ) {
      await localApi("abort", { reason: error.message });
      lastStatus =
        "Saved cookies. Disconnect skipped: " +
        error.message.replaceAll("_", " ");
      return;
    }
    throw error;
  }
}
