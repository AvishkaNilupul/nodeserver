"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { readSellerOffer, updateSellerOffer } = require("../utils/g2gBrowserOffers");

const ids = { sellerId: "4242", offerId: "G1750000000000TEST" };
const API = "https://sls.g2g.com";
const LIST = "https://www.g2g.com/offers/list";
let browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { if (browser) await browser.close(); });

async function fixture(t, options = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const requests = [], writes = [];
  const state = {
    offer_id: ids.offerId, seller_id: ids.sellerId, title: "Example bundle",
    delivery_speed: "manual", service_id: "0765978e-3fdf-48b4-bed3-184823aa439e",
    status: "live", actual_qty: 56, reserved_qty: 2, min_qty: 1, unit_price: 1.93, offer_currency: "USD",
    ...options.row,
  };
  const listPath = "/v3/offer/seller/" + (options.otherUser || ids.sellerId) + "/my_offers";
  await page.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin === API) {
      const headers = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,PUT,OPTIONS",
        "access-control-allow-headers": "content-type" };
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      requests.push(req.method() + " " + url.pathname);
      let body;
      if (url.pathname === listPath) {
        const row = { ...state };
        if (options.brief) delete row.delivery_speed;
        const present = !options.noVisible && (!options.search || url.searchParams.get("q") === ids.offerId);
        body = { code: 2000, payload: { results: present ? [row] : [] } };
      } else if (url.pathname === "/offer/" + ids.offerId && req.method() === "GET") {
        body = { code: 2000, payload: state };
      } else if (url.pathname === "/offer/" + ids.offerId && req.method() === "PUT") {
        const change = req.postDataJSON();
        writes.push(change);
        if (!options.lostWrite && !options.rejected) Object.assign(state, change);
        body = { code: options.rejected ? 4001 : 2000, payload: { offer_id: ids.offerId } };
      } else return route.abort();
      return route.fulfill({ status: 200, headers, contentType: "application/json", body: JSON.stringify(body) });
    }
    if (url.href === "https://www.g2g.com/offers/" + ids.offerId + "/edit") {
      return route.fulfill({ contentType: "text/html", body: `<script>fetch("${API}/offer/${ids.offerId}")</script>` });
    }
    if (url.href !== LIST) return route.abort();
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8">
      <input id="search" placeholder="Search title or offer number">
      <table><thead><tr><th>Title</th><th>Stock</th><th>Currency</th><th>Unit price</th><th>Sale</th><th>Action</th></tr></thead><tbody></tbody></table>
      <script>
      async function load() {
        const data = await (await fetch("${API}${listPath}?q=" + encodeURIComponent(search.value))).json();
        const row = data.payload.results[0];
        if (!row) return;
        const tr = document.createElement("tr");
        for (const text of ["Title","Stock","Currency","Unit price","Sale","Action"]) tr.appendChild(document.createElement("td"));
        const title = document.createElement("span"); title.textContent = "#" + row.offer_id; tr.cells[0].append(title, document.createTextNode(" Digital Products - Gaming - Game Items - Example"));
        tr.cells[2].textContent = "USD";
        for (const [i, field] of [[1, "actual_qty"],[3, "unit_price"]]) {
          const n = document.createElement("span"); n.textContent = String(row[field]); tr.cells[i].append(n);
          n.onclick = () => {
            const stock = i === 1, dialog = document.createElement("div");
            dialog.setAttribute("role","dialog");
            dialog.innerHTML = "<strong>" + (stock ? "Restock" : "Price setting") + "</strong><label>" + (stock ? "Stock *" : "Selling price (unit) *") + "</label><input><button>Cancel</button><button>Update</button>";
            const input = dialog.querySelector("input"); input.value = stock ? row[field] : Number(row[field]).toFixed(6);
            dialog.lastElementChild.onclick = async () => {
              await fetch("${API}/offer/${ids.offerId}",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({[field]:Number(input.value)})});
              dialog.remove();
            };
            document.body.append(dialog);
          };
        }
        document.querySelector("tbody").replaceChildren(tr);
      }
      const search = document.querySelector("#search"); search.onkeydown = e => {if(e.key==="Enter")load()}; load()
      </script>` });
  });
  return { page, state, requests, writes };
}

test("finds the exact owned offer through the real search control", async t => {
  const f = await fixture(t, { search: true });
  const offer = await readSellerOffer(f.page, ids);
  assert.equal(offer.externalId, ids.offerId);
  assert.equal(offer.stock, 56);
  assert.equal(offer.reservedQty, 2);
  assert.equal(f.requests.length, 2);
});

test("reconciles a stock edit against fresh seller data and converges on retry", async t => {
  const f = await fixture(t);
  const result = await updateSellerOffer(f.page, { ...ids, stock: 55 });
  assert.equal(result.stock, 55);
  assert.equal(result.changed, true);
  assert.equal((await updateSellerOffer(f.page, { ...ids, stock: 55 })).changed, false);
  assert.deepEqual(f.writes, [{ actual_qty: 55 }]);
  assert.equal(f.state.unit_price, 1.93);
});

test("uses the USD unit-price dialog and verifies omitted delivery metadata on the owned editor", async t => {
  const f = await fixture(t, { brief: true });
  const result = await updateSellerOffer(f.page, { ...ids, unitPrice: 2.07 });
  assert.equal(result.unitPrice, 2.07);
  assert.deepEqual(f.writes, [{ unit_price: 2.07 }]);
  assert.ok(f.requests.includes("GET /offer/" + ids.offerId));
});

test("can read an owned inactive offer from its editor and rejects writing it", async t => {
  const f = await fixture(t, { noVisible: true, row: { status: "delisted" } });
  assert.equal((await readSellerOffer(f.page, ids)).status, "delisted");
  await assert.rejects(updateSellerOffer(f.page, { ...ids, stock: 10 }), { code: "OFFER_UPDATE_UNAVAILABLE" });
  assert.equal(f.writes.length, 0);
});

test("requires the matching account and explicit manual live Game Items state", async t => {
  for (const config of [{ otherUser: "777" }, { row: { delivery_speed: "instant" } },
    { row: { service_id: "unknown" } }, { row: { title: "Example Automatic Farming 30 Days" } },
    { row: { status: "delisted" } }, { row: { offer_currency: "EUR" } }]) {
    const f = await fixture(t, config);
    await assert.rejects(updateSellerOffer(f.page, { ...ids, unitPrice: 2 }),
      { code: config.otherUser ? "WRONG_SELLER" : "OFFER_UPDATE_UNAVAILABLE" });
    assert.equal(f.writes.length, 0);
  }
});

test("rejects edits below reserved stock and invalid or mixed field updates", async t => {
  const f = await fixture(t);
  await assert.rejects(updateSellerOffer(f.page, { ...ids, stock: 2 }), { code: "OFFER_UPDATE_UNAVAILABLE" });
  for (const patch of [{ stock: 0 }, { stock: 1.5 }, { unitPrice: 0.25 },
    { stock: 20, unitPrice: 3 }, { status: "live" }]) {
    await assert.rejects(updateSellerOffer(f.page, { ...ids, ...patch }), { code: "INVALID_REQUEST" });
  }
  assert.equal(f.writes.length, 0);
});

test("unacknowledged and stale read-backs stay unconfirmed without duplicate submits", async t => {
  for (const options of [{ rejected: true }, { lostWrite: true }]) {
    const f = await fixture(t, options);
    await assert.rejects(updateSellerOffer(f.page, { ...ids, stock: 40 }), { code: "OFFER_UPDATE_UNCONFIRMED" });
    assert.equal(f.writes.length, 1);
    assert.ok(f.requests.at(-1).endsWith("/my_offers"));
  }
});
