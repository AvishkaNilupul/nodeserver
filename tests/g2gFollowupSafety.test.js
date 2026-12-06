const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
async function harness(extra, fn) {
  const file = require.resolve("../utils/g2gFulfiller"),
    original = Module._load;
  const base = {
    "../models/MarketplaceListing": { findOne: async () => null },
    "./settings": {
      getAutoFarm: () => ({ g2gAutoDeliver: true, g2gDeliverDryRun: false }),
      getAccountListingSettings: () => ({ enabled: true, autoDeliver: true }),
    },
    "./marketplaces": {},
    "./g2gChat": { MAX_MESSAGE_CHARS: 5000 },
    "./eldoradoFulfiller": {
      eldoradoDeliveryCode: (l, p) =>
        `Login: ${l}\nPassword: ${p}\n${"guide ".repeat(160)}`,
    },
    "./g2gFarmService": {},
    "./epicG2g": { proofFor: async () => null },
    "./systemLog": { logEvent: async () => {} },
    "./rentedAccounts": {
      rentedIndex: async () => ({}),
      isRented: () => false,
      rentedAccountIds: async () => new Set(),
    },
    "./dropReservation": { liveUnits: async (rows) => rows },
    "./telegram": { sendTelegram: async () => {} },
    "../models/FarmServiceOrder": {
      findOne: () => ({ lean: async () => null }),
    },
    ...extra,
  };
  const map = new Map(
    Object.entries(base).map(([k, v]) => [
      Module._resolveFilename(k, {
        ...module,
        filename: file,
        paths: module.paths,
      }),
      v,
    ]),
  );
  Module._load = function (request, parent) {
    let p;
    try {
      p = Module._resolveFilename(request, parent);
    } catch {}
    return map.has(p) ? map.get(p) : original.apply(this, arguments);
  };
  delete require.cache[file];
  try {
    return await fn(require(file));
  } finally {
    Module._load = original;
    delete require.cache[file];
  }
}
function row(units) {
  return {
    _id: "listing",
    externalId: "offer",
    units,
    markModified() {},
    saves: 0,
    async save() {
      this.saves++;
    },
  };
}
const order = {
  orderItemId: "order-1",
  offerId: "offer",
  buyerId: "buyer",
  purchasedQty: 7,
  deliveredQty: 0,
  status: "preparing",
};
const units = () =>
  Array.from({ length: 7 }, (_, i) => ({
    login: "account" + i,
    accountId: "id" + i,
    orderId: order.orderItemId,
    messagedAt: i < 2 ? new Date() : null,
  }));
test("retry reads only five outstanding passwords and confirms once after sending original ordinals 3 through 7", async () => {
  const l = row(units()),
    read = [],
    sent = [],
    confirmed = [];
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "../models/BotAccount": {
        findById: (id) => ({
          lean: async () => {
            read.push(id);
            if (["id0", "id1"].includes(id)) throw Error("already handed over");
            return { credPassword: "pw" };
          },
        }),
      },
      "./secretBox": { decrypt: (x) => x },
      "./g2gChat": {
        canSend: () => true,
        sendToBuyer: async (_b, text) => sent.push(text),
      },
      "./marketplaces": {
        g2gStartDeliver: async () => {},
        g2gMarkDelivering: async () => {},
        g2gSetDeliveredQty: async (...args) => confirmed.push(args),
      },
    },
    async (g) => {
      const r = await g.deliverOrder(order, { dryRun: false });
      assert.equal(r.delivered, 7);
    },
  );
  assert.deepEqual(read, ["id2", "id3", "id4", "id5", "id6"]);
  assert.equal(sent.length, 5);
  assert.ok(sent[0].includes("ACCOUNT 3 of 7"));
  assert.ok(sent[4].includes("ACCOUNT 7 of 7"));
  assert.equal(confirmed.length, 1);
  assert.ok(l.units.every((u) => u.messagedAt));
});
test("a seven-account first attempt that drops after two sends prepares only five bounded operator payloads", async () => {
  const l = row(units().map((u) => ({ ...u, orderId: "", messagedAt: null }))),
    sent = [],
    alerts = [];
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "../models/BotAccount": {
        findById: () => ({ lean: async () => ({ credPassword: "pw" }) }),
      },
      "./secretBox": { decrypt: (x) => x },
      "./telegram": { sendTelegram: async (text) => alerts.push(text) },
      "./g2gChat": {
        canSend: () => true,
        sendToBuyer: async (_b, text) => {
          if (sent.length === 2) {
            const e = Error("unverified");
            e.__g2gChatDropped = true;
            throw e;
          }
          sent.push(text);
        },
      },
      "./marketplaces": {
        g2gStartDeliver: async () => {},
        g2gMarkDelivering: async () => {},
        g2gSetDeliveredQty: async () => {
          throw Error("must not confirm partial");
        },
      },
    },
    async (g) => {
      const r = await g.deliverOrder(order, { dryRun: false });
      assert.equal(r.pending, 5);
    },
  );
  assert.equal(sent.length, 2);
  assert.equal(alerts.length, 5);
  for (const text of alerts) {
    assert.ok(text.length <= 4096);
    assert.ok(!text.includes("Login: account0"));
    assert.ok(!text.includes("Login: account1"));
    assert.ok(text.includes("5 of 7"));
  }
  assert.ok(alerts[0].includes("ACCOUNT 3 of 7"));
  assert.ok(alerts[4].includes("ACCOUNT 7 of 7"));
});
test("pre-reserved units exclude a rental by both normalized login and account identity", async () => {
  const l = row([
    { login: "held", accountId: "one" },
    { login: "renamed", accountId: "two" },
    { login: "free", accountId: "three" },
  ]);
  await harness(
    {
      "./rentedAccounts": {
        rentedIndex: async () => ({}),
        isRented: (_idx, u) => u.login === "held",
        rentedAccountIds: async () => new Set(["two"]),
      },
    },
    async (g) => {
      assert.equal(await g.realStockFor(l), 1);
      const picked = await g.pickStock(
        l,
        { purchasedQty: 1 },
        { dryRun: true },
      );
      assert.equal(picked.picked[0].login, "free");
    },
  );
});
test("a failed archive lookup remains unknown and a rental lookup failure refuses reserved stock", async () => {
  await harness(
    {
      "../models/DropSet": {
        findById: () => ({ lean: async () => ({ _id: "set" }) }),
      },
      "../routes/shopRoutes": {
        availableAccountsForSet: async () => {
          throw Error("stock unavailable");
        },
      },
    },
    async (g) => {
      await assert.rejects(
        g.realStockFor({ autoClaimSet: true, set: "set" }),
        /stock unavailable/,
      );
    },
  );
  await harness(
    {
      "./rentedAccounts": {
        rentedIndex: async () => {
          throw Error("rental unavailable");
        },
      },
    },
    async (g) => {
      await assert.rejects(
        g.realStockFor(row([{ login: "held", accountId: "one" }])),
        /rental unavailable/,
      );
    },
  );
});
test("proof sweep continues from empty Delivering to cursor-paged Completed and skips orders without handover evidence", async () => {
  const l = row([
      { orderId: "ours", messagedAt: new Date(), deliveredAt: new Date() },
    ]),
    uploads = [],
    requested = [];
  const entry = (id) => ({
    orderItemId: id,
    purchasedQty: 1,
    deliveredQty: 1,
    status: "completed",
  });
  await harness(
    {
      "../models/MarketplaceListing": {
        findOne: async (q) => (q["units.orderId"] === "ours" ? l : null),
      },
      "./marketplaces": {
        g2gOrders: async (opts) => {
          requested.push(opts);
          const a =
            opts.status === "delivering"
              ? []
              : opts.nextKey
                ? [entry("unknown")]
                : [entry("ours")];
          if (opts.status === "completed" && !opts.nextKey)
            Object.defineProperty(a, "nextKey", { value: "older" });
          return a;
        },
        g2gOrder: async () => ({
          order_item_status: "completed",
          purchased_qty: 1,
          delivered_qty: 1,
          require_delivery_proof_to_credit_income: true,
          total_uploaded_proofs: 0,
        }),
        g2gUploadDeliveryProof: async (id) => uploads.push(id),
      },
      "./playerauctionsProof": {
        renderProofPng: async () => Buffer.from("png"),
      },
    },
    async (g) => {
      const r = await g.sweepDeliveryProofs();
      assert.equal(r.uploaded, 1);
      assert.equal(r.notOurs, 1);
      assert.deepEqual(r.evidenceNeeded, ["unknown"]);
    },
  );
  assert.deepEqual(uploads, ["ours"]);
  assert.equal(requested.length, 3);
  assert.ok(requested.every((x) => x.pendingProofOnly));
});
test("one failed item read does not stop a later established proof", async () => {
  const l = row([
      { orderId: "bad", messagedAt: new Date(), deliveredAt: new Date() },
      { orderId: "good", messagedAt: new Date(), deliveredAt: new Date() },
    ]),
    uploads = [];
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "./marketplaces": {
        g2gOrders: async (o) =>
          o.status === "completed"
            ? ["bad", "good"].map((id) => ({
                orderItemId: id,
                purchasedQty: 1,
                deliveredQty: 1,
              }))
            : [],
        g2gOrder: async (id) => {
          if (id === "bad") throw Error("temporary failure");
          return {
            order_item_status: "completed",
            purchased_qty: 1,
            delivered_qty: 1,
            require_delivery_proof: true,
          };
        },
        g2gUploadDeliveryProof: async (id) => uploads.push(id),
      },
      "./playerauctionsProof": {
        renderProofPng: async () => Buffer.from("png"),
      },
    },
    async (g) => {
      const r = await g.sweepDeliveryProofs();
      assert.equal(r.failed, 1);
      assert.equal(r.uploaded, 1);
    },
  );
  assert.deepEqual(uploads, ["good"]);
});

test("stock sync makes no marketplace or local writes when the archive count fails", async () => {
  const l = {
      ...row([]),
      autoClaimSet: true,
      set: "set",
      status: "active",
      origin: "auto",
    },
    writes = [];
  const chain = () => ({ limit: async () => [l] });
  await harness(
    {
      "../models/MarketplaceListing": { find: chain, findOne: async () => l },
      "../models/DropSet": {
        findById: () => ({ lean: async () => ({ _id: "set" }) }),
      },
      "../routes/shopRoutes": {
        availableAccountsForSet: async () => {
          throw Error("database lookup failed");
        },
      },
      "./listedLogins": {
        loginsOnActiveListings: async () => new Set(),
        notListed: (x) => x,
      },
      "./marketplaces": {
        g2gSetQuantity: async () => writes.push("qty"),
        g2gDelist: async () => writes.push("delist"),
        g2gRelist: async () => writes.push("relist"),
      },
    },
    async (g) => {
      const r = await g.syncStock();
      assert.ok(r.changes.some((x) => x.uncounted === true));
    },
  );
  assert.deepEqual(writes, []);
  assert.equal(l.saves, 0);
});

test("partial supplied-stock retries read only outstanding ledger IDs and never claim replacements", async () => {
  const l = {
    ...row(units().map((u, i) => ({ ...u, contentId: "ledger" + i }))),
    accountOffer: "offer1",
  };
  const wanted = l.units
    .slice(2)
    .map((u) => ({
      login: u.login,
      accountId: u.accountId,
      ledgerId: u.contentId,
    }));
  await harness(
    {
      "./suppliedStock": {
        offerFor: async () => ({ autoDeliver: true }),
        deliveryEnabled: () => true,
        claimForListing: async () => {
          throw Error("must not claim");
        },
      },
      "../models/SuppliedAccount": {
        find: (q) => {
          assert.deepEqual(
            q._id.$in,
            wanted.map((x) => x.ledgerId),
          );
          assert.equal(q.orderId, order.orderItemId);
          return {
            lean: async () =>
              wanted.map((x) => ({
                _id: x.ledgerId,
                login: x.login,
                password: "pw",
                email: "mail",
                clientSecret: "token",
                extra: "note",
              })),
          };
        },
      },
      "./secretBox": { decrypt: (x) => x },
    },
    async (g) => {
      const creds = await g.credentialsFor(wanted, {
        listing: l,
        orderId: order.orderItemId,
      });
      assert.equal(creds.length, 5);
      assert.ok(creds.every((x) => x.password === "pw" && x.email === "mail"));
    },
  );
});
test("partial no-claim retries resolve only the outstanding ledgers without decoding or claiming already-sent accounts", async () => {
  const l = {
    ...row(units().map((u, i) => ({ ...u, contentId: "ledger" + i }))),
    noclaimStock: true,
    set: "set",
  };
  const sent = [];
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "../models/DropSet": {
        findById: () => ({ lean: async () => ({ _id: "set" }) }),
      },
      "../models/UnclaimedAccount": {
        find: (q) => {
          assert.deepEqual(q._id.$in, [
            "ledger2",
            "ledger3",
            "ledger4",
            "ledger5",
            "ledger6",
          ]);
          return {
            lean: async () => q._id.$in.map((id) => ({ _id: id, login: id })),
          };
        },
      },
      "./noclaimStock": {
        deliveryEnabled: () => true,
        orderNote: (m, o) => m + " order " + o,
        claimForSet: async () => {
          throw Error("must not claim");
        },
        markSold: async () => {},
      },
      "./unclaimedAutoList": {
        credentialForLedger: async (r) => ({ login: r.login, password: "pw" }),
      },
      "./g2gChat": {
        canSend: () => true,
        sendToBuyer: async (_buyer, text) => sent.push(text),
      },
      "./marketplaces": {
        g2gStartDeliver: async () => {},
        g2gMarkDelivering: async () => {},
        g2gSetDeliveredQty: async () => {},
      },
    },
    async (g) => {
      const r = await g.deliverOrder(order, { dryRun: false });
      assert.equal(r.delivered, 7);
    },
  );
  assert.equal(sent.length, 5);
  assert.ok(sent[0].includes("ACCOUNT 3 of 7"));
});
