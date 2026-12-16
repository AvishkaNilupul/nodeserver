"use strict";
const { AbortSignal } = globalThis;
const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs"),
  path = require("node:path");
const root = path.join(__dirname, "../extensions/twitch-capture");
function fixture(options = {}) {
  const events = [],
    requests = [];
  let removed = false,
    deleteCount = 0,
    resultCount = 0,
    permitCount = 0;
  const event = { addListener() {} };
  const nativeSetTimeout = setTimeout;
  const context = vm.createContext({
    URL,
    AbortSignal,
    Promise,
    chrome: {
      storage: {
        local: { get: async () => ({ pairingKey: "synthetic_pair" }) },
        session: { set: async () => events.push("marker") },
      },
      runtime: {
        onMessage: event,
        onStartup: event,
        getManifest: () => ({ version: "0.3.0" }),
      },
      alarms: { create() {}, onAlarm: event },
      scripting: {
        executeScript: async (spec) => {
          assert.equal(spec.world, "MAIN");
          assert.equal(spec.target.tabId, 42);
          const r = spec.args[0];
          requests.push(r);
          assert.equal(
            r.headers.Authorization,
            "OAuth synthetic_web_token_123456789",
          );
          if (r.method === "DELETE") {
            deleteCount++;
            events.push("DELETE");
            if (options.deleteLost) {
              removed = true;
              throw Error("lost reply");
            }
            removed = true;
            return [{ result: { status: 204, body: "" } }];
          }
          if (r.url.endsWith("/validate"))
            return [
              {
                result: {
                  status: 200,
                  body: JSON.stringify({
                    login: "fixture",
                    user_id: "12345",
                    client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko",
                  }),
                },
              },
            ];
          const q = JSON.parse(r.body).query;
          const user = { id: "12345", login: "fixture" };
          if (q.includes("clientAuthorizations"))
            user.clientAuthorizations = [
              ...(!removed
                ? [
                    {
                      clientID: "m6ei7k7akrt4ytl6kzcbxk3nzlml15",
                      clientName: "Blizzard Battle.Net",
                    },
                  ]
                : []),
              { clientID: "otherApp", clientName: "Other" },
            ];
          else
            user.inventory = {
              gameEventDrops: [
                {
                  id: "rewardA",
                  name: "Reward",
                  totalCount: 1,
                  lastAwardedAt: "2026-09-01",
                  isConnected: !removed,
                  benefit: {
                    id: "benefitA",
                    game: { id: "515025", displayName: "Overwatch" },
                  },
                },
              ],
              dropCampaignsInProgress: [],
            };
          return [
            {
              result: {
                status: 200,
                body: JSON.stringify({ data: { currentUser: user } }),
              },
            },
          ];
        },
      },
    },
    setInterval() {},
    setTimeout: (fn, ms) =>
      ms < 3000 || ms === 15000 ? (fn(), 0) : nativeSetTimeout(fn, ms),
    clearTimeout,
    fetch: async (url, req) => {
      if (url.endsWith("/ip"))
        return {
          ok: true,
          json: async () => ({
            success: true,
            ip: options.changedIp ? "198.51.100.2" : "198.51.100.1",
          }),
        };
      if (url.endsWith("/local/prepare")) {
        events.push("prepare");
        return {
          ok: true,
          json: async () => ({
            success: true,
            testId: "123456789012345678901234",
          }),
        };
      }
      if (url.endsWith("/local/permit")) {
        events.push("permit");
        permitCount++;
        if (options.permitLost) throw new TypeError("lost permit");
        return {
          ok: true,
          json: async () => ({ success: true, permitted: true }),
        };
      }
      if (url.endsWith("/local/result")) {
        events.push("result");
        resultCount++;
        if (options.resultLost) throw new TypeError("lost result");
        return {
          ok: true,
          json: async () => ({ success: true, verified: true }),
        };
      }
      if (url.endsWith("/checkpoint"))
        return {
          ok: true,
          json: async () => ({
            success: true,
            job: { localOutcome: "verified" },
          }),
        };
      throw Error("unexpected server path " + url);
    },
  });
  for (const file of ["background.js", "connections.js", "local-disconnect.js"])
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  const run = () =>
    vm.runInContext(
      'disconnectOnMac({id:"job",login:"fixture",userId:"12345",nonce:"synthetic_nonce"},"198.51.100.1",42,"synthetic_web_token_123456789")',
      context,
    );
  return {
    context,
    events,
    requests,
    run,
    counts: () => ({ deleteCount, resultCount, permitCount }),
  };
}
test("the bundled browser client exactly matches the server-tested client", () =>
  assert.equal(
    fs.readFileSync(path.join(root, "connections.js"), "utf8"),
    fs.readFileSync(
      path.join(__dirname, "../utils/twitchConnections.js"),
      "utf8",
    ),
  ));
test("the browser receives its permit and persists a marker before one DELETE on the same tab", async () => {
  const f = fixture();
  await f.run();
  assert.deepEqual(f.counts(), {
    deleteCount: 1,
    resultCount: 1,
    permitCount: 1,
  });
  assert.ok(f.events.indexOf("prepare") < f.events.indexOf("permit"));
  assert.ok(f.events.indexOf("permit") < f.events.indexOf("marker"));
  assert.ok(f.events.indexOf("marker") < f.events.indexOf("DELETE"));
  assert.ok(f.events.indexOf("DELETE") < f.events.indexOf("result"));
  assert.ok(
    f.requests.every((r) =>
      /^(https:\/\/gql.twitch.tv\/gql|https:\/\/id.twitch.tv\/oauth2\/)/.test(
        r.url,
      ),
    ),
  );
});
test("a lost DELETE reply verifies by reads and never sends the DELETE again", async () => {
  const f = fixture({ deleteLost: true });
  await f.run();
  assert.equal(f.counts().deleteCount, 1);
  assert.equal(f.counts().permitCount, 1);
  assert.equal(f.counts().resultCount, 1);
});
test("a lost permit reply cannot send a DELETE", async () => {
  const f = fixture({ permitLost: true });
  await assert.rejects(f.run());
  assert.equal(f.counts().deleteCount, 0);
  assert.equal(f.counts().permitCount, 1);
});
test("a lost proof response is reconciled through the checkpoint without resubmitting", async () => {
  const f = fixture({ resultLost: true });
  await f.run();
  assert.equal(f.counts().resultCount, 1);
  assert.equal(f.counts().deleteCount, 1);
});
test("an exit change blocks the permit and the DELETE", async () => {
  const f = fixture({ changedIp: true });
  await assert.rejects(f.run(), /local_exit_changed/);
  assert.equal(f.counts().deleteCount, 0);
  assert.equal(f.counts().permitCount, 0);
});
test("the local request runner rejects destinations outside the Twitch endpoint allowlist", async () => {
  const f = fixture();
  await assert.rejects(
    vm.runInContext(
      'localTwitchRequest(42,{url:"https://outside.invalid/",method:"POST"})',
      f.context,
    ),
    /local_request_denied/,
  );
});
