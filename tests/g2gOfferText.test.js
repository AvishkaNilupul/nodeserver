"use strict";
process.env.CRED_SECRET ||= "offline";
const test = require("node:test");
const assert = require("node:assert/strict");
const { offerText, titleFor, TITLE_MAX } = require("../utils/g2gOfferText");
const { hasWebAddress } = require("../utils/g2gChatText");
const eg = require("../utils/g2gEvergreen");
const game = "Brawlhalla";
const reward = (name, qty = 1) => ({ game, name, qty, itemKey: name.toLowerCase() + "|" + game.toLowerCase() });
const event = (name, items) => ({
  key: name, name, game, waves: [{ waveLabel: "Wave 2", order: 2, items }],
});
const items = [reward("Banner"), reward("Artemis Skin", 3), reward("Raven")];
const catalog = new Map([["Q&B", event("Q&B", items)]]);
const ual = { ...require("../utils/unclaimedAutoList"), catalogForGames: async (games) => {
  assert.deepEqual(games, [game]);
  return catalog;
} };

test("full event counts each copy and names real rewards in stable order", async () => {
  const text = await offerText(game, items, ual);
  assert.equal(text.title, "Twitch Drops | Q&B Wave 2 COMPLETE 5/5 | 5 Items: 3× Artemis Skin + Raven +1 more | Brawlhalla");
  assert.match(text.description, /Event: Q&B — Wave 2, complete bundle/);
  assert.match(text.description, /3× Artemis Skin/);
  assert.match(text.description, /message me here on G2G/);
});

test("missing a copy is partial, no catalog means no event", async () => {
  const partial = await offerText(game, [reward("Artemis Skin", 2), ...items.slice(2)], ual);
  assert.equal(partial.title, "Twitch Drops | Q&B Wave 2 | 3 Items: 2× Artemis Skin + Raven | Brawlhalla");
  assert.match(partial.description, /partial bundle/);
  const text = await offerText(game, [reward("Raven")], ual, new Map());
  assert.equal(text.title, "Twitch Drops | 1 Item: Raven | Brawlhalla");
  assert.doesNotMatch(text.description, /Event:/);
});

test("several events need every event complete, no lone primary or primary waves", async () => {
  const second = [reward("Sword"), reward("Spear")];
  const both = new Map([...catalog, ["Winter", event("Winter", second)]]);
  const full = await offerText(game, items.concat(second), ual, both);
  assert.match(full.title, /Q&B \+ Winter COMPLETE 7\/7/);
  const partial = await offerText(game, items.concat(second[0]), ual, both);
  assert.doesNotMatch(partial.title, /Q&B|Winter|COMPLETE|ALL/);
  assert.match(partial.description, /Event: Q&B \+ Winter, partial bundle/);
});

test("Sea of Thieves puts minor rewards behind the cosmetics", () => {
  const minor = ["+1 Renown Aug 26", "750 Gold", "XP Boost", "Coins", "Credit", "Tokens", "Shard",
    "+1 Level", "Ship Spray", "Icon", "Banners", "Nameplate", "Pirate Title", "Player Card"];
  const title = titleFor("Sea of Thieves", [...minor, "Sail", "Hat", "Dress"].map((n) => reward(n)));
  assert.equal(title, "Twitch Drops | 17 Items: Sail + Hat +15 more | Sea of Thieves");
});

test("whole-name fallbacks shed names then wave then event, boundary inclusive", () => {
  const cls = { event: { name: "Summer" }, heldLabels: ["Week 1"] };
  const first = "Golden Compass";
  const n = TITLE_MAX - titleFor(game, [reward(first), reward("x")], cls).length + 1;
  const at = titleFor(game, [reward(first), reward("x".repeat(n))], cls);
  assert.equal(at.length, TITLE_MAX);
  const fewer = titleFor(game, [reward(first), reward("x".repeat(n + 1))], cls);
  assert.equal(fewer, "Twitch Drops | Summer Week 1 | 2 Items: Golden Compass +1 more | Brawlhalla");
  const huge = "Long Reward ".repeat(20);
  assert.equal(titleFor(game, [reward(huge)], cls), "Twitch Drops | Summer Week 1 | 1 Item | Brawlhalla");
  assert.match(titleFor(game, items, { ...cls, heldLabels: [huge] }), /Summer \| 5 Items: 3× Artemis Skin/);
  assert.match(titleFor(game, items, { event: { name: huge } }), /^Twitch Drops \| 5 Items: 3× Artemis Skin/);
  assert.equal(titleFor(huge, items), "Twitch Drops | 5 Items");
});

test("unsafe names are omitted whole from the title and addresses removed from prose", async () => {
  const unsafe = [reward("Unknown example.org"), reward("https://test.invalid/foo"), reward("Hat")];
  const result = await offerText(game, unsafe, ual, new Map([["bad", event("foo.example", unsafe)]]));
  assert.match(result.title, /Hat \+2 more/);
  assert.equal(hasWebAddress(result.title + " " + result.description), false);
  assert.throws(() => titleFor("test.invalid", items), /safe/);
});

test("evergreen publish uses v2 without passing the repeated set name as a campaign", async () => {
  const set = { _id: "s", name: "Brawlhalla — Brawlhalla Q&B Drops", items };
  let pub;
  const d = {
    settings: { getAutoFarm: () => ({ g2gTitleV2: true }) }, ual: () => ual,
    brandForGame: () => ({ brandId: "brand" }), notListed: (a) => a,
    availableAccountsForSet: async () => Array(6),
    mp: { g2gPublish: async (body) => { pub = body; return { externalId: "id" }; } },
    MarketplaceListing: { create: async (row) => assert.equal(row.title, pub.title) },
  };
  assert.ok((await eg.publishOffer(d, { price: 1 }, set)).published);
  assert.match(pub.title, /^Twitch Drops \| Q&B/);
  assert.doesNotMatch(pub.description, /Brawlhalla — Brawlhalla/);
  assert.match(pub.description, /Event: Q&B/);
});

test("headline cosmetics lead, small cosmetics and currency trail, copies are shown", () => {
  const r = (name, qty) => reward(name, qty);
  assert.equal(titleFor("Marvel Rivals", [r("「BUILT DIFFERENT」Emoji"), r("「HOORAY!」Mood"), r("Devil Dinosaur Emote"),
    r("Devil Dinosaur Costume"), r("Devil Dinosaur Spray")]),
  "Twitch Drops | 5 Items: Devil Dinosaur Costume + Devil Dinosaur Emote +3 more | Marvel Rivals");
  assert.equal(titleFor("Doomsday: Last Survivors", [r("Gem", 2)]), "Twitch Drops | 2 Items: 2× Gem | Doomsday: Last Survivors");
  assert.equal(titleFor("Rocket League", [r("Title (Peak)"), r("Big Splash GE (Cobalt)"), r("Viled Decal"), r("Apex Collection")]),
    "Twitch Drops | 4 Items: Viled Decal + Apex Collection +2 more | Rocket League");
  assert.equal(titleFor("Sea of Thieves", [r("+1 Renown Aug 26"), r("75k Gold"), r("Beachcomber's Bounty Sail"), r("Hat")]),
    "Twitch Drops | 4 Items: Beachcomber's Bounty Sail + Hat +2 more | Sea of Thieves");
});

test("event names drop the game and 'Twitch Drops', and one item claims no COMPLETE 1/1", () => {
  const r = (name) => reward(name);
  const five = ["Artemis Skin", "Raven", "X", "Y", "Z"].map(r);
  assert.equal(titleFor(game, five, { event: { name: "Brawlhalla Q&B Drops" }, full: true }),
    "Twitch Drops | Q&B Drops COMPLETE 5/5 | 5 Items: Artemis Skin + Raven +3 more | Brawlhalla");
  assert.equal(titleFor(game, [r("Raven")], { event: { name: "Summer" }, full: true }),
    "Twitch Drops | Summer | 1 Item: Raven | Brawlhalla");
  const both = { event: { name: "Brawlhalla Autumn" }, full: true,
    events: [{ name: "Brawlhalla Autumn", complete: true }, { name: "Season 9.5 Twitch Drops", complete: true }] };
  assert.match(titleFor(game, five, both), /^Twitch Drops \| Autumn \+ Season 9\.5 COMPLETE 5\/5 \|/);
  assert.equal(titleFor(game, [r("Raven")], { event: { name: "Brawlhalla" }, full: true }),
    "Twitch Drops | 1 Item: Raven | Brawlhalla");
});
