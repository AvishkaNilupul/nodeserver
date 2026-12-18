// Offline product and lifecycle regression tests. Live effects are all fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const eft = require("../utils/tarkovBundle");
const rot = require("../utils/noclaimOfferRotation");
const grow = require("../utils/noclaimOfferGrow");

const GAME = "Escape from Tarkov";
const ARENA = GAME + ": Arena";
const NOW = Date.parse("2026-12-18T12:00:00Z");
const HOUR = 3600000;
const TITLE = "Escape from Tarkov | 9 Cases | 2 Legendary + 3 Rare + 4 Common | Twitch Drops";
const item = (name, qty, campaign = "", game = GAME) => ({
  game, name, qty, campaign, itemKey: (name + "|" + game).toLowerCase(), image: name + ".jpg",
});
const cases = (n, campaign = "", game = GAME) => [
  item("Common", 4 * n, campaign, game),
  item("Rare", 3 * n, campaign, game),
  item("Legendary", 2 * n, campaign, game),
];
const badge = item("Extraction_in", 1, "Tarkov - Hold the Point");
const copies = (n, items, extras) => Array.from({ length: n }, () => ({ inConfig: true, items, ...extras }));
const args = (holdings) => ({
  game: GAME, now: NOW, holdings, isFree: (h) => !h.held, isFresh: (h) => !h.stale,
});
const rotate = (holdings) => rot.pickRotationBundle(args(holdings));
const bigger = (holdings, current = cases(1)) => grow.pickGrowBundle({ ...args(holdings), current });

test("the title sums exact copies and never guesses an event or date", async () => {
  assert.equal(eft.caseTitle(cases(1)), TITLE);
  assert.equal(eft.caseTitle(cases(3)), GAME + " | 27 Cases | 6 Legendary + 9 Rare + 12 Common | Twitch Drops");
  assert.equal(eft.caseTitle(cases(1, "", ARENA)), "");
  assert.equal(eft.caseTitle([...cases(1), badge]), "");
  const { title, description } = await rot.realDeps().text(
    { coverGame: GAME, name: "Day 4", items: cases(1) }, { tarkov: true },
  );
  assert.equal(title, TITLE);
  assert.match(description, /Campaign days may vary/);
  assert.doesNotMatch(description, /Day \d|complete bundle|Event:/i);
  assert.match(description, /4× Common/);
  assert.match(description, /3× Rare/);
  assert.match(description, /2× Legendary/);
  assert.match(description, /Connect/);
  assert.match(description, /claim/i);
  assert.match(description, /Eldorado/);
});

test("only one eligible holding can fulfill a set, and Arena is a different game", () => {
  assert.equal(rot.sameGame(GAME, ARENA), false);
  assert.equal(rot.sameGame(ARENA, GAME), false);
  assert.equal(rot.sameGame("OVERWATCH 2", "overwatch"), true);
  const pool = [
    ...copies(12, cases(2, "", ARENA)),
    ...copies(30, cases(1).slice(0, 2)),
    ...copies(12, [cases(1)[2]]),
    ...copies(15, cases(1), { held: true }),
    ...copies(15, cases(1), { stale: true }),
    ...copies(15, cases(1), { inConfig: false }),
    ...copies(9, cases(1)),
  ];
  assert.equal(rotate(pool).items, null);
  const p = rotate([...pool, ...copies(1, cases(1))]);
  assert.equal(p.covering, 10);
  assert.equal(eft.caseTitle(p.items), TITLE);
});

test("completed cases stay together despite a large group with only badges or partial progress", () => {
  const p = rotate([
    ...copies(30, [badge]),
    ...copies(45, [item("Common", 3)]),
    ...copies(10, [...cases(3), badge, item("Common", 1)]),
    ...copies(10, cases(2)),
  ]);
  assert.equal(p.covering, 10);
  assert.equal(p.minCover, 10);
  assert.equal(eft.caseTitle(p.items), eft.caseTitle(cases(3)));
  assert.equal(rotate(copies(70, [badge])).items, null);
  assert.equal(rotate(copies(70, [item("Common", 9)])).items, null);
  assert.equal(rotate(copies(15, cases(1, "", ARENA).map((it) => ({ ...it, game: GAME })))).items, null);
  assert.equal(rotate(copies(15, cases(0))).items, null);
});

test("growth keeps at least 80 percent of current stock and never adds a partial increment", () => {
  const hold = (n) => [...copies(n, cases(2)), ...copies(20 - n, [...cases(1), item("Common", 3), item("Rare", 2)])];
  assert.equal(bigger(hold(15)).items, null);
  assert.equal(bigger(copies(9, cases(2))).items, null);
  const p = bigger([...hold(16), ...copies(100, [badge])]);
  assert.equal(p.minCover, 16);
  assert.equal(p.covering, 16);
  assert.equal(eft.caseTitle(p.items), eft.caseTitle(cases(2)));
  assert.deepEqual(p.added.map((x) => [x.from, x.to]), [[2, 4], [3, 6], [4, 8]]);
  assert.equal(bigger(copies(20, cases(2)), [...cases(1), badge]).items, null);
  assert.equal(bigger(copies(20, [...cases(2), item("Rare", 2)]), [item("Rare", 7)]).items, null);
});

test("complementary partial waves do not count as an additional complete increment", () => {
  const mixed = [...cases(1, "A"), item("Common", 4, "B"), item("Rare", 3, "B"), item("Legendary", 2, "C")];
  assert.equal(bigger(copies(15, mixed)).items, null);
  assert.equal(eft.caseTitle(rotate(copies(15, mixed)).items), TITLE);
});

test("the original waves on a durable snapshot cannot reintroduce expired copies", () => {
  const items = cases(1).map((it) => ({
    ...it, waves: [
      { campaign: "expired", qty: it.qty },
      { campaign: it.name === "Legendary" ? "A" : "B", qty: it.qty },
    ],
  }));
  const isDurable = rot.durableWaveCheck({
    nh: { waveGoneAt: (_base, _game, name) => name === "expired" ? NOW + 12 * HOUR : NOW + 72 * HOUR },
  }, {}, NOW + 36 * HOUR);
  const pick = () => rot.pickRotationBundle({ ...args(copies(15, items)), waveIsDurable: isDurable });
  assert.equal(pick().items, null);
  items[2].waves[1].campaign = "B";
  assert.equal(eft.caseTitle(pick().items), TITLE);
});

test("future named rewards can rotate without promoting a badge or Arena reward", () => {
  const nonstandard = item("Event key", 2);
  const p = rotate(copies(10, [nonstandard, badge, item("Coin", 2, "", ARENA)]));
  assert.equal(p.items.length, 1);
  assert.equal(p.items[0].name, "Event key");
  assert.equal(p.items[0].qty, 2);
});

// The primary has been quiet for over a week. A second older offer shares
// its set and must not be swept along by the normal price-ladder rule.
function fixture({
  growMode = false, enabled = true, paid = false, free = 12, cooldown = false, duplicate = false,
  quantity = 12, tiers = [], refuseCap = false, closed = false, finalShare = free,
} = {}) {
  const old = { _id: "old", stockSource: "noclaim", coverGame: GAME, items: cases(growMode ? 1 : 2), price: 1.29 };
  const rows = ["primary", "other"].map((externalId) => ({
    externalId, _id: externalId, set: "old", marketplace: "eldorado", status: "active",
    autoPaused: !growMode, noclaimStock: true, title: "old title", price: 1.29,
    units: [{ deliveredAt: new Date(NOW - 21 * 24 * HOUR) }],
    updatedAt: new Date(NOW - HOUR), lastError: growMode ? "" : rot.PAUSED_ERROR,
    rebundledAt: cooldown ? new Date(NOW - HOUR) : null,
  }));
  if (duplicate) rows.push({ externalId: "manual", title: TITLE.toLowerCase().replaceAll("|", "-"), autoPaused: false });
  const effects = [];
  const set = { ...old, _id: "new", items: cases(growMode ? 2 : 1) };
  const offer = {
    offerState: growMode ? "Active" : closed ? "Closed" : "Paused",
    pricePerUnit: { amount: 1.29 }, quantity, volumeDiscounts: tiers,
  };
  const query = (data) => ({ lean: async () => data, sort() { return this; }, limit() { return this; } });
  const deps = {
    settings: { getAutoFarm: () => ({ tarkovBundleOfferId: enabled ? "primary" : "" }) },
    MarketplaceListing: {
      find: () => query(rows),
      findById: (id) => query(rows.find((r) => r._id === id)),
      updateOne: async (q, u) => {
        effects.push(["row", q._id]);
        const row = rows.find((r) => r._id === q._id && r.set === q.set);
        if (!row) return { modifiedCount: 0 };
        Object.assign(row, u.$set);
        return { modifiedCount: 1 };
      },
    },
    DropSet: { findById: () => query(old), find: () => query([set]) },
    nh: {
      snapshotBase: async () => ({ holdings: copies(12, set.items) }),
      isFresh: () => true, freeReason: () => "",
    },
    ncs: {
      stockForSet: async (s) => ({ free: s._id === "old" ? 0 : free, stale: 0 }),
      requiredDropsForSet: (s) => s.items,
      stockForListing: async (r) => {
        assert.equal(r.set, "new");
        return rows[0].set === "new" ? finalShare : free;
      },
    },
    text: rot.realDeps().text,
    buildCover: async () => "fake.jpg", unlink() {}, logEvent() {}, sendTelegram() {},
    mp: {
      eldoradoPaidOrders: async () => paid ? [{ offerId: "primary" }] : [],
      eldoradoOffer: async () => ({ ...offer }),
      eldoradoUploadImage: async () => "image",
      eldoradoUpdateOffer: async (id, patch) => {
        assert.equal(patch.price, undefined);
        assert.equal(patch.priceUsd, undefined);
        effects.push([patch.title ? "text" : "cap", id]);
        if (patch.title) offer.offerTitle = patch.title;
        if (patch.quantity && !refuseCap) {
          offer.quantity = patch.quantity;
          offer.volumeDiscounts = patch.volumeDiscounts;
        }
        return { ...offer };
      },
      eldoradoRelist: async (id) => effects.push(["resume", id]),
      eldoradoSetQuantity: async (id) => effects.push(["quantity", id]),
    },
  };
  return { rows, effects, offer, opts: { now: NOW, deps } };
}

test("after a long gap only the configured primary rotates, after the paid-order and stock checks", async () => {
  const f = fixture();
  const out = await rot.rotationPass(f.opts);
  assert.deepEqual(out.errors, []);
  assert.equal(out.rotated.length, 1);
  assert.equal(f.rows[0].title, TITLE);
  assert.equal(f.rows[1].autoPaused, true);
  assert.equal(f.rows[1].set, "old");
  assert.ok(f.effects.every(([, id]) => id === "primary"));
  assert.deepEqual(f.effects.slice(0, 3).map(([action]) => action), ["text", "row", "resume"]);
  for (const options of [{ enabled: false }, { paid: true }, { free: 9 }, { duplicate: true }]) {
    const blocked = fixture(options);
    const result = await rot.rotationPass(blocked.opts);
    assert.deepEqual(blocked.effects, []);
    assert.equal(result.rotated.length, 0);
    if (options.duplicate) assert.match(result.errors[0].error, /already sells/);
  }
});

test("growth honors the six-hour cooldown and stock check, then moves the row before editing its title", async () => {
  for (const options of [{ cooldown: true }, { free: 9 }]) {
    const blocked = fixture({ growMode: true, ...options });
    const result = await grow.growPass(blocked.opts);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(blocked.effects, []);
  }
  const f = fixture({ growMode: true });
  const dry = await grow.growPass({ ...f.opts, dryRun: true });
  assert.deepEqual(f.effects, []);
  assert.equal(dry.plan[0].to, eft.caseTitle(cases(2)));
  const out = await grow.growPass(f.opts);
  assert.deepEqual(out.errors, []);
  assert.equal(out.grown.length, 1);
  assert.equal(f.rows[0].title, eft.caseTitle(cases(2)));
  assert.equal(f.rows[1].set, "old");
  assert.deepEqual(f.effects.slice(0, 2), [["row", "primary"], ["text", "primary"]]);
});

const tiers = [{ quantity: 3, percentage: 5 }, { quantity: 15, percentage: 10 }];
test("cap active quantity before growth, trim only unreachable discounts and keep the old set on failure", async () => {
  const f = fixture({ growMode: true, quantity: 30, tiers });
  const result = await grow.growPass(f.opts);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(f.effects.slice(0, 3).map(([what]) => what), ["cap", "row", "text"]);
  assert.equal(f.offer.quantity, 12);
  assert.deepEqual(f.offer.volumeDiscounts, [tiers[0]]);
  for (const options of [{ refuseCap: true }, { paid: true }]) {
    const blocked = fixture({ growMode: true, quantity: 30, ...options });
    const out = await grow.growPass(blocked.opts);
    assert.equal(out.errors.length, 1);
    assert.equal(blocked.rows[0].set, "old");
    assert.ok(blocked.effects.every(([what]) => what === "cap"));
  }
});

test("set stock before resuming a paused or closed offer and verify changes to its share", async () => {
  for (const closed of [true, false]) {
    const f = fixture({ closed, quantity: closed ? 0 : 30, tiers, finalShare: 2 });
    const out = await rot.rotationPass(f.opts);
    assert.deepEqual(out.errors, []);
    assert.deepEqual(f.effects.map(([what]) => what), ["text", "row", "cap", "resume", "row"]);
    assert.equal(f.offer.quantity, 2);
    assert.deepEqual(f.offer.volumeDiscounts, []);
    assert.equal(f.rows[0].qtyTarget, 2);
  }
  const blocked = fixture({ quantity: 30, refuseCap: true });
  const out = await rot.rotationPass(blocked.opts);
  assert.equal(out.errors.length, 1);
  assert.equal(blocked.rows[0].set, "old");
  assert.deepEqual(blocked.effects, [["text", "primary"]]);
});
