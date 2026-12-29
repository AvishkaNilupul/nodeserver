const test = require("node:test");
const assert = require("node:assert/strict");
const { withPurchaseTerms, offerKind } = require("../utils/eldoradoPurchaseTerms");
const { accountsDescription } = require("../utils/bulkPacks/copy");
const { defaultTexts } = require("../utils/codeShop/texts");
const { GUIDES } = require("../utils/codeShop/games");
const { buildDescription } = require("../utils/autoLister");

const HEADER = "BEFORE BUYING & REFUND POLICY";

function check(input) {
  const text = withPurchaseTerms(input);
  assert.ok(text.startsWith(HEADER));
  assert.equal(text.split(HEADER).length, 2);
  assert.match(text, /uncut video/i);
  assert.match(text, /screenshots or video/i);
  assert.match(text, /delivered as described|codes match the listing/);
  assert.ok(text.length <= 2000);
  assert.equal(withPurchaseTerms({ ...input, description: text }), text);
  return text;
}

test("distinguishes redeem codes from Twitch accounts for the same game", () => {
  const drops = check({
    title: "Overwatch 2 Twitch Drops",
    description: "One Twitch account. Rewards may show Claimed in Twitch inventory.",
  });
  assert.match(drops, /link a new Twitch account/);
  assert.match(drops, /one-time rewards/);
  assert.doesNotMatch(drops, /codes match/);

  const copy = defaultTexts({
    guide: GUIDES[12],
    slots: [{ label: "Team Spray" }, { label: "Esports Loot Box" }],
    eventStarts: ["2026-10-11T00:00:00Z"],
    useBy: "2027-02-28T00:00:00Z",
    now: Date.UTC(2026, 11, 1),
  });
  const before = JSON.stringify(copy);
  const codes = check({ ...copy, kind: "code" });
  assert.match(codes, /Battle\.net/);
  assert.match(codes, /Earlier drops, codes or promotions/);
  assert.match(codes, /one bundle per eligible account/i);
  assert.match(codes, /11 October 2026/);
  assert.match(codes, /27 February 2027/);
  assert.match(codes, /Team Spray\n- Esports Loot Box/);
  assert.match(codes, /battle\.net\/redeem/);
  assert.doesNotMatch(codes, /link a new Twitch|Store policy:|CHECK BEFORE BUYING/);
  assert.equal(JSON.stringify(copy), before);
});

test("code-only and custom offers have no Twitch linking requirements", () => {
  const text = check({ title: "Delta Force | 3 Codes Bundle", description: "No Twitch linking needed." });
  assert.doesNotMatch(text, /cooldown|Battle\.net/);
  assert.match(text, /For codes delivered/);
  const item = check({ title: "Custom order", description: "Custom order" });
  assert.doesNotMatch(item, /Twitch|Battle\.net/);
  assert.equal(offerKind("NBA Twitch Drops", "You receive a Twitch account with a Locker Code"), "drops");
  assert.equal(offerKind("Game Twitch Drops Automatic Farming", "Service"), null);
});

test("a long set keeps all item names, counts, game warnings and the final UTC deadline", () => {
  const items = Array.from({ length: 32 }, (_, i) => ({ name: "Metal Door Edition " + (i + 1), game: "Rust", qty: 2 }));
  const base = buildDescription({ marketplace: "eldorado", game: "Rust", items });
  const tail = "Existing linking limits apply. Claim before 23 Dec 2026, 12:00 UTC.";
  const text = check({ description: base + "\n\n" + tail, kind: "drops" });
  for (const item of items) assert.ok(text.includes("- 2× " + item.name + " (Rust)"));
  assert.ok(text.endsWith(tail));
  assert.match(text, /hour/);
  assert.doesNotMatch(text, /always make it right/);
});

test("Eldorado packs count whole omitted lines and keep the pack size", () => {
  const items = Array.from({ length: 150 }, (_, i) => ({ name: "Long named item " + i }));
  for (const source of ["dropset", "noclaim"]) {
    const opts = { market: "eldorado", source, minQty: 5, setName: "Crates", items };
    const pack = accountsDescription(opts);
    assert.equal(check({ description: pack }), pack);
    assert.match(pack, /PACK OF 5 ACCOUNTS/);
    const hidden = Number(pack.match(/…and (\d+) more/)[1]);
    assert.equal(hidden + pack.match(/^- Long named item \d+$/gm).length, items.length);
    assert.doesNotMatch(accountsDescription({ ...opts, market: "g2g" }), /Eldorado|REFUND POLICY/);
  }
});

test("custom details too long to fit fail locally before a cut can remove content", () => {
  assert.throws(() => withPurchaseTerms({ title: "Twitch Drops", description: "x".repeat(1999) }), {
    code: "ELDORADO_DESCRIPTION_LENGTH", status: 400,
  });
});

test("a changed product type replaces the existing policy only", () => {
  const first = check({ title: "Overwatch", description: "Item list\r\n- Sky blue", kind: "drops" });
  const second = check({ title: "Overwatch", description: first, kind: "code" });
  assert.doesNotMatch(second, /Twitch/);
  assert.match(second, /Battle\.net/);
  assert.ok(second.endsWith("Item list\n- Sky blue"));
});

test("a long code bundle retains all eighteen names, dates and region limits", () => {
  const slots = Array.from({ length: 18 }, (_, i) => ({ label: "Commemorative Winter Skin No. " + i }));
  const product = defaultTexts({
    slots, guide: GUIDES[200], eventStarts: ["2026-12-12"],
    useBy: "2027-02-13", now: Date.UTC(2026, 11, 25),
  });
  const text = check({ ...product, kind: "code" });
  assert.match(text, /EVENT: 12 December 2026/);
  assert.match(text, /REDEEM BY 12 February 2027/);
  assert.match(text, /Garena and China-server accounts/);
  assert.match(text, /only once per Delta Force account/);
  for (const slot of slots) assert.ok(text.includes("- " + slot.label + "\n"));
});
