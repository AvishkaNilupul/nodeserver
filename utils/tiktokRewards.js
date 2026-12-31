"use strict";
// Redemption metadata is verified against the issued code, never inferred from
// a campaign deadline. Unknown games remain visible but do not enter stock.
const ID = /^\d{1,22}$/;
const PROFILES = Object.freeze({
  "7276576189992524804": { gameNo: "930001", name: "Infinity Nikki", host: "", type: 2, steps: /Pear-Pal.*Other.*Redeem Code/i },
  "7277023276584526852": { gameNo: "930002", name: "Happy Clinic", host: "store.nordcurrent.com", type: 1 },
  "7277642444328522756": { gameNo: "930003", name: "World of Tanks", host: "worldoftanks.eu", type: 1 },
  "7279025357352522244": { gameNo: "930004", name: "Wolvesville", host: "vouchers.wolvesville.com", type: 1 },
  "7223211460934503169": { gameNo: "930005", name: "PUBG MOBILE", host: "www.pubgmobile.com", path: "/en/event/redeemcode/", type: 1 },
  "7276730075688531204": { gameNo: "930006", name: "Delta Force Mobile", host: "www.playdeltaforce.com", path: "/en/cdkredeem.html", type: 1 },
  "7276547073576525572": { gameNo: "930007", name: "Delta Force", host: "www.playdeltaforce.com", path: "/en/cdkredeem.html", type: 1 },
  "7278453307944521732": { gameNo: "930008", name: "OneState", host: "onestate.com", path: "/promocode", type: 1, rewardName: /^\$10k State Bucks US$/ },
  "7277595593256521476": { gameNo: "930011", name: "Rocket League", type: 2, steps: /Settings.*Extras.*Redeem Code/i },
  "7277018690088521988": { gameNo: "930012", name: "Marathon", type: 1, host: "www.bungie.net", path: "/7/en/Codes/Redeem" },
  "7287906317673466625": { gameNo: "930013", name: "Minecraft", type: 1, host: "www.minecraft.net", path: "/en-us/redeem" },
  "7277543166504522500": { gameNo: "930015", name: "Blood Strike", type: 2,
    steps: /^Open Blood Strike and follow these steps:\s+1\. Tap Events on the left\.\s+2\. Tap the Speaker tab\.\s+3\. Select Redemption Code\.\s+4\. Enter your code and claim rewards\.$/ },
  "7291117239749954306": { gameNo: "930014", name: "Free Fire", type: 1, host: "reward.ff.garena.com", path: "/es" },
});

// These variants share a game ID with an existing product but have a different
// redemption contract. Never put them in that product's group or image lookup.
const RESERVES = { gameNo: "930009", name: "World of Tanks", host: "wargaming.net", path: "/shop/redeem/", type: 1 };
const STATE_ID = { gameNo: "930010", name: "OneState", host: "onestate.com", path: "/promocode", type: 1 };
const TANKY = { gameNo: "930016", name: "World of Tanks", host: "wargaming.net", path: "/shop/redeem/", type: 1 };
// Minecraft: same game, but another promotion with its own terms and redeem link.
const COLD_FISH = { gameNo: "930018", name: "Minecraft", host: "www.minecraft.net", path: "/redeem", type: 1 };
const WINTERLANDS = { gameNo: "930017", name: "Free Fire", host: "reward.ff.garena.com", path: "/en", type: 1 };
function profileFor(r) {
  // The third reward of this campaign redeems on the EU site and stays with 930003.
  if (r?.gameId === "7277642444328522756" && r.campaign === "7712429199717829383" && r.redeemUrl === "https://wargaming.net/shop/redeem/") return TANKY;
  if (r?.gameId === "7291117239749954306" && r.campaign === "7712753257810758421") return WINTERLANDS;
  if (r?.gameId === "7287906317673466625" && r.campaign === "7717431036258323207") return COLD_FISH;
  if (r?.gameId === "7277642444328522756" && (r.giftId === "7281452504616536580" || r.redeemUrl === "https://wargaming.net/shop/redeem/")) return RESERVES;
  if (r?.gameId === "7278453307944521732" && (r.giftId === "7281554737704521732" || r.name === "$10k State Bucks ID")) return STATE_ID;
  return PROFILES[r?.gameId];
}

// Match both the gift and the actual contents. Campaign-specific labels must
// not follow a reused display name to another event or region.
const GIFTS = {
  "930009": {
    "7281452504616536580": { campaign: "7709090342331091764", name: "Personal Reserves +50% Combat XP 1h.", count: 3,
      label: "3x Personal Reserves (+50% Combat XP, 1 hour each)" },
  },
  "930010": {
    "7281554737704521732": { name: "$10k State Bucks ID", item: "$10k State Bucks", label: "10,000 State Bucks" },
  },
  // These two native counts describe neither copies per buyer nor code count.
  // The 3- and 15-minute tiers each issue one code for three different items.
  "930011": {
    "7281540830760533508": { campaign: "7713072898278640402", task: "7712759509088946965",
      name: "Drop Rush: Club Champs Kick-Off Bundle 2", count: 2000000,
      label: "Bundle 2 - TW Ninja Wheels + TW Dune Racer Decal + Lime Ballistic GE" },
    "7281624223272557060": { campaign: "7713072898278640402", task: "7712759509088963349",
      name: "Drop Rush: Club Champs Kick-Off Bundle 3", count: 2000000,
      label: "Bundle 3 - Black Scn-Ln Decal + Crimson Big Splash GE + TW Ballistic GE" },
  },
  "930012": {
    "7281470472744525316": { name: "Pixel Tick Emblem", item: "Pixel Tick Profile Emblem" },
    "7281624223272535812": { name: "Dreams of Teeth Background", item: "Dreams of Teeth Profile Background" },
    "7281624223272543236": { name: "Pixel Tick Weapon Sticker" },
  },
  "930013": {
    "7281615053352528644": { campaign: "7711960803749923592", name: "Toying Around Add-On" },
  },
  // The same voucher appears in three campaigns. Keep the reviewed task
  // paired with its own campaign so a new promotion still requires review.
  "930015": {
    "7281486379560535812": { name: "Rep Gacha Voucher 1-copy", item: "Rep Gacha Voucher",
      tasks: { "7713453172607257396": "7713453172607273780", "7717941298166467348": "7718515875547974421",
        "7719445125792992020": "7719445125793008404" } },
    "7281605186088544516": { campaign: "7711974252425251604", task: "7712753052788427541",
      name: "Gold Stash Voucher*2", item: "Gold Stash Voucher", count: 2 },
    "7281451622952537604": { name: "Gold Stash Voucher*1", item: "Gold Stash Voucher",
      tasks: { "7717941298166467348": "7718515875547990805", "7719476592367487796": "7719511271716637461",
        "7721962773857143572": "7722037854134094613" } },
    // The leading space is part of the native name.
    "7281830913576526340": { campaign: "7713453172607257396", task: "7713453172614400789",
      name: " Gold Stash Voucher *3", item: "Gold Stash Voucher", count: 3 },
    "7281486379560562948": { campaign: "7717941298166467348", task: "7718515875548007189", name: "Avatar - Infinix" },
    "7282152432168530436": { campaign: "7717941298166467348", task: "7718515875548023573",
      name: "Avatar Frame- Infinix", item: "Avatar Frame - Infinix" },
  },
  "930014": {
    "7281554737704524804": { campaign: "7708281200264350471", name: "Groza - Generación al aire (7 días)",
      label: "Groza - Generacion al aire (7 days)" },
    "7281595128360523012": { campaign: "7708281200264350471", name: "Katana - Torrente tranquilo" },
  },
  "930016": {
    "7281540830760535300": { campaign: "7712429199717829383", task: "7712429199717862151",
      name: "Personal Reserves +50% Combat XP 1h.", count: 3,
      label: "3x Personal Reserves (+50% Combat XP, 1 hour each)" },
    "7281813618216523780": { campaign: "7712429199717829383", task: "7712429199717878535",
      name: "\"Red Hat Battalion\" 2D Style", label: "1x Red Hat Battalion 2D Style" },
  },
  "930017": {
    "7281830913576532484": { campaign: "7712753257810758421", task: "7712032893958097665",
      name: "Voice Pack - Happy New Year! - 30 days", label: "1x Voice Pack - Happy New Year! (30 days)" },
    "7283343815208521220": { campaign: "7712753257810758421", task: "7712032893958114049",
      name: "Gold Vault Voucher * 5", item: "Gold Vault Voucher", count: 5 },
    "7282152432168534276": { campaign: "7712753257810758421", task: "7712032893958130433",
      name: "Woodpecker - Dawn Creator  - 3 days", label: "1x Woodpecker - Dawn Creator (3 days)" },
    "7283343815208522500": { campaign: "7712753257810758421", task: "7712032893958146817",
      name: "Decennium Glory Token * 5", item: "Decennium Glory Token", count: 5 },
  },
  // The native picture shows it worn on the character's head.
  "930018": {
    "7283280817704521476": { campaign: "7717431036258323207", task: "7720599781948541703",
      name: "Cold Fish", label: "1x Cold Fish (Head Cosmetic)" },
  },
};
function matchingGift(r, profile) {
  const spec = GIFTS[profile?.gameNo]?.[r?.giftId];
  if (!spec || (spec.campaign && spec.campaign !== r.campaign) || (spec.task && spec.task !== r.task) ||
      (spec.tasks && spec.tasks[r.campaign] !== r.task) ||
      r.name !== spec.name || r.items?.length !== 1 || r.items[0].name !== (spec.item || spec.name) ||
      r.items[0].count !== (spec.count ?? 1)) return null;
  return spec;
}
const date = (v) => Number.isSafeInteger(v) && v >= 946684800000 && v < 4102444800000;
const text = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\x00-\x08\x0b-\x1f]/.test(v);
function imageUrl(value) {
  if (typeof value !== "string" || value.length > 2000) return "";
  try {
    const u = new URL(value);
    const nativeCdn = [".tiktokcdn.com", ".tiktokcdn-us.com"].some((suffix) => u.hostname.endsWith(suffix));
    if (!["https:", "http:"].includes(u.protocol) || !nativeCdn || u.username || u.password || u.port || u.hash) return "";
    // The US native response still sends http links; the same signed artwork
    // supports HTTPS. Covers only fetch the upgraded URL.
    u.protocol = "https:";
    return u.href;
  } catch { return ""; }
}
function parseReward(value) {
  if (!value || ![value.campaign, value.task, value.gameId, value.giftId].every((v) => typeof v === "string" && ID.test(v)) ||
      !text(value.gameName, 100) || !text(value.name, 160) || value.needAuth !== false ||
      ![value.campaignStartAt, value.campaignEndAt, value.useBy].every(date) ||
      value.campaignStartAt >= value.campaignEndAt || value.useBy <= value.campaignStartAt ||
      ![1, 2].includes(value.redeemType) || typeof value.redeemUrl !== "string" || value.redeemUrl.length > 500 ||
      !text(value.instructions, 1500) || !Array.isArray(value.items) || !value.items.length || value.items.length > 12 ||
      !value.items.every((i) => i && text(i.name, 120) && Number.isSafeInteger(i.count) && i.count > 0 && i.count <= 1e9)) return null;
  if (value.redeemUrl) {
    try { const u = new URL(value.redeemUrl); if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null; }
    catch { return null; }
  }
  return Object.fromEntries(["campaign", "task", "gameId", "gameName", "giftId", "name", "needAuth", "campaignStartAt",
    "campaignEndAt", "useBy", "redeemType", "redeemUrl", "instructions"].map((k) => [k, value[k]]).concat([
      ["items", value.items.map(({ name, count }) => ({ name: name.trim(), count }))], ["image", imageUrl(value.image)],
    ]));
}
function eligibility(reward) {
  if (!reward?.verifiedAt || !parseReward(reward)) return "Waiting for verified reward and redemption dates";
  const profile = profileFor(reward);
  if (!profile || profile.name !== reward.gameName) return "New game: redemption guide needs review";
  if (reward.redeemType !== profile.type) return "Redemption method needs review";
  const url = reward.redeemUrl ? new URL(reward.redeemUrl) : null;
  if (profile.host && (url?.host !== profile.host || (profile.path && url.pathname !== profile.path))) return "Redemption region or website needs review";
  if (profile.rewardName && !profile.rewardName.test(reward.name)) return "Reward region needs review";
  if (profile.steps && !profile.steps.test(reward.instructions)) return "Redemption instructions need review";
  if (["930011", "930015"].includes(profile.gameNo) && url) return "Redemption method needs review";
  if (GIFTS[profile.gameNo] && !matchingGift(reward, profile)) return "Reward identity or contents need review";
  return "";
}
function labelOf(reward) {
  return (Array.isArray(reward?.items) ? reward.items : []).map((i) => `${i.count}x ${i.name}`).join(" + ");
}
// The ledger retains the raw name. Only verified matches get a different
// buyer label. Never remove source words from arbitrary rewards.
function buyerLabelOf(reward) {
  const gift = matchingGift(reward, profileFor(reward));
  if (gift?.label) return gift.label;
  if (reward?.gameId === "7279025357352522244" && reward.items?.length === 1 &&
      reward.items[0].name === "TikTok Hair" && reward.items[0].count === 1) return "1x Hair Cosmetic";
  return labelOf(reward);
}
module.exports = { parseReward, eligibility, labelOf, buyerLabelOf, imageUrl, PROFILES, profileFor };
