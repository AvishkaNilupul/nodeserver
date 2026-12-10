"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buildClient } = require("../utils/g2gBrowserClient");
const {
  classifyLocation,
  projectOrder,
  checkSellerPage,
  readOrderDetail,
  SELLER_ORDERS,
} = require("../utils/g2gBrowserDetail");
const {
  createWorker,
  operation,
} = require("../tools/g2g-seller-browser/worker");

const id = "1700000000000ABC1-1",
  seller = "12345",
  buyer = "67890";
const record = {
  order_item_id: id,
  seller_id: seller,
  buyer_id: buyer,
  offer_id: "G000TEST",
  offer_title: "Game Items",
  order_item_status: "completed",
  seller_sub_status: "delivered",
  purchased_qty: 2,
  delivered_qty: 1,
  refunded_qty: 1,
  service_id: "items",
  unit_price: "2.50",
  offer_currency: "USD",
};

test("only named native operations accept canonical identifiers and bounded single-field updates", () => {
  assert.deepEqual(operation("PUT", "/offer/G00AB/stock/2"), {
    name: "edit_offer",
    offerId: "G00AB",
    field: "stock",
    value: 2,
  });
  assert.equal(operation("POST", "/console/order/" + id).name, "open_order");
  for (const [method, url] of [
    ["GET", "/console/order/" + id],
    ["PUT", "/offer/G00AB/stock/1.5"],
    ["PUT", "/offer/G00AB/unitPrice/1?method=x"],
    ["POST", "/orders/all"],
    ["GET", "/status?url=https://example.org"],
    ["GET", "/order/../../status"],
    ["GET", "/orders/__proto__"],
  ])
    assert.equal(operation(method, url), null);
});

test("seller and offer identity, actual quantities, and login/challenge distinctions", () => {
  const result = projectOrder(record, id, seller);
  assert.equal(result.refundedQty, 1);
  assert.equal(result.buyerId, buyer);
  assert.equal(
    projectOrder({ ...record, secrets: "example" }, id, seller).secrets,
    undefined,
  );
  for (const tweak of [
    { seller_id: "999" },
    { order_item_id: "bad" },
    { purchased_qty: null },
    { refunded_qty: "" },
    { delivered_qty: 3 },
    { refunded_qty: true },
    { offer_id: "../x" },
  ])
    assert.throws(() => projectOrder({ ...record, ...tweak }, id, seller));
  assert.equal(
    classifyLocation("https://www.g2g.com/login"),
    "sign_in_required",
  );
  assert.equal(
    classifyLocation(SELLER_ORDERS, "Verify you are human"),
    "verification_required",
  );
});

test("signed-out socket requests leave the operator login window alone and reject mismatched application sellers", async (t) => {
  const context = {
    pages: () => [{ url: () => "https://www.g2g.com/login" }],
    newPage: () => {
      throw new Error("Login should keep focus");
    },
  };
  const server = createWorker(context, seller);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g2gw-"));
  const socket = path.join(dir, "w");
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const client = buildClient(socket);
  assert.equal((await client.status()).state, "sign_in_required");
  await assert.rejects(client.counts(seller), { code: "SIGN_IN_REQUIRED" });
  await assert.rejects(client.counts("98765"), { code: "WRONG_SELLER" });
  await assert.rejects(client.orders("https://elsewhere.example"), {
    code: "INVALID_QUEUE",
  });
  await assert.rejects(client.openOrder("not-an-order"), {
    code: "INVALID_ORDER",
  });
  await assert.rejects(client.updateOffer("G00AB", "url", 1, seller), {
    code: "OFFER_UPDATE_UNAVAILABLE",
  });
});

test("normal G2G page rendering binds both count and detail reads to seller and order", async (t) => {
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://sls.g2g.com";
  let merchant = seller,
    detail = record;
  await page.route("https://www.g2g.com/**", (route) => {
    const isHome = route.request().url() === SELLER_ORDERS;
    const url = isHome
      ? origin + "/order/count-my-orders?seller_id=" + merchant
      : origin + "/order/item/" + id;
    return route.fulfill({
      contentType: "text/html",
      body:
        "<div>" +
        (isHome ? "Sold Orders" : "Order item") +
        "</div><script>fetch(" +
        JSON.stringify(url) +
        ")</script>",
    });
  });
  await page.route(origin + "/**", (route) =>
    route.fulfill({
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        code: 2000,
        payload: route.request().url().includes("count-my-orders")
          ? { preparing: 0, delivering: "2" }
          : detail,
      }),
    }),
  );
  assert.deepEqual(await checkSellerPage(page, seller), {
    preparing: 0,
    delivering: 2,
  });
  assert.equal((await readOrderDetail(page, id, seller)).unitPrice, 2.5);
  merchant = "789";
  await assert.rejects(checkSellerPage(page, seller), { code: "WRONG_SELLER" });
  detail = { ...record, order_item_id: "1100000000000AAAA-5" };
  await assert.rejects(readOrderDetail(page, id, seller), {
    code: "UNVERIFIED_SELLER",
  });
});
