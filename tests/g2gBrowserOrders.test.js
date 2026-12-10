"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { readSellerOrders } = require("../utils/g2gBrowserOrders");

const LIST = "https://www.g2g.com/g2g-user/sale";
const FIRST = "1750000000000TEST-1", SECOND = "1750000000001TEST-2";
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => { if (browser) await browser.close(); });

async function fixture(t, options = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const visits = [];
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.href === LIST && options.login)
      return route.fulfill({ contentType: "text/html", body: '<script>history.replaceState(null,"","/login")</script><h1>Sign in</h1>' });
    if (url.pathname === "/login") return route.fulfill({ contentType: "text/html", body: "Sign in" });
    if (url.hostname === "sls.g2g.com") {
      visits.push(url.searchParams.get("view"));
      const emptyResponse = options.emptyStatus && url.searchParams.get("view") === "preparing1";
      return route.fulfill({ status: emptyResponse ? 404 : options.status || 200, contentType: "application/json",
        headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(emptyResponse ? { code: options.emptyStatus } : {}) });
    }
    if (url.href !== LIST) return route.abort();
    const data = JSON.stringify({ first: FIRST, second: SECOND, ...options }).replaceAll("<", "\\u003c");
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><h1>Sold Orders</h1>
      <nav role="tablist"><button role="tab" id="all">All</button><button role="tab" id="preparing">Preparing</button>
        <button role="tab" id="delivering">Delivering (3)</button></nav>
      <main></main><div class="q-pagination"><button id="next" aria-label="Next page">Next</button></div>
      <script>
      const config = ${data}; let queue = 'all', pageNumber = 1;
      async function load() {
        const main = document.querySelector('main'), next = document.querySelector('#next');
        for (const b of document.querySelectorAll('[role="tab"]')) b.setAttribute('aria-selected', String(b.id === queue));
        await fetch('https://sls.g2g.com/order/list_my_order?view=' + queue + pageNumber + '&seller_id=' +
          (config.switchSeller && queue !== 'all' ? '9999' : '4242'));
        // Exercise the render after the browser has selected the new tab.
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (queue === 'preparing' && !config.staleCards) {
          main.textContent = 'No results found'; next.disabled = true; return;
        }
        const first = pageNumber === 1 || config.repeat;
        const id = first ? config.first : config.second;
        const title = first ? 'Example prize #17' : 'Example two';
        const row = document.createElement('a'); row.href = '/g2g-user/sale/order/item/' + id;
        row.innerText = title + ' #' + (config.mismatch ? 'OTHER-9' : id) + ' ×1 1.93 USD Delivered';
        main.replaceChildren(row); next.disabled = !first;
        if (config.unknownPager) { next.removeAttribute('aria-label'); next.textContent = ''; }
      }
      for (const b of document.querySelectorAll('[role="tab"]')) b.onclick = () => { queue = b.id; pageNumber = 1; load(); };
      document.querySelector('#next').onclick = () => { ++pageNumber; load(); };
      load();
      </script>` });
  });
  return { page, visits };
}

test("reads actual order link text and only numeric tab badges", async t => {
  const { page } = await fixture(t);
  const result = await readSellerOrders(page);
  assert.deepEqual(result, {
    queue: "all", counts: { delivering: 3 }, orders: [{ orderItemId: FIRST, title: "Example prize #17",
      purchasedQty: 1, amount: 1.93, currency: "USD", status: "Delivered" }],
    pagesRead: 1, complete: false,
  });
});

test("changes queues through the tab, waits for the list and reports a confirmed empty queue", async t => {
  const { page, visits } = await fixture(t);
  const result = await readSellerOrders(page, { queue: "preparing" });
  assert.deepEqual(visits, ["all1", "preparing1"]);
  assert.deepEqual(result.orders, []);
  assert.deepEqual(result.counts, { delivering: 3, preparing: 0 });
  assert.equal(result.complete, true);
});

test("follows the known next button and recognizes the disabled last page", async t => {
  const { page, visits } = await fixture(t);
  const result = await readSellerOrders(page, { maxPages: 3 });
  assert.deepEqual(visits, ["all1", "all2"]);
  assert.deepEqual(result.orders.map(order => order.orderItemId), [FIRST, SECOND]);
  assert.equal(result.counts.all, 2);
  assert.equal(result.complete, true);
});

test("unrecognized pagination stays incomplete without clicking unidentified controls", async t => {
  const { page, visits } = await fixture(t, { unknownPager: true });
  const result = await readSellerOrders(page, { maxPages: 2 });
  assert.deepEqual(visits, ["all1"]);
  assert.equal(result.complete, false);
  assert.equal(result.counts.all, undefined);
});

test("rejects mismatched item identity and repeated pages", async t => {
  const mismatched = await fixture(t, { mismatch: true });
  await assert.rejects(readSellerOrders(mismatched.page), { code: "SELLER_UI_UNAVAILABLE" });
  const repeated = await fixture(t, { repeat: true });
  await assert.rejects(readSellerOrders(repeated.page, { maxPages: 3 }), { code: "SELLER_UI_UNAVAILABLE" });
});

test("login redirects and upstream failures never become an empty seller queue", async t => {
  const login = await fixture(t, { login: true });
  await assert.rejects(readSellerOrders(login.page), { code: "SIGN_IN_REQUIRED" });
  const failed = await fixture(t, { status: 500 });
  await assert.rejects(readSellerOrders(failed.page), { code: "SELLER_UI_UNAVAILABLE" });
});

test("accepts only a matched 4041, seller and visibly empty selected queue", async t => {
  const empty = await fixture(t, { emptyStatus: 4041 });
  const result = await readSellerOrders(empty.page, { queue: "preparing", sellerId: "4242" });
  assert.equal(result.counts.preparing, 0);
  assert.equal(result.complete, true);
  for (const options of [{ emptyStatus: 4042 }, { emptyStatus: 4041, staleCards: true }]) {
    const f = await fixture(t, options);
    await assert.rejects(readSellerOrders(f.page, { queue: "preparing" }), { code: "SELLER_UI_UNAVAILABLE" });
  }
  const wrong = await fixture(t, { emptyStatus: 4041, switchSeller: true });
  await assert.rejects(readSellerOrders(wrong.page, { queue: "preparing" }), { code: "WRONG_SELLER" });
});

test("rejects arbitrary queue names and unbounded page counts before navigation", async () => {
  for (const options of [{ queue: "__proto__" }, { queue: "https://example.org/" }, { maxPages: 11 }]) {
    await assert.rejects(readSellerOrders(null, options), { code: "INVALID_REQUEST" });
  }
});
