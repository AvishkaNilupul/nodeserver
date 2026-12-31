const test = require("node:test");
const assert = require("node:assert/strict");
const { eligibility, buyerLabelOf, profileFor } = require("../utils/tiktokRewards");
const { DEFAULTS } = require("../utils/codeShop/config");
const { guideFor } = require("../utils/codeShop/games");
const { defaultTexts, defaultLabel } = require("../utils/codeShop/texts");
const { checkBuyerText } = require("../utils/codeShop/textGuard");
const { startingPriceUsd } = require("../utils/codeShop/startingPrice");
const { rows } = require("../utils/codeShop/tiktok");

const NOW = Date.UTC(2026, 11, 31, 3);
const BLOOD = "Open Blood Strike and follow these steps:\n1. Tap Events on the left.\n2. Tap the Speaker tab.\n3. Select Redemption Code.\n4. Enter your code and claim rewards.";
const games = {
  fire: { gameId: "7291117239749954306", gameName: "Free Fire", campaign: "7712753257810758421", redeemType: 1,
    redeemUrl: "https://reward.ff.garena.com/en", instructions: "Click the link and enter the code.", useBy: 1799337599000 },
  tanks: { gameId: "7277642444328522756", gameName: "World of Tanks", campaign: "7712429199717829383", redeemType: 1,
    redeemUrl: "https://wargaming.net/shop/redeem/", instructions: "Click the link and redeem.", useBy: 1800226799000 },
  blood: { gameId: "7277543166504522500", gameName: "Blood Strike", redeemType: 2, redeemUrl: "", instructions: BLOOD, useBy: 1801324799000 },
};
// [game, gameNo, campaign, task, giftId, native name, item, count, buyer label]
const fixtures = [
  ["fire", "930017", null, "7712032893958097665", "7281830913576532484", "Voice Pack - Happy New Year! - 30 days", null, 1, "1x Voice Pack - Happy New Year! (30 days)"],
  ["fire", "930017", null, "7712032893958114049", "7283343815208521220", "Gold Vault Voucher * 5", "Gold Vault Voucher", 5, "5x Gold Vault Voucher"],
  ["fire", "930017", null, "7712032893958130433", "7282152432168534276", "Woodpecker - Dawn Creator  - 3 days", null, 1, "1x Woodpecker - Dawn Creator (3 days)"],
  ["fire", "930017", null, "7712032893958146817", "7283343815208522500", "Decennium Glory Token * 5", "Decennium Glory Token", 5, "5x Decennium Glory Token"],
  ["tanks", "930016", null, "7712429199717862151", "7281540830760535300", "Personal Reserves +50% Combat XP 1h.", null, 3, "3x Personal Reserves (+50% Combat XP, 1 hour each)"],
  ["tanks", "930016", null, "7712429199717878535", "7281813618216523780", "\"Red Hat Battalion\" 2D Style", null, 1, "1x Red Hat Battalion 2D Style"],
  ["blood", "930015", "7713453172607257396", "7713453172614400789", "7281830913576526340", " Gold Stash Voucher *3", "Gold Stash Voucher", 3, "3x Gold Stash Voucher"],
  ["blood", "930015", "7719476592367487796", "7719511271716637461", "7281451622952537604", "Gold Stash Voucher*1", "Gold Stash Voucher", 1, "1x Gold Stash Voucher"],
  ["blood", "930015", "7721962773857143572", "7722037854134094613", "7281451622952537604", "Gold Stash Voucher*1", "Gold Stash Voucher", 1, "1x Gold Stash Voucher"],
].map(([game, gameNo, campaign, task, giftId, name, item, count, label]) => ({ gameNo, label, reward: {
  ...games[game], campaign: campaign || games[game].campaign, task, giftId, name, items: [{ name: item || name, count }],
  needAuth: false, campaignStartAt: 1797354000000, campaignEndAt: 1798214399000, verifiedAt: NOW, image: "" } }));

test("the nine reviewed rewards pass, and any changed detail goes back to review", () => {
  for (const { reward: r, gameNo, label } of fixtures) {
    assert.equal(eligibility(r), "", r.name);
    assert.equal(profileFor(r).gameNo, gameNo);
    assert.equal(buyerLabelOf(r), label);
    for (const patch of [{ campaign: "123" }, { task: "456" }, { giftId: "999" }, { needAuth: true }, { verifiedAt: null }, { name: r.name + "!" },
      { redeemUrl: "https://example.org/" }, { items: [{ ...r.items[0], count: r.items[0].count + 1 }] }])
      assert.ok(eligibility({ ...r, ...patch }), r.name + " " + JSON.stringify(patch));
  }
});

test("rewards already on sale keep their own product and rules", () => {
  const eu = { ...fixtures[4].reward, giftId: "1", redeemUrl: "https://worldoftanks.eu/" };
  assert.equal(profileFor(eu).gameNo, "930003");
  assert.equal(profileFor({ ...fixtures[4].reward, campaign: "7709090342331091764" }).gameNo, "930009");
  assert.equal(profileFor({ ...fixtures[0].reward, campaign: "7708281200264350471" }).gameNo, "930014");
  const old = { ...fixtures[7].reward, campaign: "7717941298166467348", task: "7718515875547990805" };
  assert.equal(eligibility(old), "");
  assert.ok(eligibility({ ...old, task: "7719511271716637461" }), "a task only counts with its own campaign");
});

test("72 codes import as nine separate rewards in five events", async () => {
  const runs = Array.from({ length: 8 }, (_, i) => fixtures.map(({ reward: r }) => ({ account: "tiktok-0" + (i + 1), reward: r,
    campaign: r.campaign, task: r.task, _id: i + "-" + r.task, code: "synthetic", createdAt: new Date(NOW - 5 * 864e5) }))).flat();
  const TikTokFarmRun = { find: () => ({ select: () => ({ lean: async () => runs }) }) };
  const out = await rows({ models: { TikTokFarmRun }, now: () => NOW });
  assert.equal(out.length, 72);
  assert.equal(new Set(out.map((r) => r.explicitSlotKey)).size, 9);
  assert.equal(new Set(out.map((r) => r.groupKey)).size, 5);
});

test("buyer texts pass the guard, state the limits and start at $1", () => {
  const keyOf = (f) => f.gameNo + f.reward.campaign;
  for (const key of new Set(fixtures.map(keyOf))) {
    const list = fixtures.filter((f) => keyOf(f) === key);
    const { gameNo, reward } = list[0], cfg = DEFAULTS;
    assert.equal(cfg.games[gameNo].sell, true);
    const slots = list.map((f) => ({ label: defaultLabel({ name: f.label, nameRaw: f.label }, { sourceWords: cfg.sourceWords }) }));
    assert.deepEqual(slots.map((s) => s.label), list.map((f) => f.label));
    const t = defaultTexts({ slots, guide: guideFor(gameNo, cfg), useBy: new Date(reward.useBy), now: NOW, eventStarts: [new Date(reward.campaignStartAt)], cfg });
    assert.deepEqual(checkBuyerText({ ...t, labels: slots.map((s) => s.label) }, { sourceWords: cfg.sourceWords }), []);
    for (const s of slots) assert.ok(t.description.includes("- " + s.label));
    assert.equal(startingPriceUsd(gameNo, slots), 1);
    if (process.env.SHOW) console.log(t.title + "\n\n" + t.description + "\n\n" + t.deliveryTemplate + "\n=====");
  }
  const fire = guideFor("930017", DEFAULTS);
  for (const s of [fire.eligibilityNotice, fire.deliveryHelp]) assert.match(s, /Guest.*India/s);
  assert.match(guideFor("930016", DEFAULTS).eligibilityNotice, /PC only/);
});
