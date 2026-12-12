const test = require("node:test");
// Resolve shared validators before installing per-sweep proof store fixtures.
require("../utils/g2gProofSessionClient");
const assert = require("node:assert/strict");
const Module = require("module");
const actualOrderGuard = require("../utils/g2gOrderGuard");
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
    "./g2gBrowserClient": { ITEM_ID: require("../utils/g2gBrowserClient").ITEM_ID, installed: () => true },
    "./g2gChat": { MAX_MESSAGE_CHARS: 5000 },
    "./eldoradoFulfiller": {
      eldoradoDeliveryCode: (l, p) =>
        `Login: ${l}\nPassword: ${p}\n${"guide ".repeat(160)}`,
    },
    "./g2gFarmService": {},
    "./g2gOrderGuard": {
      ...actualOrderGuard,
      readFreshOrder: async (order) => order,
      assertFreshDisclosure: async () => {},
    },
    "./g2gStockEligibility": {
      eligibleArchiveUnits: async (_listing, units) => units,
      assertDistinctArchiveIdentities: async () => true,
    },
    "./epicG2g": { proofFor: async () => null },
    "./systemLog": { logEvent: async () => {} },
    "./rentedAccounts": {
      rentedIndex: async () => ({}),
      isRented: () => false,
      rentedAccountIds: async () => new Set(),
    },
    "./dropReservation": { liveUnits: async (rows) => rows },
    "./telegram": { sendTelegram: async () => ({ sent: 1, failed: 0 }) },
    "./g2gDeliveryOwnership": { assertOutstandingOwnership: async () => {} },
    "../models/FarmServiceOrder": {
      findOne: () => ({ lean: async () => null }),
    },
    ...extra,
  };
  base["./g2gProofEvidence"] = {
    heldOrderIds: async () => new Set(),
    pendingOrderIds: async () => [],
    ...base["./g2gProofEvidence"],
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
    set: "set",
    units: units.map((u, i) => ({
      ...u,
      login: u.login ?? "fixtureAccount" + i,
    })),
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
      "./telegram": {
        sendTelegram: async (text) => {
          alerts.push(text);
          return { sent: 1, failed: 0 };
        },
      },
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
  l.set = "set";
  await harness(
    {
      "./g2gStockEligibility": {
        eligibleArchiveUnits: async (_row, units) =>
          units.filter((u) => u.login === "free"),
      },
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
      "./g2gStockEligibility": {
        eligibleArchiveUnits: async () => {
          throw Error("rental unavailable");
        },
      },
      "./rentedAccounts": {
        rentedIndex: async () => {
          throw Error("rental unavailable");
        },
      },
    },
    async (g) => {
      await assert.rejects(
        g.realStockFor({
          ...row([{ login: "held", accountId: "one" }]),
          set: "set",
        }),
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
        g2gOrder: async (id) => ({
          order_item_id: id,
          order_item_status: "completed",
          purchased_qty: 1,
          delivered_qty: 1,
          require_delivery_proof_to_credit_income: true,
          total_uploaded_proofs: 0,
        }),
      },
      "./g2gProofEvidence": {
        pendingOrderIds: async () => [],
        submitOriginals: async item => { uploads.push(item.order_item_id); return {uploaded:1}; },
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
            order_item_id: id,
            order_item_status: "completed",
            purchased_qty: 1,
            delivered_qty: 1,
            require_delivery_proof: true,
          };
        },
      },
      "./g2gProofEvidence": {
        pendingOrderIds: async () => [],
        submitOriginals: async item => { uploads.push(item.order_item_id); return {uploaded:1}; },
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
  const wanted = l.units.slice(2).map((u) => ({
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

for (const packSize of [1, 5]) {
  test(`remote two of three delivered allocates only one remaining ${packSize === 1 ? "account" : "whole pack"} and confirms cumulative quantity`, async () => {
    const l = row(
      Array.from({ length: 3 * packSize }, (_, i) => ({
        login: `a${i}`,
        accountId: `a${i}`,
        orderId: "",
      })),
    );
    if (packSize > 1)
      Object.assign(l, { bulkOfferId: "pack", bulkPackSize: packSize });
    const sent = [],
      confirmations = [];
    await harness(
      {
        "../models/MarketplaceListing": { findOne: async () => l },
        "../models/BotAccount": {
          findById: () => ({ lean: async () => ({ credPassword: "pw" }) }),
        },
        "./secretBox": { decrypt: (x) => x },
        "./marketplaces": {
          g2gStartDeliver: async () => {},
          g2gMarkDelivering: async () => {},
          g2gSetDeliveredQty: async (_id, qty) => confirmations.push(qty),
        },
        "./g2gChat": {
          sendToBuyer: async (_buyer, text, opts) => {
            assert.equal(l.g2gOrderProgress[0].initialDeliveredQty, 2);
            assert.ok(
              l.units
                .filter((u) => u.orderId === order.orderItemId)
                .every((u) => u.g2gHandoverHash),
            );
            await opts.beforeSend();
            sent.push(text);
          },
        },
      },
      async (g) => {
        const r = await g.deliverOrder(
          { ...order, purchasedQty: 3, deliveredQty: 2 },
          { dryRun: false },
        );
        assert.equal(r.delivered, 3);
      },
    );
    assert.equal(sent.length, packSize);
    assert.equal(
      l.units.filter((u) => u.orderId === order.orderItemId).length,
      packSize,
    );
    assert.match(
      sent[0],
      new RegExp(`ACCOUNT ${2 * packSize + 1} of ${3 * packSize}`),
    );
    assert.deepEqual(confirmations, [3]);
  });
}

test("partial remote quantity with ambiguous existing identities refuses before credentials or fresh claims", async () => {
  const l = row(
    units()
      .slice(0, 3)
      .map((u) => ({ ...u, messagedAt: null })),
  );
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "../models/BotAccount": {
        findById: () => {
          throw Error("must not read credentials");
        },
      },
    },
    async (g) => {
      const r = await g.deliverOrder(
        { ...order, purchasedQty: 3, deliveredQty: 2 },
        { dryRun: false },
      );
      assert.match(r.error, /cannot be mapped/);
      assert.equal(l.saves, 0);
    },
  );
});

test("refunded quantities, cancelled statuses, and corrupt counts never allocate stock", async () => {
  await harness(
    {
      "../models/MarketplaceListing": {
        findOne: async () => {
          throw Error("must not allocate");
        },
      },
    },
    async (g) => {
      assert.match(
        (
          await g.deliverOrder(
            { ...order, purchasedQty: 3, deliveredQty: 2, refundedQty: 1 },
            { dryRun: false },
          )
        ).skipped,
        /no outstanding/,
      );
      assert.match(
        (
          await g.deliverOrder(
            { ...order, status: "cancelled" },
            { dryRun: false },
          )
        ).skipped,
        /cancelled/,
      );
      for (const bad of [NaN, "", true, -1, 2.5])
        assert.match(
          (
            await g.deliverOrder(
              { ...order, purchasedQty: bad },
              { dryRun: false },
            )
          ).error,
          /quantity/,
        );
      assert.match(
        (
          await g.deliverOrder(
            { ...order, purchasedQty: 3, deliveredQty: 2, refundedQty: 4 },
            { dryRun: false },
          )
        ).error,
        /contradictory/,
      );
    },
  );
});

test("cross-listing and supplemental local reservations refuse before new allocation", async () => {
  for (const alias of [false, true]) {
    const l = row(alias ? [{ orderId: order.orderItemId + "-R1" }] : []);
    await harness(
      {
        "../models/MarketplaceListing": {
          findOne: async (q) => (q.externalId ? l : { _id: "other" }),
        },
      },
      async (g) => {
        const r = await g.deliverOrder(
          { ...order, purchasedQty: 3, deliveredQty: 2 },
          { dryRun: false },
        );
        assert.match(r.error, /reservations/);
      },
    );
  }
});

test("failed Telegram acknowledgement retries without marking notice or buyer handover", async () => {
  const l = row([{ orderId: order.orderItemId, login: "a", accountId: "a" }]);
  let sends = 0,
    guards = 0;
  await harness(
    {
      "./telegram": {
        sendTelegram: async () =>
          ++sends === 1 ? { sent: 0, failed: 1 } : { sent: 1, failed: 0 },
      },
      "./g2gDeliveryOwnership": {
        assertOutstandingOwnership: async () => guards++,
      },
    },
    async (g) => {
      await assert.rejects(
        g.operatorHandover(l, order, ["credential"]),
        /did not deliver/,
      );
      assert.equal(l.units[0].g2gOperatorNotifiedAt, undefined);
      assert.equal(l.units[0].messagedAt, undefined);
      await g.operatorHandover(l, order, ["credential"]);
      await g.operatorHandover(l, order, ["credential"]);
      assert.equal(sends, 2);
      assert.equal(guards, 2);
      assert.ok(l.units[0].g2gOperatorNotifiedAt);
      assert.equal(l.units[0].messagedAt, undefined);
    },
  );
});

test("manual preparation and automatic recovery use identical durable bodies and skip an already pasted account", async () => {
  const l = row([
    { orderId: order.orderItemId, login: "a", accountId: "a" },
    { orderId: order.orderItemId, login: "b", accountId: "b" },
  ]);
  const manual = [],
    handed = [],
    history = new Set();
  await harness(
    {
      "./telegram": {
        sendTelegram: async (text) => {
          manual.push(text.slice(text.indexOf("Order " + order.orderItemId)));
          return { sent: 1, failed: 0 };
        },
      },
      "./g2gChat": {
        sendToBuyer: async (_buyer, text, opts) => {
          assert.ok(opts.since);
          if (!history.has(text)) {
            await opts.beforeSend();
            handed.push(text);
            history.add(text);
          }
        },
      },
    },
    async (g) => {
      await g.operatorHandover(l, order, ["first", "second"]);
      assert.ok(l.units.every((u) => u.g2gHandoverHash));
      history.add(manual[0]); // Operator pasted the first account without a local stamp.
      await g.sendDeliveryMessages(l, order, ["first", "second"]);
      assert.deepEqual(handed, [manual[1]]);
      assert.ok(l.units.every((u) => u.messagedAt));
    },
  );
});

test("prepared message changes and a rental hold appearing after channel setup refuse credential disclosure", async () => {
  const l = row([{ orderId: order.orderItemId, login: "a", accountId: "a" }]);
  let hold = false,
    sends = 0;
  await harness(
    {
      "./g2gDeliveryOwnership": {
        assertOutstandingOwnership: async () => {
          if (hold) throw Error("rental hold");
        },
      },
      "./g2gChat": {
        sendToBuyer: async (_buyer, _text, opts) => {
          hold = true;
          await opts.beforeSend();
          sends++;
        },
      },
    },
    async (g) => {
      await assert.rejects(
        g.sendDeliveryMessages(l, order, ["original"]),
        /rental hold/,
      );
      assert.equal(sends, 0);
      assert.equal(l.units[0].messagedAt, undefined);
      await assert.rejects(
        g.sendDeliveryMessages(l, order, ["changed password"]),
        /changed after preparation/,
      );
    },
  );
});

test("short proof evidence alerts, retries failed notices, and never uploads a one-account receipt for two purchased units", async () => {
  const l = row([
    { orderId: "short", messagedAt: new Date(), deliveredAt: new Date() },
  ]);
  let notices = 0,
    uploads = 0;
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "./telegram": {
        sendTelegram: async () =>
          ++notices === 1 ? { sent: 0, failed: 1 } : { sent: 1, failed: 0 },
      },
      "./marketplaces": {
        g2gOrders: async (opts) =>
          opts.status === "completed"
            ? [{ orderItemId: "short", purchasedQty: 2, deliveredQty: 2 }]
            : [],
        g2gOrder: async (id) => ({
          order_item_id: id,
          order_item_status: "completed",
          purchased_qty: 2,
          delivered_qty: 2,
          require_delivery_proof: true,
        }),
        g2gUploadDeliveryProof: async () => uploads++,
      },
    },
    async (g) => {
      assert.equal((await g.sweepDeliveryProofs({ now: 1000 })).failed, 1);
      assert.deepEqual(
        (await g.sweepDeliveryProofs({ now: 1001 })).evidenceNeeded,
        ["short"],
      );
      assert.equal((await g.sweepDeliveryProofs({ now: 1002 })).checked, 0);
      assert.equal(notices, 2);
      assert.equal(uploads, 0);
    },
  );
});

test("91 pending proofs drain bounded batches and resume the fourth discovery page", async () => {
  const ids = Array.from({ length: 91 }, (_, i) => "proof-" + i),
    uploaded = [],
    cursors = [];
  const l = row(
    ids.map((orderId) => ({
      orderId,
      messagedAt: new Date(),
      deliveredAt: new Date(),
    })),
  );
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "./marketplaces": {
        g2gOrders: async (opts) => {
          if (opts.status !== "completed") return [];
          const start = Number(opts.nextKey || 0);
          cursors.push(start);
          const rows = ids.slice(start, start + 30).map((orderItemId) => ({
            orderItemId,
            purchasedQty: 1,
            deliveredQty: 1,
          }));
          if (start + 30 < ids.length) rows.nextKey = String(start + 30);
          return rows;
        },
        g2gOrder: async (id) => ({
          order_item_id: id,
          order_item_status: "completed",
          purchased_qty: 1,
          delivered_qty: 1,
          require_delivery_proof: true,
        }),
      },
      "./g2gProofEvidence": {
        pendingOrderIds: async () => [],
        submitOriginals: async item => { uploaded.push(item.order_item_id); return {uploaded:1}; },
      },
    },
    async (g) => {
      const first = await g.sweepDeliveryProofs();
      assert.equal(first.uploaded, 8);
      for (let i = 0; i < 11; i++) await g.sweepDeliveryProofs();
      assert.equal(uploaded.length, 91);
      assert.equal(new Set(uploaded).size, 91);
      assert.ok(cursors.includes(90));
    },
  );
});

test("proof validates exact item identity and whole marketplace quantities before rendering", async () => {
  for (const item of [
    { order_item_id: "different", purchased_qty: 2, delivered_qty: 2 },
    { order_item_id: "proof", purchased_qty: 2.5, delivered_qty: 2.5 },
  ])
    await harness(
      {
        "./marketplaces": {
          g2gOrders: async (opts) =>
            opts.status === "completed"
              ? [{ orderItemId: "proof", purchasedQty: 2, deliveredQty: 2 }]
              : [],
          g2gOrder: async () => ({
            ...item,
            order_item_status: "completed",
            require_delivery_proof: true,
          }),
          g2gUploadDeliveryProof: async () => {
            throw Error("must not upload");
          },
        },
        "./g2gProofEvidence": {
          pendingOrderIds: async () => [],
          submitOriginals: async () => {
            throw Error("must not submit");
          },
        },
      },
      async (g) => assert.equal((await g.sweepDeliveryProofs()).failed, 1),
    );
});
test("fully delivered net paid quantity after a partial refund requires evidence for both remaining units", async () => {
  const l = row(
    Array.from({ length: 2 }, () => ({
      orderId: "refund",
      messagedAt: new Date(),
      deliveredAt: new Date(),
    })),
  );
  let count;
  await harness(
    {
      "../models/MarketplaceListing": { findOne: async () => l },
      "./marketplaces": {
        g2gOrders: async (opts) =>
          opts.status === "completed"
            ? [
                {
                  orderItemId: "refund",
                  purchasedQty: 3,
                  deliveredQty: 2,
                  refundedQty: 1,
                },
              ]
            : [],
        g2gOrder: async () => ({
          order_item_id: "refund",
          order_item_status: "completed",
          purchased_qty: 3,
          delivered_qty: 2,
          refunded_qty: 1,
          require_delivery_proof: true,
        }),
        g2gUploadDeliveryProof: async () => {},
      },
      "./g2gProofEvidence": {
        pendingOrderIds: async () => [],
        submitOriginals: async item => {
          count = item.delivered_qty;
          return {uploaded:1};
        },
      },
    },
    async (g) => assert.equal((await g.sweepDeliveryProofs()).uploaded, 1),
  );
  assert.equal(count, 2);
});
test("failed unshippable notices remain retryable while a successful notice suppresses duplicate alerts", async () => {
  let notices = 0;
  await harness(
    {
      "./marketplaces": {
        g2gOrderCounts: async () => ({ preparing: 1 }),
        g2gPendingOrders: async () => [order],
      },
      "./epicG2g": { deliverOrder: async () => null },
      "./steamG2g": { deliverOrder: async () => null },
      "./g2gFarmService": { deliverFarmOrder: async () => null },
      "./telegram": {
        sendTelegram: async () =>
          ++notices === 1 ? { sent: 0, failed: 1 } : { sent: 1, failed: 0 },
      },
    },
    async (g) => {
      for (let i = 0; i < 3; i++) await g.deliverPendingOrders();
      assert.equal(notices, 2);
    },
  );
});

test("installed browser pins proof reads and defers a shared signed-out session before checking another queue",async () => {
  let signedOut=true; const requests=[],alerts=[];
  await harness({
    "./g2gBrowserClient":{installed:()=>true},
    "./intakeWatch":{failed:async (market,err)=>alerts.push([market,err.code])},
    "./g2gProofEvidence":{pendingOrderIds:async ()=>["staged"]},
    "./marketplaces":{
      g2gOrders:async opts=>{
        assert.equal(opts.source,"seller_browser"); requests.push(opts.status);
        if(signedOut) throw Object.assign(new Error("login needed"),{code:"SIGN_IN_REQUIRED"});
        return opts.status==="completed" ? [{orderItemId:"queue",source:opts.source}] : [];
      },
      g2gOrder:async (id,opts)=>{
        assert.equal(opts.source,"seller_browser"); requests.push(id);
        return {order_item_id:id,order_item_status:"completed",purchased_qty:1,delivered_qty:1,require_delivery_proof:false};
      },
    }
  },async g => {
    const stopped=await g.sweepDeliveryProofs();
    assert.equal(stopped.discoveryErrors.length,1); assert.deepEqual(requests,["delivering"]);
    assert.deepEqual(alerts,[["G2G","SIGN_IN_REQUIRED"]]); signedOut=false;
    const healthy=await g.sweepDeliveryProofs();
    assert.deepEqual(requests,["delivering","delivering","completed","queue","staged"]);assert.equal(healthy.already,2);
  });
});


test("signed-out browser proof discovery uses the cookie session and starts with no browser cursor", async () => {
  const sources=[];
  await harness({
    "./g2gBrowserClient":{installed:()=>true,status:async()=>({state:"sign_in_required"})},
    "./g2gProofSessionClient":{createClient:()=>({uploadEvidence:async()=>{throw Error("no uploads expected")}})},
    "./g2gProofEvidence":{pendingOrderIds:async()=>[]},
    "./marketplaces":{g2gOrders:async opts=>{sources.push(opts.source);assert.equal(opts.nextKey,undefined);return [];}},
  }, async g=>{const r=await g.sweepDeliveryProofs();assert.equal(r.failed,0);assert.deepEqual(r.discoveryErrors,[]);assert.deepEqual(sources,[undefined,undefined]);});
});

test("browser verification state does not switch proof work to the cookie session", async () => {
  let requested;
  await harness({
    "./g2gBrowserClient":{installed:()=>true,status:async()=>({state:"verification_required"})},
    "./intakeWatch":{failed:async()=>{}},
    "./g2gProofSessionClient":{createClient:()=>{throw Error("must not switch transport")}},
    "./marketplaces":{g2gOrders:async opts=>{requested=opts.source;throw Object.assign(new Error("verification"),{code:"VERIFICATION_REQUIRED"})}},
  }, async g=>{const r=await g.sweepDeliveryProofs();assert.equal(requested,"seller_browser");assert.equal(r.discoveryErrors.length,1);});
});

test("an original staged before full delivery is picked up at the next signed-out sweep, once", async t => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "g2g-sweep-original-"));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const evidence = require("../utils/g2gProofEvidence");
  const store = evidence.createStore(dir);
  const id = "1700000000000ABC1-1";
  const item = {
    order_item_id: id, buyer_id: "201", seller_id: "301", offer_id: "G123",
    order_item_status: "delivering", require_delivery_proof: true, total_uploaded_proofs: 0,
    purchased_qty: 1, delivered_qty: 0, refunded_qty: 0,
  };
  const bytes = Buffer.from("89504e470d0a1a0a0000000d4948445254657374", "hex");
  const file = path.join(dir, "fixture.png");
  await fs.writeFile(file, bytes);
  await store.stage(item, {path: file, size: bytes.length});
  const listing = row([{orderId: id, messagedAt: new Date(), deliveredAt: new Date()}]);
  let installed = true, writes = 0;
  await harness({
    "../models/MarketplaceListing": {findOne: async () => listing},
    "./g2gBrowserClient": {
      installed: () => installed,
      status: async () => ({state: "sign_in_required"}),
      uploadEvidence: async () => { throw Error("unexpected desktop write"); },
    },
    "./g2gProofEvidence": {...evidence, ...store},
    "./marketplaces": {
      g2gOrders: async () => [],
      g2gSellerId: () => item.seller_id,
      g2gOrder: async (orderId, options) => {
        assert.equal(orderId, id);
        assert.notEqual(options?.source, "seller_browser");
        return {...item};
      },
      g2gUploadDeliveryProof: async (orderId, original) => {
        assert.equal(orderId, id);
        assert.deepEqual(original, bytes);
        writes++;
        item.total_uploaded_proofs++;
      },
    },
  }, async g => {
    const sweep = minutes => g.sweepDeliveryProofs({now: 1_000 + minutes * 60_000});
    assert.equal((await sweep(0)).checked, 1);
    assert.equal(writes, 0);
    item.delivered_qty = 1;
    installed = false;
    assert.equal((await sweep(10)).deferred, "WORKER_OFFLINE");
    const ref = evidence.bind(item);
    assert.equal((await store.list(ref))[0].state, "queued");
    installed = true;
    assert.equal((await sweep(20)).uploaded, 1);
    assert.equal((await store.list(ref))[0].state, "uploaded");
    assert.equal((await sweep(30)).uploaded, 0);
    assert.deepEqual(await store.pendingOrderIds(), []);
    assert.equal(writes, 1);
  });
});

// Real proof journal, handover checks, renderer and main-session adapter.
// Only the seller service, Mongo reads and notifications are fixtures.
async function receiptSweep(t, { missingPart, dryRun = false, desktop = false, offline = false, changed } = {}) {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const evidence = require("../utils/g2gProofEvidence");
  const render = t.mock.method(require("../utils/playerauctionsProof"), "renderProofPng");
  const { intentKey, orderIdentity } = require("../utils/g2gHandoverTransport");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "g2g-sweep-receipt-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = evidence.createStore(dir);
  const id = "1700000000000ABC2-1", seller = "301";
  const service = "0765978e-3fdf-48b4-bed3-184823aa439e";
  const delivered = 1700000060000;
  const item = {
    order_item_id: id, seller_id: seller, buyer_id: "201", offer_id: "G123",
    offer_title: "Fixture game rewards", service_id: service,
    order_item_status: "completed", seller_sub_status: "completed",
    payment_status: "paid", delivery_speed: "manual",
    purchased_qty: 2, delivered_qty: 2, refunded_qty: 0,
    unit_price: 1, amount: 2, offer_currency: "USD",
    require_delivery_proof_to_credit_income: true, total_uploaded_proofs: 0,
    created_at: 1700000000000, order_delivered_at: delivered,
  };
  const summary = { orderItemId: id, buyerId: item.buyer_id, offerId: item.offer_id, title: item.offer_title };
  const listing = row([1, 2].map(n => ({
    orderId: id, accountId: "fixture-" + n, login: "fixture-login-" + n,
    g2gHandoverOrdinal: n, g2gHandoverTotal: 2, g2gHandoverVersion: 2,
    messagedAt: new Date(delivered - (3 - n) * 1000), deliveredAt: new Date(delivered),
  })));
  listing.externalId = item.offer_id;
  listing.title = item.offer_title;
  listing.g2gOrderProgress = [{ orderId: id, purchasedQty: 2, refundedQty: 0, initialDeliveredQty: 0 }];
  const keys = [1, 2].map(n => intentKey(seller, summary, "unit-" + n)._id);
  const checked = new Set(), uploads = [], unexpected = [];
  const forbidden = name => async () => {
    unexpected.push(name);
    throw Error("Unexpected " + name);
  };
  await harness({
    "./settings": { getAutoFarm: () => ({ g2gAutoDeliver: true, g2gDeliverDryRun: dryRun }) },
    "../models/MarketplaceListing": {
      findOne: async () => listing,
      find: () => ({ lean: async () => [listing] }),
    },
    "../models/G2gHandoverIntent": {
      exists: async query => {
        checked.add(query._id);
        return query.orderKey === orderIdentity(summary, seller) &&
          query.confirmed === true && keys.includes(query._id) && query._id !== keys[missingPart - 1];
      },
    },
    "./g2gChat": { sendToBuyer: forbidden("buyer message") },
    "./g2gBrowserClient": {
      installed: () => !offline,
      status: async () => ({ state: desktop ? "ready" : "sign_in_required" }),
      uploadEvidence: !desktop ? forbidden("desktop proof upload") : async (orderId, opts) => {
        assert.equal(opts.proofCount, 0);
        uploads.push({ orderId, bytes: await fs.readFile(opts.path), opts });
        return { uploaded: true, orderItemId: orderId, proofCount: ++item.total_uploaded_proofs };
      },
      deliverMessage: forbidden("desktop message"),
      advanceDelivery: forbidden("desktop delivery change"),
    },
    "./g2gProofEvidence": { ...evidence, ...store },
    "./marketplaces": {
      G2G_ITEMS_SERVICE: service,
      g2gSellerId: () => seller,
      // Keep returning the same item, like a lagging pending-proof list.
      g2gOrders: async ({ status, source }) => {
        assert.equal(source === "seller_browser", desktop);
        return status === "completed" ? [{ ...summary, source }] : [];
      },
      g2gOrder: async (orderId, options) => {
        assert.equal(orderId, id);
        if (options?.source === "main_session") return { ...item, ...changed };
        assert.equal(options?.source === "seller_browser", desktop);
        return { ...item };
      },
      g2gUploadDeliveryProof: desktop ? forbidden("main session proof upload") : async (orderId, bytes, opts) => {
        uploads.push({ orderId, bytes, opts });
        item.total_uploaded_proofs++;
      },
      g2gSetDeliveredQty: forbidden("delivery increment"),
    },
  }, async g => {
    if (offline) {
      const deferred = await g.sweepDeliveryProofs({ now: delivered + 30_000 });
      assert.equal(deferred.deferred, "WORKER_OFFLINE");
      assert.deepEqual(deferred.evidenceNeeded, []);
      assert.equal(render.mock.callCount(), 0);
      assert.deepEqual(await store.pendingOrderIds(), []);
      offline = false;
    }
    const first = await g.sweepDeliveryProofs({ now: delivered + 60_000 });
    assert.equal(first.checked, 1);
    if (changed) {
      assert.equal(first.failed, 1);
      assert.equal(first.uploaded, 0);
      return;
    }
    assert.equal(first.failed, 0);
    assert.equal(first.uploaded, dryRun || missingPart ? 0 : 1);
    g._resetProofState();
    const again = await g.sweepDeliveryProofs({ now: delivered + 660_000 });
    assert.equal(again.uploaded, 0);
    assert.equal(again.failed, 0);
  });
  assert.deepEqual(unexpected, []);
  assert.equal(listing.saves, 0);
  if (changed) {
    assert.equal(render.mock.callCount(), 1);
    assert.deepEqual(uploads, []);
    assert.deepEqual(await store.pendingOrderIds(), [id]);
    assert.equal((await store.list(evidence.bind(item)))[0].state, "queued");
    return;
  }
  assert.deepEqual(await store.pendingOrderIds(), []);
  if (!dryRun) assert.deepEqual(checked, new Set(keys));
  if (dryRun || missingPart) {
    assert.equal(render.mock.callCount(), 0);
    assert.deepEqual(uploads, []);
    assert.deepEqual(await store.list(evidence.bind(item)), []);
    return;
  }
  assert.equal(render.mock.callCount(), 1);
  // Exact arguments keep the buyer ID, account identities and handover text
  // out of the image. The timestamp belongs to the final message, not the
  // first one, the marketplace delivery stamp, or the later proof sweep.
  assert.deepEqual(render.mock.calls[0].arguments, [{
    market: "G2G · Seller-generated receipt",
    sellerName: "G2G seller " + seller,
    orderId: id,
    offerTitle: item.offer_title,
    accountCount: 2,
    itemCount: 2,
    when: new Date(delivered - 1000),
    method: "G2G order chat",
    banner: "Seller record of the final confirmed account handover in G2G chat.",
  }]);
  assert.equal(uploads.length, 1);
  const [{ orderId, bytes, opts }] = uploads;
  assert.equal(orderId, id);
  assert.equal(opts.sellerId, seller);
  assert.equal(opts.contentType, "image/png");
  assert.equal((await require("sharp")(bytes).metadata()).format, "png");
}

test("signed-out proof sweep uploads a seller receipt once for two confirmed chat handovers, even after reset",
  t => receiptSweep(t));
test("an offline proof worker defers a seller receipt until the worker returns without asking for media",
  t => receiptSweep(t, { offline: true }));
test("signed-in proof sweep uploads a seller receipt through the desktop without a main-session write",
  t => receiptSweep(t, { desktop: true }));
test("seller receipt requires both confirmed chat intents even when every account is stamped",
  t => receiptSweep(t, { missingPart: 2 }));
test("dry run leaves no seller receipt or upload for a fully delivered order",
  t => receiptSweep(t, { dryRun: true }));

for (const desktop of [false, true]) {
  for (const changed of [
    { payment_dispute: "open" }, { is_seller_refund: true }, { amount: "501" },
    { amount: "3" }, { service_id: "other" }, { session_qty: 1 }, { vod_review: true },
    { payment_status: "cancelled" }, { report_case: true }, { offer_title: "Different offer" },
  ]) {
    test((desktop ? "desktop" : "main") + " cancels receipt dispatch on fresh " + JSON.stringify(changed),
      t => receiptSweep(t, { desktop, changed }));
  }
}
