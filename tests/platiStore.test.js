// The Plati store (utils/platiStore). What is pinned here is what would cost
// money: an account sold twice, a sold account handed back, Eldorado starved.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.CRED_SECRET = process.env.CRED_SECRET || "test-secret-for-plati-store";
const plan = require("../utils/platiStore/plan");
const games = require("../utils/platiStore/games");
const texts = require("../utils/platiStore/texts");
const { createStore, NOTE } = require("../utils/platiStore");

const NOW = Date.parse("2026-12-23T18:00:00Z");
const DAY = 864e5;
const q = (v) => {
  const o = { lean: async () => structuredClone(v), sort: () => o, limit: () => o };
  return o;
};

// The handful of query shapes the store uses, over plain arrays.
function world({ rows = [], free = 0, days = 60, sold30 = 0, settings = {}, set, offers = {} } = {}) {
  const w = { calls: [], rows, reserved: new Set(), released: [], sales: [], told: [], removed: [], content: new Map(), next: 100, off: [] };
  const SET = set || { _id: "set1", name: "RL", items: [{ itemKey: "a", game: "Rocket League", name: "Import Drop", qty: 1 }, { itemKey: "b", game: "Rocket League", name: "Nuke", qty: 1 }] };
  w.set = SET;
  const accounts = Array.from({ length: free }, (_, i) => ({ accountId: "acc" + i, login: "login" + i }));
  const match = (r, f) =>
    Object.entries(f).every(([k, v]) => {
      if (k === "note") return v.test(r.note);
      if (k === "createdAt") return true;
      if (k === "units") return true;
      if (v && typeof v === "object" && "$ne" in v) return (r[k] == null ? null : r[k]) !== v.$ne;
      if (v && typeof v === "object" && "$nin" in v) return !v.$nin.includes(r[k]);
      return String(r[k]) === String(v);
    });
  const Listing = {
    find: (f) => q(rows.filter((r) => match(r, f))),
    findOne: (f) => q(rows.find((r) => match(r, f)) || null),
    findById: (id) => q(rows.find((r) => r._id === String(id)) || null),
    distinct: async (k, f) => rows.filter((r) => match(r, f)).map((r) => r[k]),
    countDocuments: async (f) => rows.filter((r) => match(r, f)).length,
    create: async (r) => {
      if (w.failRow) throw new Error("db down");
      const row = { _id: "row" + (rows.length + 1), units: [], ...r };
      rows.push(row);
      return row;
    },
    updateOne: async (f, u) => {
      const r = rows.find((x) => x._id === String(f._id));
      if (!r) return { modifiedCount: 0 };
      if (f.units) {
        const m = f.units.$elemMatch;
        const unit = r.units.find((x) => x.contentId === m.contentId && !x.deliveredAt);
        if (!unit) return { modifiedCount: 0 };
        unit.deliveredAt = u.$set["units.$.deliveredAt"];
        unit.orderId = u.$set["units.$.orderId"];
        return { modifiedCount: 1 };
      }
      if (u.$set) Object.assign(r, u.$set);
      if (u.$inc) r.unitsSold = (r.unitsSold || 0) + 1;
      if (u.$push) r.units.push(...u.$push.units.$each);
      if (u.$pull) r.units = r.units.filter((x) => !(x.contentId === u.$pull.units.contentId && !x.deliveredAt));
      return { modifiedCount: 1 };
    },
  };
  const mp = {
    digisellerBlockState: () => ({ blocked: !!w.blocked }),
    digisellerSales: async () => { w.calls.push("sales"); if (w.failSales) throw new Error("429"); return w.sales; },
    digisellerPublish: async (a) => { w.calls.push("publish"); w.published = a; if (w.failPublish) throw new Error("refused"); return { externalId: "p" + w.next++, url: "u", price: a.priceUsd }; },
    digisellerProductStock: async (id) => (w.content.get(id) || []).length,
    digisellerAddContent: async (id, lines) => {
      w.calls.push("add");
      if (w.failAdd === "none") throw new Error("down");
      w.content.set(id, (w.content.get(id) || []).concat(lines));
      if (w.failAdd === "landed") throw new Error("timeout");
      return { contentIds: lines.map(() => "c" + w.next++) };
    },
    digisellerRemoveContent: async (id, c) => { w.calls.push("remove:" + c); if (w.refuse && w.refuse.has(c)) throw new Error("already sold"); w.removed.push(c); },
    digisellerDelist: async (id) => { w.calls.push("off:" + id); w.off.push(id); },
  };
  w.expired = new Set();
  w.store = createStore({
    mp: () => mp,
    settings: () => ({ platiCategoryId: "34187", platiAttributes: [], platiStore: { codes: false, ...settings } }),
    Listing: () => Listing,
    DropSet: () => ({ find: () => q(w.sets || [SET]), findById: () => q(SET) }),
    DropLog: () => ({
      distinct: async () => Array.from({ length: sold30 }, (_, i) => i),
      aggregate: async () => accounts.map((a, i) => ({ _id: a.accountId, oldest: new Date(NOW - (170 - days - i) * DAY), kinds: Array.from({ length: i < (w.rich || 0) ? 9 : 2 }, (_, k) => k) })),
    }),
    BotAccount: () => ({
      find: (f) => q(f._id.$in.map((id) => ({ _id: id, lastScanStatus: w.dead === id ? "bad" : "ok" }))),
      findById: (id) => q({ login: accounts.find((a) => a.accountId === id).login, credPassword: w.noPassword === id ? "" : "pw" }),
    }),
    shop: () => ({
      availableAccountsForSet: async () => accounts.filter((a) => !w.reserved.has(a.accountId)),
      stockForSets: async (sets) => new Map(sets.map((s) => [s._id, { stock: accounts.length }])),
    }),
    listed: () => ({ loginsOnActiveListings: async () => new Set(), notListed: (l) => l }),
    reservation: () => ({
      AVAILABLE_DROP: {}, setKeys: () => ["a", "b"], sellableMaxAgeDays: () => 170,
      reserveSetOnAccount: async (id, s, o) => { assert.equal(o.soldToUsername, "digiseller"); if (w.reserved.has(id)) return false; w.reserved.add(id); return true; },
      releaseSetForAccounts: async (ids, setId, tag) => { assert.equal(tag, "digiseller"); assert.equal(setId, "set1"); for (const i of ids) { w.reserved.delete(i); w.released.push(i); w.calls.push("release:" + i); } },
      expiredUnitAccounts: async () => w.expired,
    }),
    decrypt: (v) => v,
    unusable: (s) => s === "bad",
    deliveryCode: (l, p) => l + ":" + p,
    setCover: async () => { const f = path.join(os.tmpdir(), "plati-store-" + process.pid + "-" + w.next++ + ".png"); fs.writeFileSync(f, "x"); w.cover = f; return f; },
    recordSale: async (a) => w.calls.push("sale:" + a.listing.externalId),
    telegram: async (t) => w.told.push(t),
    log: () => {},
    search: async () => { if (w.failSearch) throw new Error("timeout"); return { items: w.market || [] }; },
    now: () => NOW,
    sleep: async () => {},
    ...offers,
  });
  return w;
}
const unit = (n, extra = {}) => ({ contentId: "c" + n, accountId: "acc" + n, login: "login" + n, deliveredAt: null, orderId: "", ...extra });
const row = (units) => ({ _id: "row1", set: "set1", marketplace: "digiseller", externalId: "p1", status: "active", note: NOTE + ": accounts", title: "T", price: 1.5, units });
const sale = (c, extra = {}) => ({ invoiceId: "inv-" + c, productId: "p1", contentId: c, paidAt: new Date(NOW - 3600e3), amountIn: 1.5, amountOut: 1.2, returned: false, ...extra });

test("a sale marks exactly the unit Plati names, once", async () => {
  const w = world({ rows: [row([unit(1), unit(2)])] });
  w.sales = [sale("c2")];
  assert.equal((await w.store.syncSales()).marked, 1);
  assert.equal((await w.store.syncSales()).marked, 0);
  assert.equal(w.rows[0].units[0].deliveredAt, null);
  assert.equal(w.rows[0].units[1].orderId, "inv-c2");
  assert.equal(w.calls.filter((c) => c.startsWith("sale:")).length, 1);
  assert.equal(w.told.length, 1);
});

test("a dead or expired account leaves the product before it is freed", async () => {
  const w = world({ rows: [row([unit(1), unit(2), unit(3)])] });
  w.expired = new Set(["acc1"]);
  w.dead = "acc2";
  assert.deepEqual(await w.store.pullBad(), { pulled: 2, stuck: 0 });
  assert.deepEqual(w.calls, ["remove:c1", "release:acc1", "remove:c2", "release:acc2"]);
  assert.deepEqual(w.rows[0].units.map((u) => u.contentId), ["c3"]);
});

test("a unit Plati will not give back stays reserved", async () => {
  const w = world({ rows: [row([unit(1)])] });
  w.expired = new Set(["acc1"]);
  w.refuse = new Set(["c1"]);
  assert.deepEqual(await w.store.pullBad(), { pulled: 0, stuck: 1 });
  assert.deepEqual(w.released, []);
  assert.equal(w.rows[0].units.length, 1);
});

test("take-down: off sale, then sales, then empty; a sold account is kept", async () => {
  const w = world({ rows: [row([unit(1), unit(2)])] });
  w.sales = [sale("c1")];
  assert.deepEqual(await w.store.takeDown("row1"), { pulled: 1, stuck: 0 });
  assert.deepEqual(w.calls.slice(0, 2), ["off:p1", "sales"]);
  assert.deepEqual(w.released, ["acc2"]);
  assert.equal(w.rows[0].status, "delisted");
});

test("take-down hands nothing back when the sales cannot be read", async () => {
  const w = world({ rows: [row([unit(1)])] });
  w.failSales = true;
  await assert.rejects(w.store.takeDown("row1"));
  assert.deepEqual(w.released, []);
  assert.equal(w.rows[0].status, "active");
});

test("a timed round logs its errors once, and a sign of life every few hours", async () => {
  const log = [];
  let now = NOW;
  const w = world({ free: 20, days: 30, offers: { log: (e) => log.push(e), now: () => now } });
  const round = async () => { log.length = 0; w.store._.report(await w.store.runOnce({ list: 5 })); return log.map((e) => e.action); };
  w.failPublish = true;
  assert.deepEqual(await round(), ["round-errors", "alive"]);
  assert.match(log[0].detail, /refused/);
  assert.equal(log[0].category, "plati-store");
  assert.deepEqual(await round(), [], "the same error is not written again");
  w.failPublish = false;
  assert.deepEqual(await round(), ["listed"]);
  w.failSales = true;
  await assert.rejects(round());
  w.failSales = false;
  now += 3 * 3600e3;
  assert.deepEqual(await round(), ["alive"]);
  assert.match(log[0].detail, /round 4 since start: 0 sales read, 1 products with stock/);
});

test("no sales read, no round", async () => {
  const w = world({ rows: [row([unit(1)])], free: 50 });
  w.failSales = true;
  w.expired = new Set(["acc1"]);
  await assert.rejects(w.store.runOnce({ list: 5 }));
  assert.deepEqual(w.calls, ["sales"]);
});

test("a new product: reserve kept, soonest-expiring first, units on record", async () => {
  const w = world({ free: 20, days: 30, sold30: 6 });
  const out = await w.store.runOnce({ list: 5 });
  assert.equal(out.listed.length, 1, out.errors.join());
  assert.deepEqual([...w.reserved], ["acc0", "acc1", "acc2"]);
  const r = w.rows[0];
  assert.equal(r.qtyTarget, 0);
  assert.equal(r.origin, "manual");
  assert.equal(r.units.length, 3);
  assert.ok(r.units.every((u) => u.contentId && u.accountId && u.login));
  assert.match(w.published.titleRu, /Рокет Лига/);
  assert.equal(w.published.priceUsd, 1.28);
  assert.equal(fs.existsSync(w.cover), false);
});

test("an account with far more than the bundle is not spent on it", async () => {
  const w = world({ free: 20, days: 30 });
  w.rich = 4;
  assert.equal((await w.store.runOnce({ list: 1 })).listed.length, 1);
  assert.deepEqual([...w.reserved], ["acc4", "acc5", "acc6"]);
});

test("a bundle about to run out gets no new product", async () => {
  const w = world({ free: 5 + 1, days: 3 });
  assert.equal((await w.store.runOnce({ list: 5 })).listed.length, 0);
});

test("no second product for a bundle already on Plati", async () => {
  const w = world({ rows: [row([unit(1), unit(2), unit(3)])], free: 20, days: 30 });
  w.sets = [w.set, { ...w.set, _id: "set2", name: "the same bundle under another name" }];
  assert.equal((await w.store.runOnce({ list: 5 })).listed.length, 0);
});

test("a game whose rivals cannot be read is not listed", async () => {
  const w = world({ free: 20, days: 30 });
  w.failSearch = true;
  assert.equal((await w.store.runOnce({ list: 5 })).listed.length, 0);
  assert.equal(w.reserved.size, 0);
});

test("Eldorado's share is never listed", async () => {
  // 20 free, 60 days left, 10 sold a month elsewhere: 5 + 30 are kept.
  const w = world({ free: 20, days: 60, sold30: 10 });
  assert.equal((await w.store.runOnce({ list: 5 })).listed.length, 0);
  assert.equal(w.reserved.size, 0);
});

test("a refused product or a lost row frees its accounts", async () => {
  for (const f of ["failPublish", "failRow"]) {
    const w = world({ free: 20, days: 30 });
    w[f] = true;
    const out = await w.store.runOnce({ list: 1 });
    assert.equal(out.listed.length, 0);
    assert.equal(w.reserved.size, 0, f);
    assert.equal(w.off.length, f === "failRow" ? 1 : 0);
  }
});

test("stock that may have landed stays reserved and the product goes off", async () => {
  const w = world({ free: 20, days: 30 });
  w.failAdd = "landed";
  await w.store.runOnce({ list: 1 });
  assert.equal(w.reserved.size, 3);
  assert.equal(w.rows[0].status, "error");
  assert.equal(w.off.length, 1);
  assert.equal(w.told.length, 1);
  const clean = world({ free: 20, days: 30 });
  clean.failAdd = "none";
  await clean.store.runOnce({ list: 1 });
  assert.equal(clean.reserved.size, 0);
});

test("a product is topped up to its size, not over it", async () => {
  const w = world({ rows: [row([unit(50, { deliveredAt: new Date(NOW) }), unit(51)])], free: 20, days: 30 });
  const out = await w.store.runOnce({ list: 0 });
  assert.equal(out.refilled, 2);
  assert.equal(w.rows[0].units.filter((u) => !u.deliveredAt).length, 3);
});

test("expired stock comes out and the empty product goes off sale", async () => {
  const w = world({ rows: [row([unit(1)])] });
  w.expired = new Set(["acc1"]);
  const out = await w.store.runOnce({ list: 0 });
  assert.equal(out.pull.pulled, 1);
  assert.equal(out.closed, 1);
  assert.deepEqual(w.released, ["acc1"]);
  assert.deepEqual(w.off, ["p1"]);
  assert.equal(w.rows[0].status, "delisted");
});

test("an empty product stays while it may be refilled or Plati disagrees", async () => {
  const sold = (days) => [unit(1, { deliveredAt: new Date(NOW - days * DAY) })];
  const run = async (units, opt = {}) => {
    const w = world({ rows: [row(units)], ...opt });
    if (opt.inside) w.content.set("p1", ["x"]);
    await w.store.runOnce({ list: 0 });
    return w.rows[0].status;
  };
  assert.equal(await run(sold(1)), "active");
  assert.equal(await run(sold(4)), "delisted");
  assert.equal(await run(sold(4), { free: 20, days: 30 }), "active");
  assert.equal(await run(sold(4), { inside: true }), "active");
});

test("a blocked seller account gets no stock", async () => {
  const w = world({ free: 50 });
  w.blocked = true;
  assert.equal((await w.store.runOnce({ list: 5 })).listed.length, 0);
  assert.equal(w.reserved.size, 0);
});

function codeWorld({ shelf = 40, soon = [], status = "active", title } = {}) {
  const led = new Map(Array.from({ length: shelf }, (_, i) => ["l" + i, { _id: "l" + i, status: "available", contentId: "" }]));
  const product = {
    _id: "cp1", offer: "off1", gameNo: "12", pricing: { priceUsd: 2.49 },
    slots: [{ label: "Prost Spray" }, { label: "Dim Sum Spray" }],
    texts: {
      title: title || "Overwatch 2 | 2 Codes Bundle | Event 4 Dec 2026 | Prost Spray + Dim Sum Spray | Instant Auto Delivery",
      description: "Overwatch 2 - 2 redeem codes\nREDEEM BY 4 February 2027", deliveryTemplate: "{password}", coverTitle: "Overwatch 2 Code Bundle", coverServiceText: "2 Redeem Codes",
    },
  };
  const released = [];
  const w = world({
    settings: { codes: true, accounts: false },
    offers: {
      CodeProduct: () => ({ find: () => q([product]) }),
      CodeStock: () => ({ distinct: async (k, f) => soon.filter((id) => f.unit.$in.includes(id)) }),
      SuppliedAccount: () => ({
        countDocuments: async () => [...led.values()].filter((x) => x.status === "available").length,
        find: (f) => q(f._id.$in.map((id) => led.get(id))),
        findOne: (f) => q([...led.values()].find((x) => x.contentId === f.contentId) || null),
      }),
      supplied: () => ({
        offerFor: async () => ({ _id: "off1", status }),
        deliveryEnabled: () => true,
        deliveryText: (x) => "1) Prost Spray = CODE-" + x.ledgerId,
        claimForListing: async (o, n, opt) => {
          assert.equal(opt.market, "digiseller");
          const got = [...led.values()].filter((x) => x.status === "available").slice(0, n);
          for (const x of got) x.status = "sold";
          return got.map((x) => ({ ledgerId: x._id, login: "bundle-" + x._id }));
        },
        releaseClaim: async (ids) => { for (const i of ids) { led.get(i).status = "available"; released.push(i); } },
        markFed: async (ids, o) => ids.forEach((id, i) => Object.assign(led.get(id), { status: "fed", contentId: o.contentIds[i] })),
        markDelivered: async (ids) => ids.forEach((id) => (led.get(id).status = "delivered")),
      }),
      codeCover: async () => { const f = path.join(os.tmpdir(), "plati-code-" + process.pid + ".png"); fs.writeFileSync(f, "x"); return f; },
    },
  });
  return Object.assign(w, { led, codesReleased: released });
}

test("codes: own section, exact unit sold, the rest comes home", async () => {
  const w = codeWorld();
  const out = await w.store.runOnce({ list: 5 });
  assert.equal(out.listed.length, 1, out.errors.join());
  assert.equal(w.published.categories[0].categoryId, "39948");
  assert.ok(w.published.categories[0].attributes.some((a) => a.attributeId === 68776 && a.attributeValueId === 190532));
  assert.equal(w.published.priceUsd, 2.49);
  const r = w.rows[0];
  assert.deepEqual(r.units.map((u) => u.contentId), ["l0", "l1", "l2"]);
  w.sales = [sale(w.led.get("l1").contentId, { productId: r.externalId })];
  await w.store.takeDown(r._id);
  assert.equal(w.led.get("l1").status, "delivered");
  assert.deepEqual(w.codesReleased, ["l0", "l2"]);
});

test("codes: the shelf keeps Eldorado's bundles, and short-dated codes go back", async () => {
  assert.equal((await codeWorld({ shelf: 10 }).store.runOnce({ list: 5 })).listed.length, 0);
  const w = codeWorld({ soon: ["l0"] });
  await w.store.runOnce({ list: 5 });
  assert.deepEqual(w.codesReleased, ["l0"]);
  assert.equal(w.rows[0].units.length, 2);
});

test("codes: a text that names the source is refused before anything is claimed", async () => {
  const w = codeWorld({ title: "Overwatch 2 | 2 Codes Bundle | Official Winter Event | Instant Auto Delivery" });
  const out = await w.store.runOnce({ list: 5 });
  assert.equal(out.listed.length, 0);
  assert.match(out.errors.join(), /buyer text refused/);
  assert.ok([...w.led.values()].every((x) => x.status === "available"));
});

test("rules: reserve, price, choice of bundles, limits", () => {
  const c = plan.config({ maxNewPerDay: 999, keepMin: "", enabled: "yes" });
  assert.equal(c.maxNewPerDay, 30);
  assert.equal(c.keepMin, 5);
  assert.equal(c.enabled, false);
  assert.equal(plan.keepFor({ sold30: 30, daysLeft: 71 }, c), 95);
  assert.equal(plan.rewardCount("Rocket League 🚀【TWITCH DROPS】🏆133+ REWARDS"), 133);
  assert.equal(plan.rewardCount("👑Overwatch 2👑Twitch Drops📈5 items + 🎁"), 5);
  const rivals = [{ count: 133, price: 3.01, sold: 939 }, { count: 36, price: 1.21, sold: 3 }];
  // 40 rewards sit just above the rival with 36, not at the price of 133.
  assert.deepEqual(plan.priceFor({ count: 40, rivals }), { price: 1.28, beaten: false, rival: { price: 3.01, count: 133, sold: 939 } });
  assert.equal(plan.priceFor({ count: 133, rivals }).price, 3.01);
  assert.equal(plan.priceFor({ count: 66, rivals: [rivals[0]] }).price, 2.14);
  assert.equal(plan.priceFor({ count: 10, rivals }).price, 1.28);
  assert.equal(plan.priceFor({ count: 10, rivals }).beaten, true);
  assert.equal(plan.priceFor({ count: 5, elsewhere: 2.75 }).price, 2.75);
  assert.equal(plan.priceFor({ count: 200, rivals, elsewhere: 1 }).price, 3.01);
  assert.deepEqual(plan.pickSets([{ count: 19, free: 2 }, { count: 16, free: 9 }, { count: 10, free: 9 }], c).map((s) => s.count), [19, 10]);
});

test("Overwatch and Rainbow Six accounts never go to Plati", () => {
  for (const g of ["Overwatch", "Overwatch 2", "Tom Clancy's Rainbow Six Siege"]) assert.ok(games.neverList(g));
  assert.ok(games.GAMES.every((g) => !games.neverList(g.game)));
});

test("Russian counts and title lengths", () => {
  assert.deepEqual([1, 3, 5, 11, 21, 112].map((n) => texts.plural(n, "а", "б", "в")), ["а", "б", "в", "в", "а", "в"]);
  const items = Array.from({ length: 40 }, (_, i) => ({ game: "Marvel Rivals", name: "A very long reward name that goes on and on number " + i }));
  const t = texts.accountTexts({ items });
  assert.ok(t.title.length <= 85 && t.titleRu.length <= 85);
  assert.match(t.titleRu, /40 наград • Автовыдача$/);
  assert.match(t.title, /40 rewards • Instant delivery$/);
});

test("code names are whole and fit Plati's 85 characters", () => {
  const slots = (n) => Array.from({ length: n }, () => ({ label: "x" }));
  const a = texts.codeTexts({ slots: slots(4), texts: { title: "Overwatch 2 | 4 Codes Bundle | Event 11 Oct 2026 | Prost Spray + Purrfect Afternoon Spray + Skal Spray + Banana Cat Spray | Redeem Codes | Instant Auto Delivery" } });
  assert.equal(a.title, "Overwatch 2 | 4 Redeem Codes | Event 11 Oct 2026 | Prost Spray + more");
  assert.equal(a.titleRu, "Overwatch 2 (Овервотч) | 4 кода Battle.net | событие 11.10.2026 | Prost Spray + ещё");
  const b = texts.codeTexts({ slots: slots(7), texts: { title: "Overwatch 2 | 7 Codes Bundle | Event 4 Dec 2026 | OWCS home Junker Queen Skin + OWCS Away Junker Queen Skin + Esports Loot Box + more | Instant Auto Delivery" } });
  assert.equal(b.title, "Overwatch 2 | 7 Redeem Codes | Event 4 Dec 2026 | OWCS home Junker Queen Skin + more");
  assert.equal(b.titleRu, "Overwatch 2 | 7 кодов | событие 04.12.2026 | OWCS home Junker Queen Skin + ещё");
  for (const t of [a.title, a.titleRu, b.title, b.titleRu]) assert.ok(t.length <= 85, t);
});
