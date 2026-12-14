const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const hosts = require("../utils/botHosts");
const settings = require("../utils/settings");
const AvailableAccount = require("../models/AvailableAccount");
const BotAccount = require("../models/BotAccount");
const DropSet = require("../models/DropSet");
const MarketplaceListing = require("../models/MarketplaceListing");
const UnclaimedAccount = require("../models/UnclaimedAccount");
const NoclaimSpentAccount = require("../models/NoclaimSpentAccount");

mock.method(require("../utils/systemLog"), "logEvent", async () => {});
mock.method(require("../utils/poolUsageLog"), "recordPoolUsage", async () => {});
const { handoverRetireReason, retireSoldFromBots } = require("../utils/unclaimedAutoList");

const now = Date.now();
const deliveredAt = new Date(now - 30 * 60000);
const claimedAt = new Date(now - 2 * 3600000);
const pool = { claimedAt };
const listing = { marketplace: "eldorado", game: "Rocket League", status: "active" };
const sale = { game: listing.game, reason: "eldorado hand-over of Rocket League" };
const delivery = { listing, unit: { deliveredAt } };

test("a delivered unit on an active offer settles at exactly 30 minutes", () => {
  assert.deepEqual(handoverRetireReason(pool, [delivery], now), sale);
  assert.deepEqual(handoverRetireReason(pool, [delivery], now - 1), { waiting: true });
});

test("a delivery must strictly follow a known claim", () => {
  for (const date of [null, "invalid", deliveredAt, new Date(now)]) {
    assert.equal(handoverRetireReason({ claimedAt: date }, [delivery], now), null);
  }
});

test("a reserved unit cannot inherit a sale time from its listing", () => {
  const sold = { ...listing, status: "sold", soldAt: deliveredAt, units: [{}] };
  assert.equal(handoverRetireReason(pool, [{ listing: sold, unit: { deliveredAt: null } }], now), null);
  assert.equal(handoverRetireReason(pool, [{ listing: sold }], now), null);
});

test("single-account proof requires sold status and a real soldAt, never updatedAt", () => {
  const single = { ...listing, accountId: "one", units: [], status: "sold", updatedAt: deliveredAt };
  const decide = (fields) => handoverRetireReason(pool, [{ listing: { ...single, ...fields } }], now);
  assert.equal(decide({}), null);
  assert.equal(decide({ soldAt: "invalid" }), null);
  assert.equal(decide({ status: "active", soldAt: deliveredAt }), null);
  assert.deepEqual(decide({ soldAt: deliveredAt }), sale);
});

test("the latest delivery controls settlement and the game, regardless of order", () => {
  const newer = { listing: { ...listing, game: "REMATCH" }, unit: { deliveredAt: new Date(now) } };
  assert.deepEqual(handoverRetireReason(pool, [delivery, newer], now), { waiting: true });
  assert.equal(handoverRetireReason(pool, [newer, delivery], now + 3600000).game, "REMATCH");
});

test("a proven hand-over with no identifiable game still leaves the bot, without a game stamp", () => {
  const bare = { listing: { marketplace: "g2g", status: "active", title: "Mystery bundle" }, unit: { deliveredAt } };
  assert.deepEqual(handoverRetireReason(pool, [bare], now), {
    game: "",
    reason: "g2g hand-over (game not identified)",
  });
});

// Run the real pass, including the locked edit and read-back, against memory.
function fleet(t, members, rows, { personal = "", af = {}, ledgers = [], deployed = [] } = {}) {
  const cands = [], pools = new Map(), files = {}, edits = [], stamps = [];
  for (const [botId, names] of Object.entries(members)) {
    const path = "/home/ubuntu/twitchbot-noclaim/bots/" + botId + "/Configuration/config.json";
    const TwitchUsers = names.map((name) => ({ ClientSecret: name }));
    files[path] = { ok: true, text: JSON.stringify({ TwitchSettings: { TwitchUsers } }) };
    for (const name of names) {
      cands.push({ source: "noclaim", clientSecret: name, login: name, game: "Overwatch", botId });
      pools.set(name, { _id: "pool-" + name, claimedAt, claimedNote: "noclaim-farm:Overwatch" });
    }
  }
  const find = (model, read) => t.mock.method(model, "find", (filter) => ({
    lean: () => Promise.resolve(read(filter)),
    maxTimeMS() { return this; },
  }));
  find(UnclaimedAccount, () => ledgers);
  const ledgerWrite = t.mock.method(UnclaimedAccount, "updateOne", async () => {});
  t.mock.method(UnclaimedAccount, "exists", async () => null);
  t.mock.method(NoclaimSpentAccount, "updateOne", async () => {});
  t.mock.method(AvailableAccount, "updateOne", async (filter, update) => {
    if (filter.status === "claimed") stamps.push({ id: filter._id, ...update.$set });
    return { matchedCount: 1 };
  });
  const bots = find(BotAccount, (filter) =>
    (filter.configFile ? deployed : filter.clientSecret.$in).map((s) => ({ clientSecret: s, _id: "bot-" + s })));
  const listings = find(MarketplaceListing, () => rows);
  find(DropSet, () => [{ _id: "set", items: [{ game: "Rocket League" }] }]);
  t.mock.method(settings, "getAutoFarm", () => af);
  t.mock.method(hosts, "resolveHost", () => ({ id: "fake" }));
  t.mock.method(hosts, "readFiles", async () => files);
  t.mock.method(hosts, "runShell", async (_, script, { input }) => {
    if (script.includes(".personal")) return { stdout: personal };
    if (script.startsWith("ls ")) return { stdout: Object.keys(files).join("\n") };
    const path = Object.keys(files).find((p) => script.includes(p));
    if (input) {
      edits.push(path);
      files[path].text = input;
    } else if (path) return { stdout: files[path].text };
    return { stdout: "" };
  });
  return { pools, files, edits, stamps, bots, listings, ledgerWrite, run: () => retireSoldFromBots(cands, pools) };
}

test("join both ids once, fence renters and personal holders, stamp both games without touching old ledgers", async (t) => {
  const f = fleet(t, { 1: ["a", "b", "rented", "reserved", "own"], 2: ["a"], 3: ["own"] }, [
    { marketplace: "eldorado", set: "set", status: "active", title: "Wrong Twitch Drops", units: [
      ...["bot-a", "pool-rented", "pool-own", "unrelated"].map((accountId) => ({ accountId, deliveredAt })),
      { accountId: "pool-reserved" },
    ] },
    { marketplace: "g2g", accountId: "pool-b", status: "sold", soldAt: deliveredAt, game: "REMATCH" },
  ], {
    personal: "3", deployed: ["b"],
    ledgers: [{ poolAccountId: "pool-a", status: "sold", soldAt: new Date(+claimedAt - 1), game: "Old" }],
  });
  f.pools.get("rented").claimedNote = " Rented to another farm";
  const out = await f.run();
  assert.deepEqual(out.errors, []);
  assert.equal(out.retired, 2);
  assert.equal(out.handovers, 2);
  assert.equal(out.foreignOwner, 1);
  assert.equal(out.skippedPersonal, 1);
  assert.equal(out.skippedRented, 1);
  assert.deepEqual(out.byReason, { [sale.reason]: 1, "g2g hand-over of REMATCH": 1 });
  assert.equal(f.listings.mock.callCount(), 1);
  const ids = f.listings.mock.calls[0].arguments[0].$or[0].units.$elemMatch.accountId.$in;
  assert.ok(ids.includes("bot-a") && ids.includes("pool-b"));
  assert.equal(f.bots.mock.calls.filter(({ arguments: [filter] }) => !filter.configFile).length, 1);
  assert.equal(f.edits.length, 2);
  assert.equal(f.ledgerWrite.mock.callCount(), 0);
  assert.deepEqual(f.stamps, [
    { id: "pool-a", soldGames: ["overwatch", "rocket league"],
      claimedNote: "spent — eldorado hand-over of Rocket League (taken out of no-claim bot 1, 2)" },
    { id: "pool-b", soldGames: ["overwatch", "rematch"] },
  ]);
});

test("the hand-over switch leaves hand sales on and skips the extra reads", async (t) => {
  const f = fleet(t, { 1: ["a", "b"] }, [], { af: { unclaimedRetireHandovers: false } });
  f.pools.get("a").manualSold = true;
  const out = await f.run();
  assert.equal(f.listings.mock.callCount(), 0);
  assert.equal(out.handovers, 0);
  assert.deepEqual(out.byReason, { "sold by hand": 1 });
});

test("an unreadable config blocks every hand-over", async (t) => {
  const f = fleet(t, { 1: ["a"], 2: ["b"] }, [{ ...listing, units: [{ accountId: "pool-a", deliveredAt }] }]);
  Object.values(f.files)[1].ok = false;
  const out = await f.run();
  assert.match(out.errors[0], /unreadable/);
  assert.equal(f.edits.length, 0);
  assert.equal(f.stamps.length, 0);
});

test("a fresh delivery on the other id defers an otherwise settled hand-over", async (t) => {
  const f = fleet(t, { 1: ["a"] }, [{ ...listing, units: [
    { accountId: "pool-a", deliveredAt }, { accountId: "bot-a", deliveredAt: new Date(now) },
  ] }]);
  const out = await f.run();
  assert.equal(out.waiting, 1);
  assert.equal(out.retired, 0);
  assert.equal(f.edits.length, 0);
});

test("hand-overs share the 60-account cap and one edit per bot", async (t) => {
  const names = Array.from({ length: 61 }, (_, i) => "account-" + i);
  const units = names.map((name) => ({ accountId: "pool-" + name, deliveredAt }));
  const f = fleet(t, { 1: names }, [{ ...listing, units }]);
  const out = await f.run();
  assert.equal(out.handovers, 60);
  assert.equal(out.byReason[sale.reason], 60);
  assert.equal(f.edits.length, 1);
  assert.equal(f.stamps.length, 60);
});

test("a listing timeout leaves ledger settlement and retirement intact", async (t) => {
  const ledgers = [
    { poolAccountId: "pool-a", status: "sold", market: "shop", soldAt: new Date(now - 70 * 60000) },
    { poolAccountId: "pool-b", status: "sold", market: "shop", soldAt: deliveredAt },
  ];
  const f = fleet(t, { 1: ["a", "b", "c"] }, [], { ledgers });
  f.listings.mock.mockImplementation(() => { throw new Error("timeout"); });
  const out = await f.run();
  assert.match(out.errors[0], /could not check hand-overs/);
  assert.equal(out.waiting, 1);
  assert.deepEqual(out.byReason, { "shop sale": 1 });
  assert.equal(f.ledgerWrite.mock.callCount(), 1);
});
