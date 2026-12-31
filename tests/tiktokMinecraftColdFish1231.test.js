const test = require("node:test");
const assert = require("node:assert/strict");
const { eligibility, buyerLabelOf, profileFor } = require("../utils/tiktokRewards");
const { DEFAULTS: cfg } = require("../utils/codeShop/config");
const { guideFor } = require("../utils/codeShop/games");
const { defaultTexts, defaultLabel } = require("../utils/codeShop/texts");
const { checkBuyerText } = require("../utils/codeShop/textGuard");
const { startingPriceUsd } = require("../utils/codeShop/startingPrice");
const { rows } = require("../utils/codeShop/tiktok");

const NOW = Date.UTC(2026, 11, 31, 4);
const reward = { gameId: "7287906317673466625", gameName: "Minecraft", campaign: "7717431036258323207", task: "7720599781948541703",
  giftId: "7283280817704521476", name: "Cold Fish", needAuth: false, campaignStartAt: 1798308000000, campaignEndAt: 1798963199000,
  useBy: 1801468799000, redeemType: 1, redeemUrl: "https://www.minecraft.net/redeem",
  instructions: "Go to https://www.minecraft.net/redeem to claim your offer after completing the WatchTime Quest.",
  items: [{ name: "Cold Fish", count: 1 }], verifiedAt: NOW, image: "" };

test("only this exact reward passes, and the older Minecraft item keeps its own product", () => {
  assert.equal(eligibility(reward), "");
  assert.equal(profileFor(reward).gameNo, "930018");
  assert.equal(buyerLabelOf(reward), "1x Cold Fish (Head Cosmetic)");
  for (const patch of [{ campaign: "1" }, { task: "1" }, { giftId: "1" }, { name: "Cold Fish 2" }, { needAuth: true }, { verifiedAt: null },
    { redeemUrl: "https://www.minecraft.net/en-us/redeem" }, { items: [{ name: "Cold Fish", count: 2 }] }])
    assert.ok(eligibility({ ...reward, ...patch }), JSON.stringify(patch));
  const old = { ...reward, campaign: "7711960803749923592", task: "7711960803749939976", giftId: "7281615053352528644",
    name: "Toying Around Add-On", redeemUrl: "https://www.minecraft.net/en-us/redeem", items: [{ name: "Toying Around Add-On", count: 1 }] };
  assert.equal(eligibility(old), "");
  assert.equal(profileFor(old).gameNo, "930013");
});

test("eight codes make one product group", async () => {
  const runs = Array.from({ length: 8 }, (_, i) => ({ account: "tiktok-0" + i, reward, campaign: reward.campaign, task: reward.task,
    _id: "r" + i, code: "synthetic", createdAt: new Date(NOW - 864e5) }));
  const out = await rows({ models: { TikTokFarmRun: { find: () => ({ select: () => ({ lean: async () => runs }) }) } }, now: () => NOW });
  assert.equal(out.length, 8);
  assert.equal(new Set(out.map((r) => r.groupKey)).size, 1);
});

test("the buyer sees the limits in the title, first in the text and at delivery", () => {
  const label = defaultLabel({ name: buyerLabelOf(reward), nameRaw: "1x Cold Fish" }, { sourceWords: cfg.sourceWords });
  const t = defaultTexts({ slots: [{ label }], guide: guideFor("930018", cfg), useBy: new Date(reward.useBy), now: NOW,
    eventStarts: [new Date(reward.campaignStartAt)], cfg });
  if (process.env.SHOW) console.log(t.title + "\n\n" + t.description + "\n\n" + t.deliveryTemplate);
  assert.deepEqual(checkBuyerText({ ...t, labels: [label] }, { sourceWords: cfg.sourceWords }), []);
  assert.match(t.title, /Non-transferable.*Cold Fish/);
  const head = t.description.slice(0, t.description.indexOf("YOU RECEIVE"));
  for (const s of [head, t.deliveryTemplate]) {
    assert.match(s, /non-transferable/i);
    assert.match(s, /one per person and Microsoft account/i);
    assert.match(s, /suspend accounts/);
    assert.match(s, /Bedrock Edition/);
  }
  assert.ok(!/toying around|snowball|tiktok|twitch|watch/i.test(t.title + t.description + t.deliveryTemplate));
  assert.equal(startingPriceUsd("930018", [{ label }]), 1);
  assert.equal(cfg.games["930018"].sell, true);
});
