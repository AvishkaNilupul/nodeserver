// Pi-free recycling (owner 2026-12-17: "the Pi cannot work"). Host IO stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const settings = require("../utils/settings");
const hosts = require("../utils/botHosts");
const spent = require("../routes/spentAccountsRoutes");
const Pool = require("../models/AvailableAccount");

test("recycleLedgerHosts defaults to empty (every host read live)", () => {
  assert.deepEqual(settings.getAutoFarm().recycleLedgerHosts, []);
});

test("a no-claim spent token is checked from the no-claim farm's host, never a hard-wired Pi", async (t) => {
  const asked = [];
  t.mock.method(hosts, "resolveHost", (id) => { asked.push(id); return { id }; });
  let via = null;
  t.mock.method(require("../utils/twitchInventory"), "fetchInventory", async (_token, opts) => { via = opts.host.id; return { twitchId: "1" }; });
  t.mock.method(Pool, "updateOne", async () => ({ modifiedCount: 1 }));
  const row = { username: "one", recyclable: true, _facts: { farmSpent: true },
    _pool: { _id: "pool-id", clientSecret: "token", status: "claimed", claimedAt: new Date(), claimedNote: "spent — sold", soldGames: [] } };
  const out = await spent.recycleFarmSpentRow(row);
  assert.equal(out.recycled, true);
  assert.equal(via, require("../utils/noclaimHost").HOST_ID);
  assert.ok(!asked.includes("pi"));
});

test("a login on a ledger host blocks before any token check; unreadable homes carry a stop code", async (t) => {
  const scan = t.mock.method(require("../utils/dropScanner"), "scanAccountNow", async () => { throw Error("must not scan"); });
  const row = { username: "PiOnly", recyclable: true, botId: "bot", _pool: { clientSecret: "fresh-token" } };
  const homes = new Set(["other"]); homes.logins = new Set(["pionly"]);
  const blocked = await spent.recycleRow(row, homes);
  assert.equal(blocked.status, "not_eligible");
  assert.match(blocked.reason, /server records/);
  assert.equal(blocked.code, undefined);
  const down = await spent.recycleRow(row, null);
  assert.equal(down.code, "bot_homes_unreadable");
  assert.equal(scan.mock.callCount(), 0);
});
