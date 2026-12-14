const test = require("node:test");
const assert = require("node:assert/strict");
const spent = require("../routes/spentAccountsRoutes");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
const Listing = require("../models/MarketplaceListing");
const Ledger = require("../models/UnclaimedAccount");
const Drop = require("../models/DropLog");
const hosts = require("../utils/botHosts");
const fleet = require("../utils/noclaimFleet");

const lean = (data) => ({ lean: async () => data });
const config = (...secrets) => JSON.stringify({
  TwitchSettings: { TwitchUsers: secrets.map((ClientSecret) => ({ ClientSecret, Enabled: false })) },
});
const batch = (cfg) => "__CFG__" + fleet.configPath("38") + "\n" + cfg + "\n__END__1";

function setup(t, ...names) {
  const state = {
    pool: names.map((username) => ({
      _id: username + "-id", username, usernameLower: username, clientSecret: username + "-token",
      claimedNote: "spent — sold", soldGames: ["game"], status: "claimed",
    })),
    listings: [], headers: [], ledgers: [], reserved: [], bots: [], deployed: [],
    nc: batch(config()), managed: config(),
  };
  t.mock.method(Pool, "find", () => lean(state.pool));
  t.mock.method(Pool, "distinct", async () => names);
  t.mock.method(Bot, "aggregate", async () => state.bots);
  t.mock.method(Bot, "distinct", async () => state.deployed);
  t.mock.method(Drop, "aggregate", async () => []);
  t.mock.method(Drop, "distinct", async () => state.reserved);
  t.mock.method(Listing, "find", (q, fields) => {
    assert.equal(q.status, "active");
    assert.equal(fields["units.deliveredAt"], 1);
    return lean(state.listings);
  });
  t.mock.method(Listing, "distinct", async (field, q) => {
    assert.equal(field, "accountId");
    assert.equal(q.status.$ne, "sold");
    return state.headers;
  });
  t.mock.method(Ledger, "find", (q) => {
    assert.deepEqual(q.$or[0].status.$in, ["listed", "manual"]);
    return lean(state.ledgers);
  });
  t.mock.method(hosts, "listHosts", () => [{ id: "managed" }]);
  t.mock.method(hosts, "resolveHost", (id) => ({ id }));
  t.mock.method(hosts, "readdir", async () => ["config.json"]);
  state.read = t.mock.method(hosts, "readFiles", async () => ({
    "config.json": { ok: true, text: state.managed },
  }));
  state.fleet = t.mock.method(fleet, "sh", async () => state.nc);
  state.scan = t.mock.method(require("../utils/dropScanner"), "scanAccountNow", async () => ({ ok: false }));
  state.inventory = t.mock.method(require("../utils/twitchInventory"), "fetchInventory", async () => ({ twitchId: "1" }));
  // Simulate a changed claim at the last step. No audit writes or rechecks.
  state.update = t.mock.method(Pool, "updateOne", async () => ({ modifiedCount: 0 }));
  return state;
}

// Exercise the actual handlers with model and host reads stubbed.
async function request(path, body) {
  const route = spent.stack.find((layer) => layer.route.path === "/spent-accounts/" + path).route;
  let result;
  await route.stack.at(-1).handle({ body }, {
    status() { return this; },
    json(value) { result = value; },
  });
  return result;
}

test("delivered units are history, undelivered units and headers still hold by login or ID", async (t) => {
  const s = setup(t, "free", "unit", "both", "header", "direct", "managed", "renamed");
  s.bots = [{ _id: "bot-id", login: "Managed" }];
  s.headers = ["direct-id", "bot-id"];
  s.listings = [{ accountLogin: "Other, HEADER", units: [
    { login: "Free", accountId: "free-id", deliveredAt: new Date() },
    { login: "UNIT", deliveredAt: null }, { accountId: "renamed-id" },
    { login: "both", deliveredAt: new Date() }, { login: "both" },
  ] }];
  const rows = await spent.gatherSpentAccounts();
  assert.deepEqual(rows.filter((r) => r.recyclable).map((r) => r.username), ["free"]);
  assert.equal(rows.filter((r) => r.listed).length, 6);
});

test("ledger, pool and reservation holds override a farm handoff", async (t) => {
  const s = setup(t, "flag", "ledger", "renamed", "vault");
  s.pool[0].listed = true;
  s.ledgers = [{ loginLower: "ledger" }, { loginLower: "old", poolAccountId: "renamed-id" }];
  s.reserved = ["Vault"];
  assert.equal((await spent.gatherSpentAccounts()).filter((r) => r.listed).length, 4);
});

test("a live unit added after the list snapshot blocks a single recycle", async (t) => {
  const s = setup(t, "one");
  spent.invalidateListSnapshot();
  assert.equal((await request("list")).accounts[0].recyclable, true);
  s.listings = [{ units: [{ login: "one" }] }];
  const { result } = await request("recycle", { login: "one" });
  assert.match(result.reason, /listing/);
  assert.equal(s.update.mock.callCount(), 0);
  spent.invalidateListSnapshot();
});

test("one fleet read blocks personal, disabled managed and renamed homes before either rescan", async (t) => {
  const s = setup(t, "personal", "managed", "renamed");
  s.bots = [{ _id: "b", login: "Managed" }];
  s.nc = batch(config("personal-token"));
  s.managed = config("managed-token");
  s.deployed = ["renamed-token"];
  const { results } = await request("recycle-bulk", ["personal", "managed", "renamed"]);
  assert.equal(results.length, 3);
  for (const r of results) assert.match(r.reason, /still in a bot config/);
  assert.equal(s.fleet.mock.callCount(), 1);
  assert.equal(s.read.mock.callCount(), 1);
  assert.equal(s.scan.mock.callCount() + s.inventory.mock.callCount() + s.update.mock.callCount(), 0);
});

test("missing, partial or corrupt fleet reads always refuse, even after a good read", async (t) => {
  const s = setup(t, "one");
  for (const nc of [batch(config("one-token")), "__END__0", batch("{}"), batch("{"), "__END__1", ""]) {
    s.nc = nc;
    const { result } = await request("recycle", { login: "one" });
    assert.match(result.reason, nc === batch(config("one-token")) ? /still in/ : /unreadable/);
  }
  s.nc = batch(config());
  s.managed = "{";
  assert.match((await request("recycle", { login: "one" })).result.reason, /unreadable/);
  s.read.mock.mockImplementation(async () => { throw Error("offline"); });
  assert.match((await request("recycle", { login: "one" })).result.reason, /unreadable/);
  assert.equal(s.inventory.mock.callCount() + s.update.mock.callCount(), 0);
});

test("a clear fleet still requires a fresh token and the same pool claim at update", async (t) => {
  const s = setup(t, "one");
  const { result } = await request("recycle", { login: "one" });
  assert.match(result.reason, /pool row changed/);
  assert.equal(s.inventory.mock.calls[0].arguments[0], "one-token");
  const [filter, update] = s.update.mock.calls[0].arguments;
  assert.equal(filter.clientSecret, "one-token");
  assert.equal(filter.claimedNote, "spent — sold");
  assert.deepEqual(filter.listed, { $ne: true });
  assert.equal(update.$set.status, "available");
  assert.deepEqual(update.$set.soldGames, ["game"]);
});

test("a missing identity or an unverified token cannot return to supply", async (t) => {
  const s = setup(t, "empty", "transient");
  s.pool[0].clientSecret = "";
  s.inventory.mock.mockImplementation(async () => { throw Error("timeout"); });
  const { results } = await request("recycle-bulk", ["empty", "transient"]);
  assert.match(results[0].reason, /no stored token/);
  assert.equal(results[1].status, "rescan_unverified");
  assert.equal(s.inventory.mock.callCount(), 1);
  assert.equal(s.update.mock.callCount(), 0);
});

test("a failed ledger read cannot masquerade as an empty shelf", async (t) => {
  const s = setup(t, "one");
  Ledger.find.mock.mockImplementation(() => { throw Error("ledger unavailable"); });
  await assert.rejects(spent.gatherSpentAccounts({ logins: ["one"] }), /ledger unavailable/);
  assert.equal(s.update.mock.callCount(), 0);
});
