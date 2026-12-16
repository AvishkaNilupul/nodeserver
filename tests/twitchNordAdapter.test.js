"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs");
const source = fs.readFileSync(
  require.resolve("../extensions/twitch-capture/nord.js"),
  "utf8",
);
function adapter(reply) {
  const calls = [];
  const context = vm.createContext({
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        sendMessage: async (id, message) => {
          calls.push({ id, message });
          return reply(message);
        },
      },
    },
  });
  vm.runInContext(source, context);
  return { calls, run: (code) => vm.runInContext(code, context) };
}
test("companion sends bounded country command only to the pinned Nord extension", async () => {
  const f = adapter(() => ({
    ok: true,
    connected: true,
    countryCode: "JP",
    privateState: "secret",
  }));
  const r = await f.run('NordBridge.connect("JP", "a".repeat(32))');
  assert.equal(f.calls[0].id, "fjoaledfpmneenckfbpdfhkmimnjocfa");
  assert.equal(f.calls[0].message.protocol, "twitch-nord-bridge/1");
  assert.equal(f.calls[0].message.countryCode, "JP");
  assert.equal(r.countryCode, "JP");
  assert.equal(r.privateState, undefined);
});
test("missing bridge never becomes a connected status", async () => {
  const f = adapter(() => {
    throw new Error(
      "Could not establish connection. Receiving end does not exist.",
    );
  });
  await assert.rejects(f.run("NordBridge.status()"), /nord_bridge_unavailable/);
});
test("Nord connection errors stay symbolic", async () => {
  const f = adapter(() => ({ ok: false, error: "rotation_needs_review" }));
  await assert.rejects(
    f.run('NordBridge.connect("JP", "a".repeat(32))'),
    /rotation_needs_review/,
  );
});
