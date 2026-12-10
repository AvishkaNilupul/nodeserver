"use strict";

const { createHash } = require("node:crypto");
const { orderQuantities } = require("./g2gOrderGuard");
const hash = (parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const fromBrowser = (order) =>
  order?.source === "seller_browser" ||
  order?.raw?.g2g_transport === "seller_browser";

function serviceConfigured(order) {
  // The config outlives the worker socket during a restart.
  return (
    fromBrowser(order) ||
    require("node:fs").existsSync("/etc/g2g-seller-browser.conf") ||
    require("./g2gBrowserClient").installed()
  );
}

function orderIdentity(order, seller) {
  return hash([
    seller,
    String(order.orderItemId),
    String(order.offerId),
    String(order.buyerId),
  ]);
}

// The two writers contend on the same durable submission claim. An incomplete
// legacy attempt may be reconciled in the website's history after a restart.
async function dispatchOrderMessage(buyer, text, options, legacy, deps = {}) {
  const { order, part, previousPlan, operatorPending } = options.handover;
  const website = deps.browser || require("./g2gBrowserClient");
  const intents = deps.intents || require("../models/G2gHandoverIntent");
  const seller = String(deps.seller || require("./marketplaces").g2gSellerId());
  const id = String(order.orderItemId);
  const buyerId = String(buyer);
  if (
    buyerId !== String(order.buyerId) ||
    (order.raw?.seller_id && String(order.raw.seller_id) !== seller)
  )
    throw new Error("G2G seller or buyer changed during handover");
  const orderKey = orderIdentity(order, seller);
  const messageHash = hash([orderKey, text]);
  const key = { _id: hash([seller, id, part]) };
  // A reservation created under an older writer may already have reached the
  // service (or the seller's paste queue) without an application receipt.
  const unknown = Boolean(previousPlan || operatorPending);
  const first = {
    ...key,
    orderKey,
    messageHash,
    transport: fromBrowser(order) || unknown ? "browser" : "legacy",
    legacySubmitted: unknown,
    confirmed: false,
  };
  let state;
  try {
    state = await intents
      .findOneAndUpdate(
        key,
        { $setOnInsert: first },
        { new: true, upsert: true },
      )
      .lean();
  } catch (e) {
    if (e.code !== 11000) throw e;
    state = await intents.findOne(key).lean();
  }
  if (!state || state.messageHash !== messageHash)
    throw new Error("G2G handover plan changed");
  if (state.confirmed) return { confirmed: true, alreadySent: true };
  if (operatorPending || (fromBrowser(order) && state.transport === "legacy")) {
    const changes = { transport: "browser" };
    if (operatorPending) changes.legacySubmitted = true;
    await intents.updateOne({ ...key, confirmed: false }, { $set: changes });
    state = await intents.findOne(key).lean();
  }
  let result;
  if (state.transport === "browser") {
    const q = orderQuantities(order);
    if (options.beforeSend && !state.legacySubmitted)
      await options.beforeSend();
    result = await website.deliverMessage(
      id,
      {
        buyerId,
        offerId: String(order.offerId),
        text,
        handoverId: part,
        since: new Date(options.since).toISOString(),
        purchasedQty: q.purchased,
        deliveredQty: q.delivered,
        refundedQty: q.refunded,
        verifyOnly: state.legacySubmitted,
      },
      seller,
    );
  } else {
    result = await legacy(buyerId, text, {
      ...options,
      beforeSend: async () => {
        if (options.beforeSend) await options.beforeSend();
        const claimed = await intents.updateOne(
          {
            ...key,
            transport: "legacy",
            legacySubmitted: false,
            confirmed: false,
          },
          { $set: { legacySubmitted: true } },
        );
        if (claimed.modifiedCount !== 1)
          throw new Error(
            "G2G has an outstanding handover attempt awaiting verified history",
          );
      },
    });
  }
  if (result?.confirmed !== true)
    throw new Error("G2G handover has no verified acknowledgement");
  await intents.updateOne(
    { ...key, messageHash },
    { $set: { confirmed: true } },
  );
  return result;
}

// Installed seller-browser hosts have one incremental writer, including when
// legacy order discovery recovers. The worker's durable journal serializes and
// reconciles that writer. A historical handover with no receipt from this
// implementation could already have an in-flight legacy increment.
async function confirmOrderQuantity(
  order,
  target,
  seller,
  browser,
  intents = require("../models/G2gHandoverIntent"),
) {
  const id = String(order.orderItemId);
  const current = await browser.fulfillmentOrder(id, seller);
  const q = orderQuantities(order);
  if (
    !current ||
    String(current.order_item_id) !== id ||
    String(current.seller_id) !== seller ||
    String(current.buyer_id) !== String(order.buyerId) ||
    String(current.offer_id) !== String(order.offerId) ||
    current.purchased_qty !== q.purchased ||
    current.refunded_qty !== q.refunded ||
    !Number.isSafeInteger(current.delivered_qty) ||
    current.delivered_qty < 0 ||
    current.delivered_qty > current.purchased_qty ||
    !Number.isSafeInteger(target) ||
    target < 1 ||
    target > q.target
  )
    throw new Error("G2G seller order changed before quantity confirmation");
  if (current.delivered_qty >= target)
    return {
      alreadyDelivered: true,
      delivered_qty: current.delivered_qty,
      purchased_qty: current.purchased_qty,
    };
  if (
    !(await intents.exists({
      orderKey: orderIdentity(order, seller),
      confirmed: true,
    }))
  )
    throw new Error(
      "G2G has an earlier handover without a quantity receipt; reconcile it on the seller order page",
    );
  return browser.advanceDelivery(
    id,
    {
      stage: "confirm",
      targetQty: target,
      buyerId: String(order.buyerId),
      offerId: String(order.offerId),
      purchasedQty: q.purchased,
      refundedQty: q.refunded,
      deliveredQty: current.delivered_qty,
    },
    seller,
  );
}

module.exports = {
  dispatchOrderMessage,
  confirmOrderQuantity,
  serviceConfigured,
  fromBrowser,
};
