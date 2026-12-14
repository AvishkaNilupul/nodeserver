const { serverOf } = require("../tools/league-signup/regions.cjs");

// Eldorado's live game17 Account taxonomy, checked 2026-11-29. RU is absent.
const ENVIRONMENTS = {
  BR1: "0",
  EUN1: "1",
  EUW1: "2",
  LA1: "3",
  LA2: "4",
  OC1: "5",
  TR1: "7",
  JP1: "8",
  NA1: "9",
  SG2: "12",
  VN2: "14",
  TW2: "16",
  ME1: "17",
};
function blockers(account) {
  const out = [];
  if (account.stage !== "stock")
    out.push(
      account.stage === "signup_pending"
        ? "Signup unfinished"
        : "Account is " + account.stage,
    );
  if (!account.gameInitialized || !account.gameInitializedAt)
    out.push("Complete initial League setup");
  if (!account.country || !account.gameServer || !account.regionCheckedAt)
    out.push("Verify Riot residence and League server");
  if (!account.loginVerifiedAt) out.push("Verify the Riot login");
  if (!account.emailVerified) out.push("Verify the linked email");
  return out;
}
function publishingBlockers(account) {
  const out = blockers(account);
  if (!(account.gameServer in ENVIRONMENTS))
    out.push("This actual League server has no supported Eldorado category");
  if (account.level !== 1)
    out.push("This publisher supports verified level-1 starter accounts");
  if (
    String(account.rank).toLowerCase() !== "unranked" ||
    String(account.previousRank).toLowerCase() !== "unranked"
  )
    out.push("Verify current and previous rank as Unranked");
  if (account.rankedReady !== false)
    out.push("Verify that this starter is not ranked ready");
  if (account.tutorialCompleted !== false)
    out.push("Record the unfinished tutorial");
  if (typeof account.tutorialStarted !== "boolean")
    out.push("Record whether the tutorial was started");
  for (const [key, max] of [
    ["skinCount", 1500],
    ["championCount", 174],
    ["blueEssence", 250000],
    ["riotPoints", 50000],
  ]) {
    if (
      !Number.isInteger(account[key]) ||
      account[key] < 0 ||
      account[key] > max
    )
      out.push("Verify " + key);
  }
  if (!account.inventoryCheckedAt || !account.inventoryEvidence)
    out.push("Record game inventory evidence");
  return out;
}
function select(id, value) {
  return { id, type: "Select", values: [value] };
}
function numeric(id, value) {
  return { id, type: "Numeric", value };
}
function tier(n, limits, values) {
  return values[limits.findIndex((limit) => n < limit)];
}
function productOf(account) {
  const why = publishingBlockers({ ...account, stage: "stock" });
  if (why.length) throw Error(why.join("; "));
  const product = {
    gameServer: account.gameServer,
    country: account.country,
    level: 1,
    rank: "Unranked",
    previousRank: "Unranked",
    rankedReady: false,
    tutorialCompleted: false,
    tutorialStarted: account.tutorialStarted,
    skinCount: account.skinCount,
    championCount: account.championCount,
    blueEssence: account.blueEssence,
    riotPoints: account.riotPoints,
  };
  const champions = tier(
    product.championCount,
    [1, 20, 50, 80, 120, Infinity],
    [
      "champion-other",
      "champion-119",
      "champion-2049",
      "champion-5079",
      "champion-80119",
      "champion-120plus",
    ],
  );
  const skins = tier(
    product.skinCount,
    [1, 10, 25, 50, 100, 200, 300, 400, 500, 700, 900, 1100, 1400, Infinity],
    [
      "0-skins",
      "1-9-skins",
      "10-24-skins",
      "25-49-skins",
      "50-99-skins",
      "100-199-skins",
      "200-299-skins",
      "300-399-skins",
      "400-499-skins",
      "500-699-skins",
      "700-899-skins",
      "900-1099-skins",
      "1100-1399-skins",
      "1400-plus-skins",
    ],
  );
  const be = tier(
    product.blueEssence,
    [20000, 41000, 61000, 81000, 100001, Infinity],
    [
      "0-19k-be",
      "20-40k-be",
      "41-60k-be",
      "61-80k-be",
      "81-100k-be",
      "100k-plus-be",
    ],
  );
  const rp = tier(
    product.riotPoints,
    [1000, 4000, 10000, 20000, Infinity],
    ["riot-999", "riot-1399", "riot-4999", "riot-101999", "riot-20plus"],
  );
  return {
    product,
    productKey: JSON.stringify(product),
    section: {
      gameId: "17",
      key: "league",
      name: "League of Legends accounts",
      seoAlias: "league-of-legends-accounts-for-sale",
      tradeEnvironmentId: ENVIRONMENTS[product.gameServer],
      offerAttributes: [
        numeric(
          "league-of-legends-blue-essence-numeric",
          Math.round(product.blueEssence / 100) / 10,
        ),
        select("league-of-legends-champion-count", champions),
        numeric(
          "league-of-legends-champion-count-numeric",
          product.championCount,
        ),
        select("league-of-legends-previous-rank", "previous-unranked"),
        select("league-of-legends-ranked-ready", "ready-no"),
        select("league-of-legends-riot-points", rp),
        numeric(
          "league-of-legends-riot-points-numeric",
          Math.round(product.riotPoints / 10) / 100,
        ),
        numeric("league-of-legends-skins-numeric", product.skinCount),
        select("lol-blue-essence", be),
        select("lol-current-rank", "unranked"),
        select("lol-skins", skins),
      ],
    },
  };
}
function copyFor(product) {
  const name = serverOf(product.gameServer).name;
  return {
    title: `League of Legends | ${product.gameServer} | Level 1 | Email Verified | Tutorial Incomplete`,
    description: `PC League of Legends starter account. Actual game server: ${name} (${product.gameServer}). Riot residence: ${product.country}. Level 1, current and previous rank Unranked. Not ranked ready. ${product.tutorialStarted ? "Tutorial was launched and exited without completion." : "Tutorial has not been started."} Exact inventory: ${product.championCount} champions, ${product.skinCount} standard League cosmetic skins (free Classic-exclusive base appearances excluded), ${product.blueEssence} Blue Essence and ${product.riotPoints} Riot Points. No premium cosmetics are promised.\n\nInstant delivery includes the Riot username/password and the original, dedicated Outlook email login/password. Email is verified. Microsoft may require recovery-email setup or an additional security check when you first sign in. Change the Riot and email passwords and set your own recovery details after delivery.`,
  };
}
module.exports = {
  blockers,
  publishingBlockers,
  productOf,
  copyFor,
  ENVIRONMENTS,
};
