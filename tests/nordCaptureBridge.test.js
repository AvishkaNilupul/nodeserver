"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  installTwitchNordBridge,
} = require("../tools/nord-capture-bridge/bridge-core");
const ID = "a".repeat(32),
  requestId = "a".repeat(32);
function fixture() {
  let listener,
    state = { connected: true, countryCode: "US", secret: "must-not-return" },
    saved = {},
    calls = [];
  let action = async (id) => {
    state = { connected: true, countryCode: id === 108 ? "JP" : "US" };
  };
  let onWait = async () => {};
  installTwitchNordBridge({
    runtime: {
      onMessageExternal: {
        addListener(fn) {
          listener = fn;
        },
      },
    },
    storage: {
      get: async () => saved,
      set: async (value) => {
        saved = value;
      },
    },
    companionId: ID,
    getStatus: async () => state,
    wait: () => onWait(),
    connect: async (id) => {
      calls.push(id);
      await action(id);
    },
  });
  return {
    send(message, sender = { id: ID }) {
      return new Promise((resolve) => {
        if (
          !listener(
            { protocol: "twitch-nord-bridge/1", ...message },
            sender,
            resolve,
          )
        )
          resolve(undefined);
      });
    },
    calls,
    state: (s) => {
      state = s;
    },
    action: (fn) => {
      action = fn;
    },
    onWait: (fn) => {
      onWait = fn;
    },
  };
}
test("Nord bridge rejects foreign senders and exposes only connection metadata", async () => {
  const f = fixture();
  assert.equal(
    await f.send({ action: "status" }, { id: "b".repeat(32) }),
    undefined,
  );
  const r = await f.send({ action: "status" });
  assert.equal(r.countryCode, "US");
  assert.equal(JSON.stringify(r).includes("must-not-return"), false);
  assert.equal(
    (await f.send({ action: "dispatch" })).error,
    "invalid_bridge_request",
  );
});
test("bridge connects only to bounded country IDs and deduplicates a completed request", async () => {
  const f = fixture();
  assert.equal(
    (await f.send({ action: "connect", countryCode: "XX", requestId })).ok,
    false,
  );
  assert.equal(
    (await f.send({ action: "connect", countryCode: "JP", requestId: "bad" }))
      .ok,
    false,
  );
  assert.equal(f.calls.length, 0);
  const message = { action: "connect", countryCode: "JP", requestId };
  assert.equal((await f.send(message)).countryCode, "JP");
  assert.equal((await f.send(message)).ok, true);
  assert.deepEqual(f.calls, [108]);
});
test("bridge serializes concurrent commands and never retries an ambiguous connection", async () => {
  const f = fixture();
  let release;
  f.action(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const message = { action: "connect", countryCode: "JP", requestId };
  const pending = f.send(message);
  assert.equal(
    (await f.send({ ...message, requestId: "b".repeat(32) })).error,
    "rotation_busy",
  );
  while (!release) await Promise.resolve();
  release();
  assert.equal((await pending).error, "rotation_unconfirmed");
  assert.equal((await f.send(message)).error, "rotation_needs_review");
  assert.deepEqual(f.calls, [108]);
});
test("vendor failure returns a symbolic error and preserves the attempt marker", async () => {
  const f = fixture();
  f.action(async () => {
    throw new Error("credential secret detail");
  });
  const message = { action: "connect", countryCode: "JP", requestId };
  assert.deepEqual(await f.send(message), {
    ok: false,
    error: "nord_connection_failed",
  });
  assert.equal((await f.send(message)).error, "rotation_needs_review");
  assert.equal(f.calls.length, 1);
});
test("Nord action completion waits for proxy verification to finish", async () => {
  const f = fixture();
  let waits = 0;
  f.action(async () =>
    f.state({ connected: false, connecting: true, countryCode: "JP" }),
  );
  f.onWait(async () => {
    if (++waits === 3) f.state({ connected: true, countryCode: "JP" });
  });
  const r = await f.send({ action: "connect", countryCode: "JP", requestId });
  assert.equal(r.ok, true);
  assert.equal(waits, 3);
  assert.deepEqual(f.calls, [108]);
});
