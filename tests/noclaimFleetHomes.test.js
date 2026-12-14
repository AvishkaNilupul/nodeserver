const test = require("node:test");
const assert = require("node:assert/strict");
const fleet = require("../utils/noclaimFleet");
const hosts = require("../utils/botHosts");
const integrity = require("../utils/fleetIntegrity");

const doc = (id) => ({ _id: id, username: id, clientSecret: id + "-secret" });
const config = (id, name) => "__CFG__" + fleet.configPath(id) + "\n" + JSON.stringify({
  FavouriteGames: ["Game"],
  TwitchSettings: { TwitchUsers: [{ ClientSecret: doc(name).clientSecret, Enabled: false }] },
}) + "\n";

function setup(t) {
  t.mock.method(hosts, "resolveHost", (id) => ({ id }));
  t.mock.method(integrity, "claimFence", async () => ({ exclude: ["managed-secret"], taken: new Map() }));
  const read = t.mock.method(fleet, "sh", async () => config(38, "personal") + config(52, "here") + "__END__2");
  const run = t.mock.method(hosts, "runShell", async () => ({ stdout: "" }));
  const warn = t.mock.method(console, "warn", () => {});
  return { read, run, warn };
}

test("locked top-up uses one fleet read and keeps sibling and destination duplicates claimed", async (t) => {
  const { read, run, warn } = setup(t);
  const docs = ["personal", "here", "fresh", "managed"].map(doc);
  const result = await fleet.topUpBot("52", docs, "Other", { restart: false });
  assert.deepEqual(result, { added: 1, total: 2, presentIds: ["personal", "here", "fresh"], absentIds: ["managed"] });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(run.mock.callCount(), 1);
  const cfg = JSON.parse(run.mock.calls[0].arguments[2].input);
  const users = cfg.TwitchSettings.TwitchUsers;
  assert.deepEqual(users.map((u) => u.ClientSecret), ["here-secret", "fresh-secret"]);
  assert.deepEqual(users[1].FavouriteGames, ["Game"]);
  assert.match(warn.mock.calls[0].arguments[0], /bot 38/);
  assert.doesNotMatch(warn.mock.calls[0].arguments[0], /secret/);
});

test("a duplicate alone writes nothing and never wakes a bot", async (t) => {
  const { run } = setup(t);
  const result = await fleet.topUpBot("52", [doc("personal")], "Game");
  assert.equal(result.added, 0);
  assert.deepEqual(result.absentIds, []);
  assert.equal(run.mock.callCount(), 0);
});

test("a partial fleet read stops top-up before writing", async (t) => {
  const { read, run } = setup(t);
  read.mock.mockImplementation(async () => config(52, "here") + "__END__2");
  await assert.rejects(fleet.topUpBot("52", [doc("fresh")], "Game"), /incomplete/);
  assert.equal(run.mock.callCount(), 0);
});

test("write recovery never releases a skipped sibling", async (t) => {
  const { run } = setup(t);
  run.mock.mockImplementation(async (_host, _script, opts) => {
    if (opts.input) throw Error("write failed");
    return { stdout: '__CFG__{"TwitchSettings":{"TwitchUsers":[]}}' };
  });
  const result = await fleet.topUpBot("52", [doc("personal"), doc("fresh")], "Game");
  assert.equal(result.added, 0);
  assert.deepEqual(result.absentIds, ["fresh"]);
  assert.deepEqual(result.presentIds, ["personal"]);
});

test("claim combines the managed fence and all standalone secrets in the atomic query", async (t) => {
  const { read } = setup(t);
  t.mock.method(require("../models/UnclaimedAccount"), "distinct", async () => []);
  t.mock.method(require("../utils/pristineReserve"), "farmClaimFilter", async () => ({}));
  const report = t.mock.method(integrity, "reportFencedRows", async () => {});
  const claim = t.mock.method(require("../models/AvailableAccount"), "findOneAndUpdate", async () => null);
  await fleet.claimForGame("Game", 20);
  assert.deepEqual(claim.mock.calls[0].arguments[0].$and[0].clientSecret, {
    $gt: "", $nin: ["managed-secret", "personal-secret", "here-secret"],
  });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(report.mock.calls[0].arguments[1].homes.get("personal-secret").botId, "38");
});

test("new config creation rechecks homes after the claim", async (t) => {
  const { run } = setup(t);
  t.mock.method(require("../utils/settings"), "isNoClaimGame", () => true);
  await assert.rejects(fleet.writeBotConfig("99", [doc("personal")], "Game"), { status: 409, heldIds: ["personal"] });
  assert.equal(run.mock.callCount(), 0);
});
