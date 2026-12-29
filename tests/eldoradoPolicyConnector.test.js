// Run the actual item connector against a single in-memory Eldorado offer.
const test = require("node:test");
const assert = require("node:assert/strict");

const heading = "BEFORE BUYING & REFUND POLICY";
const endpoint = "/api/v1/item-management/me/offers";
const env = { id: "11", name: "Game", value: "Other" };

function seller(description = "", fields = {}) {
  let offer = {
    id: "fixture",
    offerState: "Active",
    offerTitle: "Rust Twitch Drops",
    tradeEnvironmentValues: [env],
    pricePerUnit: { amount: 2, currency: "USD" },
    quantity: 10,
    minQuantity: 1,
    volumeDiscounts: [{ quantity: 3, percentage: 5 }],
    description,
    ...fields,
  };
  async function request({ method, url, data }) {
    const path = new URL(url).pathname;
    if (method === "GET" && path === "/api/library/235/CustomItem") {
      return { headers: {}, data: { tradeEnvironments: [env] } };
    }
    if (method === "POST" && path === "/api/files/me/Offer") {
      data.resume();
      return { headers: {}, data: { localPaths: ["coverLarge.png"] } };
    }
    if (method === "GET" && path === endpoint + "/fixture") {
      return { headers: {}, data: { offer } };
    }
    assert.ok(
      (method === "POST" && path === endpoint) ||
        (method === "PUT" && path === endpoint + "/fixture"),
      method + " " + path,
    );
    const { pricing, ...details } = data.details;
    offer = { ...offer, ...details, ...pricing };
    return { headers: {}, data: offer };
  }

  // Replace dependencies only during synchronous module load. No settings
  // file or HTTP adapter is ever opened, even if an assertion fails.
  const entry = require.resolve("../utils/marketplaces");
  const stubs = {
    [require.resolve("axios")]: request,
    [require.resolve("../utils/secretBox")]: { decrypt: (v) => v },
    [require.resolve("../utils/settings")]: {
      loadSettings: () => ({ marketplaces: { eldorado: { cookie: "fixture=offline" } } }),
    },
  };
  const saved = [entry, ...Object.keys(stubs)].map((path) => [path, require.cache[path]]);
  try {
    delete require.cache[entry];
    for (const [id, exports] of Object.entries(stubs)) {
      require.cache[id] = { id, filename: id, loaded: true, exports };
    }
    const mp = require(entry);
    return {
      async publish(title, text, purchaseKind) {
        const made = await mp.eldoradoPublish({
          title, description: text, purchaseKind, coverImagePath: module.filename, priceUsd: 2,
        });
        assert.equal(made.description, offer.description);
        return offer.description;
      },
      edit: (patch) => mp.eldoradoUpdateOffer(offer.id, patch),
    };
  } finally {
    for (const [path, previous] of saved) {
      if (previous) require.cache[path] = previous;
      else delete require.cache[path];
    }
  }
}

test("Eldorado publishes Twitch linking and proof guidance and keeps one copy after edits", async () => {
  const shop = seller();
  const published = await shop.publish("Rust Twitch Drops", "One Twitch account with a Rust hoodie.");
  assert.ok(published.startsWith(heading));
  assert.match(published, /link/i);
  assert.match(published, /cooldown/i);
  assert.match(published, /prior redemption/i);
  assert.match(published, /screenshot/i);
  assert.match(published, /video|record/i);
  assert.match(published, /Rust hoodie/);
  const edited = await shop.edit({ description: "One Twitch account with a Rust mask." });
  assert.ok(edited.description.startsWith(heading));
  assert.match(edited.description, /Rust mask/);
  assert.doesNotMatch(edited.description, /Rust hoodie/);
  const again = await shop.edit({ description: edited.description });
  assert.equal(again.description, edited.description);
  assert.equal(again.description.split(heading).length, 2);
});

test("Overwatch redeem codes get Battle.net terms without Twitch linking instructions", async () => {
  const text = await seller().publish(
    "Overwatch 2 | 2 Codes Bundle",
    "Overwatch 2 - 2 redeem codes\n\nYOU RECEIVE 2 UNUSED REDEEM CODES\n- Spray\n- Name Card",
  );
  assert.ok(text.startsWith(heading));
  assert.match(text, /Battle\.net/i);
  assert.match(text, /screenshot/i);
  assert.match(text, /record|video/i);
  assert.doesNotMatch(text, /Twitch/i);
  assert.ok(text.endsWith("- Spray\n- Name Card"));
});

test("stock and price edits retain active offers' entire original copy without adding policy", async () => {
  const description = "Rust Twitch Drops\n".padEnd(1995, ".") + "FINAL";
  const shop = seller(description);
  const restocked = await shop.edit({ quantity: 7 });
  assert.equal(restocked.quantity, 7);
  assert.equal(restocked.description, description);
  const repriced = await shop.edit({ priceUsd: 3 });
  assert.equal(repriced.pricePerUnit.amount, 3);
  assert.equal(repriced.quantity, 7);
  assert.deepEqual(repriced.volumeDiscounts, [{ quantity: 3, percentage: 5 }]);
  assert.equal(repriced.description, description);
});

test("sparse manual copy uses the supplied product type on create and edit", async () => {
  const shop = seller();
  const text = await shop.publish("Hoodie", "One reward", "drops");
  assert.match(text, /link a new Twitch account/i);
  const updated = await shop.edit({ title: "Overwatch 2", description: "One spray", purchaseKind: "code" });
  assert.match(updated.description, /Battle\.net/i);
  assert.doesNotMatch(updated.description, /Twitch/i);
});

test("a sold-out offer receives terms on restock while its original rewards stay intact", async () => {
  const shop = seller("Rust hoodie", { offerState: "Closed", quantity: 0, volumeDiscounts: [] });
  const restored = await shop.edit({ quantity: 4 });
  assert.equal(restored.quantity, 4);
  assert.ok(restored.description.startsWith(heading));
  assert.ok(restored.description.endsWith("Rust hoodie"));
});

test("a sale or a manual rewrite between the seller list and the edit cancels a background write", async () => {
  const shop = seller("Original", { gameId: "235", category: "CustomItem" });
  const expected = {
    id: "fixture", gameId: "235", category: "CustomItem", offerTitle: "Rust Twitch Drops",
    offerState: "Active", description: "Original", quantity: 10,
  };
  for (const changed of [{ quantity: 11 }, { description: "Older" }, { offerState: "Paused" }]) {
    await assert.rejects(
      shop.edit({ description: "Rewritten", expectedOffer: { ...expected, ...changed } }),
      /listing changed/,
    );
  }
  const result = await shop.edit({ description: "Original", expectedOffer: expected });
  assert.match(result.description, /^BEFORE BUYING & REFUND POLICY/);
  assert.equal(result.quantity, 10);
});
