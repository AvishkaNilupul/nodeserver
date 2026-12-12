const test = require("node:test");
// Resolve shared validators before installing per-sweep proof store fixtures.
require("../utils/g2gProofSessionClient");
const assert = require("node:assert/strict");
const Module = require("node:module");
const baseOrder = {
  orderItemId: "order-fresh",
  offerId: "offer",
  buyerId: "buyer",
  status: "preparing",
  purchasedQty: 2,
  deliveredQty: 0,
  refundedQty: 0,
};
const raw = (extra = {}) => ({
  order_item_id: baseOrder.orderItemId,
  offer_id: "offer",
  buyer_id: "buyer",
  order_item_status: "preparing",
  purchased_qty: 2,
  delivered_qty: 0,
  refunded_qty: 0,
  ...extra,
});
function fixture(units) {
  return {
    _id: "listing",
    externalId: "offer",
    set: "set",
    units:
      units ||
      ["a", "b", "c"].map((login) => ({
        accountId: login,
        login,
        orderId: "",
        messagedAt: null,
      })),
    markModified() {},
    async save() {},
  };
}
async function harness(
  {
    listing = fixture(),
    read = () => raw(),
    extra = {},
    chatUnavailable = false,
  } = {},
  fn,
) {
  const file = require.resolve("../utils/g2gFulfiller"),
    original = Module._load;
  const sent = [],
    notices = [],
    confirmed = [],
    events = [],
    contexts = [],
    reads = [];
  const stocks = {
    "../utils/g2gBrowserClient": { ITEM_ID: require("../utils/g2gBrowserClient").ITEM_ID, installed: () => true },
    "../models/MarketplaceListing": { findOne: async () => listing },
    "../models/BotAccount": {
      findById: () => ({ lean: async () => ({ credPassword: "synthetic" }) }),
    },
    "../utils/settings": {
      getAutoFarm: () => ({ g2gAutoDeliver: true, g2gDeliverDryRun: false }),
      getAccountListingSettings: () => ({ enabled: true, autoDeliver: true }),
    },
    "../utils/marketplaces": {
      g2gOrderCounts: async () => ({ preparing: 1 }),
      g2gPendingOrders: async () => [{ ...baseOrder }],
      g2gOrder: async (id) => {
        reads.push(id);
        return read(reads.length, sent, notices);
      },
      g2gStartDeliver: async () => {
        throw Error("state transition rejected");
      },
      g2gMarkDelivering: async () => {
        throw Error("state transition rejected");
      },
      g2gSetDeliveredQty: async (_id, qty) => confirmed.push(qty),
    },
    "../utils/g2gStockEligibility": {
      eligibleArchiveUnits: async (_row, units) => units,
      assertDistinctArchiveIdentities: async () => true,
    },
    "../utils/g2gDeliveryOwnership": {
      assertOutstandingOwnership: async () => {},
    },
    "../utils/g2gChat": {
      MAX_MESSAGE_CHARS: 5000,
      canSend: () => !chatUnavailable,
      sendToBuyer: async (_buyer, text, opts) => {
        if (chatUnavailable) {
          const e = Error("chat offline");
          e.__g2gChatUnavailable = true;
          throw e;
        }
        await opts.beforeSend();
        sent.push(text);
      },
    },
    "../utils/eldoradoFulfiller": {
      eldoradoDeliveryCode: (login, password) =>
        `Login: ${login}\nPassword: ${password}`,
    },
    "../utils/secretBox": { decrypt: (x) => x },
    "../utils/telegram": {
      sendTelegram: async (text) => {
        notices.push(text);
        return { sent: 1, failed: 0 };
      },
    },
    "../utils/g2gFarmService": { deliverFarmOrder: async () => null },
    "../utils/epicG2g": {
      deliverOrder: async () => null,
      proofFor: async () => null,
    },
    "../utils/steamG2g": { deliverOrder: async () => null },
    "../utils/intakeWatch": {
      ok: async () => events.push("ok"),
      failed: async (_market, _error, context) => {
        events.push("failed");
        contexts.push(context);
      },
    },
    "../utils/systemLog": { logEvent: async () => {} },
    "../models/FarmServiceOrder": {
      findOne: () => ({ lean: async () => null }),
    },
    ...extra,
  };
  stocks["../utils/g2gProofEvidence"] = {
    heldOrderIds: async () => new Set(),
    pendingOrderIds: async () => [],
    ...stocks["../utils/g2gProofEvidence"],
  };
  const map = new Map(
    Object.entries(stocks).map(([name, value]) => [
      require.resolve(name),
      value,
    ]),
  );
  Module._load = function (request, parent) {
    let resolved;
    try {
      resolved = Module._resolveFilename(request, parent);
    } catch {}
    return map.has(resolved)
      ? map.get(resolved)
      : original.apply(this, arguments);
  };
  delete require.cache[file];
  try {
    return await fn(require(file), {
      listing,
      sent,
      notices,
      confirmed,
      events,
      contexts,
      reads,
    });
  } finally {
    Module._load = original;
    delete require.cache[file];
  }
}

test("normal worker allocates only one when one of two was manually delivered after discovery", async () => {
  await harness({ read: () => raw({ delivered_qty: 1 }) }, async (g, state) => {
    const r = await g.deliverPendingOrders();
    assert.equal(r.results[0].delivered, 2);
    assert.equal(state.sent.length, 1);
    assert.match(state.sent[0], /ACCOUNT 2 of 2/);
    assert.deepEqual(state.confirmed, [2]);
    assert.equal(state.listing.g2gOrderProgress[0].initialDeliveredQty, 1);
  });
});
test("normal worker allocates and discloses nothing when the discovered two-unit order was cancelled", async () => {
  await harness(
    { read: () => raw({ order_item_status: "cancelled" }) },
    async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.match(r.results[0].skipped, /terminal/);
      assert.equal(s.sent.length, 0);
      assert.ok(s.listing.units.every((u) => !u.orderId));
      assert.equal(s.notices.filter((t) => t.includes("Password:")).length, 0);
    },
  );
});
for (const [status, delivered] of [
  ["cancelled", 0],
  ["preparing", 1],
])
  test(`fresh SDK boundary refuses ${status === "cancelled" ? "cancellation" : "ambiguous manual partial"} after reservation`, async () => {
    await harness(
      {
        read: (n) =>
          raw(
            n >= 4
              ? { order_item_status: status, delivered_qty: delivered }
              : {},
          ),
      },
      async (g, s) => {
        const r = await g.deliverPendingOrders();
        assert.match(r.results[0].error, /no longer|cannot be mapped/);
        assert.equal(s.sent.length, 0);
        assert.equal(
          s.listing.units.filter((u) => u.orderId === baseOrder.orderItemId)
            .length,
          2,
        );
        assert.ok(s.listing.units.every((u) => !u.messagedAt));
      },
    );
  });
test("every successive SDK message gets a new order read and cancellation preserves the first handover", async () => {
  await harness(
    {
      read: (_n, sent) =>
        raw(sent.length ? { order_item_status: "cancelled" } : {}),
    },
    async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.ok(r.results[0].error);
      assert.equal(s.sent.length, 1);
      assert.deepEqual(
        s.listing.units.filter((u) => u.orderId).map((u) => !!u.messagedAt),
        [true, false],
      );
      assert.equal(s.confirmed.length, 0);
    },
  );
});
test("Telegram credential disclosure also re-reads cancellation after chat becomes unavailable", async () => {
  await harness(
    {
      chatUnavailable: true,
      read: (n) => raw(n >= 4 ? { order_item_status: "cancelled" } : {}),
    },
    async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.ok(r.results[0].error);
      assert.equal(s.notices.filter((t) => t.includes("Password:")).length, 0);
      assert.ok(s.listing.units.every((u) => !u.messagedAt));
    },
  );
});
test("free duplicates with different account IDs count once and allocation picks distinct normalized logins", async () => {
  const l = fixture([
    { accountId: "id-a", login: "Same" },
    { accountId: "id-b", login: " same " },
    { accountId: "id-c", login: "Other" },
  ]);
  await harness({ listing: l }, async (g, s) => {
    assert.equal(await g.realStockFor(l), 2);
    const r = await g.deliverPendingOrders();
    assert.equal(r.results[0].delivered, 2);
    assert.equal(s.sent.length, 2);
    assert.equal(s.sent.filter((t) => t.includes("Login: Same")).length, 1);
    assert.equal(l.units[1].orderId, undefined);
  });
});
test("existing duplicate normalized reservations refuse handover without releasing or replacing them", async () => {
  const l = fixture([
    { accountId: "a", login: "Same", orderId: baseOrder.orderItemId },
    { accountId: "b", login: " same ", orderId: baseOrder.orderItemId },
  ]);
  await harness({ listing: l }, async (g, s) => {
    const r = await g.deliverPendingOrders();
    assert.match(r.results[0].error, /duplicate normalized/);
    assert.equal(s.sent.length, 0);
    assert.equal(l.units.length, 2);
    assert.ok(l.units.every((u) => u.orderId === baseOrder.orderItemId));
  });
});
test("degraded paid discovery reports intake failure while dispatching verified fresh head orders", async () => {
  const found = [{ ...baseOrder }];
  Object.defineProperty(found, "discoveryErrors", {
    value: ["older cursor refused"],
  });
  await harness(
    {
      extra: {
        "../utils/marketplaces": {
          g2gOrderCounts: async () => ({ preparing: 1 }),
          g2gPendingOrders: async () => found,
          g2gOrder: async () => raw({ order_item_status: "cancelled" }),
        },
      },
    },
    async (g, s) => {
      await g.deliverPendingOrders();
      assert.deepEqual(s.events, ["failed"]);
      assert.deepEqual(s.contexts, [{ partial: true }]);
      assert.equal(s.sent.length, 0);
    },
  );
});

function proofMp(item) {
  return {
    g2gOrders: async (opts) =>
      opts.status === "completed" ? [{ ...baseOrder, deliveredQty: 2 }] : [],
    g2gOrder: async () =>
      raw({
        order_item_status: "completed",
        delivered_qty: 2,
        require_delivery_proof: true,
        ...item,
      }),
    g2gUploadDeliveryProof: async () => {},
  };
}
for (const source of ["bundle", "Epic"])
  test(`${source} proof counts normalized distinct logins rather than repeated account rows`, async () => {
    let rendered = 0;
    const l = fixture(
      ["Same", " same "].map((login, i) => ({
        accountId: "id" + i,
        login,
        orderId: baseOrder.orderItemId,
        messagedAt: new Date(),
        deliveredAt: new Date(),
      })),
    );
    await harness(
      {
        listing: l,
        extra: {
          "../utils/marketplaces": proofMp(),
          "../utils/epicG2g": {
            proofFor: async () =>
              source === "Epic"
                ? {
                    listing: null,
                    units: [],
                    accounts: 2,
                    identityLogins: ["Same", " same "],
                    sentAt: new Date(),
                  }
                : null,
          },
          "../utils/g2gProofEvidence": {
          pendingOrderIds: async () => [],
            submitOriginals: async () => {
              rendered++;
              return {uploaded:1};
            },
          },
        },
      },
      async (g, s) => {
        const r = await g.sweepDeliveryProofs();
        assert.equal(r.uploaded, 0);
        assert.equal(r.notOurs, 1);
        assert.equal(rendered, 0);
        assert.equal(s.notices.length, 1);
        assert.match(s.notices[0], /Locally evidenced: 1/);
      },
    );
  });
test("two distinct Epic logins establish two-unit proof coverage without exposing identities in the receipt", async () => {
  let options;
  await harness(
    {
      extra: {
        "../utils/marketplaces": proofMp(),
        "../utils/epicG2g": {
          proofFor: async () => ({
            listing: null,
            units: [],
            accounts: 2,
            identityLogins: ["First", " Second "],
            sentAt: new Date(),
          }),
        },
        "../utils/g2gProofEvidence": {
          pendingOrderIds: async () => [],
          submitOriginals: async (value) => {
            options = value;
            return {uploaded:1};
          },
        },
      },
    },
    async (g) => assert.equal((await g.sweepDeliveryProofs()).uploaded, 1),
  );
  assert.equal(options.delivered_qty, 2);
  assert.ok(!JSON.stringify(options).includes("First"));
  assert.ok(!JSON.stringify(options).includes("Second"));
});
test("negative proof quantities refuse rendering and uploading", async () => {
  let rendered = 0;
  await harness(
    {
      extra: {
        "../utils/marketplaces": proofMp({
          purchased_qty: -2,
          delivered_qty: -2,
        }),
        "../utils/g2gProofEvidence": {
          pendingOrderIds: async () => [],
          submitOriginals: async () => rendered++,
        },
      },
    },
    async (g) => {
      const r = await g.sweepDeliveryProofs();
      assert.equal(r.failed, 1);
      assert.equal(r.uploaded, 0);
      assert.equal(rendered, 0);
    },
  );
});
test("proof discovery outages page after repeated failures and retry a failed Telegram acknowledgement", async () => {
  let attempts = 0;
  await harness(
    {
      extra: {
        "../utils/marketplaces": {
          g2gOrders: async () => {
            throw Error("list unavailable");
          },
        },
        "../utils/telegram": {
          sendTelegram: async () =>
            ++attempts <= 2 ? { sent: 0, failed: 1 } : { sent: 1, failed: 0 },
        },
      },
    },
    async (g) => {
      for (let i = 0; i < 5; i++) {
        const r = await g.sweepDeliveryProofs({ now: 1000 + i });
        assert.equal(r.discoveryErrors.length, 2);
      }
      assert.equal(attempts, 4);
    },
  );
});

test("an external delivered increment after the first verified message holds all remaining identities", async () => {
  await harness(
    { read: (_n, sent) => raw(sent.length ? { delivered_qty: 1 } : {}) },
    async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.match(r.results[0].error, /cannot be mapped/);
      assert.equal(s.sent.length, 1);
      assert.equal(s.confirmed.length, 0);
      assert.equal(s.listing.units.filter((u) => u.orderId).length, 2);
      assert.deepEqual(
        s.listing.units.filter((u) => u.orderId).map((u) => !!u.messagedAt),
        [true, false],
      );
    },
  );
});
test("a rental hold acquired during the fresh order read is checked after that network wait", async () => {
  let held = false,
    ownershipReads = 0;
  await harness(
    {
      read: (n) => {
        if (n >= 4) held = true;
        return raw();
      },
      extra: {
        "../utils/g2gDeliveryOwnership": {
          assertOutstandingOwnership: async () => {
            ownershipReads++;
            if (held) throw Error("rental appeared during order read");
          },
        },
      },
    },
    async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.match(r.results[0].error, /rental appeared/);
      assert.equal(s.sent.length, 0);
      assert.equal(ownershipReads, 1);
    },
  );
});

test("incomplete or mismatched fresh order data never falls back to a stale allocation snapshot", async () => {
  for (const missing of ["delivered_qty", "refunded_qty", "purchased_qty"])
    await harness(
      {
        read: () => {
          const item = raw();
          delete item[missing];
          return item;
        },
      },
      async (g, s) => {
        const r = await g.deliverPendingOrders();
        assert.match(r.results[0].error, /incomplete/);
        assert.equal(s.sent.length, 0);
        assert.ok(s.listing.units.every((u) => !u.orderId));
      },
    );
  for (const change of [
    { buyer_id: "different" },
    { offer_id: "different" },
    { order_item_id: "different" },
  ])
    await harness({ read: () => raw(change) }, async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.match(r.results[0].error, /mismatch/);
      assert.equal(s.sent.length, 0);
    });
});

test("proof discovery failures accumulate across bounded partial successes until the full queue is read", async () => {
  let notices = 0;
  await harness(
    {
      extra: {
        "../utils/marketplaces": {
          g2gOrders: async (opts) => {
            if (opts.status === "delivering") return [];
            if (opts.nextKey === "bad") throw Error("older cursor rejected");
            const out = [];
            out.nextKey =
              opts.nextKey === "b" ? "bad" : opts.nextKey === "a" ? "b" : "a";
            return out;
          },
        },
        "../utils/telegram": {
          sendTelegram: async () => {
            notices++;
            return { sent: 1, failed: 0 };
          },
        },
      },
    },
    async (g) => {
      for (let i = 0; i < 8; i++)
        await g.sweepDeliveryProofs({ now: 1000 + i });
      assert.equal(notices, 1);
    },
  );
});
test("claim-at-sale bulk packs use whole account quantity and the same available predicate before selecting stock", async () => {
  const listing = {
    ...fixture([]),
    autoClaimSet: true,
    bulkOfferId: "pack",
    bulkPackSize: 5,
  };
  const candidates = ["held", "a", "b", "c", "d", "e"].map((login) => ({
    login,
    accountId: login,
  }));
  let claimQty, filtered;
  await harness(
    {
      listing,
      read: () => raw({ purchased_qty: 1 }),
      extra: {
        "../models/DropSet": {
          findById: () => ({
            lean: async () => ({ _id: "set", name: "Bundle" }),
          }),
        },
        "../utils/g2gStockEligibility": {
          eligibleArchiveUnits: async (_listing, rows, opts) => {
            assert.equal(opts.reservation, "available");
            return rows.filter((row) => row.login !== "held");
          },
        },
        "../utils/eldoradoFulfiller": {
          eldoradoDeliveryCode: (login, password) =>
            `Login: ${login}\nPassword: ${password}`,
          claimAccountsForSet: async (_set, qty, opts) => {
            claimQty = qty;
            filtered = await opts.candidateFilter(candidates);
            return filtered
              .slice(0, qty)
              .map((row) => ({ ...row, password: "synthetic" }));
          },
        },
      },
    },
    async (g, s) => {
      const r = await g.deliverPendingOrders();
      assert.equal(r.results[0].delivered, 1);
      assert.equal(claimQty, 5);
      assert.equal(filtered.length, 5);
      assert.equal(s.sent.length, 5);
      assert.ok(s.sent.every((text) => !text.includes("Login: held")));
    },
  );
});

test("different historical logins cannot prove two accounts when the archive identity guard finds one physical account", async () => {
  let rendered = 0;
  const listing = fixture(
    ["oldAlias", "newAlias"].map((login, i) => ({
      accountId: "id" + i,
      login,
      orderId: baseOrder.orderItemId,
      messagedAt: new Date(),
      deliveredAt: new Date(),
    })),
  );
  await harness(
    {
      listing,
      extra: {
        "../utils/marketplaces": proofMp(),
        "../utils/g2gStockEligibility": {
          assertDistinctArchiveIdentities: async (_row, units) => {
            assert.equal(units.length, 2);
            const error = Error("G2G proof identity: one physical account");
            error.__g2gProofIdentity = true;
            throw error;
          },
        },
        "../utils/g2gProofEvidence": {
          pendingOrderIds: async () => [],
          submitOriginals: async () => {
            rendered++;
            return {uploaded:1};
          },
        },
      },
    },
    async (g, s) => {
      const r = await g.sweepDeliveryProofs();
      assert.equal(r.notOurs, 1);
      assert.equal(r.uploaded, 0);
      assert.equal(rendered, 0);
      assert.match(s.notices[0], /Locally evidenced: 0/);
    },
  );
});
test("an unavailable historical identity lookup stays retryable instead of certifying a proof or claiming evidence is absent", async () => {
  let rendered = 0;
  const listing = fixture(
    ["a", "b"].map((login) => ({
      accountId: login,
      login,
      orderId: baseOrder.orderItemId,
      messagedAt: new Date(),
      deliveredAt: new Date(),
    })),
  );
  await harness(
    {
      listing,
      extra: {
        "../utils/marketplaces": proofMp(),
        "../utils/g2gStockEligibility": {
          assertDistinctArchiveIdentities: async () => {
            throw Error("identity lookup unavailable");
          },
        },
        "../utils/g2gProofEvidence": {
          pendingOrderIds: async () => [],
          submitOriginals: async () => rendered++,
        },
      },
    },
    async (g, s) => {
      const r = await g.sweepDeliveryProofs();
      assert.equal(r.failed, 1);
      assert.equal(r.notOurs, 0);
      assert.equal(rendered, 0);
      assert.equal(s.notices.length, 0);
    },
  );
});

test("a race-short archive claim releases only newly claimed IDs for this set and G2G tag", async () => {
  const released = [];
  const listing = { ...fixture([]), autoClaimSet: true };
  await harness(
    {
      listing,
      extra: {
        "../models/DropSet": {
          findById: () => ({
            lean: async () => ({ _id: "set", name: "Bundle" }),
          }),
        },
        "../utils/eldoradoFulfiller": {
          claimAccountsForSet: async () => [
            {
              accountId: "new-only",
              login: "newAccount",
              password: "synthetic",
            },
          ],
          releaseAccounts: async () => {
            throw Error("must never release every game tag");
          },
        },
        "../utils/dropReservation": {
          releaseSetForAccounts: async (...args) => released.push(args),
        },
      },
    },
    async (g) => {
      const r = await g.pickStock(listing, baseOrder, { dryRun: false });
      assert.match(r.error, /only 1 of 2/);
      assert.deepEqual(released, [[["new-only"], "set", "g2g"]]);
    },
  );
});

test("different Epic login aliases sharing one canonical account cannot prove two delivered accounts", async () => {
  let rendered = 0;
  await harness(
    {
      extra: {
        "../utils/marketplaces": proofMp(),
        "../utils/epicG2g": {
          proofFor: async () => ({
            listing: null,
            units: [],
            accounts: 1,
            identityLogins: ["oldEmail", "newEmail"],
            sentAt: new Date(),
          }),
        },
        "../utils/g2gProofEvidence": {
          pendingOrderIds: async () => [],
          submitOriginals: async () => {
            rendered++;
            return {uploaded:1};
          },
        },
      },
    },
    async (g, s) => {
      const r = await g.sweepDeliveryProofs();
      assert.equal(r.notOurs, 1);
      assert.equal(r.uploaded, 0);
      assert.equal(rendered, 0);
      assert.match(s.notices[0], /Locally evidenced: 1/);
    },
  );
});

test("archive units without source-set provenance are neither advertised nor handed over", async () => {
  const listing = fixture();
  delete listing.set;
  await harness({ listing }, async (g, s) => {
    assert.equal(await g.realStockFor(listing), 0);
    const r = await g.deliverPendingOrders();
    assert.ok(r.results[0].error);
    assert.equal(s.sent.length, 0);
    assert.ok(listing.units.every((u) => !u.orderId));
  });
});

test("browser intake runs reservation, buyer handover, quantity confirmation and original proof on the same order", async () => {
  const source = "seller_browser";
  const order = {...baseOrder, source, purchasedQty:1};
  const item = raw({seller_id:"12345", g2g_transport:source, payment_status:"paid", purchased_qty:1, delivered_qty:0,
    require_delivery_proof_to_credit_income:true, total_uploaded_proofs:0});
  const steps = [];
  const mp = {
    g2gOrderCounts: async () => ({preparing:item.delivered_qty ? 0 : 1, delivering:0, source}),
    g2gPendingOrders: async opts => {assert.equal(opts.source,source); return [order];},
    g2gOrder: async id => {assert.equal(id,order.orderItemId); return {...item};},
    g2gStartDeliver: async () => {}, g2gMarkDelivering: async () => {},
    g2gSetDeliveredQty: async (id, qty) => {
      assert.equal(id,order.orderItemId); assert.equal(qty,1); assert.deepEqual(steps,["buyer"]);
      item.delivered_qty = qty; item.order_item_status = "completed"; steps.push("confirmed");
    },
    // The proof list has not caught up yet. A just-confirmed delivery must
    // still be checked on the next sweep.
    g2gOrders: async () => [],
  };
  const extra = {
    "../utils/marketplaces":mp,
    "../utils/g2gChat": {
      MAX_MESSAGE_CHARS:5000, canSend:() => true,
      sendToBuyer:async (buyer,_text,options) => {
        assert.equal(buyer,order.buyerId);
        assert.equal(options.handover.order.orderItemId,order.orderItemId);
        await options.beforeSend();
        steps.push("buyer");
        return {confirmed:true};
      },
    },
    "../utils/g2gProofEvidence":{
      pendingOrderIds:async () => [],
      submitOriginals:async detail => {
        assert.equal(detail.order_item_id,order.orderItemId);assert.equal(detail.delivered_qty,1);
        steps.push("proof");
        return {uploaded:1,proofCount:1};
      },
    },
  };
  await harness({extra}, async (g,state) => {
    const delivered = await g.deliverPendingOrders();
    assert.equal(delivered.results[0].delivered,1);
    assert.equal(state.listing.units.filter(u => u.orderId === order.orderItemId && u.messagedAt).length,1);
    assert.equal((await g.sweepDeliveryProofs()).uploaded,1);
    assert.equal((await g.deliverPendingOrders()).checked,0);
    assert.deepEqual(steps,["buyer","confirmed","proof"]);
  });
});


test("an open payment dispute in the browser order stops allocation and disclosure", async () => {
  const item = raw({g2g_transport:"seller_browser", payment_status:"paid", payment_dispute:"open"});
  await harness({read:() => item},async (g,state) => {
    const result = await g.deliverPendingOrders();
    assert.match(result.results[0].error,/payment or case/);
    assert.ok(state.listing.units.every(unit => !unit.orderId));
    assert.equal(state.sent.length,0);
  });
});

test("a new paid order sends each account once, verifies the delivered count, then attaches one automatic receipt", async t => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const evidence = require("../utils/g2gProofEvidence");
  const { intentKey, orderIdentity } = require("../utils/g2gHandoverTransport");
  const { confirmDeliveredQuantity } = require("../utils/g2gDeliveredQuantity");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "g2g-full-order-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = evidence.createStore(dir);
  const seller = "301", id = "1700000000000ABC3-1";
  const listing = fixture();
  const order = { ...baseOrder, orderItemId: id, buyerId: "201", title: "Test game rewards" };
  const item = raw({
    order_item_id: id, seller_id: seller, buyer_id: order.buyerId, offer_title: order.title,
    service_id: "0765978e-3fdf-48b4-bed3-184823aa439e", payment_status: "paid",
    delivery_speed: "manual", offer_currency: "USD", amount: "2.00",
    require_delivery_proof: true, total_uploaded_proofs: 0,
  });
  const steps = [], confirmed = new Set();
  const readMain = async () => ({ ...item });
  const mp = {
    G2G_ITEMS_SERVICE: item.service_id,
    g2gSellerId: () => seller,
    g2gOrderCounts: async () => ({ preparing: item.delivered_qty ? 0 : 1 }),
    g2gPendingOrders: async () => [order],
    g2gOrders: async () => [], // The pending-proof page is one sweep behind.
    g2gOrder: async orderId => { assert.equal(orderId, id); return readMain(); },
    g2gStartDeliver: async () => {},
    g2gMarkDelivering: async () => { item.order_item_status = item.seller_sub_status = "delivering"; },
    g2gSetDeliveredQty: async (orderId, qty, context) => {
      assert.equal(orderId, id);
      return confirmDeliveredQuantity(context.order, qty, {
        seller, readMain,
        attempts: { create: async row => row, updateOne: async () => ({ modifiedCount: 1 }) },
        writeMain: async (add, onSend) => {
          assert.equal(add, 2);
          assert.deepEqual(steps, ["unit-1", "unit-2"]);
          onSend();
          item.delivered_qty += add;
          steps.push("delivered");
        },
      });
    },
    g2gUploadDeliveryProof: async (orderId, bytes, options) => {
      assert.equal(orderId, id);
      assert.equal(item.delivered_qty, 2);
      assert.equal(options.fileName, "seller-receipt.png");
      assert.equal((await require("sharp")(bytes).metadata()).format, "png");
      steps.push("receipt");
      item.total_uploaded_proofs++;
    },
  };
  await harness({ listing, extra: {
    "../utils/marketplaces": mp,
    "../models/MarketplaceListing": {
      findOne: async () => listing,
      find: () => ({ lean: async () => [listing] }),
    },
    "../models/G2gHandoverIntent": {
      exists: async q => q.confirmed && q.orderKey === orderIdentity(order, seller) && confirmed.has(q._id),
    },
    "../utils/g2gBrowserClient": { installed: () => true, status: async () => ({ state: "sign_in_required" }) },
    "../utils/g2gProofEvidence": { ...evidence, ...store },
    "../utils/g2gChat": {
      MAX_MESSAGE_CHARS: 5000, canSend: () => true,
      sendToBuyer: async (buyer, text, { beforeSend, handover }) => {
        assert.equal(buyer, order.buyerId);
        await beforeSend();
        assert.ok(text.includes("Login: " + listing.units[steps.length].login));
        steps.push(handover.part);
        confirmed.add(intentKey(seller, handover.order, handover.part)._id);
        return { confirmed: true };
      },
    },
  }}, async g => {
    const result = await g.deliverPendingOrders();
    assert.equal(result.results[0].delivered, 2, result.results[0].error || result.results[0].detail);
    assert.equal((await g.sweepDeliveryProofs()).uploaded, 1);
    assert.equal((await g.deliverPendingOrders()).checked, 0);
    assert.equal((await g.sweepDeliveryProofs()).uploaded, 0);
    assert.deepEqual(steps, ["unit-1", "unit-2", "delivered", "receipt"]);
    assert.equal((await store.list(evidence.bind(item)))[0].state, "uploaded");
  });
});

test("a private hold excludes only the specified order from delivery and proof, including staged files and restarts", async t => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { createStore } = require("../utils/g2gProofEvidence");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "g2g-hold-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const held = "1700000000000ABC4-1", other = "1700000000000ABC4-2";
  const row = { orderItemId: held, buyerId: "201", offerId: "G123" };
  const details = {
    seller_id: "301", buyer_id: row.buyerId, offer_id: row.offerId,
    order_item_status: "completed", purchased_qty: 1, delivered_qty: 1,
    refunded_qty: 0, total_uploaded_proofs: 1,
  };
  const store = createStore(dir);
  await fs.mkdir(path.join(dir, "holds"));
  await fs.writeFile(path.join(dir, "holds", held.toLowerCase()), "");
  const file = path.join(dir, "sample.png");
  const bytes = Buffer.from("89504e470d0a1a0a0000000d4948445254657374", "hex");
  await fs.writeFile(file, bytes);
  await store.stage({ ...details, order_item_id: held }, { path: file, size: bytes.length });
  const reads = [];
  for (let pass = 0; pass < 2; pass++) {
    const journal = createStore(dir);
    const orders = [row, { ...row, orderItemId: other }];
    await harness({ extra: {
      "../utils/g2gProofEvidence": journal,
      "../utils/marketplaces": {
        g2gOrderCounts: async () => ({ delivering: 2 }),
        g2gPendingOrders: async () => orders,
        g2gOrders: async ({ status }) => status === "completed" ? orders : [],
        g2gOrder: async id => {
          reads.push(id);
          return { ...details, order_item_id: id };
        },
      },
    }}, async (g, state) => {
      const delivery = await g.deliverPendingOrders();
      assert.equal(delivery.results[0].skipped, "operator hold");
      const sweep = await g.sweepDeliveryProofs();
      assert.equal(sweep.checked, 1);
      assert.equal(sweep.already, 1);
      assert.equal(sweep.uploaded, 0);
      assert.deepEqual(state.sent, []);
      assert.deepEqual(state.confirmed, []);
      assert.deepEqual(await journal.pendingOrderIds(), [held]);
    });
  }
  assert.deepEqual(reads, [other, other, other, other]);
});

test("an unreadable order hold directory stops both jobs before they can act", async t => {
  const fs = require("node:fs/promises");
  const path = require("node:path");
  const { createStore } = require("../utils/g2gProofEvidence");
  const dir = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "g2g-bad-hold-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "holds"), "");
  await harness({ extra: {
    "../utils/g2gProofEvidence": createStore(dir),
    "../utils/marketplaces": {
      g2gOrderCounts: async () => ({ delivering: 1 }),
      g2gPendingOrders: async () => [baseOrder],
      g2gOrders: async () => [baseOrder],
    },
  }}, async (g, state) => {
    await assert.rejects(g.deliverPendingOrders(), { code: "ENOTDIR" });
    await assert.rejects(g.sweepDeliveryProofs(), { code: "ENOTDIR" });
    assert.deepEqual(state.sent, []);
    assert.deepEqual(state.confirmed, []);
  });
});
