const test = require("node:test");
const assert = require("node:assert/strict");
const { renewPass, parseExpiry, describe, STAFF_MARK } = require("../utils/playerauctionsRenewer");
const { UNCLAIMED_LINE, claimedLine } = require("../utils/stockText");
const mpReal = require("../utils/marketplaces");

const NOW = Date.UTC(2026, 11, 31, 5);
const DAY = 864e5;
const stamp = (ms) => { // the site's own format, Pacific time
  const d = new Date(ms - 8 * 36e5), h = d.getUTCHours(), p = (n) => String(n).padStart(2, "0");
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  return `${mon}-${p(d.getUTCDate())}-${d.getUTCFullYear()} ${p(h % 12 || 12)}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${h < 12 ? "AM" : "PM"}`;
};
const offer = (id, days, title = "t" + id, systemStatus = "Active") => ({ offerId: Number(id), title, systemStatus, expiredTimeString: stamp(NOW + days * DAY) });
const set = (id, game = "Warframe", n = 1, extra = {}) => ({ _id: id, coverGame: game, items: Array.from({ length: n }, (_, i) => ({ itemKey: id + "-" + i, name: "Item " + i, game })), ...extra });
const row = (id, over = {}) => ({ _id: "r" + id, marketplace: "playerauctions", status: "active", externalId: String(id), set: "s" + id,
  autoClaimSet: true, title: `Warframe Twitch Drops (1 Item) — Item ${id}`, description: "x " + UNCLAIMED_LINE + " y", price: 5, units: [],
  updatedAt: new Date(NOW - 40 * DAY), relistRetryAt: null, relistAttempts: 0, lastError: "", ...over });

function match(doc, q) {
  return Object.entries(q).every(([k, v]) => {
    if (k === "$or") return v.some((x) => match(doc, x));
    const a = doc[k] ?? null;
    if (v && typeof v === "object" && !(v instanceof Date)) return Object.entries(v).every(([op, b]) =>
      op === "$gt" ? a != null && +new Date(a) > +b : op === "$lte" ? a != null && +new Date(a) <= +b : op === "$regex" ? new RegExp(b).test(a || "") : assert.fail(op));
    return a === v || (a == null && v == null);
  });
}
// A small stand-in for the site and the database.
function world({ rows = [], sets = [], active = [], hidden = [], cancelled = [], stock = 7, publish, game, noClaim = [] } = {}) {
  const w = { rows, writes: [], notes: [], covers: 0, next: 900 };
  const lists = { Active: active, Hidden: hidden, Canceled: cancelled };
  w.lists = lists;
  w.deps = {
    now: () => NOW, sleep: async () => {}, slot: async () => { w.slots = (w.slots || 0) + 1; }, notify: async (t) => { w.notes.push(t); },
    stockFor: async (r) => (typeof stock === "function" ? stock(r) : stock), isNoClaimGame: (g) => noClaim.includes(g),
    buildCover: async () => { w.covers++; return "/tmp/cover.png"; }, removeFile: async () => { w.covers--; }, instruction: () => "how to",
    DropSet: { findById: (id) => ({ lean: async () => sets.find((s) => s._id === id) || null }) },
    Listing: {
      find: (q) => ({ lean: async () => rows.filter((r) => match(r, q)).map((r) => ({ ...r })) }),
      exists: async (q) => rows.some((r) => match(r, q)), countDocuments: async (q) => rows.filter((r) => match(r, q)).length,
      updateOne: async (q, u) => { const r = rows.find((x) => match(x, q)); if (!r) return { modifiedCount: 0 };
        Object.assign(r, u.$set || {}); for (const [k, n] of Object.entries(u.$inc || {})) r[k] = (r[k] || 0) + n; return { modifiedCount: 1 }; },
    },
    mp: {
      PA_MIN_PRICE: 5, PA_DELIVERY: { min20: 5 }, paSanitizeTitle: mpReal.paSanitizeTitle, playerauctionsOfferUrl: (id) => "u/" + id,
      playerauctionsAccountRequest: async (m, path) => { const u = new URL("http://x" + path), all = lists[u.searchParams.get("listingStatus")];
        const p = Number(u.searchParams.get("pageIndex")); return { count: all.length, items: all.slice((p - 1) * 50, p * 50) }; },
      playerauctionsOffer: async (id) => { if ([...active, ...hidden].some((o) => String(o.offerId) === String(id))) return { offerId: id }; throw new Error("PlayerAuctions offer failed (code 1): Error offer state."); },
      playerauctionsUpdateOffer: async (id, patch) => { w.writes.push(["update", id, patch]); return { offerId: String(++w.next), replaced: true }; },
      playerauctionsPublish: async (o) => { w.writes.push(["publish", o.title, o]); if (publish) return publish(o); return { offerId: String(++w.next) }; },
      playerauctionsResolveGame: async (g) => game || { gameId: 1, gameName: g + " ", productType: "currency,item,account" },
      playerauctionsPickItemPath: async () => ({ itemPath: "1|2", rootItem: 1, itemId: 2 }),
    },
  };
  w.run = (o = {}) => renewPass({ deps: w.deps, ...o });
  return w;
}

test("the site's expiry time is read as Pacific time, and rubbish is not guessed", () => {
  assert.equal(parseExpiry("Jan-29-2027 07:26:24 PM").toISOString(), "2027-01-30T03:26:24.000Z");
  assert.equal(parseExpiry("Dec-31-2026 12:05:00 AM").toISOString(), "2026-12-31T08:05:00.000Z");
  for (const bad of ["", null, "2027-01-29", "Foo-29-2027 07:26:24 PM", "anF-29-2027 07:26:24 PM"]) assert.equal(parseExpiry(bad), null);
});

test("only offers about to end are renewed, unchanged except for the true stock", async () => {
  const w = world({ rows: [row(1), row(2), row(3, { autoPaused: true }), row(4)], sets: [1, 2, 3, 4].map((i) => set("s" + i)),
    active: [offer(1, 2), offer(2, 9), offer(3, 1), offer(4, 1)], stock: (r) => (r.externalId === "4" ? 0 : 7) });
  await w.run();
  assert.deepEqual(w.writes, [["update", "1", { totalUnit: 7 }]]);
  assert.equal(w.rows[0].externalId, "901");
  assert.equal(w.rows[0].url, "u/901");
  assert.equal(w.slots, 1);
});

test("a gone bundle with stock comes back on its own row with the right text", async () => {
  const w = world({ rows: [row(1, { autoPaused: true, lastError: "hidden: no account" })], sets: [set("s1")], stock: 500 });
  const out = await w.run();
  const [, , o] = w.writes[0];
  assert.equal(w.writes.length, 1);
  assert.deepEqual([o.totalUnit, o.priceUsd, o.itemsPerUnit], [200, 5, 1]);
  assert.ok(o.description.includes(claimedLine("Warframe")) && !o.description.includes(UNCLAIMED_LINE));
  const r = w.rows[0];
  assert.deepEqual([r.externalId, r.autoPaused, r.lastError, r.relistAttempts, r.status], ["901", false, "", 0, "active"]);
  assert.equal(r.description, o.description);
  assert.match(out[0].action, /put back/);
  assert.equal(w.covers, 0, "the cover file is removed");
  w.lists.Active.push(offer(901, 30));
  await w.run();
  assert.equal(w.writes.length, 1, "a second pass does nothing");
});

test("what must never come back stays down", async () => {
  const cases = {
    "no stock": { stock: 0 },
    "hidden by us": { hidden: [offer(1, 5)] },
    "cancelled by hand": { cancelled: [offer(1, 5, "t", "CancelByUser")] },
    "unclaimed-only game": { noClaim: ["Warframe"] },
    "fuzzy game match": { game: { gameId: 2, gameName: "Halo Infinite", productType: "item" } },
    "account-only game": { game: { gameId: 2, gameName: "Warframe", productType: "account" } },
    "code offer": { rows: [row(1, { accountOffer: "a1" })] },
    "no-claim stock": { rows: [row(1, { noclaimStock: true })] },
    "wrong item count": { rows: [row(1, { title: "Warframe Twitch Drops (2 Items) — A" })] },
    "no category": { sets: [set("s1", "Fortnite")] },
    "gave up": { rows: [row(1, { relistAttempts: 3 })] },
    "waiting": { rows: [row(1, { relistRetryAt: new Date(NOW + 1) })] },
    "missing set": { sets: [] },
    "same title already on the site": { active: [offer(77, 20, "Warframe Twitch Drops (1 Item) - Item 1")] },
  };
  for (const [name, c] of Object.entries(cases)) {
    const w = world({ rows: [row(1)], sets: [set("s1")], ...c });
    await w.run();
    assert.deepEqual(w.writes, [], name);
  }
});

test("the same items are never on sale twice", async () => {
  const same = { items: set("s1").items };
  const w = world({ rows: [row(1), row(2), row(3)], sets: [set("s1"), { ...set("s2"), ...same }, { ...set("s3"), ...same }], active: [offer(3, 20)] });
  await w.run();
  assert.equal(w.writes.length, 0);
  const v = world({ rows: [row(1), row(2)], sets: [set("s1"), { ...set("s2"), ...same }] });
  await v.run();
  assert.equal(v.writes.length, 1);
});

test("an offer staff removed is closed, reported once and never returns, nor do its contents", async () => {
  const w = world({ rows: [row(1), row(2)], sets: [set("s1"), { ...set("s2"), items: set("s1").items }], cancelled: [offer(1, 20, "t", "CancelByAdmin")] });
  await w.run(); await w.run();
  assert.equal(w.rows[0].status, "delisted");
  assert.ok(w.rows[0].lastError.startsWith(STAFF_MARK));
  assert.equal(w.notes.length, 1);
  assert.deepEqual(w.writes, []);
});

test("a second staff removal in a week stops putting back, but not renewing", async () => {
  const old = (id, days) => row(id, { status: "delisted", lastError: STAFF_MARK, updatedAt: new Date(NOW - days * DAY) });
  const make = (days) => world({ rows: [row(1), row(2), old(8, 1), old(9, days)], sets: ["s1", "s2", "s8", "s9"].map((s) => set(s)), active: [offer(2, 1)] });
  const w = make(6); await w.run();
  assert.deepEqual(w.writes.map((x) => x[0]), ["update"]);
  const v = make(8); await v.run();
  assert.deepEqual(v.writes.map((x) => x[0]), ["update", "publish"]);
});

test("a code offer staff removed keeps its row, so the shop does not publish it again", async () => {
  const w = world({ rows: [row(1, { accountOffer: "a1", set: null })], cancelled: [offer(1, 20, "t", "CancelByAdmin")] });
  await w.run(); await w.run();
  assert.equal(w.rows[0].status, "active");
  assert.equal(w.notes.length, 1);
});

test("eight writes a pass and ten put back a day", async () => {
  const n = Array.from({ length: 14 }, (_, i) => i + 1);
  const w = world({ rows: n.map((i) => row(i)), sets: n.map((i) => set("s" + i)) });
  const sync = () => { w.lists.Active.length = 0; for (const r of w.rows) if (Number(r.externalId) > 900) w.lists.Active.push(offer(r.externalId, 30)); };
  await w.run(); assert.equal(w.writes.length, 8); sync();
  await w.run(); assert.equal(w.writes.length, 10); sync();
  await w.run(); assert.equal(w.writes.length, 10);
});

test("too frequent: nothing was made, so stop and try again next pass; another refusal waits a day", async () => {
  const w = world({ rows: [row(1), row(2)], sets: [set("s1"), set("s2")], publish: () => { throw Object.assign(new Error("x (code 1): Operated too frequent, please try again later"), { retryable: true }); } });
  await w.run();
  assert.equal(w.writes.length, 1);
  assert.deepEqual([w.rows[0].relistAttempts, w.rows[0].relistRetryAt, w.rows[0].externalId], [0, null, "1"]);
  const v = world({ rows: [row(1), row(2)], sets: [set("s1"), set("s2")], publish: () => { throw Object.assign(new Error("x (code 1): Title format error."), { retryable: true }); } });
  await v.run(); await v.run();
  assert.equal(v.writes.length, 2, "one try each, and the first does not block the second");
  assert.equal(v.rows[0].relistAttempts, 1);
  assert.equal(+v.rows[0].relistRetryAt, NOW + DAY);
  assert.equal(v.covers, 0);
});

test("a half-read or wrong list changes nothing", async () => {
  const breakIt = (fn) => { const w = world({ rows: [row(1), row(2)], sets: [set("s1"), set("s2")], active: [offer(2, 1)] }); const real = w.deps.mp.playerauctionsAccountRequest;
    w.deps.mp.playerauctionsAccountRequest = async (m, p) => fn(await real(m, p), p); return w; };
  for (const fn of [(r) => ({ ...r, count: r.count + 1 }), () => null, (r, p) => (/Hidden/.test(p) ? { count: 1, items: [offer(2, 1)] } : r), (r, p) => (/Canceled/.test(p) ? { count: 1, items: [offer(2, 1)] } : r)]) {
    const w = breakIt(fn);
    await assert.rejects(w.run());
    assert.deepEqual(w.writes, []);
  }
});

test("an offer that still answers is not gone, and a row that changed is left alone", async () => {
  const w = world({ rows: [row(1)], sets: [set("s1")] });
  w.deps.mp.playerauctionsOffer = async () => ({ offerId: 1 });
  await w.run(); assert.deepEqual(w.writes, []);
  w.deps.mp.playerauctionsOffer = async () => { throw new Error("session refresh failed (HTTP 401)"); };
  await w.run(); assert.deepEqual(w.writes, []);
  const v = world({ rows: [row(1)], sets: [set("s1")] });
  v.deps.slot = async () => { v.rows[0].status = "delisted"; };
  await v.run(); assert.deepEqual(v.writes, []);
});

test("dry run writes nothing", async () => {
  const w = world({ rows: [row(1), row(2), row(3)], sets: [set("s1"), set("s2"), set("s3")], active: [offer(2, 1)], cancelled: [offer(3, 1, "t", "CancelByAdmin")] });
  const before = JSON.stringify(w.rows);
  assert.equal((await w.run({ dryRun: true })).length, 3);
  assert.deepEqual(w.writes, []); assert.equal(JSON.stringify(w.rows), before); assert.equal(w.notes.length, 0);
});

test("Rust gets the Steam text", () => {
  assert.match(describe(UNCLAIMED_LINE, "Rust"), /Steam/);
});
