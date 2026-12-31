process.env.CRED_SECRET ||= "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createService } = require("../utils/codeShop/service");
const { DEFAULTS, deepMerge } = require("../utils/codeShop/config");

const slot = (label) => ({ label });
const product = (id, date, over = {}) => ({ _id: id, name: "Blood Strike", status: "active", offer: "offer-" + id, proposed: { units: 8 },
  groupKeys: ["930015:tiktok-" + id], slots: [slot("1x Gold Stash Voucher")], texts: { title: `Blood Strike | Event ${date} | 1x Gold Stash Voucher` }, ...over });

async function run(products, shelf) {
  const approved = [], stamps = [];
  const find = (rows) => ({ lean: async () => rows });
  const service = createService({
    models: {
      ...Object.fromEntries(["CodeStock", "CodeShopEvent", "CodeShopConfig", "SuppliedAccount", "AccountOffer"].map((name) => [name, {}])),
      CodeProduct: { find: (q) => find(products.filter((p) => (typeof q.status === "string" ? p.status === q.status : (q.status?.$in || []).includes(p.status)) &&
        (!q._id || p._id !== q._id.$ne) && (!q["texts.title"] || p.texts.title === q["texts.title"]))) },
      MarketplaceListing: { find: () => find([]) },
    },
    stock: () => ({ shelfFor: async (offer) => shelf[offer] || 0 }),
    modules: {
      foreign: { run: async () => ({ checked: 0, held: 0 }) },
      config: { set: async () => {}, forget() {}, get: async () => deepMerge(DEFAULTS, { autoPublish: true }) },
      publisher: { problems: async () => [], approve: async (id) => { approved.push(id); return { ok: true }; } },
      events: { stamp: async (key, e) => { stamps.push([key, e.msg]); return true; }, log: async () => true },
    },
  });
  await service.runStep("autoPublish");
  return { approved, stamps };
}

test("a TikTok draft with the rewards of an offer that still has stock waits for it to sell out", async () => {
  const live = product("1", "24 Dec 2026"), draft = product("2", "2 Jan 2027", { status: "draft", offer: null });
  const held = await run([live, draft], { "offer-1": 3 });
  assert.deepEqual(held.approved, []);
  assert.match(held.stamps[0].join(" "), /dup-rewards:2 .*same rewards as "Blood Strike \| Event 24 Dec 2026/);
  assert.deepEqual((await run([live, draft], { "offer-1": 0 })).approved, ["2"], "sold out: the next batch goes on sale");
});

test("other rewards, another game and other code sources are not held back", async () => {
  const live = product("1", "24 Dec 2026"), shelf = { "offer-1": 3 };
  const other = product("2", "2 Jan 2027", { status: "draft", offer: null, slots: [slot("1x Rep Gacha Voucher")] });
  const bundle = product("3", "2 Jan 2027", { status: "draft", offer: null, slots: [slot("1x Gold Stash Voucher"), slot("5x Gold")], texts: { title: "c" } });
  const game = product("4", "2 Jan 2027", { status: "draft", offer: null, groupKeys: ["930008:tiktok-4"], texts: { title: "d" } });
  const soop = product("5", "2 Jan 2027", { status: "draft", offer: null, groupKeys: ["930015:5"], texts: { title: "e" } });
  assert.deepEqual((await run([live, other, bundle, game, soop], shelf)).approved.sort(), ["2", "3", "4", "5"]);
});
