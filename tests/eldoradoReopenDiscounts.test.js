// A sold-out Eldorado offer is reopened with the stock that came back. Its
// quantity-discount tiers may be larger than that stock, and Eldorado then
// refuses the whole edit: HTTP 400, "Invalid discount quantity of: 3. It must be
// greater than 1 and less or equal to 1." (live log, 2026-12) — so the offer
// stayed Closed while the farm held accounts for it.
// The real connector and the real rotation against one in-memory offer that
// enforces Eldorado's rule. No database and no network.
//
// Run: node --test tests/eldoradoReopenDiscounts.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const endpoint = "/api/v1/item-management/me/offers/fixture";
const env = { id: "11", name: "Game", value: "Other" };
const TIERS = [
  { quantity: 3, percentage: 5 },
  { quantity: 5, percentage: 10 },
  { quantity: 10, percentage: 15 },
];
const sizes = (o) => o.volumeDiscounts.map((t) => t.quantity);

function connector(fields = {}) {
  const box = {
    offer: {
      id: "fixture", offerState: "Closed", offerTitle: "Rust Twitch Drops",
      tradeEnvironmentValues: [env], pricePerUnit: { amount: 0.99, currency: "USD" },
      quantity: 0, minQuantity: 1, volumeDiscounts: TIERS, description: "old", ...fields,
    },
    puts: 0,
  };
  async function request({ method, url, data }) {
    const path = new URL(url).pathname;
    if (method === "GET" && path === endpoint) return { headers: {}, data: { offer: box.offer } };
    if (method === "POST" && path === endpoint + "/resume") {
      box.offer = { ...box.offer, offerState: "Active" };
      return { headers: {}, data: {} };
    }
    assert.equal(method + " " + path, "PUT " + endpoint);
    box.puts++;
    const { pricing, ...details } = data.details;
    const bad = pricing.volumeDiscounts.find((t) => !(t.quantity > 1 && t.quantity <= pricing.quantity));
    if (bad) {
      const message =
        "Invalid discount quantity of: " + bad.quantity +
        ". It must be greater than 1 and less or equal to " + pricing.quantity + ".";
      throw Object.assign(new Error(message), { response: { status: 400, headers: {}, data: { messages: [message] } } });
    }
    box.offer = { ...box.offer, ...details, ...pricing };
    return { headers: {}, data: box.offer };
  }
  const entry = require.resolve("../utils/marketplaces");
  const stubs = {
    [require.resolve("axios")]: request,
    [require.resolve("../utils/secretBox")]: { decrypt: (v) => v },
    [require.resolve("../utils/settings")]: {
      loadSettings: () => ({ marketplaces: { eldorado: { cookie: "fixture=offline" } } }),
    },
  };
  const saved = [entry, ...Object.keys(stubs)].map((p) => [p, require.cache[p]]);
  try {
    delete require.cache[entry];
    for (const [id, exports] of Object.entries(stubs)) {
      require.cache[id] = { id, filename: id, loaded: true, exports };
    }
    box.mp = require(entry);
  } finally {
    for (const [p, previous] of saved) {
      if (previous) require.cache[p] = previous;
      else delete require.cache[p];
    }
  }
  return box;
}

test("reopening with less stock than a discount tier drops only the tiers out of reach", async () => {
  for (const [stock, kept] of [[1, []], [3, [3]], [4, [3]], [5, [3, 5]], [40, [3, 5, 10]]]) {
    const box = connector();
    const after = await box.mp.eldoradoUpdateOffer("fixture", { quantity: stock });
    assert.equal(after.quantity, stock);
    assert.deepEqual(sizes(after), kept, "stock " + stock);
    assert.equal(after.pricePerUnit.amount, 0.99);
    assert.equal(box.puts, 1);
  }
});

test("an edit that does not set the quantity sends the tiers unchanged", async () => {
  const box = connector({ offerState: "Active", quantity: 12 });
  const after = await box.mp.eldoradoUpdateOffer("fixture", { title: "Rust Drops" });
  assert.equal(after.quantity, 12);
  assert.deepEqual(after.volumeDiscounts, TIERS);
});

test("tiers the caller asked for are sent as asked, so a wrong one is still refused", async () => {
  const box = connector({ offerState: "Active", quantity: 12 });
  await assert.rejects(
    box.mp.eldoradoUpdateOffer("fixture", { quantity: 4, volumeDiscounts: TIERS }),
    /Invalid discount quantity of: 5/,
  );
  assert.equal(box.offer.quantity, 12);
});

test("rotating a sold-out offer to a new bundle keeps every discount its stock can reach", async () => {
  const box = connector();
  const { rotateRow } = require("../utils/noclaimOfferRotation");
  const row = { _id: "row", externalId: "fixture", set: "old", status: "active", autoPaused: true };
  const writes = [];
  const d = {
    mp: box.mp,
    ncs: { stockForListing: async () => 6, requiredDropsForSet: () => [] },
    MarketplaceListing: {
      updateOne: async (q, u) => (writes.push(u.$set), { modifiedCount: 1 }),
      findById: () => ({ lean: async () => ({ ...row, set: "new" }) }),
    },
  };
  const out = await rotateRow(d, row, {
    now: Date.now(), title: "Rust Round 56 Twitch Drops", description: "new", set: { _id: "new" },
  });
  assert.deepEqual(out, { rotated: true, stock: 6 });
  assert.equal(box.offer.offerState, "Active");
  assert.equal(box.offer.quantity, 6);
  assert.deepEqual(sizes(box.offer), [3, 5]);
  assert.equal(writes.at(-1).autoPaused, false);
});
