// Isolated settings and catalog fixtures. No live database or external services.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(__dirname, ".tarkov-routing-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = path.join(dir, "settings.json");
const oldFile = process.env.SETTINGS_FILE;
process.env.SETTINGS_FILE = file;
const settings = require("../utils/settings");
if (oldFile == null) delete process.env.SETTINGS_FILE;
else process.env.SETTINGS_FILE = oldFile;

const { TARKOV, sameGameKey } = require("../utils/gameKeyword");
const demand = require("../utils/farmDemand");
const { botGameFor } = require("../utils/unclaimedAllocator");
const { decideActions } = require("../utils/noclaimWatcher");
const { loadCatalog, classifyHoldings, buildEventCatalog } = require("../utils/unclaimedBundles");
const base = "Escape from Tarkov";
const arena = "Escape from Tarkov: Arena";
const trial = {
  noClaimGames: ["overwatch", "rainbow six", "call of duty", "Escape-from-Tarkov"],
  noclaimGameSizing: { [TARKOV]: { min: 30, max: 30 } },
  unclaimedGameMarkets: { [TARKOV]: ["digiseller"] },
  unclaimedGameCaps: { [TARKOV]: 26 },
  unclaimedGameFloors: { [TARKOV]: 1.39 },
};
fs.writeFileSync(file, JSON.stringify({ autoFarm: trial }));

test("Tarkov is opt-in, exact after normalization and independent of Arena", () => {
  assert.equal(TARKOV, settings.normGameName(base));
  for (const game of [base, " Escape FROM   Tarkov ", "Escape-from-Tarkov"]) {
    assert.equal(settings.isNoClaimGame(game), true);
    assert.equal(demand.bucketFor(game), TARKOV);
  }
  for (const game of [arena, "Escape From Tarkov - ARENA", "Tarkov", "Escape from Tarkov 2", ""]) {
    assert.equal(settings.isNoClaimGame(game), false);
    assert.equal(demand.bucketFor(game), "");
  }
  assert.equal(demand.bucketFor(base, ["overwatch", "rainbow six"]), "");
  assert.equal(demand.bucketFor(arena, [TARKOV, TARKOV + " arena"]), TARKOV + " arena");
  assert.equal(sameGameKey(TARKOV, TARKOV + " arena"), false);
  assert.equal(sameGameKey(TARKOV + " arena", TARKOV), false);
});

test("existing franchise keywords and longest-match precedence survive", () => {
  for (const [game, key] of [
    ["Overwatch 2", "overwatch"],
    ["Tom Clancy's Rainbow Six Siege", "rainbow six"],
    ["Call of Duty: Warzone", "call of duty"],
  ]) {
    assert.equal(settings.isNoClaimGame(game), true);
    assert.equal(demand.bucketFor(game), key);
    assert.equal(sameGameKey(key, settings.normGameName(game)), true);
  }
  assert.equal(demand.bucketFor("Call of Duty: Warzone", ["call of duty", "call of duty warzone"]), "call of duty warzone");
});

test("sizing, market restrictions and price overrides stay on the base game", () => {
  const cfg = settings.getFarmSizing();
  assert.deepEqual([cfg.minFor(base), cfg.maxFor(base)], [30, 30]);
  assert.deepEqual([cfg.minFor(arena), cfg.maxFor(arena)], [0, cfg.maxPerGame]);
  assert.deepEqual(settings.gameMarketsFor(base), ["digiseller"]);
  assert.equal(settings.gameMarketsFor(arena), null);
  assert.equal(settings.gameCapFor(base), 26);
  assert.equal(settings.gameCapFor(arena), 0);
  assert.equal(settings.gameFloorFor(base), 1.39);
  assert.equal(settings.gameFloorFor(arena), 0);
});

test("Arena sales and sibling labels cannot inflate the base game or pick its bot label", () => {
  const sales = demand.saleAccumulator();
  const at = new Date("2026-12-13T00:00:00Z");
  sales.add(base, "base-unit", "listing_sold", { at });
  sales.add(arena, "arena-unit", "listing_sold", { at });
  assert.deepEqual([...sales.split(at).units.get(TARKOV).keys()], ["base-unit"]);
  const bots = [{ game: arena }, { game: arena }];
  assert.equal(botGameFor(TARKOV, bots, new Map([[TARKOV, base]]), "fallback"), base);
});

test("watcher keeps each game's start, stop and finish verdict separate", () => {
  const bots = [{ id: "base", game: base }, { id: "arena", game: arena }];
  const live = { [TARKOV]: { live: true } };
  assert.deepEqual(decideActions(bots, live).starts, ["base"]);
  const running = bots.map((b) => ({ ...b, running: true }));
  assert.deepEqual(decideActions(running, { [TARKOV]: { canStop: true } }).stops, ["base"]);
  assert.deepEqual(decideActions(running.map((b) => ({ ...b, finishedNow: true })), live).finished, ["base"]);
  assert.deepEqual(decideActions(bots, { [TARKOV + " arena"]: { live: true } }).starts, ["arena"]);
});

test("catalog queries and event names separate identical daily drops, including mixed inventories", async (t) => {
  const campaigns = [
    { campaignId: "arena", name: "Winter Day 1", game: arena },
    { campaignId: "base", name: "Winter Day 1", game: base },
  ];
  const drops = campaigns.map(({ game, name }) => ({ game, campaign: name, name: "Rare" }));
  t.mock.method(require("../models/TwitchCampaign"), "find", () => ({ lean: async () => campaigns }));
  t.mock.method(require("../models/CampaignDrops"), "find", () => ({ lean: async () => [] }));
  const limited = await loadCatalog({ games: [base] });
  assert.deepEqual([...limited.values()].map((e) => e.game), [base]);
  const mixed = buildEventCatalog(campaigns, []);
  for (const game of [base, arena]) {
    const cls = classifyHoldings(game, drops, mixed);
    assert.equal(cls.event.key, settings.normGameName(game) + "|winter");
    assert.equal(cls.items.length, 1);
    assert.equal(cls.items[0].qty, 1);
    assert.equal(classifyHoldings(game, drops.filter((d) => d.game !== game), mixed).event, null);
  }
});
