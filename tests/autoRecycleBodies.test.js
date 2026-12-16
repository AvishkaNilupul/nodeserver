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

test("auto callbacks stop inside the shared manual batch after three unverified results", async (t) => {
  const s = setup(t, "one", "two", "three", "four");
  s.inventory.mock.mockImplementation(async () => { throw Error("fixture transient"); });
  let attempts = 0, commits = 0;
  const results = await spent.recycleBodies(["one", "two", "three", "four"].map((login) => ({ login })), {
    actor: "auto-recycler",
    shouldStop: () => attempts >= 3,
    beforeCommit: async () => { commits++; },
    onResult: async (result) => { assert.equal(result.status, "rescan_unverified"); attempts++; },
  });
  assert.equal(results.length, 3); assert.equal(commits, 3);
  assert.equal(s.inventory.mock.callCount(), 3); assert.equal(s.update.mock.callCount(), 0);
});

test("auto-only prepared holds skip token IO while the other row still uses the manual CAS", async (t) => {
  const s = setup(t, "held", "clear");
  let prepared = 0;
  const results = await spent.recycleBodies([{ login: "held" }, { login: "clear" }], {
    actor: "auto-recycler",
    prepare: async (rows) => {
      prepared++; assert.equal(rows.length, 2);
      return (row) => row.username === "held" ? { login: row.username, recycled: false, status: "active_capture" } : null;
    },
  });
  assert.equal(prepared, 1); assert.equal(results[0].status, "active_capture");
  assert.equal(results[1].status, "not_eligible");
  assert.equal(s.inventory.mock.callCount(), 1);
  assert.equal(s.update.mock.callCount(), 1);
  const [filter, update] = s.update.mock.calls[0].arguments;
  assert.equal(filter.clientSecret, "clear-token");
  assert.deepEqual(update.$inc, { recycleCount: 1 });
});
