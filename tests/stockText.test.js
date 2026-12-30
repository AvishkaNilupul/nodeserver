"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { UNCLAIMED_LINE, claimedLine } = require("../utils/stockText");
const { hasWebAddress } = require("../utils/g2gChatText");
const { buildDescription } = require("../utils/autoLister");
const { listingDescription } = require("../utils/unclaimedAutoList");
const { offerText } = require("../utils/g2gOfferText");
const { accountsDescription } = require("../utils/bulkPacks/copy");
const { withPurchaseTerms } = require("../utils/eldoradoPurchaseTerms");

const items = [{ name: "Bulltrue Charm", game: "Halo Infinite", itemKey: "bulltrue charm|halo infinite" }];
const WRONG = /unclaimed in its inventory|press Connect, and claim/;

test("claimed stock never tells the buyer to claim", () => {
  for (const marketplace of ["gameflip", "digiseller", "ggsel", "zeusx", "eldorado", "playerauctions", "g2g"]) {
    const d = buildDescription({ game: "Halo Infinite", items, marketplace });
    assert.ok(d.includes(claimedLine("Halo Infinite")), marketplace);
    assert.doesNotMatch(d, WRONG, marketplace);
  }
});

test("no-claim stock keeps the connect-and-claim sentence word for word", () => {
  assert.equal(
    UNCLAIMED_LINE,
    "You receive a Twitch account with ALL of the above drops sitting unclaimed in its inventory. Log in, press Connect, and claim everything to YOUR OWN game account.",
  );
  for (const marketplace of ["g2g", "eldorado", "gameflip"]) {
    const d = listingDescription("Halo Infinite", items, marketplace);
    assert.ok(d.includes(UNCLAIMED_LINE), marketplace);
    assert.doesNotMatch(d, /already claimed/, marketplace);
  }
});

test("a G2G text says claimed only when the offer sells archive accounts", async () => {
  const home = await offerText("Halo Infinite", items, undefined, []);
  assert.match(home.description, WRONG);
  const archive = await offerText("Halo Infinite", items, undefined, [], { claimed: true });
  assert.match(archive.description, /already claimed and not yet linked to any game account/);
  assert.doesNotMatch(archive.description, WRONG);
  assert.equal(archive.title, home.title);
});

test("Rust buyers are told about Steam and the missing-drops button", () => {
  const line = claimedLine("Rust");
  assert.match(line, /YOUR OWN Steam account/);
  assert.match(line, /Check for Missing Drops/);
  assert.match(line, /need to own Rust/);
  assert.doesNotMatch(claimedLine("Rustler"), /Steam/);
});

test("no sentence carries a web address", () => {
  for (const line of [UNCLAIMED_LINE, claimedLine("Rust"), claimedLine("Palia"), claimedLine("Rust", { pack: true }), claimedLine("Palia", { pack: true })]) {
    assert.equal(hasWebAddress(line), false, line);
  }
});

test("packs: claimed accounts are linked, no-claim accounts are claimed", () => {
  const pack = { setName: "Starter Bundle", items, game: "Halo Infinite", minQty: 5 };
  for (const market of ["eldorado", "g2g"]) {
    const claimed = accountsDescription({ ...pack, market, source: "dropset" });
    assert.ok(claimed.includes(claimedLine("Halo Infinite", { pack: true })), market);
    assert.match(claimed, /Please redeem the drops within the first hour/);
    assert.doesNotMatch(claimed, WRONG);
    const left = accountsDescription({ ...pack, market, source: "noclaim" });
    assert.match(left, /left unclaimed/);
    assert.match(left, /Please claim the drops within the first hour/);
  }
});

test("the longest Eldorado set still fits with the claimed wording", () => {
  const many = Array.from({ length: 34 }, (_, i) => ({ name: "Reward number " + i + " Skin", game: "Delta Force" }));
  const d = withPurchaseTerms({ title: "Delta Force Twitch Drops", description: buildDescription({ game: "Delta Force", items: many, marketplace: "eldorado" }), kind: "drops" });
  assert.ok(d.length <= 2000);
  assert.match(d, /already claimed/);
  assert.ok(many.every((i) => d.includes(i.name)));
});
