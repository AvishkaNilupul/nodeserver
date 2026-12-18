const test = require("node:test");
const assert = require("node:assert/strict");
const { eligibility, buyerLabelOf } = require("../utils/tiktokRewards");
const { DEFAULTS } = require("../utils/codeShop/config");
const { guideFor } = require("../utils/codeShop/games");

const event = "7717941298166467348";
const rep = ["7281486379560535812", "Rep Gacha Voucher 1-copy", "Rep Gacha Voucher"];
const gold = "Gold Stash Voucher";
const fixtures = [
  ["7713453172607257396", "7713453172607273780", ...rep],
  ["7719445125792992020", "7719445125793008404", ...rep],
  ["7711974252425251604", "7712753052788427541", "7281605186088544516", gold + "*2", gold, 2],
  [event, "7718515875547974421", ...rep],
  [event, "7718515875547990805", "7281451622952537604", gold + "*1", gold],
  [event, "7718515875548007189", "7281486379560562948", "Avatar - Infinix", "Avatar - Infinix"],
  [event, "7718515875548023573", "7282152432168530436", "Avatar Frame- Infinix", "Avatar Frame - Infinix"],
];
const rewards = fixtures.map(([campaign, task, giftId, name, item, count = 1]) => ({
  campaign, task, giftId, name, items: [{ name: item, count }], gameName: "Blood Strike", gameId: "7277543166504522500",
  needAuth: false, verifiedAt: 1797594687003, campaignStartAt: 1797523200000, campaignEndAt: 1797868799000,
  useBy: 1801324799000, redeemType: 2, redeemUrl: "",
  instructions: "Open Blood Strike and follow these steps:\n1. Tap Events on the left.\n2. Tap the Speaker tab.\n3. Select Redemption Code.\n4. Enter your code and claim rewards.",
}));

test("Blood Strike accepts only the seven reviewed task and reward combinations", () => {
  for (const r of rewards) {
    assert.equal(eligibility(r), "");
    for (const patch of [{ campaign: "123" }, { task: "456" }, { giftId: "999" }, { needAuth: true },
      { instructions: r.instructions + " Visit another site." }, { redeemUrl: "https://example.org/" },
      { items: [{ ...r.items[0], count: 3 }] }, { verifiedAt: null }]) assert.ok(eligibility({ ...r, ...patch }));
  }
  assert.ok(eligibility({ ...rewards[0], task: rewards[1].task }));
  assert.equal(buyerLabelOf(rewards[2]), "2x Gold Stash Voucher");
  assert.match(guideFor("930015", DEFAULTS).deliveryHelp, /Events.*Speaker.*Redemption Code/);
});

test("all 56 source rows remain separated by event and task", async () => {
  const { rows } = require("../utils/codeShop/tiktok");
  const runs = Array.from({ length: 8 }, (_, index) => rewards.map(r => ({
    account: "tiktok-0" + (index + 1), reward: r, campaign: r.campaign, task: r.task,
    _id: index + "-" + r.task, code: "synthetic", createdAt: new Date(r.verifiedAt),
  }))).flat();
  const TikTokFarmRun = { find: () => ({ select: () => ({ lean: async () => runs }) }) };
  const result = await rows({ models: { TikTokFarmRun }, now: () => 1797594687003 });
  assert.equal(result.length, 56);
  assert.equal(new Set(result.map(row => row.explicitSlotKey)).size, 7);
  const groups = Object.groupBy(result, row => row.groupKey);
  assert.deepEqual(Object.values(groups).map(group => group.length).sort((a, b) => a - b), [8, 8, 8, 32]);
});
