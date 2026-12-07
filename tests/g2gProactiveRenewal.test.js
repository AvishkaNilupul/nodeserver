const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

function token(exp, label = "fixture") {
  const data = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  return label + "." + data + ".signature";
}

// Run the real scheduler and connector. Only time, the settings store, lock
// and the HTTP boundary are replaced, so every renewal decision is exercised.
function setup(t, keys, respond) {
  const settings = { marketplaces: { g2g: { userId: "1", ...keys } } };
  let requests = 0;
  const deps = {
    "./settings": {
      loadSettings: () => settings,
      updateSettings: async (update) => update(settings),
    },
    "./secretBox": { encrypt: (value) => value, decrypt: (value) => value },
    "./g2gSessionLock": {
      withG2gSessionLock: (work) => work({ assertOwned: async () => {} }),
    },
    axios: {
      post: async () => {
        requests++;
        return respond(requests);
      },
    },
  };
  const connector = require.resolve("../utils/marketplaces");
  const refresher = require.resolve("../utils/g2gSessionRefresher");
  const load = Module._load;
  delete require.cache[connector];
  delete require.cache[refresher];
  let mp, scheduler;
  try {
    Module._load = function (name, parent, isMain) {
      if (parent?.filename === connector && Object.hasOwn(deps, name))
        return deps[name];
      return load.call(this, name, parent, isMain);
    };
    mp = require(connector);
    scheduler = require(refresher);
  } finally {
    Module._load = load;
    delete require.cache[connector];
    delete require.cache[refresher];
  }

  let now = 0;
  const timers = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(global, "setTimeout", (run, delay) => {
    timers.push({ run, delay });
    return { unref() {} };
  });
  const log = t.mock.method(console, "log", () => {});
  return {
    mp, scheduler, log, keys: settings.marketplaces.g2g, timers,
    requests: () => requests,
    now: () => now,
    async nextTick() {
      const timer = timers.shift();
      assert.ok(timer, "a subsequent check must be scheduled");
      now += timer.delay;
      await timer.run();
    },
  };
}

test("the timer renews a cookie-only 15-minute session before expiry, without seller traffic", async (t) => {
  const expires = 900;
  const f = setup(t, { cookie: "session=fixture", accessToken: token(expires) }, () => ({
    data: { payload: { accessToken: token(expires * 2) } },
  }));
  f.scheduler.start();
  f.scheduler.start();
  assert.equal(f.timers.length, 1);
  await f.nextTick();
  assert.equal(f.requests(), 0, "a healthy token needs no exchange");
  for (let i = 0; i < 16 && !f.requests(); i++) await f.nextTick();
  assert.equal(f.requests(), 1);
  assert.ok(f.now() >= (expires - 180) * 1000 && f.now() < expires * 1000);
  assert.equal(f.keys.accessToken, token(expires * 2));
  // One scheduler "renewed" line, plus the one cookie diagnostic per exchange.
  const lines = f.log.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.filter((l) => !l.startsWith("g2g cookie diag:")).length, 1);
  assert.equal(lines.filter((l) => l.startsWith("g2g cookie diag:")).length, 1);
  await f.nextTick();
  assert.equal(f.requests(), 1);
});

test("unchanged or equal expiry can rotate cookies without reporting renewed access", async (t) => {
  const current = token(90);
  const f = setup(t, { cookie: "session=old", accessToken: current }, (n) => ({
    data: { payload: { accessToken: n === 1 ? current : token(90, "different") } },
    headers: { "set-cookie": ["session=rotation" + n + "; Path=/"] },
  }));
  for (let i = 1; i <= 2; i++) {
    assert.equal(await f.mp.g2gEnsureFreshToken(), false);
    assert.equal(f.keys.cookie, "session=rotation" + i);
  }
});

test("an unusable returned token never reports an extended expiry", async (t) => {
  const f = setup(t, { cookie: "session=test", accessToken: token(-90) }, (n) => ({
    data: { payload: { accessToken: n === 1 ? token(-30) : "no-expiry" } },
  }));
  assert.equal(await f.mp.g2gEnsureFreshToken(), false);
  assert.equal(await f.mp.g2gEnsureFreshToken(), false);
});

test("with no renewal credentials the scheduler stays idle and continues checking", async (t) => {
  const f = setup(t, { userId: "" }, () => ({
    data: { payload: { accessToken: token(1800) } },
  }));
  const errors = t.mock.method(console, "error", () => {});
  f.scheduler.start();
  await f.nextTick();
  f.keys.cookie = "session=new";
  await f.nextTick();
  assert.equal(f.requests(), 0);
  assert.equal(errors.mock.callCount(), 0, "an incomplete setup should stay idle");
  assert.equal(f.timers.length, 1);
  f.keys.userId = "1";
  await f.nextTick();
  assert.equal(f.requests(), 1);
  assert.equal(f.keys.accessToken, token(1800));
});

test("minute checks honor the existing rejected-session cooldown", async (t) => {
  const f = setup(t, { cookie: "session=fixture" }, () => {
    const problem = new Error("unauthorized");
    problem.response = { status: 401, data: {} };
    throw problem;
  });
  t.mock.method(console, "error", () => {});
  f.scheduler.start();
  await f.nextTick();
  assert.equal(f.requests(), 1);
  for (let i = 0; i < 9; i++) await f.nextTick();
  assert.equal(f.requests(), 1);
  await f.nextTick();
  assert.equal(f.requests(), 2);
});
