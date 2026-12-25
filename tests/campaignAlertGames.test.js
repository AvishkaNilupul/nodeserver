// The owner wants Telegram campaign messages only for Rainbow Six, Overwatch,
// Rocket League and Escape from Tarkov (2026-12-25). Every campaign must still
// reach the catalog, because bot waking and auto-farm read it. The real watcher
// runs here; Twitch, Telegram and the database are stubbed.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const util = (name) => path.join(__dirname, "../utils", name + ".js");
const model = (name) => path.join(__dirname, "../models", name + ".js");
const stub = (file, exports) => {
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const rows = new Map([["old", { campaignId: "old", game: "Rust", status: "EXPIRED" }]]);
const sent = [];
let dashboard = [];

const query = (value) => ({ sort: () => query(value), lean: async () => value });
stub(model("BotAccount"), { find: () => query([{ clientSecret: "x", lastScanStatus: "ok" }]) });
stub(model("CampaignDrops"), {});
stub(model("TwitchCampaign"), {
  estimatedDocumentCount: async () => rows.size,
  async findOneAndUpdate({ campaignId }, { $set }) {
    const prev = rows.get(campaignId) || null;
    rows.set(campaignId, { ...prev, ...$set });
    return prev;
  },
  updateMany: async () => ({ modifiedCount: 0 }),
  findOne: ({ campaignId }) => query(rows.get(campaignId)),
  async updateOne({ campaignId }, { $set }) {
    Object.assign(rows.get(campaignId), $set);
  },
});
stub(util("twitchInventory"), { fetchDropCampaigns: async () => dashboard });
stub(util("telegram"), { sendTelegram: async (text) => sent.push(text) });
stub(util("settings"), { getAutoFarm: () => ({ verifyEarnedBeforePark: false }) });

const watcher = require(util("campaignWatcher"));

const WANTED = [
  "Rainbow Six Siege",
  "Tom Clancy's Rainbow Six Siege X",
  "Overwatch",
  "Overwatch 2",
  "Rocket League",
  "Escape from Tarkov",
  "Escape from Tarkov: Arena",
];
const OTHER = ["Hero Siege", "Rust", "Tanki Online", "Dead by Daylight", "Warframe"];
const campaigns = (status) =>
  [...WANTED, ...OTHER].map((game) => ({
    id: game,
    name: game === "Tanki Online" ? "WMR3 2026 R6" : "Winter event",
    game: { displayName: game },
    status,
  }));
const gamesIn = (messages) => messages.map((m) => m.match(/\[(.+)\]/)[1]);

test("only the owner's games are announced, new and going live", async () => {
  dashboard = campaigns("UPCOMING");
  const counts = await watcher.runOnce();
  assert.deepStrictEqual(gamesIn(sent), WANTED);
  assert.ok(sent.every((m) => m.startsWith("🟣 Twitch Drops: new campaign")));
  assert.strictEqual(counts.new, WANTED.length + OTHER.length);

  sent.length = 0;
  dashboard = campaigns("ACTIVE");
  await watcher.runOnce();
  assert.deepStrictEqual(gamesIn(sent), WANTED);
  assert.ok(sent.every((m) => m.startsWith("▶️ Twitch Drops: campaign is LIVE")));

  sent.length = 0;
  await watcher.runOnce();
  assert.deepStrictEqual(sent, []);
});

test("the other games are still catalogued for the bots", () => {
  for (const game of OTHER) assert.strictEqual(rows.get(game).status, "ACTIVE");
});

test("a campaign Twitch sends without a game is judged by its own name", () => {
  assert.ok(watcher.wantsAlert({ game: "", name: "Rocket League Winter Cup" }));
  assert.ok(!watcher.wantsAlert({ game: "", name: "Winter Cup" }));
  assert.ok(!watcher.wantsAlert({ game: "Rust", name: "Overwatch streamer day" }));
});
