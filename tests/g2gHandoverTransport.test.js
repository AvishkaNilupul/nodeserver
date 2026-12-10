const test = require("node:test");
const assert = require("node:assert/strict");
const {
  dispatchOrderMessage,
  confirmOrderQuantity,
} = require("../utils/g2gHandoverTransport");

const seller = "100",
  buyer = "200";
const order = {
  orderItemId: "1234567890123ABCD-1",
  offerId: "G100",
  buyerId: buyer,
  purchasedQty: 2,
  refundedQty: 0,
  deliveredQty: 0,
  raw: { seller_id: seller },
};
const site = { ...order, source: "seller_browser" };
const when = new Date("2025-01-01T00:00:00Z");
const match = (entry, query) =>
  Object.entries(query).every(([k, v]) => entry[k] === v);
function fixture() {
  const rows = new Map();
  const search = (q) => [...rows.values()].find((row) => match(row, q));
  const lean = (row) => ({ lean: async () => row && { ...row } });
  const intents = {
    findOneAndUpdate(key, update) {
      if (!search(key)) rows.set(key._id, { ...update.$setOnInsert });
      return lean(search(key));
    },
    findOne: (q) => lean(search(q)),
    async updateOne(q, update) {
      const row = search(q);
      if (!row) return { modifiedCount: 0 };
      Object.assign(row, update.$set);
      return { modifiedCount: 1 };
    },
    exists: async (q) => Boolean(search(q)),
  };
  const rpc = [];
  let history = false,
    delivered = 0;
  const browser = {
    async deliverMessage(id, body, merchant) {
      rpc.push({ id, body, merchant });
      if (body.verifyOnly && !history) throw new Error("HANDOVER_UNCONFIRMED");
      history = true;
      return { confirmed: true, messageId: 12 };
    },
    async fulfillmentOrder(id) {
      return {
        order_item_id: id,
        seller_id: seller,
        buyer_id: buyer,
        offer_id: order.offerId,
        purchased_qty: 2,
        refunded_qty: 0,
        delivered_qty: delivered,
      };
    },
    async advanceDelivery(id, body, merchant) {
      rpc.push({ id, body, merchant });
      delivered = body.targetQty;
      return { delivered_qty: delivered };
    },
  };
  return {
    intents,
    rpc,
    browser,
    history: () => {
      history = true;
    },
    mark: (n) => {
      delivered = n;
    },
    send: (
      o,
      legacy,
      extra = {},
      body = "a synthetic fixture",
      part = "unit-1",
    ) =>
      dispatchOrderMessage(
        o.buyerId,
        body,
        {
          handover: { order: o, part, ...extra },
          since: when,
          beforeSend: async () => {},
        },
        legacy,
        { browser, intents, seller },
      ),
  };
}
test("an incomplete legacy submission can only reconcile, even when discovery later returns to legacy", async () => {
  const f = fixture();
  let attempts = 0;
  await assert.rejects(
    f.send(order, async (_buyer, _text, opts) => {
      await opts.beforeSend();
      attempts++;
      throw new Error("socket closed");
    }),
    /socket closed/,
  );
  await assert.rejects(f.send(site, assert.fail), /HANDOVER_UNCONFIRMED/);
  await assert.rejects(f.send(order, assert.fail), /HANDOVER_UNCONFIRMED/);
  f.history();
  assert.equal((await f.send(order, assert.fail)).confirmed, true);
  assert.equal((await f.send(order, assert.fail)).alreadySent, true);
  assert.equal(attempts, 1);
  assert.deepEqual(
    f.rpc.map((e) => e.body.verifyOnly),
    [true, true, true],
  );
});
test("legacy failure before submission migrates to browser and cannot change recipient, offer or body", async () => {
  const f = fixture();
  await assert.rejects(
    f.send(order, async () => {
      throw new Error("sign in");
    }),
    /sign in/,
  );
  assert.equal((await f.send(site, assert.fail)).confirmed, true);
  assert.equal(f.rpc[0].body.verifyOnly, false);
  assert.equal((await f.send(order, assert.fail)).alreadySent, true);
  for (const [changed, body] of [
    [{ ...site, offerId: "G200" }, undefined],
    [{ ...site, buyerId: "300" }, undefined],
    [site, "other text"],
  ])
    await assert.rejects(
      f.send(changed, assert.fail, {}, body),
      /plan changed/,
    );
  assert.equal(f.rpc.length, 1);
});
test("an older handover or a previously issued operator paste is verification-only", async () => {
  for (const flags of [{ operatorPending: true }, { previousPlan: true }]) {
    const f = fixture();
    await assert.rejects(
      f.send(order, assert.fail, flags),
      /HANDOVER_UNCONFIRMED/,
    );
    assert.equal(f.rpc[0].body.verifyOnly, true);
    await assert.rejects(f.send(order, assert.fail), /HANDOVER_UNCONFIRMED/);
    f.history();
    assert.equal((await f.send(order, assert.fail)).confirmed, true);
  }
});
test("browser-confirmed farm and ordinary handovers always use the native counter after legacy recovery", async () => {
  for (const part of ["farm", "unit-1"]) {
    const f = fixture();
    await f.send(site, assert.fail, {}, undefined, part);
    assert.equal(
      (await confirmOrderQuantity(order, 2, seller, f.browser, f.intents))
        .delivered_qty,
      2,
    );
    assert.equal(
      (await confirmOrderQuantity(order, 2, seller, f.browser, f.intents))
        .alreadyDelivered,
      true,
    );
    assert.equal(f.rpc.filter((e) => e.body.stage === "confirm").length, 1);
    await assert.rejects(
      confirmOrderQuantity(
        { ...order, buyerId: "999" },
        2,
        seller,
        f.browser,
        f.intents,
      ),
      /order changed/,
    );
  }
});
test("an earlier delivered-quantity attempt with no current receipt is reconciled without incrementing", async () => {
  const f = fixture();
  await assert.rejects(
    confirmOrderQuantity(order, 2, seller, f.browser, f.intents),
    /earlier handover/,
  );
  f.mark(1);
  await assert.rejects(
    confirmOrderQuantity(order, 2, seller, f.browser, f.intents),
    /earlier handover/,
  );
  f.mark(2);
  assert.equal(
    (await confirmOrderQuantity(order, 2, seller, f.browser, f.intents))
      .alreadyDelivered,
    true,
  );
  assert.deepEqual(f.rpc, []);
});
