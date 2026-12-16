const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const lean = (rows) => ({ lean: async () => rows });
mock.method(require("../utils/poolUsageLog"), "recordPoolUsage", async () => {});
mock.method(require("../utils/autoFarmEventLog"), "recordAutoFarmEvent", async () => {});
mock.method(require("../utils/noclaimLedgerCycle"), "closeRecycledCycles", async () => ({}));
const spent = require("../routes/spentAccountsRoutes");
const Pool = require("../models/AvailableAccount");
const Bot = require("../models/BotAccount");
function row() { return { username: "one", recyclable: true, botId: "bot-id", _facts: { farmSpent: true },
  _pool: { _id: "pool-id", clientSecret: "token", status: "claimed", claimedAt: new Date(), claimedNote: "spent — sold", soldGames: ["old"] },
}; }
for (const farm of [false, true]) {
  test("history is part of the guarded " + (farm ? "farm-spent" : "managed") + " recycle update", async (t) => {
    const r = row(); let writes = [];
    t.mock.method(Pool, "updateOne", async (q, u) => { writes.push({ q, u }); return { modifiedCount: 1 }; });
    t.mock.method(Bot, "findById", () => lean({ lastScanStatus: "ok" }));
    t.mock.method(require("../utils/dropScanner"), "scanAccountNow", async () => ({ ok: true }));
    t.mock.method(require("../utils/botHosts"), "resolveHost", () => ({ id: "pi" }));
    t.mock.method(require("../utils/twitchInventory"), "fetchInventory", async () => ({ twitchId: "1" }));
    const out = farm ? await spent.recycleFarmSpentRow(r) : await spent.recycleRow(r, new Set());
    assert.equal(out.recycled, true); assert.equal(writes.length, 1);
    assert.equal(writes[0].q.clientSecret, "token"); assert.equal(writes[0].q.claimedAt, r._pool.claimedAt);
    assert.equal(writes[0].q.claimedNote, "spent — sold"); assert.equal(writes[0].q.status, "claimed");
    assert.deepEqual(writes[0].u.$inc, { recycleCount: 1 });
    assert.ok(writes[0].u.$set.lastRecycledAt instanceof Date);
  });
  test("no history update on unverified " + (farm ? "farm-spent" : "managed") + " token", async (t) => {
    const update = t.mock.method(Pool, "updateOne", async () => { throw Error("unexpected write"); });
    t.mock.method(Bot, "findById", () => lean({ lastScanStatus: "error" }));
    t.mock.method(require("../utils/dropScanner"), "scanAccountNow", async () => ({ ok: false }));
    t.mock.method(require("../utils/botHosts"), "resolveHost", () => ({ id: "pi" }));
    t.mock.method(require("../utils/twitchInventory"), "fetchInventory", async () => { throw Error("offline"); });
    const out = farm ? await spent.recycleFarmSpentRow(row()) : await spent.recycleRow(row(), new Set());
    assert.equal(out.status, "rescan_unverified"); assert.equal(update.mock.callCount(), 0);
  });
}
