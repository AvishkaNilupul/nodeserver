"use strict";
const { key, date, capture, recover, previous, COLLECTION, DAY } = require("./receipts");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (v) =>
  v
    ? date(v)
        ?.toISOString()
        .replace(/\.\d+Z$/, "Z")
    : "";
function eldCase(order, now = new Date()) {
  const d = order.latestDispute || {},
    p = d.latestDisputeProof || {};
  const talk = date(d.conversationDeadlineDate),
    proof = date(d.proofSubmissionDeadlineDate);
  const submitted = date(p.submittedDate);
  const stage = submitted
    ? "Proof submitted"
    : p.markedAsCannotProvide
      ? "Proof declined"
      : d.isReviewed
        ? "Marketplace review"
        : !proof
          ? "Check proof window"
          : +proof <= +now
            ? "Proof window passed"
            : talk && +talk > +now
              ? "Talk to buyer"
              : "Submit proof";
  return { stage, talk, proof, submitted, review: date(d.reviewExpirationDate), open: true };
}
function paCase(d) {
  return {
    stage: d.rights?.turnSelf ? "Seller response required" : "Waiting for decision or buyer",
    caseId: String(d.disputeID),
    response: date(d.timeOut),
    open: d.mainStatus === "Open",
  };
}
function deadline(c) {
  if (c.stage === "Talk to buyer") return c.talk;
  if (c.stage === "Submit proof") return c.proof;
  return c.stage === "Seller response required" ? c.response : null;
}
function link(r) {
  if (r.market === "eldorado") return "https://www.eldorado.gg/order/" + r.orderId;
  return "PlayerAuctions dispute " + r.dispute.caseId;
}
async function scanOpen(mp, market) {
  const rows = [];
  let cursor;
  for (let page = 1; page <= 20; page++) {
    const eld = market === "eldorado";
    const q = new URLSearchParams({
      displayFilter: "DisplaySellingOrders",
      orderGroup: "Regular",
      orderState: "Disputed",
      pageSize: "50",
      pageDirection: "Next",
    });
    if (cursor) q.set("cursorValue", cursor);
    const list = eld
      ? await mp.eldRequest("GET", "/api/v1/orders/me/seller/orders?" + q)
      : await mp.playerauctionsDisputes(page);
    const items = eld ? list?.results : list?.items;
    if (!Array.isArray(items)) throw Error("Missing seller dispute list");
    if (eld) {
      rows.push(...items);
      if (!list.nextPageCursor) return rows;
      if (cursor === list.nextPageCursor) break;
      cursor = list.nextPageCursor;
    } else {
      rows.push(...items.filter((x) => x.mainStatus === "Open"));
      if (!Number.isInteger(list.count) || list.count < 0) throw Error("Missing case count");
      if ((page - 1) * 50 + items.length >= list.count) return rows;
      if (items.length < 50) throw Error("Incomplete case list");
    }
    await wait(400);
  }
  throw Error("Incomplete dispute list");
}
async function syncCases(db, mp, market, now = new Date()) {
  const store = db.collection(COLLECTION);
  const rows = await scanOpen(mp, market);
  const seen = [];
  for (const o of rows) {
    const eld = market === "eldorado",
      orderId = String(eld ? o.id : o.orderId);
    const id = key(market, orderId);
    if (!id) throw Error("Invalid seller order reference");
    seen.push(id);
    let receipt = await store.findOne({ _id: id });
    if (!receipt) receipt = await recover(db, mp, market, orderId, eld ? o : null);
    if (!receipt) continue;
    let d;
    if (eld) {
      const detail = await mp.eldRequest("GET", "/api/orders/me/" + orderId);
      if (detail?.id !== orderId || !detail.latestDispute) throw Error("Missing dispute details");
      d = eldCase(detail, now);
      // Paid-order captures precede the platform's delivery log. Keep any
      // later confirmation separate from the original terms and fingerprint.
      const confirmed = date(detail.stateLogs?.find((entry) => entry.state === "Delivered")?.createdDate);
      if (confirmed && !receipt.marketplaceDelivery && !receipt.terms.marketplaceDelivery) {
        await store.updateOne(
          { _id: id, marketplaceDelivery: null },
          { $set: { marketplaceDelivery: confirmed } },
        );
      }
    } else {
      const detail = await mp.playerauctionsDisputeInfo(o.disputeId);
      if (String(detail?.order?.orderID) !== orderId || String(detail.disputeID) !== String(o.disputeId))
        throw Error("Wrong case");
      d = paCase(detail);
    }
    await store.updateOne({ _id: id }, { $set: { dispute: { ...d, asOf: now } } });
    await wait(300);
  }
  // Never infer a win from an order falling out of the open queue.
  await store.updateMany(
    { market, "dispute.open": true, _id: { $nin: seen } },
    { $set: { "dispute.open": false, "dispute.asOf": now, "dispute.stage": "No longer listed as open" } },
  );
}
async function notify(store, r, field, tag, message, send) {
  if (r[field] === tag) return;
  const result = await send(message);
  if (result?.sent > 0) await store.updateOne({ _id: r._id }, { $set: { [field]: tag } });
}
async function alerts(db, send, now = new Date()) {
  const store = db.collection(COLLECTION);
  const rows = await store
    .find({ $or: [{ "dispute.open": true }, { deliveredAt: { $gte: new Date(+now - DAY * 2) } }] })
    .sort({ "dispute.open": -1, deliveredAt: -1 })
    .toArray();
  for (const r of rows) {
    const d = r.dispute,
      head = r.market + " / " + r.orderId;
    if (d?.open) {
      const due = deadline(d);
      const urgent = due && due > now && +due - +now <= 2 * 3600000;
      const text = [
        "Overwatch code dispute",
        head,
        d.stage,
        d.talk && d.stage === "Talk to buyer" ? "Reply by " + iso(d.talk) : "",
        d.proof && !d.submitted && ["Talk to buyer", "Submit proof"].includes(d.stage)
          ? "Proof due " + iso(d.proof)
          : "",
        d.response ? "Response due " + iso(d.response) : "",
        urgent ? "Less than two hours left" : "",
        link(r),
        "Shop / Order evidence",
      ]
        .filter(Boolean)
        .join("\n");
      await notify(store, r, "caseNotice", [d.stage, iso(due), iso(d.proof), !!urgent].join("|"), text, send);
    }
    if (!r.check.consistent) {
      await notify(
        store,
        r,
        "checkNotice",
        "incomplete",
        "Check Overwatch code delivery records\n" + head + "\nReview the ledger and original order.",
        send,
      );
    }
    if (!r.repeatNotice && r.buyerRef && +r.deliveredAt >= +now - DAY) {
      const prior = await previous(store, r);
      if (prior) {
        await store.updateOne({ _id: r._id }, { $set: { repeatAt: prior.deliveredAt } });
        await notify(
          store,
          r,
          "repeatNotice",
          "repeat",
          "Repeat Overwatch code purchase within 24 hours\n" +
            head +
            "\nPrevious delivery " +
            iso(prior.deliveredAt) +
            "\nSame set. Check for accidental duplicates if contacted. Delivery unchanged.",
          send,
        );
      }
    }
  }
}
async function reconcile(db, mp, now = new Date()) {
  const store = db.collection(COLLECTION);
  const offers = await db.collection("codeproducts").distinct("offer", { gameNo: "12", offer: { $ne: null } });
  const sold = await db
    .collection("suppliedaccounts")
    .find(
      {
        offer: { $in: offers },
        status: "sold",
        market: { $in: ["eldorado", "playerauctions"] },
        deliveredAt: { $gte: new Date(+now - 2 * DAY), $lte: new Date(+now - 90000) },
      },
      { projection: { market: 1, orderId: 1 } },
    )
    .toArray();
  const pending = new Map(sold.map((u) => [key(u.market, u.orderId), u]));
  const existing = await store.find({ _id: { $in: [...pending.keys()] } }, { projection: { check: 1 } }).toArray();
  for (const row of existing) {
    const u = pending.get(row._id);
    pending.delete(row._id);
    if (!row.check.consistent) await capture(db, { market: u.market, orderId: u.orderId, recovered: true });
  }
  const errors = [];
  for (const u of [...pending.values()].slice(0, 8)) {
    try {
      if (!(await recover(db, mp, u.market, u.orderId))) errors.push(u.market);
    } catch {
      errors.push(u.market);
    }
    await wait(350);
  }
  if (errors.length) throw Error("Receipt recovery incomplete");
}
async function tick(db, mp, send, now = new Date()) {
  const failures = [];
  for (const [name, fn] of [
    ["Eldorado", () => syncCases(db, mp, "eldorado", now)],
    ["PlayerAuctions", () => syncCases(db, mp, "playerauctions", now)],
    ["alerts", () => alerts(db, send, now)],
    ["recovery", () => reconcile(db, mp, now)],
  ]) {
    try {
      await fn();
    } catch {
      failures.push(name);
    }
  }
  const health = db.collection("codeorderwatch");
  const state = await health.findOneAndUpdate(
    { _id: "monitor" },
    {
      $set: { lastCheck: now, failures },
      ...(failures.length
        ? { $inc: { streak: 1 } }
        : { $setOnInsert: { startedAt: now }, $unset: { streak: 1, warned: 1 } }),
    },
    { upsert: true, returnDocument: "after" },
  );
  if (failures.length) {
    console.error("[code-receipts] Scan incomplete:", failures.join(", "));
    if (
      state?.streak >= 3 &&
      !state.warned &&
      (
        await send(
          "Overwatch order monitor needs attention\nCheck disputes manually. Failed checks: " +
            failures.join(", "),
        )
      )?.sent
    )
      await health.updateOne({ _id: "monitor" }, { $set: { warned: true } });
  }
  return failures;
}
let timer = null,
  busy = false;
function start() {
  if (timer || process.env.CODE_SHOP === "0") return;
  async function run() {
    if (busy || !timer) return;
    busy = true;
    try {
      const db = require("mongoose").connection.db;
      await tick(db, require("../marketplaces"), require("../telegram").sendTelegram);
    } catch {
      console.error("[code-receipts] Monitor failed. Retrying next minute.");
    } finally {
      busy = false;
    }
  }
  timer = setInterval(run, 60000);
  timer.unref();
  setTimeout(run, 12000).unref();
}
function stop() {
  clearInterval(timer);
  timer = null;
}
module.exports = { start, stop, tick, alerts, reconcile, eldCase, paCase, deadline, link, syncCases };
