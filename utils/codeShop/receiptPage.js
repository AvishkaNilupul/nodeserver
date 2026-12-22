"use strict";
const { COLLECTION, key } = require("./receipts");
const { deadline, link } = require("./receiptWatch");
const root = "/api/code-shop/receipts";
const name = (m) => (m === "eldorado" ? "Eldorado" : "PlayerAuctions");
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const when = (d) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "Unavailable");
const href = (r) =>
  root + "?market=" + encodeURIComponent(r.market) + "&amp;order=" + encodeURIComponent(r.orderId);
const css = `
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f0f3f8;color:#12243a}
main{max-width:980px;padding:30px 20px;margin:auto}h1{margin:6px 0 10px;font-size:clamp(24px,5vw,35px);letter-spacing:-.04em}
h2{font-size:17px;margin:0 0 12px}a{color:#1845a4;text-underline-offset:3px}
nav,form{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:0 0 22px}
nav a,button{font:inherit;font-size:14px;border:none;border-radius:6px;cursor:pointer;color:white;background:#193c7a;padding:9px 14px;text-decoration:none}
input{font:inherit;border:1px solid #c6d0dc;padding:8px 10px;min-width:0;border-radius:6px;flex:auto}
small{color:#50657e;display:block;font-size:13px}section,.row{border:1px solid #dde4ed;padding:18px;background:white;border-radius:10px;margin:10px 0;overflow-wrap:anywhere}
.row{display:grid;grid-template-columns: 1fr 235px;gap:20px;align-items:center;text-decoration:none;color:#17263d}
.row:hover{border-color:#1845a4}.row strong{color:#1845a4;font-size:16px} .case{border-left:5px solid #cc6207}
.case b{color:#9d4305}dt{color:#53667d}dd{font-weight:550;margin:0}dl{display:grid;gap:8px;grid-template-columns:165px 1fr}
pre{font:inherit;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}ol{columns:2;padding-left:24px}li{break-inside:avoid;padding-right:8px}
@media(max-width:660px){.row,dl{grid-template-columns:1fr;gap:4px}ol{columns:1}}
@media print{.private,nav,form{display:none}body{background:white;font-size:11pt}main{padding:0}section{break-inside:avoid;padding:10px}.terms{break-before:page;break-inside:auto}}
`;
const frame = (title, body) =>
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
  esc(title) +
  "</title><style>" +
  css +
  "</style><main>" +
  body +
  "</main></html>";
function report(r, standalone = false) {
  const t = r.terms,
    c = r.check,
    d = r.dispute;
  const title = name(r.market) + " order " + r.orderId;
  const lines = (rows) =>
    "<dl>" + rows.map(([label, value]) => "<dt>" + label + "</dt><dd>" + esc(value) + "</dd>").join("") + "</dl>";
  const due = d?.open && deadline(d);
  const panel = d?.open
    ? '<section class="case private"><b>' +
      esc(d.stage) +
      "</b>" +
      lines([
        ...(due && d.stage !== "Submit proof" ? [["Next deadline", when(due)]] : []),
        ...(d.proof ? [["Proof deadline", when(d.proof)]] : []),
        ...(d.submitted ? [["Submitted", when(d.submitted)]] : []),
        ["Last checked", when(d.asOf)],
      ]) +
      (r.market === "eldorado" ? '<a href="' + esc(link(r)) + '" rel="noreferrer">Open case</a>' : esc(link(r))) +
      " · Submit original evidence in the marketplace proof section. This summary is for reference.</section>"
    : "";
  const nav =
    '<nav><a href="' +
    root +
    '">All orders</a><a href="' +
    href(r) +
    '&amp;download=1">Download report</a><button type="button" onclick="window.print()">Print or save PDF</button></nav>';
  return frame(
    title,
    (standalone ? "" : nav + panel) +
      "<small>OVERWATCH 2 &nbsp; / &nbsp; " +
      name(r.market).toUpperCase() +
      "</small><h1>Seller delivery record</h1>" +
      "<section>" +
      lines([
        ["Order ID", r.orderId],
        ["Offer ID", t.offerId || "Unavailable"],
        ["Listing", t.title || "Title unavailable"],
        ["Order placed", when(t.orderedAt)],
        ["Payment recorded", when(t.paidAt)],
        ["Seller delivery", when(r.deliveredAt)],
        ...(t.marketplaceDelivery || r.marketplaceDelivery
          ? [["Marketplace marked delivered", when(t.marketplaceDelivery || r.marketplaceDelivery)]]
          : []),
        ...(r.quantity > 1 ? r.deliveryTimes.map((d, i) => ["Unit record " + (i + 1), when(d)]) : []),
        ...(t.total != null ? [["Order total", "$" + t.total.toFixed(2) + " USD"]] : []),
        ...(t.ordered ? [["Units ordered", t.ordered]] : []),
        ["Bundles delivered", r.quantity],
        ...(r.messageCount ? [["Delivery messages", r.messageCount]] : []),
        ["Recorded", when(r.createdAt) + (r.recovered ? " (reconstructed from records)" : " (delivery capture)")],
      ]) +
      "</section>" +
      "<section><h2>Inventory check</h2><strong>" +
      (c.consistent ? "Ledger counts match" : "Manual review needed") +
      "</strong>" +
      lines([
        ["Codes recorded", c.recorded + " of " + c.expected],
        ["Distinct codes", c.distinct],
        ["Complete bundles", c.complete + " of " + r.quantity],
        ["Flagged entries", c.flagged],
        ["Checked", when(r.checkedAt)],
      ]) +
      "<small>The seller ledger records assignment and delivery. It cannot confirm account eligibility, successful redemption or in-game receipt.</small></section>" +
      "<section><h2>Rewards per bundle</h2><ol>" +
      r.rewards.map((x) => "<li>" + esc(x) + "</li>").join("") +
      "</ol></section>" +
      '<section class="terms"><h2>Listing at capture</h2><small>' +
      esc(t.descriptionSource) +
      "</small><pre>" +
      esc(t.description || "No original description available.") +
      "</pre>" +
      (t.image ? "<small>Order image reference · " + esc(t.image) + "</small>" : "") +
      "<small>Terms fingerprint (SHA-256) · " +
      esc(t.fingerprint) +
      "</small></section>",
  );
}
async function page(db, query, res) {
  res
    .set("Cache-Control", "private, no-store")
    .set("Referrer-Policy", "no-referrer")
    .set("X-Robots-Tag", "noindex");
  const store = db.collection(COLLECTION);
  const q = String(query.order || "")
    .trim()
    .toLowerCase();
  if (q) {
    const id = key(query.market || (/^\d+$/.test(q) ? "playerauctions" : "eldorado"), q);
    const row = id && (await store.findOne({ _id: id }, { projection: { buyerRef: 0 } }));
    if (!row)
      return res
        .status(404)
        .send(
          frame("Unknown order", '<h1>Order record unavailable</h1><a href="' + root + '">Back to orders</a>'),
        );
    if (query.download === "1") res.attachment("order-" + q + ".html");
    return res.type("html").send(report(row, query.download === "1"));
  }
  const [list, health] = await Promise.all([
    store
      .find(
        {},
        {
          projection: {
            orderId: 1,
            market: 1,
            quantity: 1,
            deliveredAt: 1,
            "terms.title": 1,
            dispute: 1,
            repeatAt: 1,
            "check.consistent": 1,
          },
        },
      )
      .sort({ "dispute.open": -1, deliveredAt: -1 })
      .limit(100)
      .toArray(),
    db.collection("codeorderwatch").findOne({ _id: "monitor" }),
  ]);
  const stale = !health?.lastCheck || Date.now() - health.lastCheck > 240000 || health.failures?.length;
  const state = stale ? "Check marketplaces directly · Monitor needs attention" : "Last dispute check";
  const body = list
    .map((r) => {
      const d = r.dispute?.open ? r.dispute : null;
      const due = d && deadline(d);
      return (
        '<a class="row ' +
        (d ? "case" : "") +
        '" href="' +
        href(r) +
        '"><div><small>' +
        name(r.market) +
        " · " +
        esc(r.orderId) +
        "</small><strong>" +
        esc(r.terms.title || "Overwatch 2 codes") +
        "</strong><small>" +
        r.quantity +
        " × bundle · " +
        when(r.deliveredAt) +
        "</small></div><div><b>" +
        esc(d?.stage || "View report") +
        "</b><small>" +
        (due ? "Due " + when(due) : "") +
        (r.repeatAt ? " · Repeat within 24h" : "") +
        (!r.check.consistent ? " · Review inventory" : "") +
        "</small></div></a>"
      );
    })
    .join("");
  return res
    .type("html")
    .send(
      frame(
        "Overwatch order evidence",
        '<a href="/soop.html">Back to shop</a><h1>Overwatch order evidence</h1><p>' +
          state +
          " · " +
          when(health?.lastCheck) +
          '</p><form method="get"><input name="order" placeholder="Find by full order ID" aria-label="Order ID" required><button>Find order</button></form><small>Open cases first · Up to 100 orders</small>' +
          (body || "<section>No recorded orders yet.</section>"),
      ),
    );
}
module.exports = { report, page };
