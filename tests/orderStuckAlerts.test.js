// A PAID bundle order that keeps failing for a reason the fulfillers' alert
// lists do not name (a thrown send, the shelf emptied by another market's sale,
// a chat that is not open yet) used to reach only the process log while the
// buyer waited. These pin the page that now goes out once such an order has
// failed for 10 minutes: once per order, never for a delivered one, never for a
// rent-farm order (it has a watch of its own) or a dry run.
//
// No Mongo, no network: every collaborator is stubbed on its shared module
// object. getAutoFarm is destructured by the fulfillers at load, so it is
// replaced before they are required. All ids and names are made up.
process.env.CRED_SECRET ||= "test";

const test = require("node:test");
const assert = require("node:assert/strict");

const settings = require("../utils/settings");
let autoFarm = {};
settings.getAutoFarm = () => autoFarm;

const mp = require("../utils/marketplaces");
const telegram = require("../utils/telegram");
const intake = require("../utils/intakeWatch");
const operatorFarm = require("../utils/operatorFarm");
const paFarm = require("../utils/playerauctionsFarmService");
const eldFarm = require("../utils/eldoradoFarmService");
const { createStuckWatch } = require("../utils/orderStuckWatch");
const pa = require("../utils/playerauctionsFulfiller");
const eld = require("../utils/eldoradoFulfiller");

const MIN = 60 * 1000;

// Shared stubs: Telegram is captured, intake/pool checks are inert.
const sent = [];
telegram.sendTelegram = async (t) => {
  sent.push(String(t));
  return true;
};
for (const k of Object.keys(intake)) if (typeof intake[k] === "function") intake[k] = async () => {};
operatorFarm.previewFreshAccounts = async () => ({ eligibleTotal: 999 });

function reset() {
  sent.length = 0;
  pa.alertedOrders.clear();
  eld.alertedOrders.clear();
  pa.stuckOrders.keepOnly([]);
  eld.stuckOrders.keepOnly([]);
}

/* ------------------------------ the clock ------------------------------ */

test("the stuck clock: due only after the wait, cleared by a delivery, pruned by the pending list", () => {
  let t = 1000;
  const w = createStuckWatch({ afterMs: 10 * MIN, now: () => t });
  assert.deepEqual(w.failed("A"), { due: false, minutes: 0 });
  t += 9 * MIN;
  assert.equal(w.failed("A").due, false, "9 minutes is not yet stuck");
  t += MIN;
  assert.deepEqual(w.failed("A"), { due: true, minutes: 10 });
  w.cleared("A");
  assert.equal(w.failed("A").due, false, "a delivery starts the clock again");
  w.failed("B");
  w.keepOnly(["B"]);
  assert.equal(w.size(), 1, "an order no longer pending is forgotten");
  assert.deepEqual(w.failed(""), { due: false, minutes: 0 }, "no id, no clock");
  assert.throws(() => createStuckWatch({ afterMs: 0 }), /afterMs/);
});

/* --------------------------- PlayerAuctions --------------------------- */

function paSetup(orders) {
  autoFarm = { playerauctionsAutoDeliver: true, playerauctionsDeliverDryRun: false };
  mp.keyStatus = () => ({ playerauctions: { configured: true }, eldorado: { configured: true } });
  mp.playerauctionsPendingOrders = async () => orders;
  paFarm.deliverFarmOrder = async () => null;
}

test("PlayerAuctions: a bundle order failing for an unlisted reason pages once after 10 minutes", async () => {
  reset();
  let t = Date.parse("2026-11-01T00:00:00Z");
  pa._setStuckClock(() => t);
  const order = { orderId: "90000001", orderTitle: "Made-up Game | 3 Codes Bundle", name: "buyer1", price: "$5" };
  paSetup([order]);
  const deliver = async () => ({ orderId: "90000001", error: "only 0 of 1 account(s) left for this order" });
  try {
    await pa.deliverPendingOrders({ deliver });
    t += 5 * MIN;
    await pa.deliverPendingOrders({ deliver });
    assert.equal(sent.length, 0, "a few minutes of failing is not a page yet");
    t += 6 * MIN;
    await pa.deliverPendingOrders({ deliver });
    assert.equal(sent.length, 1, "past 10 minutes the owner is told");
    assert.match(sent[0], /90000001 is PAID/);
    assert.match(sent[0], /still failing after 11 min: only 0 of 1 account/);
    t += 5 * MIN;
    await pa.deliverPendingOrders({ deliver });
    assert.equal(sent.length, 1, "once per order, not once a minute");
  } finally {
    pa._setStuckClock(null);
  }
});

test("PlayerAuctions: a thrown hand-over is clocked too; a delivered order is forgotten", async () => {
  reset();
  let t = Date.parse("2026-11-01T01:00:00Z");
  pa._setStuckClock(() => t);
  const order = { orderId: "90000002", orderTitle: "Made-up bundle" };
  paSetup([order]);
  let mode = "throw";
  const deliver = async () => {
    if (mode === "throw") throw new Error("send failed: made-up network error");
    return { orderId: "90000002", delivered: 1, messages: 1 };
  };
  try {
    await pa.deliverPendingOrders({ deliver });
    t += 4 * MIN;
    mode = "ok";
    await pa.deliverPendingOrders({ deliver });
    mode = "throw";
    t += 8 * MIN; // 12 min after the first failure, but the delivery cleared it
    await pa.deliverPendingOrders({ deliver });
    assert.equal(sent.length, 0, "the clock restarted at the delivery");
    t += 11 * MIN;
    await pa.deliverPendingOrders({ deliver });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /still failing after 11 min: send failed/);
  } finally {
    pa._setStuckClock(null);
  }
});

test("PlayerAuctions: rent-farm orders and dry runs are never clocked here", async () => {
  reset();
  let t = Date.parse("2026-11-01T02:00:00Z");
  pa._setStuckClock(() => t);
  const order = { orderId: "90000003", orderTitle: "Made-up farm window" };
  paSetup([order]);
  paFarm.deliverFarmOrder = async () => ({ orderId: "90000003", error: "farm provisioning failed (made up)" });
  try {
    await pa.deliverPendingOrders({ deliver: async () => assert.fail("a rent-farm order never reaches the bundle path") });
    t += 30 * MIN;
    await pa.deliverPendingOrders({ deliver: async () => assert.fail("never") });
    assert.equal(pa.stuckOrders.size(), 0);
    paFarm.deliverFarmOrder = async () => null;
    autoFarm = { playerauctionsAutoDeliver: true, playerauctionsDeliverDryRun: true };
    const deliver = async () => ({ orderId: "90000003", error: "dry-run failure (made up)" });
    await pa.deliverPendingOrders({ deliver });
    t += 30 * MIN;
    await pa.deliverPendingOrders({ deliver });
    assert.equal(sent.length, 0, "a dry run pages nothing");
  } finally {
    pa._setStuckClock(null);
  }
});

/* ------------------------------- Eldorado ------------------------------- */

function eldSetup(orders) {
  autoFarm = { eldoradoAutoDeliver: true, eldoradoDeliverDryRun: false };
  mp.keyStatus = () => ({ eldorado: { configured: true }, playerauctions: { configured: true } });
  mp.eldoradoEnsureFreshSession = async () => {};
  mp.eldoradoPaidOrders = async () => orders;
  eldFarm.deliverFarmOrder = async () => null;
}

test("Eldorado: an order whose chat is not open yet pages after 10 minutes, saying how to unblock it", async () => {
  reset();
  let t = Date.parse("2026-11-01T03:00:00Z");
  eld._setStuckClock(() => t);
  const order = { id: "eld-made-up-1", orderOfferDetails: { offerTitle: "Made-up Game | 2 Codes Bundle" } };
  eldSetup([order]);
  const deliver = async () => ({ orderId: "eld-made-up-1", error: "Eldorado chat: order has no talkJsConversationId" });
  try {
    await eld.deliverPaidOrders({ deliver });
    t += 9 * MIN;
    await eld.deliverPaidOrders({ deliver });
    assert.equal(sent.length, 0);
    t += 2 * MIN;
    await eld.deliverPaidOrders({ deliver });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /eld-made-up-1 is PAID/);
    assert.match(sent[0], /still failing after 11 min/);
    assert.match(sent[0], /opening this order's page on Eldorado creates its chat/);
    t += 10 * MIN;
    await eld.deliverPaidOrders({ deliver });
    assert.equal(sent.length, 1, "once per order");
  } finally {
    eld._setStuckClock(null);
  }
});

test("Eldorado: a thrown send is clocked; a FunPay resale result (it pages itself) is not", async () => {
  reset();
  let t = Date.parse("2026-11-01T04:00:00Z");
  eld._setStuckClock(() => t);
  const a = { id: "eld-made-up-2" };
  const b = { id: "eld-made-up-3" };
  eldSetup([a, b]);
  const deliver = async (order) => {
    if (order.id === a.id) throw new Error("mark-delivered failed (made up)");
    return { orderId: b.id, error: "funpay resale: purchase failed (made up)" };
  };
  try {
    await eld.deliverPaidOrders({ deliver });
    t += 12 * MIN;
    await eld.deliverPaidOrders({ deliver });
    assert.equal(sent.length, 1, "only the thrown one");
    assert.match(sent[0], /eld-made-up-2 is PAID/);
    assert.match(sent[0], /mark-delivered failed/);
  } finally {
    eld._setStuckClock(null);
  }
});

test("Eldorado: a reason already on the alert list pages at once, and the clock never pages it twice", async () => {
  reset();
  let t = Date.parse("2026-11-01T05:00:00Z");
  eld._setStuckClock(() => t);
  const order = { id: "eld-made-up-4" };
  eldSetup([order]);
  const deliver = async () => ({ orderId: order.id, error: "out of stock: only 0 of 1 unit(s) free (made up)" });
  try {
    await eld.deliverPaidOrders({ deliver });
    assert.equal(sent.length, 1, "out of stock pages on the first tick, as before");
    t += 15 * MIN;
    await eld.deliverPaidOrders({ deliver });
    assert.equal(sent.length, 1);
  } finally {
    eld._setStuckClock(null);
  }
});
