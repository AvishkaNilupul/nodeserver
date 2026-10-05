// One account, one bot — prevention (utils/fleetIntegrity.js, 2026-10-06).
//
// On 2026-09-21 the auto-farm claimed 68 accounts that sat in no-claim
// Overwatch bots (their pool rows read "available") and its bots claimed their
// unclaimed Overwatch drops for four days. These pin the doors that now ask
// the config files instead of the pool row:
//   * the regular-config write (botHosts.writeFileAtomic -> guardManagedWrite)
//     switches off any entry whose account sits in a no-claim bot;
//   * claimFence("managed") / claimFence("noclaim") name the tokens each farm
//     must not claim, and throw when that cannot be known.
// The callers' side is pinned where their fakes live:
// tests/claimFarmLiveFixes.test.js (auto-farm claim) and
// tests/noclaimFeederSafety.test.js (no-claim claim, create, top-up).
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const INTEGRITY_FILE = require.resolve("../utils/fleetIntegrity");
const HOSTS_FILE = require.resolve("../utils/botHosts");
const BOTS_DIR = "/home/ubuntu/twitchbot-noclaim/bots";

const user = (login, secret, over = {}) => ({
  Login: login,
  Id: "1",
  ClientSecret: secret,
  Enabled: true,
  FavouriteGames: [],
  ...over,
});
const regular = (users) => ({ TwitchSettings: { TwitchUsers: users, OnlyFavouriteGames: true, ClaimDrops: true } });
const noclaim = (users, game = "Overwatch") => ({
  TwitchSettings: { TwitchUsers: users.map((u) => ({ ...u, FavouriteGames: [game] })), ClaimDrops: false },
  FavouriteGames: [game],
});

// What `fleet.sh` prints for readNoclaimHomes' script, from { botId: config }.
function treeOutput(bots, { cut = false, corrupt = "" } = {}) {
  const ids = Object.keys(bots);
  let out = "";
  for (const id of ids) {
    out += `__CFG__${BOTS_DIR}/${id}/Configuration/config.json\n`;
    out += id === corrupt ? '{ "TwitchSettings": ' : JSON.stringify(bots[id], null, 2);
    out += "\n\n";
  }
  return cut ? out.trim() : (out + `__END__${ids.length}`).trim();
}

function install(stubsBySuffix) {
  const realLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const file = (parent && parent.filename) || "";
    for (const [suffix, stubs] of stubsBySuffix) {
      if (file.endsWith(suffix) && Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    }
    return realLoad.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = realLoad;
  };
}

// The real fleetIntegrity over a fake world:
//   tree      { botId: config } — the no-claim bots (mutable: env.tree)
//   managed   { hostId: { file: config | "<text>" } } — regular configs
//   blind     host ids whose readdir throws
//   mirror    BotAccount rows the mirror query walks
//   noFleet   the no-claim host is not configured on this install
function world({ tree = {}, managed = {}, blind = [], mirror = [], pool = [], noFleet = false } = {}) {
  const env = { tree, managed, blind: new Set(blind), events: [], telegrams: [], shCalls: 0, shFails: null, treeOpts: {} };
  const hosts = {
    listHosts: () => Object.keys(env.managed).map((id) => ({ id })),
    resolveHost: (id) => (id === "contabo" ? (noFleet ? null : { id }) : env.managed[id] ? { id } : null),
    shq: (s) => "'" + String(s) + "'",
    readdir: async (host) => {
      if (env.blind.has(host.id)) throw new Error("ssh: connect timed out");
      return Object.keys(env.managed[host.id] || {}).concat(["docker-compose.yml", "config_07.json.bak"]);
    },
    readFiles: async (host, files) => {
      const out = {};
      for (const f of files) {
        const c = env.managed[host.id][f];
        out[f] = { ok: true, text: typeof c === "string" ? c : JSON.stringify(c, null, 2) };
      }
      return out;
    },
  };
  const fleet = {
    HOST_ID: "contabo",
    BOTS_DIR,
    sh: async () => {
      env.shCalls++;
      if (env.shFails) throw new Error(env.shFails);
      return treeOutput(env.tree, env.treeOpts);
    },
  };
  const matches = (row, q) => {
    if (q.enabled !== undefined && row.enabled !== q.enabled) return false;
    return (q.$or || [{}]).some((c) => {
      if (c.host && c.host.$in && !c.host.$in.includes(row.host)) return false;
      if (typeof c.host === "string" && c.host !== row.host) return false;
      if (c.configFile && c.configFile !== row.configFile) return false;
      return true;
    });
  };
  const stubs = {
    "./botHosts": hosts,
    "./noclaimFleet": fleet,
    "./systemLog": { logEvent: (e) => env.events.push(e) },
    "./telegram": { sendTelegram: async (t) => env.telegrams.push(t) },
    "../models/BotAccount": { find: (q) => ({ lean: async () => mirror.filter((r) => matches(r, q)) }) },
    "../models/AvailableAccount": {
      find: (q) => ({
        limit: () => ({
          lean: async () => pool.filter((r) => r.status === q.status && q.clientSecret.$in.includes(r.clientSecret)),
        }),
      }),
    },
  };
  const restore = install([["/utils/fleetIntegrity.js", stubs]]);
  delete require.cache[INTEGRITY_FILE];
  env.integrity = require(INTEGRITY_FILE);
  env.done = () => {
    restore();
    delete require.cache[INTEGRITY_FILE];
  };
  return env;
}

async function withWorld(opts, fn) {
  const env = world(opts);
  const err = console.error;
  const warn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn(env);
  } finally {
    console.error = err;
    console.warn = warn;
    env.done();
  }
}

const TREE = () => ({
  34: noclaim([user("owacct1", "tok-owacct1"), user("owacct2", "tok-owacct2")]),
  17: noclaim([user("r6acct1", "tok-r6acct1")], "Rainbow Six Siege"),
});

// ---------------------------------------------------------------------------
// Reading the no-claim tree
// ---------------------------------------------------------------------------

test("the no-claim tree is read as token -> bot, game and login", async () => {
  await withWorld({ tree: TREE() }, async ({ integrity }) => {
    const homes = await integrity.readNoclaimHomes();
    assert.equal(homes.size, 3);
    assert.deepEqual(homes.get("tok-owacct1"), { botId: "34", login: "owacct1", game: "Overwatch" });
    assert.deepEqual(homes.get("tok-r6acct1"), { botId: "17", login: "r6acct1", game: "Rainbow Six Siege" });
  });
});

test("a switched-off entry in a no-claim config still makes the account that farm's", async () => {
  const tree = { 5: noclaim([user("off", "tok-off", { Enabled: false })]) };
  await withWorld({ tree }, async ({ integrity }) => {
    assert.ok((await integrity.readNoclaimHomes()).has("tok-off"));
  });
});

test("a read that was cut short, or holds a config that does not parse, is a failed read — never a smaller farm", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    env.treeOpts = { cut: true };
    await assert.rejects(env.integrity.readNoclaimHomes(), /not read to the end/);
    env.treeOpts = { corrupt: "17" };
    await assert.rejects(env.integrity.readNoclaimHomes(), /bot 17's config did not parse/);
  });
});

test("an install with no no-claim host has an empty no-claim farm, not an unknown one", async () => {
  await withWorld({ tree: TREE(), noFleet: true }, async (env) => {
    assert.equal((await env.integrity.readNoclaimHomes()).size, 0);
    assert.equal(env.shCalls, 0, "nothing is asked of a host that is not there");
    assert.deepEqual((await env.integrity.claimFence("managed")).exclude, []);
  });
});

// ---------------------------------------------------------------------------
// The regular-config write
// ---------------------------------------------------------------------------

test("holdNoclaimEnabled switches off exactly the enabled entries whose account sits in a no-claim bot", async () => {
  await withWorld({ tree: TREE() }, async ({ integrity }) => {
    const homes = await integrity.readNoclaimHomes();
    const cfg = regular([
      user("owacct1", "tok-owacct1", { FavouriteGames: ["Rocket League"] }),
      user("other", "tok-other", { FavouriteGames: ["Rocket League"] }),
      user("owacct2", "tok-owacct2", { Enabled: false }),
    ]);
    const text = JSON.stringify(cfg, null, 2);
    const r = integrity.holdNoclaimEnabled(text, homes);
    assert.deepEqual(r.held.map((h) => [h.login, h.botId]), [["owacct1", "34"]]);
    const users = JSON.parse(r.text).TwitchSettings.TwitchUsers;
    assert.deepEqual(users.map((u) => u.Enabled), [false, true, false]);
    assert.deepEqual(users[0].FavouriteGames, ["Rocket League"], "only the switch is touched");
    assert.ok(!JSON.stringify(r.held).includes("tok-owacct1"), "the report never carries a token");

    // Nothing to hold: the very same string comes back.
    const clean = JSON.stringify(regular([user("other", "tok-other")]), null, 2);
    assert.equal(integrity.holdNoclaimEnabled(clean, homes).text, clean);
    assert.equal(integrity.holdNoclaimEnabled("not json", homes).text, "not json");
  });
});

test("guardManagedWrite: the account is written switched off, and the owner is told once", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    const text = JSON.stringify(regular([user("owacct1", "tok-owacct1"), user("other", "tok-other")]), null, 2);
    const out = await env.integrity.guardManagedWrite({ id: "contabo" }, "config_44.json", text);
    assert.deepEqual(JSON.parse(out).TwitchSettings.TwitchUsers.map((u) => u.Enabled), [false, true]);
    assert.equal(env.events.length, 1);
    assert.equal(env.events[0].action, "noclaim_account_held");
    assert.equal(env.events[0].severity, "error");
    assert.match(env.events[0].detail, /owacct1 \(no-claim bot 34\)/);
    assert.ok(!JSON.stringify(env.events).includes("tok-owacct1"));
    assert.equal(env.telegrams.length, 1);

    // The same write again (an engine tick repeating itself): still held, not re-announced.
    const again = await env.integrity.guardManagedWrite({ id: "contabo" }, "config_44.json", text);
    assert.equal(JSON.parse(again).TwitchSettings.TwitchUsers[0].Enabled, false);
    assert.equal(env.events.length, 1);
    assert.equal(env.telegrams.length, 1);
  });
});

test("guardManagedWrite leaves a clean config, a non-config file and a non-string alone", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    const clean = JSON.stringify(regular([user("other", "tok-other")]), null, 2);
    assert.equal(await env.integrity.guardManagedWrite({ id: "pi" }, "config.json", clean), clean);
    const hit = JSON.stringify(regular([user("owacct1", "tok-owacct1")]), null, 2);
    assert.equal(await env.integrity.guardManagedWrite({ id: "pi" }, "docker-compose.yml", hit), hit);
    assert.equal(await env.integrity.guardManagedWrite({ id: "pi" }, "config_44.json.bak", hit), hit);
    const buf = Buffer.from(hit);
    assert.equal(await env.integrity.guardManagedWrite({ id: "pi" }, "config.json", buf), buf);
    assert.equal(env.events.length, 0);
  });
});

test("an account taken out of its no-claim bot inside the cache minute is free to farm in a regular bot", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    await env.integrity.noclaimHomes(); // cached with owacct1 in bot 34
    env.tree[34] = noclaim([user("owacct2", "tok-owacct2")]); // sold: taken out of bot 34
    const text = JSON.stringify(regular([user("owacct1", "tok-owacct1")]), null, 2);
    const out = await env.integrity.guardManagedWrite({ id: "contabo" }, "config_44.json", text);
    assert.equal(out, text, "asked again before switching anything off");
    assert.equal(env.events.length, 0);
  });
});

test("the no-claim host goes down after a good read: the last read stands and the account is still held", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    await env.integrity.noclaimHomes();
    env.shFails = "ssh: host unreachable";
    const text = JSON.stringify(regular([user("owacct1", "tok-owacct1")]), null, 2);
    // Past the cache age, so the guard has to ask and is refused.
    const realNow = Date.now;
    Date.now = () => realNow() + 5 * 60 * 1000;
    try {
      const out = await env.integrity.guardManagedWrite({ id: "pi" }, "config.json", text);
      assert.equal(JSON.parse(out).TwitchSettings.TwitchUsers[0].Enabled, false);
      assert.deepEqual((await env.integrity.claimFence("managed")).exclude.sort(), ["tok-owacct1", "tok-owacct2", "tok-r6acct1"]);
    } finally {
      Date.now = realNow;
    }
  });
});

test("the no-claim tree was never read and cannot be: the write goes out untouched, the claim fence throws", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    env.shFails = "ssh: host unreachable";
    const text = JSON.stringify(regular([user("owacct1", "tok-owacct1")]), null, 2);
    assert.equal(await env.integrity.guardManagedWrite({ id: "pi" }, "config.json", text), text, "a write is never blocked");
    await assert.rejects(env.integrity.claimFence("managed"), /host unreachable/);
  });
});

test("a no-claim host that is down is asked once a minute, not once per config write", async () => {
  await withWorld({ tree: TREE() }, async (env) => {
    env.shFails = "ssh: host unreachable";
    const text = JSON.stringify(regular([user("other", "tok-other")]), null, 2);
    for (let i = 0; i < 5; i++) await env.integrity.guardManagedWrite({ id: "pi" }, "config.json", text);
    assert.equal(env.shCalls, 1);
    // Back up: the next minute's question is answered, and the account is held.
    env.shFails = null;
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 60 * 1000;
    try {
      const hit = JSON.stringify(regular([user("owacct1", "tok-owacct1")]), null, 2);
      const out = await env.integrity.guardManagedWrite({ id: "pi" }, "config.json", hit);
      assert.equal(JSON.parse(out).TwitchSettings.TwitchUsers[0].Enabled, false);
    } finally {
      Date.now = realNow;
    }
  });
});

// ---------------------------------------------------------------------------
// The claim fences
// ---------------------------------------------------------------------------

test("claimFence('managed') names every token that sits in a no-claim bot", async () => {
  await withWorld({ tree: TREE() }, async ({ integrity }) => {
    const f = await integrity.claimFence("managed");
    assert.deepEqual(f.exclude.sort(), ["tok-owacct1", "tok-owacct2", "tok-r6acct1"]);
    assert.equal(f.homes.get("tok-owacct2").botId, "34");
  });
});

test("claimFence('noclaim') names the tokens ENABLED in a regular config — a switched-off leftover does not fence", async () => {
  const managed = {
    contabo: {
      "config_44.json": regular([user("live", "tok-live"), user("dead", "tok-dead", { Enabled: false })]),
      "config_rent-3.json": regular([user("renter", "tok-renter")]),
    },
    pi: { "config.json": regular([user("pi1", "tok-pi1")]) },
  };
  await withWorld({ tree: TREE(), managed }, async ({ integrity }) => {
    const f = await integrity.claimFence("noclaim");
    assert.deepEqual(f.exclude.sort(), ["tok-live", "tok-pi1", "tok-renter"]);
    assert.deepEqual(f.taken.get("tok-live"), { host: "contabo", file: "config_44.json", login: "live" });
  });
});

test("claimFence('noclaim') throws when the no-claim host's own regular configs cannot be read", async () => {
  const managed = { contabo: { "config_44.json": regular([user("live", "tok-live")]) }, pi: { "config.json": regular([]) } };
  await withWorld({ tree: TREE(), managed, blind: ["contabo"] }, async ({ integrity }) => {
    await assert.rejects(integrity.claimFence("noclaim"), (e) => e.status === 503 && /could not be read/.test(e.message));
  });
});

test("another host that cannot be read: what the mirror says is enabled there is skipped too", async () => {
  const managed = { contabo: { "config_44.json": regular([user("live", "tok-live")]) }, pi: { "config.json": regular([]) } };
  const mirror = [
    { host: "pi", configFile: "config.json", enabled: true, clientSecret: "tok-pi-mirror" },
    { host: "pi", configFile: "config.json", enabled: false, clientSecret: "tok-pi-off" },
    { host: "contabo", configFile: "config_44.json", enabled: true, clientSecret: "tok-drifted" },
  ];
  await withWorld({ tree: TREE(), managed, blind: ["pi"], mirror }, async ({ integrity }) => {
    const f = await integrity.claimFence("noclaim");
    assert.deepEqual(f.exclude.sort(), ["tok-live", "tok-pi-mirror"], "the mirror speaks only for what could not be read");
    assert.equal(f.taken.has("tok-pi-mirror"), false, "a mirror row is a reason to skip, never a known home");
  });
});

test("a regular config that does not parse is covered by the mirror for that file only", async () => {
  const managed = { contabo: { "config_44.json": "{ broken", "config_24.json": regular([user("live", "tok-live")]) } };
  const mirror = [
    { host: "contabo", configFile: "config_44.json", enabled: true, clientSecret: "tok-in-broken" },
    { host: "contabo", configFile: "config_24.json", enabled: true, clientSecret: "tok-drifted" },
  ];
  await withWorld({ tree: TREE(), managed, mirror }, async ({ integrity }) => {
    assert.deepEqual((await integrity.claimFence("noclaim")).exclude.sort(), ["tok-in-broken", "tok-live"]);
  });
});

test("a regular config write is followed by a fresh read of the regular configs", async () => {
  const managed = { contabo: { "config_44.json": regular([]) } };
  await withWorld({ tree: TREE(), managed }, async (env) => {
    assert.deepEqual((await env.integrity.claimFence("noclaim")).exclude, []);
    env.managed.contabo["config_44.json"] = regular([user("live", "tok-live")]);
    assert.deepEqual((await env.integrity.claimFence("noclaim")).exclude, [], "inside the minute: the cached read");
    env.integrity.forget("managed"); // what botHosts.writeFileAtomic calls after its write
    assert.deepEqual((await env.integrity.claimFence("noclaim")).exclude, ["tok-live"]);
  });
});

test("a pool row that reads available while its account sits in a bot is reported, once, without a token", async () => {
  const pool = [
    { username: "owacct1", clientSecret: "tok-owacct1", status: "available" },
    { username: "r6acct1", clientSecret: "tok-r6acct1", status: "claimed" },
  ];
  await withWorld({ tree: TREE(), pool }, async (env) => {
    const fence = await env.integrity.claimFence("managed");
    assert.equal(await env.integrity.reportFencedRows("managed", fence), 1);
    assert.equal(env.events[0].action, "available_but_in_a_bot");
    assert.match(env.events[0].detail, /owacct1 \(no-claim bot 34\)/);
    assert.ok(!JSON.stringify(env.events).includes("tok-"));
    await env.integrity.reportFencedRows("managed", fence);
    assert.equal(env.events.length, 1, "hourly at most");
  });
});

// ---------------------------------------------------------------------------
// The real write path: botHosts.writeFileAtomic on a local host
// ---------------------------------------------------------------------------

test("botHosts.writeFileAtomic writes a no-claim account switched off, and leaves every other write as it was", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onefarm-"));
  const host = { id: "local", transport: "local", runtime: "docker", dir };
  const env = world({ tree: TREE() });
  // The real botHosts reaches the guard through its own lazy require: give it
  // the instance wired to the fake no-claim tree.
  delete require.cache[HOSTS_FILE];
  const restore = install([["/utils/botHosts.js", { "./fleetIntegrity": env.integrity }]]);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const hosts = require(HOSTS_FILE);
    const cfg = regular([
      user("owacct1", "tok-owacct1", { FavouriteGames: ["Rocket League"] }),
      user("other", "tok-other", { FavouriteGames: ["Rocket League"] }),
    ]);
    await hosts.writeFileAtomic(host, "config_44.json", JSON.stringify(cfg, null, 2));
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "config_44.json"), "utf8"));
    assert.deepEqual(
      onDisk.TwitchSettings.TwitchUsers.map((u) => [u.Login, u.Enabled]),
      [["owacct1", false], ["other", true]],
    );
    assert.equal(env.events.filter((e) => e.action === "noclaim_account_held").length, 1);

    const clean = JSON.stringify(regular([user("other", "tok-other")]), null, 2);
    await hosts.writeFileAtomic(host, "config_45.json", clean);
    assert.equal(fs.readFileSync(path.join(dir, "config_45.json"), "utf8"), clean, "byte for byte");
  } finally {
    console.warn = warn;
    restore();
    env.done();
    delete require.cache[HOSTS_FILE];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
