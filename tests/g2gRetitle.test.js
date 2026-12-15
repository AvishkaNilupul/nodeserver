"use strict";
process.env.CRED_SECRET ||= "offline";
const test = require("node:test");
const assert = require("node:assert/strict");
const { retitle } = require("../utils/g2gRetitle");
const cli = require("../scripts/g2g-retitle");
const planner = require("../scripts/g2g-home-offers");

function world() {
  const rows = [], sets = [], seen = new Map(), edits = [], saved = [], reads = [];
  const flags = { g2gTitleV2: false };
  const find = (v) => ({ lean: async () => structuredClone(v) });
  function add(extra = {}) {
    const id = String(rows.length);
    const row = {
      _id: "r" + id, externalId: "G" + id, marketplace: "g2g", origin: "auto", set: "s" + id, status: "active",
      autoClaimSet: true, title: "Old " + id, units: [], note: "old", lastError: "", ...extra,
    };
    rows.push(row);
    sets.push({ _id: "s" + id, coverGame: "Rust", items: [{ name: "Sword " + id, game: "Rust" }] });
    seen.set(row.externalId, { title: row.title, status: "live", unit_price: 1, actual_qty: 3 });
    return row;
  }
  const deps = {
    settings: { getAutoFarm: () => flags },
    sleep: async () => {},
    ual: () => ({ catalogForGames: async () => new Map(), listingDescription: () => "House" }),
    MarketplaceListing: {
      find: () => find(rows),
      exists: async () => true,
      updateOne: async (q, patch, opts) => {
        saved.push({ q, patch, opts });
        return { modifiedCount: 1 };
      },
    },
    DropSet: { find: () => find(sets), findById: (id) => find(sets.find((s) => s._id === id)) },
    mp: {
      g2gGetOffer: async (id) => { reads.push(id); return { ...seen.get(id) }; },
      g2gUpdateOffer: async (id, body) => { edits.push({ id, body }); Object.assign(seen.get(id), body); },
    },
  };
  return { deps, flags, add, reads, seen, edits, saved };
}

test("preview includes every G2G row, reasons for protected rows, no writes or credentials", async () => {
  const w = world();
  w.add();
  for (const fields of [{ origin: "manual" }, { rentFarm: true }, { bulkOfferId: "x" }, { accountOffer: "id" },
    { set: null }, { lastError: "evergreen: rewriting" }, { lastError: "copy: changing" }, { lastError: "evergreen: STOPPED" }])
    w.add(fields);
  const r = w.add();
  w.seen.get(r.externalId).title = "by hand";
  const data = await retitle({ deps: w.deps });
  assert.equal(data.dryRun, true);
  assert.equal(data.results[0].oldTitle, "Old 0");
  assert.match(data.results[0].newTitle, /^Twitch Drops/);
  assert.deepEqual(data.results.slice(1).map((x) => x.skipped), ["manual or unknown origin", "rent-farm",
    "bulk pack", "account listing", "no set", "marked", "marked", "STOPPED", "hand-edited"]);
  assert.deepEqual(w.reads, ["G0", "G9"]);
  assert.deepEqual(w.edits, []);
  assert.deepEqual(w.saved, []);
  await assert.rejects(retitle({ deps: w.deps, apply: true }), /off/);
});

test("retitle changes only title through server client and local CAS, defaults to five writes", async () => {
  const w = world();
  w.flags.g2gTitleV2 = true;
  for (let i = 0; i < 7; i++) w.add();
  const data = await retitle({ deps: w.deps, apply: true });
  assert.equal(w.edits.length, 5);
  assert.equal(data.attempts, 5);
  assert.equal(data.results[5].skipped, "run limit");
  assert.equal(w.saved.length, 5);
  for (let i = 0; i < 5; i++) {
    const { q, patch, opts } = w.saved[i];
    assert.equal(q._id, "r" + i);
    assert.equal(q.title, "Old " + i);
    assert.equal(q.origin, "auto");
    assert.deepEqual(patch, { $set: { title: data.results[i].newTitle } });
    assert.deepEqual(opts, { timestamps: false });
    assert.deepEqual(w.edits[i].body, patch.$set);
    assert.equal(w.reads.filter((id) => id === q.externalId).length, 3);
  }
});

test("even an unanswered PUT is read back, mismatches consume the limit and leave the row alone", async () => {
  const w = world();
  w.flags.g2gTitleV2 = true;
  w.add();
  w.add();
  w.deps.mp.g2gUpdateOffer = async () => { throw Error("timeout"); };
  const data = await retitle({ deps: w.deps, apply: true, limit: 1 });
  assert.equal(data.attempts, 1);
  assert.match(data.results[0].error, /mismatch/);
  assert.equal(data.results[0].actual, "Old 0");
  assert.equal(data.results[0].writeError, "timeout");
  assert.equal(data.results[1].skipped, "run limit");
  assert.deepEqual(w.saved, []);
});

test("a fresh manual edit or concurrent row change cancels apply", async () => {
  const w = world();
  w.flags.g2gTitleV2 = true;
  w.add();
  w.add();
  w.deps.MarketplaceListing.exists = async () => false;
  const get = w.deps.mp.g2gGetOffer;
  w.deps.mp.g2gGetOffer = async (id) => id === "G0" && w.reads.length === 1 ?
    { status: "live", title: "mine" } : get(id);
  const result = await retitle({ deps: w.deps, apply: true });
  assert.deepEqual(result.results.map((r) => r.skipped), ["hand-edited", "row changed"]);
  assert.deepEqual(w.edits, []);
});

test("CLI defaults to read only, explicit apply carries only the operation and count", async () => {
  const requests = [];
  const request = async (...args) => { requests.push(args); return { results: [] }; };
  await cli.main([], request);
  await cli.main(["--apply", "--limit=2"], request);
  await planner.main([], request, () => {});
  assert.deepEqual(requests, [["retitle", undefined], ["retitle", { apply: true, limit: 2 }], ["home-offers"]]);
  await assert.rejects(planner.main(["--apply"], request));
  await assert.rejects(cli.main(["--apply", "--limit=0"], request));
  await assert.rejects(cli.main(["--apply", "--limit=no"], request));
  assert.equal(requests.length, 3);
});

test("server registers superadmin-only previews and an explicit retitle POST", async () => {
  const { requireSuperadmin } = require("../middleware/auth");
  const router = require("../routes/marketplaceRoutes");
  const routes = router.stack.map((l) => l.route).filter((r) =>
    ["/marketplaces/g2g/home-offers", "/marketplaces/g2g/retitle"].includes(r?.path));
  assert.equal(routes.length, 3);
  for (const route of routes) assert.equal(route.stack[0].handle, requireSuperadmin);
  const post = routes.find((r) => r.methods.post);
  assert.equal(post.path, "/marketplaces/g2g/retitle");
  const res = { status(n) { this.code = n; return this; }, json() {} };
  await post.stack[1].handle({ method: "POST", body: { apply: "true", limit: 5 } }, res);
  assert.equal(res.code, 400);
});

test("preview skips delisted rows without reading G2G for them", async () => {
  const w = world();
  w.add();
  w.add({ status: "delisted" });
  const data = await retitle({ deps: w.deps });
  assert.equal(data.results[1].skipped, "delisted — titled when reopened");
  assert.deepEqual(w.reads, ["G0"]);
});

test("memoReads shares one delisted-list read across a preview and never caches a failure", async () => {
  const { memoReads } = require("../utils/g2gHomeOffers");
  const eg = require("../utils/g2gEvergreen");
  let lists = 0;
  let fail = true;
  const base = {
    mp: {
      G2G_STATUS: { DELISTED: "delisted" },
      g2gGetOffer: async () => { throw Object.assign(new Error("not found"), { status: 404 }); },
      g2gListOffers: async () => {
        lists++;
        if (fail) { fail = false; throw new Error("blip"); }
        return [{ offerId: "G1", title: "One", unitPrice: 1 }, { offerId: "G2", title: "Two", unitPrice: 2 }];
      },
    },
  };
  const d = memoReads(base);
  assert.equal(d.mp.G2G_STATUS.DELISTED, "delisted");
  assert.match((await eg.offerOnG2g(d, "G1")).status, /unreadable/);
  assert.equal((await eg.offerOnG2g(d, "G1")).status, "delisted");
  assert.equal((await eg.offerOnG2g(d, "G2")).title, "Two");
  assert.equal(lists, 2);
  assert.equal(memoReads({}).mp, undefined);
});

test("only archive rows and copier copies are retitled; owner stock and auto-lister listings are not", async () => {
  const w = world();
  w.add();
  w.add({ autoClaimSet: false, noclaimStock: false, note: "Owner 2026-11-08: finite stock, fixed USD 2.00" });
  w.add({ autoClaimSet: false, note: "auto-farm: 4 account(s), chat auto-delivery" });
  w.add({ autoClaimSet: false, noclaimStock: true, note: "no-claim auto-delivery — auto-farm copy" });
  const data = await retitle({ deps: w.deps });
  assert.deepEqual(data.results.map((x) => x.skipped || "title"),
    ["title", "not an archive or copier offer", "not an archive or copier offer", "title"]);
  assert.deepEqual(w.reads, ["G0", "G3"]);
});
