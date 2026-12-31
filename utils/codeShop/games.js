// Code shop — per-game buyer guides (contract 02-ENGINE.md, games.js).
//
// What a buyer reads about HOW to redeem a code, per game number. Pure data:
// texts.js builds titles, descriptions and delivery messages from it.
//
// Every line is plain ASCII and says only what the buyer gets and how to
// redeem it — never where the codes come from (no platform, country, region
// or event title). The text guard refuses anything else at publish time.
// texts.js adds the event's start date and the once-per-account rule itself.
//
// Lines are printed exactly as written (numbering and "- " bullets included).
// Good-to-know lines are dropped from the END when a description runs over
// the market's limit, so the least needed line goes last.

const GUIDES = {
  "930001": {
    displayName: "Infinity Nikki", marketGame: "Infinity Nikki", accountWord: "Infinity Nikki",
    howTo: ["1. Open Infinity Nikki and sign in to your own game account.",
      "2. Open Pear-Pal > Settings > Other > Redeem Code, then enter each code exactly as delivered.",
      "3. Collect the rewards in your game. Each reward from this event is redeemable once per account."],
    goodToKnow: ["- These are item codes, not a game account. Do not buy if you already redeemed the same event rewards.",
      "- Redeem before the stated deadline. No account details are required."],
    deliveryHelp: "Redeem in Infinity Nikki: Pear-Pal > Settings > Other > Redeem Code. Each event reward works once per game account. Redeem before the listing's deadline.",
  },
  "930002": {
    displayName: "Happy Clinic", marketGame: "Happy Clinic", accountWord: "Happy Clinic",
    howTo: ["1. Sign in to your Nordcurrent ID at store.nordcurrent.com and connect your Happy Clinic game.",
      "2. Open store.nordcurrent.com/en/redeem, enter the code and select Redeem.",
      "3. Collect the reward in Happy Clinic."],
    goodToKnow: ["- Requires your own Happy Clinic game connected to your Nordcurrent ID.", "- Each code can be used once; do not buy repeat rewards from the same event."],
    deliveryHelp: "Sign in to your Nordcurrent ID with Happy Clinic connected, then redeem at https://store.nordcurrent.com/en/redeem. Each code works once.",
  },
  "930003": {
    displayName: "World of Tanks (EU)", marketGame: "World of Tanks", accountWord: "World of Tanks EU",
    howTo: ["1. Requires a World of Tanks PC account on the EU server. Not for Blitz, Console or other regions.",
      "2. Sign in at worldoftanks.eu, click your account name > Activate Wargaming Code.",
      "3. Enter each code exactly as delivered, redeem it, then check your game."],
    goodToKnow: ["- One of each event reward per game account. Do not buy if already redeemed.", "- Redeem before the stated deadline."],
    deliveryHelp: "World of Tanks PC EU only, not Blitz/Console. Sign in at https://worldoftanks.eu > account name > Activate Wargaming Code. Each event reward once per account.",
  },
  "930004": {
    displayName: "Wolvesville", marketGame: "Wolvesville", accountWord: "Wolvesville",
    howTo: ["1. Open vouchers.wolvesville.com.", "2. Enter the delivered code and your exact in-game username, then redeem."],
    goodToKnow: ["- Each code can be used once. Do not buy the same event reward again for the same game account."],
    deliveryHelp: "Redeem at https://vouchers.wolvesville.com using your in-game username. Each code works once.",
  },
  "930005": {
    displayName: "PUBG Mobile", marketGame: "PUBG Mobile", accountWord: "PUBG Mobile",
    howTo: ["1. Open pubgmobile.com/en/event/redeemcode/.",
      "2. Enter your PUBG Mobile Character ID, one delivered code and the verification code shown on the page.",
      "3. Confirm the correct character, redeem, then collect the reward from your in-game mail. Repeat for each code."],
    goodToKnow: ["- For PUBG Mobile accounts using the linked redemption center, not PUBG PC or console.",
      "- Each event reward is redeemable once per game account. Item duration follows the game's reward terms."],
    deliveryHelp: "Redeem each code at https://www.pubgmobile.com/en/event/redeemcode/ with your Character ID and the page's verification code. Collect rewards from in-game mail. Each event reward once per account.",
  },
  "930006": {
    displayName: "Delta Force Mobile", marketGame: "Delta Force", accountWord: "Delta Force Mobile",
    howTo: ["1. These codes are for Delta Force Mobile using playdeltaforce.com, not the Garena or China version.",
      "2. Open playdeltaforce.com/en/cdkredeem.html. Enter your mobile character UID and one code, then redeem.",
      "3. Repeat for each code and check the rewards on that character."],
    goodToKnow: ["- Mobile reward bundle. Do not buy the PC bundle as an additional copy of these same event rewards.",
      "- Each reward from this event is redeemable once per game account."],
    deliveryHelp: "Delta Force Mobile using playdeltaforce.com only. Redeem at https://www.playdeltaforce.com/en/cdkredeem.html with your mobile character UID and each code. Each event reward once per account; not Garena/China.",
  },
  "930007": {
    displayName: "Delta Force (PC)", marketGame: "Delta Force", accountWord: "Delta Force PC",
    howTo: ["1. These codes are for Delta Force PC using playdeltaforce.com, not the Garena or China version.",
      "2. Open playdeltaforce.com/en/cdkredeem.html. Enter your PC character UID and one code, then redeem.",
      "3. Repeat for each code and check the rewards on that character."],
    goodToKnow: ["- PC reward bundle. Do not buy the Mobile bundle as an additional copy of these same event rewards.",
      "- Each reward from this event is redeemable once per game account."],
    deliveryHelp: "Delta Force PC using playdeltaforce.com only. Redeem at https://www.playdeltaforce.com/en/cdkredeem.html with your PC character UID and each code. Each event reward once per account; not Garena/China.",
  },
  "930008": {
    displayName: "OneState (US)", marketGame: "OneState", accountWord: "OneState US",
    howTo: ["1. This reward is for OneState US: 10,000 State Bucks in-game currency, not real money or State Coins.",
      "2. Open onestate.com/promocode and authorize your own game account.",
      "3. Enter the code, select your US server and the character to receive the reward, then activate."],
    goodToKnow: ["- US reward only. Do not buy for a character in another region.",
      "- Each event reward is redeemable once per game account."],
    deliveryHelp: "OneState US reward: 10,000 State Bucks, not State Coins. Redeem at https://onestate.com/promocode: authorize, enter the code, select your US server and character, then activate. Each code works once.",
  },
  "930009": {
    displayName: "World of Tanks (PC)", marketGame: "World of Tanks", accountWord: "World of Tanks PC",
    eligibilityNotice: "PC only. Check that your server supports this event. No Blitz or Console support. This code contains XP reserves only.",
    howTo: ["1. Sign in to the World of Tanks website with the account you play on.",
      "2. Click your username and choose Activate Wargaming Code, or visit wargaming.net/shop/redeem/.",
      "3. Enter the code, select Redeem and check Personal Reserves in the game."],
    goodToKnow: ["- Each of the three reserves lasts one hour after activation."],
    deliveryHelp: "For World of Tanks PC only. Sign in at https://wargaming.net/shop/redeem/ or choose Activate Wargaming Code under your username. Redeem once for three XP reserves.",
  },
  "930010": {
    displayName: "OneState (Indonesia)", marketGame: "OneState", accountWord: "OneState",
    eligibilityNotice: "Indonesia (ID) servers only. You receive in-game State Bucks. This code does not grant State Coins or cash.",
    howTo: ["1. Open onestate.com/promocode and sign in.",
      "2. Enter your code and select your Indonesian server and character.",
      "3. Check the character name before you activate the code."],
    goodToKnow: ["- US characters cannot use this offer."],
    deliveryHelp: "OneState Indonesia (ID) only. Sign in at https://onestate.com/promocode, enter the code, select your Indonesian server and character, then activate for 10,000 State Bucks.",
  },
  "930011": {
    displayName: "Rocket League", marketGame: "Rocket League", accountWord: "Rocket League",
    // The title names all six items (texts.js itemsTitle); titleLabel is for a bundle too long for that.
    itemLabels: (label) => label.replace(/^Bundle [23] - /, "").split(" + "),
    titleLabel: (label) => label.replace(/^(Bundle [23] - [^+]+) \+ .+$/, "$1 & more"),
    howTo: ["1. Launch Rocket League and open Settings > Extras > Redeem Code.",
      "2. Enter each code exactly as delivered, including dashes, and select OK.",
      "3. Check your Garage for the items. TW means Titanium White and GE means Goal Explosion."],
    goodToKnow: ["- Each code unlocks the three items on its line. Check which bundles you have already redeemed."],
    deliveryHelp: "In Rocket League, open Settings > Extras > Redeem Code. Enter each code with its dashes and select OK. TW means Titanium White and GE means Goal Explosion.",
  },
  "930012": {
    displayName: "Marathon", marketGame: "Marathon", accountWord: "Bungie",
    howTo: ["1. Sign in at bungie.net/7/en/Codes/Redeem with the account linked to your Marathon profile.",
      "2. Enter each code separately, redeem it and check the rewards in Marathon."],
    goodToKnow: ["- Check that you have selected the right account before redeeming."],
    deliveryHelp: "Open https://www.bungie.net/7/en/Codes/Redeem and sign in with the account linked to Marathon. Redeem each code separately.",
  },
  "930013": {
    displayName: "Minecraft Bedrock (Non-transferable)", marketGame: "Minecraft", accountWord: "Microsoft",
    eligibilityNotice: "NON-TRANSFERABLE. Only eligible participants in the Toying Around promotion may redeem. Requires Minecraft Bedrock Edition, a Microsoft account and internet access. One per person and Microsoft account. Region restrictions may apply. Buying a code does not confer eligibility.",
    howTo: ["1. Sign in to minecraft.net/en-us/redeem with your eligible Microsoft account.",
      "2. Enter the code for Toying Around and follow the prompts to claim the add-on."],
    goodToKnow: ["- The game is sold separately. Java Edition alone does not qualify."],
    deliveryHelp: "Non-transferable. Requires Minecraft Bedrock Edition and an eligible promotion participant's Microsoft account. One per person and account. Sign in at https://www.minecraft.net/en-us/redeem to redeem Toying Around.",
  },
  "930014": {
    displayName: "Free Fire (Americas event)", marketGame: "Free Fire", accountWord: "Free Fire",
    eligibilityNotice: "Americas event. Regional restrictions apply. Your Free Fire server must support this event. Guest accounts cannot redeem codes.",
    howTo: ["1. Open reward.ff.garena.com/es and sign in with the account linked to Free Fire.",
      "2. Check the character and region, enter each code separately and confirm.",
      "3. Check your in-game mail for the rewards."],
    goodToKnow: ["- Item names follow the Spanish edition of the event. Check each listed duration."],
    deliveryHelp: "Americas event. Use an eligible linked Free Fire account at https://reward.ff.garena.com/es. Verify your character and region, redeem each code and check your in-game mail.",
  },
  "930015": {
    displayName: "Blood Strike", marketGame: "Blood Strike", accountWord: "Blood Strike",
    howTo: ["1. Open Blood Strike on the account you want to use and tap Events on the left.",
      "2. Tap the Speaker tab and select Redemption Code.",
      "3. Enter each code separately and claim the rewards."],
    goodToKnow: ["- Vouchers are in-game items. A voucher does not guarantee a specific prize."],
    deliveryHelp: "In Blood Strike, open Events on the left, tap the Speaker tab and select Redemption Code. Enter each code separately and claim the rewards.",
  },
  "930016": {
    displayName: "World of Tanks (PC)", marketGame: "World of Tanks", accountWord: "World of Tanks PC",
    eligibilityNotice: "PC only. Check that your server supports this event. No Blitz or Console support.",
    howTo: ["1. Open wargaming.net/shop/redeem/ and sign in with the World of Tanks account you play on.",
      "2. Click your username and choose Activate Wargaming Code.",
      "3. Enter each code separately, select Redeem and check the rewards in the game."],
    goodToKnow: ["- A Personal Reserve lasts one hour after you activate it.", "- A 2D style changes how a vehicle looks. It is not a vehicle."],
    deliveryHelp: "For World of Tanks PC only, not Blitz or Console. Sign in at https://wargaming.net/shop/redeem/, click your username, choose Activate Wargaming Code and redeem each code separately.",
  },
  "930017": {
    displayName: "Free Fire", marketGame: "Free Fire", accountWord: "Free Fire",
    eligibilityNotice: "Regional restrictions may apply. Check that your Free Fire server supports this event. Guest accounts cannot redeem codes. Not for India accounts.",
    howTo: ["1. Open reward.ff.garena.com/en and sign in with the account linked to Free Fire.",
      "2. Check the character and region, enter each code separately and confirm.",
      "3. Check your in-game mail for the rewards."],
    goodToKnow: ["- Items with a number of days are temporary. Check each listed duration."],
    deliveryHelp: "Sign in at https://reward.ff.garena.com/en with the account linked to Free Fire. Guest and India accounts cannot redeem here. Check your character and region, redeem each code separately and check your in-game mail.",
  },
  "930018": {
    displayName: "Minecraft Bedrock (Non-transferable)", marketGame: "Minecraft", accountWord: "Microsoft",
    eligibilityNotice: "NON-TRANSFERABLE. This is a promotional code. Minecraft's terms say it is for the person who earned it and is limited to one per person and Microsoft account. Microsoft may remove redeemed codes or suspend accounts if it suspects abuse. Requires Minecraft Bedrock Edition, a Microsoft account and internet access. Region restrictions may apply.",
    howTo: ["1. Open minecraft.net/redeem and sign in with your Microsoft account.",
      "2. Enter the code and follow the prompts to claim the item."],
    goodToKnow: ["- The game is sold separately. Java Edition alone does not qualify."],
    deliveryHelp: "Non-transferable promotional code, one per person and Microsoft account. Microsoft may remove redeemed codes or suspend accounts if it suspects abuse. Requires Minecraft Bedrock Edition. Sign in at https://www.minecraft.net/redeem to redeem it.",
  },
  "12": {
    owCodes: true,
    displayName: "Overwatch 2",
    marketGame: "Overwatch",
    accountWord: "Battle.net",
    howTo: [
      "1. Open battle.net/redeem and sign in to the Battle.net account you play Overwatch 2 on.",
      "2. Enter one code exactly as delivered (with the dashes) and confirm. Repeat for each code.",
      "3. Start Overwatch 2: the rewards are on that account.",
    ],
    goodToKnow: [
      "- No account linking needed - you redeem the codes yourself on Battle.net.",
      "- One code = one reward, for one Battle.net account. A code can be used only once.",
      "- Any problem? Message us in the order chat before leaving feedback and we will sort it out quickly.",
      "- Please redeem soon after purchase.",
    ],
    deliveryHelp:
      "Redeem each code at https://battle.net/redeem (sign in, enter the code with the dashes, confirm). Each code works once, on one Battle.net account. Any problem? Reply here and we will help.",
  },

  "200": {
    displayName: "Delta Force",
    marketGame: "Delta Force",
    accountWord: "Delta Force",
    howTo: [
      "1. Open the Delta Force Redemption Center: playdeltaforce.com/en/cdkredeem.html",
      "2. Enter your character UID and one code, then confirm. Repeat for each code.",
      "In-game alternative: Events > Other > Exchange Center, then enter the code.",
    ],
    goodToKnow: [
      "- Codes are case-sensitive - copy and paste them exactly.",
      "- For the version of Delta Force that redeems on playdeltaforce.com. Garena and China-server accounts use a different redemption system.",
      "- One code = one reward, for one account. A code can be used only once.",
      "- Any problem? Message us in the order chat before leaving feedback and we will sort it out quickly.",
      "- No account linking needed - you redeem the codes yourself.",
      "- Item names can read a little differently in your game's language.",
      "- Please redeem soon after purchase.",
    ],
    deliveryHelp:
      "Redeem each code at https://www.playdeltaforce.com/en/cdkredeem.html (enter your character UID + the code) or in game: Events > Other > Exchange Center. Codes are case-sensitive and each works once. Any problem? Reply here and we will help.",
  },

  // Any other game: generic wording. The owner names the game in
  // config.games[gameNo].displayName / marketGame before it sells.
  default: {
    displayName: "Game",
    marketGame: "",
    accountWord: "game",
    howTo: [
      "1. Redeem each code on the game's official redeem page or in game, signed in to the account you play on.",
      "2. Enter one code exactly as delivered and confirm. Repeat for each code.",
    ],
    goodToKnow: [
      "- One code = one reward, for one account. A code can be used only once.",
      "- Codes can be case-sensitive - copy and paste them exactly.",
      "- Any problem? Message us in the order chat before leaving feedback and we will sort it out quickly.",
      "- No account linking needed - you redeem the codes yourself.",
      "- Please redeem soon after purchase.",
    ],
    deliveryHelp:
      "Redeem each code on the game's official redeem page or in game, signed in to your own account. Each code works once. Any problem? Reply here and we will help.",
  },
};

// Frozen so a caller editing its copy can never change the shared defaults.
for (const g of Object.values(GUIDES)) {
  Object.freeze(g.howTo);
  Object.freeze(g.goodToKnow);
  Object.freeze(g);
}
Object.freeze(GUIDES);

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const filled = (v) => typeof v === "string" && v.trim() !== "";

// The guide for a game, with the owner's config.games[gameNo] displayName /
// marketGame laid over it. Always a fresh copy (arrays included).
function guideFor(gameNo, config) {
  const key = gameNo == null ? "" : String(gameNo).trim();
  const base = key !== "default" && own(GUIDES, key) ? GUIDES[key] : GUIDES.default;
  const games = config && config.games && typeof config.games === "object" ? config.games : {};
  const over = own(games, key) && games[key] && typeof games[key] === "object" ? games[key] : {};
  const out = { ...base, howTo: [...base.howTo], goodToKnow: [...base.goodToKnow] };
  if (filled(over.displayName)) out.displayName = over.displayName.trim();
  if (filled(over.marketGame)) out.marketGame = over.marketGame.trim();
  return out;
}

module.exports = { GUIDES, guideFor };
