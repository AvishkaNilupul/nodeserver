// Owner request 2026-12-23: take every account out of the (switched-off) Plati
// products and put the unsold ones back in our stock.
//
// Digiseller cannot list a product's content, but content/delete/all answers how
// many UNDELIVERED units it removed. A product that never sold anything
// (cnt_sell 0, read fresh from the seller's goods list) and gives back exactly
// the units it held proves every account we ever put in it is unsold.
//
// Order: back up -> clear products -> only then release (account, set,
// "digiseller") reservations, and only for sets whose stocked products were ALL
// cleared in full. Everything with any sign of a sale stays reserved.
//
// Input: <dir>/state.json { hold: { productId: reason } } — products never touched.
// Dry run by default. Run ON PROD from the repo root:
//   node scripts/empty-plati-products.js <dir> [--apply]
// STAGED_MP=<file> runs a not-yet-deployed utils/marketplaces.js at its live path.
const path = require("path");
const root = process.env.APP_ROOT || path.join(__dirname, "..");
process.chdir(root);
const req = (m) => require(require.resolve(m, { paths: [root] }));
req("dotenv").config({ quiet: true });
const fs = require("fs");
const Module = require("module");
const mongoose = req("mongoose");
const axios = req("axios");
const config = req("./config/config");
if (process.env.STAGED_MP) {
  const live = path.join(root, "utils/marketplaces.js");
  const m = new Module(live, module);
  m.filename = live;
  m.paths = Module._nodeModulePaths(path.dirname(live));
  m._compile(fs.readFileSync(process.env.STAGED_MP, "utf8"), live);
  m.loaded = true;
  require.cache[live] = m;
}
const mp = req("./utils/marketplaces");
const { isRealSale } = req("./utils/marketClaimTags");
const { releaseSetForAccounts } = req("./utils/dropReservation");
const DIR = process.argv[2];
const APPLY = process.argv.includes("--apply");
// --limit N: trial run, clears N products and releases nothing.
const LIMIT = process.argv.includes("--limit") ? Number(process.argv[process.argv.indexOf("--limit") + 1]) : 0;
const TAG = "digiseller";
const PACE_MS = 2100; // Digiseller trips "seller-limit" near 60 calls a minute
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const split = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);

async function goodsList() {
  // Digiseller shuffles products with equal sales between pages, so one read
  // repeats some and misses others (seen 2026-12-23: 415-497 unique of 581).
  // Merge reads until the unique count reaches the row count.
  const goods = new Map();
  let rows = 0;
  const id = axios.interceptors.response.use((r) => {
    if (r.data && Array.isArray(r.data.rows)) for (const g of r.data.rows) { rows++; goods.set(String(g.id_goods), g); }
    return r;
  });
  try {
    for (let i = 0; i < 8; i++) {
      rows = 0;
      const v = await mp.digisellerProductVisible("0");
      if (v !== null && rows && goods.size >= rows) return goods;
      await wait(6000);
    }
  } finally {
    axios.interceptors.response.eject(id);
  }
  throw new Error("could not read the whole Plati goods list");
}

(async () => {
  if (!DIR) throw new Error("give the work directory");
  const hold = JSON.parse(fs.readFileSync(path.join(DIR, "state.json"))).hold || {};
  await mongoose.connect(config.MONGO_URI);
  const db = mongoose.connection.db;
  const C = (n) => db.collection(n);
  const O = (x) => new mongoose.Types.ObjectId(x);
  // A product that once gave back fewer units than it held is never proof of
  // anything again, even though it reads as empty on the next run.
  const notFull = new Set();
  for (const f of fs.readdirSync(DIR).filter((x) => /^cleared_.*\.log$/.test(x)))
    for (const l of fs.readFileSync(path.join(DIR, f), "utf8").split("\n")) if (/NOT FULL/.test(l)) notFull.add(l.split(" ")[0]);
  const goods = await goodsList();
  const stock = (g) => Number(g.num_in_stock) || 0;
  if ([...goods.values()].some((g) => Number(g.visible) > 0)) throw new Error("a Plati product is on sale — stop");
  let todo = [...goods.keys()].filter((id) => stock(goods.get(id)) > 0 && !hold[id]);
  if (LIMIT) todo = todo.slice(0, LIMIT);
  const kept = [...goods.keys()].filter((id) => stock(goods.get(id)) > 0 && hold[id]);
  log(`${APPLY ? "APPLY" : "DRY RUN"}: ${goods.size} products, none on sale; clear ${todo.length} (${todo.reduce((n, id) => n + stock(goods.get(id)), 0)} units); keep ${kept.length} (${kept.reduce((n, id) => n + stock(goods.get(id)), 0)} units)`);

  async function plan(cleared) {
    const rows = await C("marketplacelistings").find({ marketplace: TAG }).toArray();
    const bySet = new Map();
    for (const r of rows) (bySet.get(String(r.set)) || bySet.set(String(r.set), []).get(String(r.set))).push(r);
    const drops = await C("droplogs").find({ soldToUsername: TAG, soldAt: { $ne: null } }, { projection: { account: 1, soldAt: 1, soldToUsername: 1, soldToAdminId: 1, soldSetId: 1, soldBulkOrderId: 1 } }).toArray();
    const pairs = new Map();
    for (const d of drops) pairs.set(String(d.account) + "|" + String(d.soldSetId || ""), 1);
    const ids = [...new Set(drops.map((d) => String(d.account)))];
    const acc = new Map((await C("botaccounts").find({ _id: { $in: ids.map(O) } }, { projection: { login: 1 } }).toArray()).map((a) => [String(a._id), String(a.login || "").toLowerCase()]));
    const manual = new Set((await C("availableaccounts").find({ usernameLower: { $in: [...acc.values()] }, manualSold: true }, { projection: { usernameLower: 1 } }).toArray()).map((a) => a.usernameLower));
    const real = new Set();
    for (const d of await C("droplogs").aggregate([{ $match: { account: { $in: ids.map(O) }, soldAt: { $ne: null } } }, { $group: { _id: { a: "$account", t: "$soldToUsername" } } }]).toArray()) if (isRealSale(d._id.t)) real.add(String(d._id.a));
    const live = new Set();
    const delivered = new Set();
    for (const r of await C("marketplacelistings").find({ marketplace: { $ne: TAG } }, { projection: { set: 1, status: 1, accountId: 1, units: 1 } }).toArray()) {
      for (const u of r.units || []) {
        if (!u.accountId) continue;
        if (u.deliveredAt) delivered.add(String(u.accountId));
        else if (r.status === "active") live.add(r.set + "|" + u.accountId);
      }
      if (r.status === "active") for (const a of split(r.accountId)) live.add(r.set + "|" + a);
    }
    const why = {};
    const release = [];
    for (const k of pairs.keys()) {
      const [a, s] = k.split("|");
      const rs = bySet.get(s) || [];
      let h = "";
      if (!rs.length) h = "set has no Plati row";
      else if (rs.some((r) => !goods.has(String(r.externalId)))) h = "product no longer on Plati";
      else if (rs.some((r) => Number(goods.get(String(r.externalId)).cnt_sell) > 0)) h = "a product of this set had a sale";
      else if (rs.some((r) => notFull.has(String(r.externalId)))) h = "product gave back fewer units than it held";
      else if (rs.some((r) => stock(goods.get(String(r.externalId))) > 0 && !cleared.has(String(r.externalId)))) h = "product not cleared in full";
      else if (rs.some((r) => (r.units || []).some((u) => String(u.accountId) === a && u.deliveredAt))) h = "unit marked delivered";
      else if (!acc.has(a)) h = "account row missing";
      else if (real.has(a)) h = "account handed to a real buyer";
      else if (manual.has(acc.get(a))) h = "marked sold by hand";
      else if (delivered.has(a)) h = "account delivered on another market";
      else if (live.has(s + "|" + a)) h = "same set live on another market";
      if (h) why[h] = (why[h] || 0) + 1;
      else release.push([a, s]);
    }
    return { rows, drops, release, why };
  }

  const first = await plan(new Set(todo));
  log("would release", first.release.length, "account/set pairs; held", JSON.stringify(first.why));
  if (!APPLY) return mongoose.disconnect();

  const ts = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  fs.writeFileSync(path.join(DIR, `before_${ts}.json`), JSON.stringify({ goods: [...goods.values()].map((g) => ({ id: g.id_goods, name: g.name_goods, stock: stock(g), sold: g.cnt_sell })), rows: first.rows, reservations: first.drops }), { mode: 0o600 });
  const cleared = new Set();
  const failures = [];
  let units = 0;
  let streak = 0;
  for (const [i, id] of todo.entries()) {
    const want = stock(goods.get(id));
    for (let attempt = 0; ; attempt++) {
      try {
        const { deleted } = await mp.digisellerClearContent(id);
        units += deleted;
        if (deleted === want) cleared.add(id);
        else failures.push({ id, why: `deleted ${deleted} of ${want}` });
        streak = 0;
        break;
      } catch (e) {
        const why = String((e && e.message) || e).replace(/token=[^&\s]+/g, "token=…").slice(0, 200);
        if (attempt < 4 && /seller-limit|requests per minute|\b429\b|too many/i.test(why)) { await wait(65000); continue; }
        failures.push({ id, why });
        streak++;
        break;
      }
    }
    if (!cleared.has(id)) notFull.add(id);
    fs.appendFileSync(path.join(DIR, `cleared_${ts}.log`), `${id} want ${want} ${cleared.has(id) ? "ok" : "NOT FULL"}\n`);
    if (streak >= 5) { log("STOP: 5 failures in a row"); break; }
    if ((i + 1) % 25 === 0) log(`${i + 1}/${todo.length} products, ${units} units removed, ${failures.length} not full`);
    await wait(PACE_MS);
  }
  if (LIMIT) { log("TRIAL DONE", JSON.stringify({ products: cleared.size, units, failures })); return mongoose.disconnect(); }
  // Re-plan from fresh data: sales or listings may have moved meanwhile.
  const now = await plan(cleared);
  const sets = new Map();
  for (const [a, s] of now.release) (sets.get(s) || sets.set(s, []).get(s)).push(a);
  let released = 0;
  for (const [s, accounts] of sets) { await releaseSetForAccounts(accounts, s, TAG); released += accounts.length; }
  const out = { products: cleared.size, units, failures, released, held: now.why };
  fs.writeFileSync(path.join(DIR, `result_${ts}.json`), JSON.stringify({ ...out, pairs: now.release }), { mode: 0o600 });
  req("./utils/systemLog").logEvent({ category: "listings", action: "plati_emptied", actor: "claude (owner 2026-12-23)", count: released, detail: `Plati products emptied: ${cleared.size}, ${units} units removed, ${released} account/set reservations back in stock. Undo data in ${DIR}` });
  await wait(1500);
  log("DONE", JSON.stringify({ ...out, failures: failures.slice(0, 10), failed: failures.length }));
  await mongoose.disconnect();
})().catch((e) => { console.error("FATAL", String((e && e.stack) || e).replace(/token=[^&\s]+/g, "token=…").slice(0, 600)); process.exit(1); });
