"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { orderQuantities } = require("./g2gOrderGuard");
const { orderIdentity, intentKey } = require("./g2gHandoverTransport");
const {
  accountsForUnits,
  packMismatch,
  titlePackSize,
} = require("./bulkPacks/packMath");
const review = (reason) =>
  Object.assign(
    new Error("G2G delivered count: " + reason + "; operator review required"),
    { code: "DELIVERY_RESULT_UNKNOWN" },
  );

function checked(item, order, seller, target) {
  const q = orderQuantities(order);
  if (
    !item ||
    String(item.order_item_id) !== String(order.orderItemId) ||
    String(item.seller_id) !== seller ||
    String(item.buyer_id) !== String(order.buyerId) ||
    String(item.offer_id) !== String(order.offerId) ||
    item.purchased_qty !== q.purchased ||
    item.refunded_qty !== q.refunded ||
    !Number.isSafeInteger(item.delivered_qty) ||
    item.delivered_qty < 0 ||
    item.delivered_qty > q.purchased ||
    !Number.isSafeInteger(target) ||
    target < 1 ||
    target > q.target
  )
    throw review("order identity or quantities changed");
  return item;
}

function actionable(item, target) {
  const remaining = item.purchased_qty - item.refunded_qty - item.delivered_qty;
  if (
    item.payment_status !== "paid" ||
    item.delivery_speed !== "manual" ||
    item.order_item_status !== "delivering" ||
    item.payment_dispute === "open" ||
    item.is_seller_refund ||
    item.vod_review ||
    item.session_qty ||
    (item.report_case && item.report_case_status !== "close") ||
    remaining < 1 ||
    !["delivering", "delivering_in_progress", "partial_delivered"].includes(
      item.seller_sub_status,
    ) ||
    (item.processed_qty != null &&
      (!Number.isSafeInteger(item.processed_qty) ||
        item.processed_qty < 0 ||
        item.processed_qty > item.purchased_qty ||
        target - item.delivered_qty > item.purchased_qty - item.processed_qty))
  )
    throw review("order is not eligible for a quantity increment");
}

// Confirm EACH reserved account's durable handover, not merely one message on
// a multi-account order. Only metadata is read; no credentials are decoded.
async function assertConfirmedHandover(order, seller, target, deps = {}) {
  const Listing = deps.Listing || require("../models/MarketplaceListing");
  const Farm = deps.Farm || require("../models/FarmServiceOrder");
  const intents = deps.intents || require("../models/G2gHandoverIntent");
  const id = String(order.orderItemId),
    key = orderIdentity(order, seller);
  const rows = await Listing.find(
    { marketplace: "g2g", "units.orderId": id },
    {
      externalId: 1,
      bulkOfferId: 1,
      bulkPackSize: 1,
      title: 1,
      g2gOrderProgress: 1,
      "units.orderId": 1,
      "units.messagedAt": 1,
      "units.g2gHandoverOrdinal": 1,
      "units.g2gHandoverTotal": 1,
    },
  ).lean();
  const farm = await Farm.findOne(
    { market: "g2g", orderId: "g2g:" + id },
    {
      offerId: 1,
      buyerUsername: 1,
      quantity: 1,
      messageSentAt: 1,
      state: 1,
      "accounts.poolId": 1,
    },
  ).lean();
  let parts;
  if (rows.length === 1 && !farm) {
    const row = rows[0],
      units = (row.units || []).filter((u) => u.orderId === id);
    const progress = (row.g2gOrderProgress || []).filter(
      (p) => p.orderId === id,
    );
    const baseline = progress[0]?.initialDeliveredQty ?? 0;
    const offset = accountsForUnits(row, baseline),
      total = accountsForUnits(row, orderQuantities(order).target);
    if (
      String(row.externalId) !== String(order.offerId) ||
      packMismatch(row) ||
      progress.length > 1 ||
      !Number.isSafeInteger(baseline) ||
      baseline < 0 ||
      baseline >= target ||
      units.length !== accountsForUnits(row, target - baseline) ||
      units.some(
        (u) =>
          !u.messagedAt ||
          !Number.isSafeInteger(u.g2gHandoverOrdinal) ||
          u.g2gHandoverOrdinal <= offset ||
          u.g2gHandoverOrdinal > offset + units.length ||
          u.g2gHandoverTotal !== total,
      ) ||
      new Set(units.map((u) => u.g2gHandoverOrdinal)).size !== units.length
    )
      throw review("account handover coverage is incomplete");
    parts = units.map((u) => "unit-" + u.g2gHandoverOrdinal);
  } else if (!rows.length && farm) {
    if (
      !farm.messageSentAt ||
      farm.state === "cancelled" ||
      String(farm.offerId) !== String(order.offerId) ||
      String(farm.buyerUsername) !== String(order.buyerId) ||
      farm.quantity !== target * (titlePackSize(order.title) || 1) ||
      !Array.isArray(farm.accounts) ||
      farm.accounts.length !== farm.quantity
    )
      throw review("farm handover coverage is incomplete");
    parts = ["farm"];
  } else throw review("handover ownership is missing or ambiguous");
  for (const part of parts)
    if (
      !(await intents.exists({
        ...intentKey(seller, order, part),
        orderKey: key,
        confirmed: true,
      }))
    )
      throw review("chat handover is not confirmed");
}

const result = (item) => ({
  order_item_id: item.order_item_id,
  delivered_qty: item.delivered_qty,
  purchased_qty: item.purchased_qty,
});

async function confirmDeliveredQuantity(order, target, deps) {
  const { seller, browser, readMain, writeMain } = deps;
  if (
    !/^\d{1,20}$/.test(seller) ||
    !order?.orderItemId ||
    !order.offerId ||
    !order.buyerId ||
    (order.raw?.seller_id != null && String(order.raw.seller_id) !== seller)
  )
    throw review("confirmed handover order required");
  // Validate the requested target even before claiming a writer.
  const q = orderQuantities(order);
  if (!Number.isSafeInteger(target) || target < 1 || target > q.target)
    throw review("invalid cumulative target");
  const attempts = deps.attempts || require("../models/G2gQuantityAttempt");
  const key = {
    _id: createHash("sha256")
      .update(JSON.stringify([seller, String(order.orderItemId)]))
      .digest("hex"),
  };
  const identity = orderIdentity(order, seller),
    owner = randomUUID();
  let previous,
    transport = "main";
  const readCurrent = async () => {
    if (browser) {
      try {
        const item = await browser.fulfillmentOrder(
          String(order.orderItemId),
          seller,
        );
        transport = "browser";
        return checked(item, order, seller, target);
      } catch (error) {
        // A read-only sign-out is the sole reason to change routes.
        if (error.code !== "SIGN_IN_REQUIRED") throw error;
      }
    }
    return checked(await readMain(), order, seller, target);
  };
  try {
    await attempts.create({
      ...key,
      orderKey: identity,
      owner,
      state: "pending",
      targetQty: target,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const state = await attempts.findOne(key).lean();
    if (!state || state.orderKey !== identity)
      throw review("quantity writer identity changed");
    if (
      !["pending", "confirmed", "rejected"].includes(state.state) ||
      !Number.isSafeInteger(state.targetQty) ||
      state.targetQty < 1 ||
      state.targetQty > q.purchased ||
      typeof state.owner !== "string" ||
      !state.owner
    )
      throw review("quantity writer record is invalid");
    if (state.state === "pending") {
      // Never steal/release a pending claim, including when another process is
      // still active. A read may establish success but grants no second write.
      const back = checked(await readMain(), order, seller, target);
      if (back.delivered_qty >= target && back.delivered_qty >= state.targetQty)
        return { ...result(back), alreadyDelivered: true };
      throw review("an earlier quantity attempt is unresolved");
    }
    if (state.state === "confirmed") {
      // A crash can leave the listing unstamped after G2G acknowledged a
      // count. Never let a stale marketplace read repeat that increment.
      previous = state;
      if (target <= previous.targetQty) {
        const back = await readCurrent();
        if (back.delivered_qty < previous.targetQty)
          throw review("delivery count fell below the confirmed quantity");
        return { ...result(back), alreadyDelivered: true };
      }
    }
    const claimed = await attempts.updateOne(
      { ...key, owner: state.owner, state: state.state },
      {
        $set: {
          owner,
          state: "pending",
          targetQty: target,
          beforeQty: previous?.targetQty ?? 0,
          transport: "",
        },
      },
    );
    if (claimed.modifiedCount !== 1)
      throw review("another quantity writer owns this order");
  }
  let sent = false;
  const finish = async (changes) => {
    const r = await attempts.updateOne(
      { ...key, owner, state: "pending" },
      { $set: changes },
    );
    if (r.modifiedCount !== 1) throw review("quantity writer claim changed");
  };
  // A failed larger request cannot revoke an earlier confirmation. Keep the
  // new owner token so stale contenders cannot reclaim the restored record.
  const rejectAttempt = () =>
    finish(
      previous
        ? {
            state: "confirmed",
            targetQty: previous.targetQty,
            beforeQty: previous.beforeQty ?? 0,
            transport: previous.transport ?? "",
          }
        : { state: "rejected" },
    );
  try {
    const item = await readCurrent();
    if (previous && item.delivered_qty < previous.targetQty)
      throw review("delivery count fell below the confirmed quantity");
    if (item.delivered_qty >= target) {
      await finish({ state: "confirmed", targetQty: item.delivered_qty });
      return { ...result(item), alreadyDelivered: true };
    }
    actionable(item, target);
    await (deps.assertHandover || assertConfirmedHandover)(
      order,
      seller,
      target,
    );
    const recorded = await attempts.updateOne(
      { ...key, owner, state: "pending" },
      { $set: { transport, beforeQty: item.delivered_qty } },
    );
    if (recorded.modifiedCount !== 1)
      throw review("quantity writer claim changed");
    let error;
    try {
      if (transport === "browser") {
        sent = true; // the RPC may outlive its client; leave pending on doubt
        await browser.advanceDelivery(
          String(order.orderItemId),
          {
            stage: "confirm",
            targetQty: target,
            buyerId: String(order.buyerId),
            offerId: String(order.offerId),
            purchasedQty: q.purchased,
            refundedQty: q.refunded,
            deliveredQty: item.delivered_qty,
          },
          seller,
        );
      } else {
        await writeMain(target - item.delivered_qty, () => {
          sent = true;
        });
      }
    } catch (e) {
      error = e;
    }
    if (!sent && error) throw error;
    // Same-route read-back only. Missing acknowledgements are reconciled by
    // reading, never by another increment or a change of transport.
    let back;
    try {
      back = checked(
        await (transport === "browser"
          ? browser.fulfillmentOrder(String(order.orderItemId), seller)
          : readMain()),
        order,
        seller,
        target,
      );
    } catch {
      throw review("quantity read-back is unconfirmed");
    }
    if (back.delivered_qty >= target) {
      await finish({ state: "confirmed", targetQty: back.delivered_qty });
      return result(back);
    }
    if (
      transport === "main" &&
      error?.__g2g === true &&
      [400, 401, 403, 422].includes(error.status)
    ) {
      await rejectAttempt();
      throw review("quantity request was refused");
    }
    throw review("quantity result is unconfirmed");
  } catch (error) {
    if (!sent) await rejectAttempt();
    throw error;
  }
}

module.exports = { confirmDeliveredQuantity, assertConfirmedHandover };
