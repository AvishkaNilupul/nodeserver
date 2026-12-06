const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

async function harness(results, fn) {
  const original = Module._load;
  const filename = require.resolve("../utils/intakeWatch");
  const messages = [], events = [];
  Module._load = function (name, parent) {
    if (parent?.filename === filename && name === "./telegram") return {
      sendTelegram: async text => {
        messages.push(text);
        const result = results.length ? results.shift() : { sent: 1, failed: 0 };
        if (result instanceof Error) throw result;
        return result;
      },
    };
    if (parent?.filename === filename && name === "./systemLog") return {
      logEvent: event => events.push(event),
    };
    return original.apply(this, arguments);
  };
  delete require.cache[filename];
  try { await fn(require(filename), messages, events); }
  finally { Module._load = original; delete require.cache[filename]; }
}

const START = 1000;
async function due(watch, context) {
  for (const now of [START, START + 1]) {
    if (context) await watch.failed("G2G", Error("older cursor refused"), context, now);
    else await watch.failed("G2G", Error("read failed"), now);
  }
  const now = START + watch.FAIL_MS;
  return context ? watch.failed("G2G", Error("older cursor refused"), context, now)
    : watch.failed("G2G", Error("read failed"), now);
}

test("zero-send intake alerts retry until positive acknowledgement, then keep the normal cooldown", async () => {
  await harness([{ sent: 0, failed: 1 }, { sent: 1, failed: 0 }], async (watch, messages) => {
    assert.equal(await due(watch), false);
    assert.equal(watch._state.get("G2G").alertedAt, 0);
    assert.equal(watch._state.get("G2G").failures, 3);
    const retryAt = START + watch.FAIL_MS + 1;
    assert.equal(await watch.failed("G2G", Error("still failed"), retryAt), true);
    assert.equal(watch._state.get("G2G").alertedAt, retryAt);
    assert.equal(watch._state.get("G2G").failures, 4);
    assert.equal(await watch.failed("G2G", Error("still failed"), retryAt + 1), false);
    assert.equal(messages.length, 2);
    assert.match(messages[0], /New sales .* are NOT being delivered/);
  });
});

test("a thrown intake send remains eligible for retry", async () => {
  await harness([Error("Telegram offline"), { sent: 1, failed: 0 }], async (watch, messages) => {
    assert.equal(await due(watch), false);
    assert.equal(await watch.failed("G2G", Error("still failed"), START + watch.FAIL_MS + 1), true);
    assert.equal(messages.length, 2);
  });
});

test("partial discovery reports hidden older orders and preserves numeric clock compatibility", async () => {
  await harness([], async (watch, messages) => {
    assert.equal(await due(watch, { partial: true }), true);
    assert.match(messages[0], /discovery is incomplete/);
    assert.match(messages[0], /Verified paid orders are still checked and delivered/);
    assert.ok(!messages[0].includes("are NOT being delivered"));
    assert.equal(watch._state.get("G2G").since, START);
    assert.equal(watch._state.get("G2G").alertedAt, START + watch.FAIL_MS);
    assert.equal(await watch.ok("G2G", START + watch.FAIL_MS + 1), true);
    assert.match(messages[1], /discovery is complete again/);
  });
});

test("an unsuccessful recovery acknowledgement is retried without extending the measured outage", async () => {
  await harness([{ sent: 1, failed: 0 }, { sent: 0, failed: 1 }, { sent: 1, failed: 0 }], async (watch, messages) => {
    assert.equal(await due(watch), true);
    const recoveredAt = START + watch.FAIL_MS + 1000;
    assert.equal(await watch.ok("G2G", recoveredAt), false);
    assert.equal(watch._state.get("G2G").recoveryAt, recoveredAt);
    assert.equal(await watch.ok("G2G", recoveredAt + 10 * 60000), true);
    assert.equal(watch._state.has("G2G"), false);
    assert.equal(messages[1], messages[2]);
  });
});

test("a new outage supersedes a pending recovery instead of reviving its old alert age", async () => {
  await harness([{ sent: 1, failed: 0 }, { sent: 0, failed: 1 }], async (watch, messages) => {
    await due(watch);
    const recoveredAt = START + watch.FAIL_MS + 1000;
    await watch.ok("G2G", recoveredAt);
    const nextOutage = recoveredAt + 1000;
    assert.equal(await watch.failed("G2G", Error("new outage"), nextOutage), false);
    assert.equal(watch._state.get("G2G").since, nextOutage);
    assert.equal(watch._state.get("G2G").failures, 1);
    assert.equal(watch._state.get("G2G").alertedAt, 0);
    assert.equal(watch._state.get("G2G").recoveryAt, undefined);
    assert.equal(messages.length, 2);
  });
});

test("healthy reads before any acknowledged outage clear silently", async () => {
  await harness([], async (watch, messages) => {
    await watch.failed("Eldorado", Error("one blip"), START);
    assert.equal(await watch.ok("Eldorado", START + 1000), false);
    assert.equal(watch._state.has("Eldorado"), false);
    assert.equal(messages.length, 0);
  });
});
