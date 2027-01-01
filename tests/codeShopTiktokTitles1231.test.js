const test = require("node:test");
const assert = require("node:assert/strict");
const { defaultTexts } = require("../utils/codeShop/texts");

// [game, event day, rewards, title]: the 13 bundles retitled on 2026-12-31.
const BUNDLES = [
  [
    "Delta Force Mobile",
    "2026-11-10",
    [
      "1x Spray Paint - Core Group",
      "1x Avatar - Core Group",
      "1x IFV - Holiday To-Do",
      "1x SG552 - Purr Baby"
    ],
    "Delta Force Mobile | 4 Redeem Codes | Spray Paint - Core Group + Avatar - Core Group + IFV - Holiday To-Do + SG552 - Purr Baby | Event 10 Nov 2026"
  ],
  [
    "Delta Force (PC)",
    "2026-11-10",
    [
      "1x Spray Paint - Core Group",
      "1x Avatar - Core Group",
      "1x IFV - Holiday To-Do",
      "1x SG552 - Purr Baby"
    ],
    "Delta Force (PC) | 4 Redeem Codes | Spray Paint - Core Group + Avatar - Core Group + IFV - Holiday To-Do + SG552 - Purr Baby | Event 10 Nov 2026"
  ],
  [
    "Delta Force Mobile",
    "2026-11-27",
    [
      "1x Armament Voucher",
      "1x Spray Paint - DF Invitational",
      "1x Standard Gear Ticket",
      "1x QBZ95-1- Heavy Duty",
      "1x Action - Cheer"
    ],
    "Delta Force Mobile | 5 Redeem Codes | Armament Voucher + Spray Paint - DF Invitational + Standard Gear Ticket + QBZ95-1- Heavy Duty + Action - Cheer"
  ],
  [
    "Delta Force (PC)",
    "2026-11-27",
    [
      "1x Armament Voucher",
      "1x Spray Paint - DF Invitational",
      "1x Standard Gear Ticket",
      "1x QBZ95-1- Heavy Duty",
      "1x Action - Cheer"
    ],
    "Delta Force (PC) | 5 Redeem Codes | Armament Voucher + Spray Paint - DF Invitational + Standard Gear Ticket + QBZ95-1- Heavy Duty + Action - Cheer"
  ],
  [
    "Delta Force Mobile",
    "2026-11-28",
    [
      "1x Armament Voucher",
      "1x Avatar -DF Invitational",
      "1x Standard Gear Ticket",
      "1x PTR-32 - Torque Titan",
      "1x Action - Cheer"
    ],
    "Delta Force Mobile | 5 Redeem Codes | Armament Voucher + Avatar -DF Invitational + Standard Gear Ticket + PTR-32 - Torque Titan + Action - Cheer"
  ],
  [
    "Delta Force (PC)",
    "2026-11-28",
    [
      "1x Armament Voucher",
      "1x Avatar -DF Invitational",
      "1x Standard Gear Ticket",
      "1x PTR-32 - Torque Titan",
      "1x Action - Cheer"
    ],
    "Delta Force (PC) | 5 Redeem Codes | Armament Voucher + Avatar -DF Invitational + Standard Gear Ticket + PTR-32 - Torque Titan + Action - Cheer"
  ],
  [
    "Delta Force Mobile",
    "2026-11-29",
    [
      "1x Armament Voucher",
      "1x Calling Card -DF Invitational",
      "1x Standard Gear Ticket",
      "1x AKM - Wandering Dragon",
      "1x Action - Cheer"
    ],
    "Delta Force Mobile | 5 Redeem Codes | Armament Voucher + Calling Card -DF Invitational + Standard Gear Ticket + AKM - Wandering Dragon + Action - Cheer"
  ],
  [
    "Delta Force Mobile",
    "2026-11-29",
    [
      "1x Armament Voucher",
      "1x Calling Card -DF Invitational",
      "1x Standard Gear Ticket",
      "1x AKM - Wandering Dragon"
    ],
    "Delta Force Mobile | 4 Redeem Codes | Armament Voucher + Calling Card -DF Invitational + Standard Gear Ticket + AKM - Wandering Dragon | Event 29 Nov 2026"
  ],
  [
    "Delta Force (PC)",
    "2026-11-29",
    [
      "1x Armament Voucher",
      "1x Calling Card -DF Invitational",
      "1x Standard Gear Ticket",
      "1x AKM - Wandering Dragon",
      "1x Action - Cheer"
    ],
    "Delta Force (PC) | 5 Redeem Codes | Armament Voucher + Calling Card -DF Invitational + Standard Gear Ticket + AKM - Wandering Dragon + Action - Cheer"
  ],
  [
    "Delta Force (PC)",
    "2026-11-29",
    [
      "1x Armament Voucher",
      "1x Calling Card -DF Invitational",
      "1x Standard Gear Ticket",
      "1x AKM - Wandering Dragon"
    ],
    "Delta Force (PC) | 4 Redeem Codes | Armament Voucher + Calling Card -DF Invitational + Standard Gear Ticket + AKM - Wandering Dragon | Event 29 Nov 2026"
  ],
  [
    "Blood Strike",
    "2026-12-17",
    [
      "1x Rep Gacha Voucher",
      "1x Gold Stash Voucher",
      "1x Avatar - Infinix",
      "1x Avatar Frame - Infinix"
    ],
    "Blood Strike | 4 Redeem Codes | Rep Gacha Voucher + Gold Stash Voucher + Avatar - Infinix + Avatar Frame - Infinix | Event 17 Dec 2026 | Instant Auto Delivery"
  ],
  [
    "World of Tanks (PC)",
    "2026-12-16",
    [
      "3x Personal Reserves (+50% Combat XP, 1 hour each)",
      "1x Red Hat Battalion 2D Style"
    ],
    "World of Tanks (PC) | 2 Redeem Codes | 3x Personal Reserves (+50% Combat XP, 1 hour each) + Red Hat Battalion 2D Style | Event 16 Dec 2026"
  ],
  [
    "Free Fire",
    "2026-12-21",
    [
      "1x Voice Pack - Happy New Year! (30 days) (Event 21 Dec 2026)",
      "5x Gold Vault Voucher",
      "1x Woodpecker - Dawn Creator (3 days)",
      "5x Decennium Glory Token"
    ],
    "Free Fire | 4 Redeem Codes | Voice Pack - Happy New Year! (30 days) + 5x Gold Vault Voucher + Woodpecker - Dawn Creator (3 days) + 5x Decennium Glory Token"
  ]
];
const texts = (display, day, labels, key = (i) => `930000:tiktok-77:task-${i}`) => defaultTexts({
  slots: labels.map((label, i) => ({ label, slotKey: key(i) })),
  guide: { displayName: display, accountWord: display, howTo: ["1. Redeem."], goodToKnow: [], deliveryHelp: "Redeem." },
  eventStarts: [new Date(day + "T12:00:00Z")], useBy: new Date("2027-02-20T00:00:00Z"), now: Date.parse("2026-12-31"),
});

test("a TikTok bundle names every item in the title", () => {
  for (const [display, day, labels, title] of BUNDLES) {
    const t = texts(display, day, labels);
    assert.equal(t.title, title);
    assert.ok(t.title.length <= 160);
    for (const l of labels) assert.ok(t.description.includes("- " + l), "the description keeps the full line");
  }
  assert.equal(new Set(BUNDLES.map((b) => b[3])).size, BUNDLES.length, "no two titles are the same");
});

test("other sources and single codes keep their title; too many items fall back to the short form", () => {
  const [display, day, labels] = BUNDLES[0];
  assert.match(texts(display, day, labels, (i) => `429:arena-16479:${i}:1`).title, /4 Codes Bundle \| Event .* \+ more/);
  assert.match(texts("Marathon", "2026-12-08", ["1x Pixel Tick Profile Emblem"]).title, /^Marathon \| Event 8 Dec 2026 \| 1x Pixel Tick Profile Emblem \| Redeem Code/);
  const long = texts("Game", day, Array.from({ length: 6 }, (_, i) => `1x A Rather Long Reward Name Number ${"ABCDEF"[i]}`)).title;
  assert.ok(long.length <= 160 && / \+ more/.test(long));
});
