const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs"),
  path = require("node:path");
function fixture() {
  const calls = [];
  let key = "";
  const event = { addListener() {} };
  const context = vm.createContext({
    chrome: {
      storage: { local: { get: async () => ({ pairingKey: key }) } },
      runtime: { onMessage: event, onStartup: event },
      alarms: { create() {}, onAlarm: event },
    },
    setInterval() {},
    setTimeout,
    clearTimeout,
    AbortSignal,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        json: async () => ({ success: true, ip: "203.0.113.2" }),
      };
    },
  });
  vm.runInContext(
    fs.readFileSync(
      path.join(__dirname, "../extensions/twitch-capture/background.js"),
      "utf8",
    ),
    context,
  );
  return {
    calls,
    context,
    key: (value) => {
      key = value;
    },
  };
}
test("browser IP checkpoint uses authenticated GET to the owned server without a request body", async () => {
  const f = fixture();
  await Promise.resolve();
  f.key("fixture_pairing_key");
  const ip = await vm.runInContext("exitIp()", f.context);
  assert.equal(ip, "203.0.113.2");
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.calls[0].url,
    "https://redeemhub.lets.game/api/twitch-capture-agent/ip",
  );
  assert.equal(f.calls[0].options.method, "GET");
  assert.equal(f.calls[0].options.body, undefined);
  assert.equal(
    f.calls[0].options.headers.Authorization,
    "Bearer fixture_pairing_key",
  );
  assert.equal(f.calls[0].options.redirect, "error");
});
test("device mutations use JSON POST and are unavailable before pairing", async () => {
  const f = fixture();
  await assert.rejects(
    vm.runInContext('api("/poll", {exitIp:"203.0.113.2"})', f.context),
    /pairing_required/,
  );
  assert.equal(f.calls.length, 0);
  f.key("fixture_pairing_key");
  await vm.runInContext('api("/poll", {exitIp:"203.0.113.2"})', f.context);
  assert.equal(f.calls[0].options.method, "POST");
  assert.equal(JSON.parse(f.calls[0].options.body).exitIp, "203.0.113.2");
});
