"use strict";

const SELLER_ORDERS = "https://www.g2g.com/g2g-user/sale";
const SELLER_API = "https://sls.g2g.com";
const ITEM_ID = /^[0-9]{10,16}[A-Z0-9]{2,16}-[1-9][0-9]{0,5}$/i;
const countsPath = "/order/count-my-orders";

function fail(code) {
  return Object.assign(new Error(code), { code });
}

function matchesResponse(response, path, page) {
  const url = new URL(response.url());
  const request = response.request();
  return (
    url.origin === SELLER_API &&
    url.pathname === path &&
    request.method() === "GET" &&
    request.frame() === page.mainFrame()
  );
}

async function payload(response) {
  if (!response || response.status() !== 200) {
    if (response && response.status() === 401) throw fail("SIGN_IN_REQUIRED");
    throw fail("SELLER_UI_UNAVAILABLE");
  }
  const envelope = await response.json();
  if (
    !envelope ||
    Number(envelope.code) !== 2000 ||
    !envelope.payload ||
    typeof envelope.payload !== "object" ||
    Array.isArray(envelope.payload)
  )
    throw fail("SELLER_UI_UNAVAILABLE");
  return envelope.payload;
}

function countValue(value) {
  const parsed =
    typeof value === "string" && /^\d{1,9}$/.test(value)
      ? Number(value)
      : value;
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw fail("SELLER_UI_UNAVAILABLE");
  return parsed;
}

function classifyLocation(rawUrl, text = "") {
  const url = new URL(rawUrl);
  if (
    /(verify you are human|checking your browser|just a moment|verify your identity|security verification|access denied)/i.test(
      text,
    )
  )
    return "verification_required";
  if (
    url.hostname === "accounts.google.com" ||
    (/(^|\.)g2g\.com$/.test(url.hostname) &&
      /\/(login|sign-?in|auth)(\/|$)/i.test(url.pathname))
  )
    return "sign_in_required";
  if (
    url.origin === new URL(SELLER_ORDERS).origin &&
    /sign in|log in/i.test(text) &&
    !/sold orders/i.test(text)
  )
    return "sign_in_required";
  return "unavailable";
}

// The browser makes this request while rendering its own Sold Orders page.
// The seller_id sent by that page binds each read to the configured merchant.
async function checkSellerPage(page, sellerId) {
  if (!/^\d{1,20}$/.test(sellerId || "")) throw fail("UNVERIFIED_SELLER");
  const observed = page
    .waitForResponse((r) => matchesResponse(r, countsPath, page), {
      timeout: 10000,
    })
    .catch(() => null);
  await page.goto(SELLER_ORDERS, {
    waitUntil: "domcontentloaded",
    timeout: 18000,
  });
  const response = await observed;
  const href = new URL(page.url());
  const text = await page
    .locator("body")
    .innerText({ timeout: 3000 })
    .catch(() => "");
  const state = classifyLocation(href.href, text);
  if (state === "sign_in_required") throw fail("SIGN_IN_REQUIRED");
  if (state === "verification_required") throw fail("VERIFICATION_REQUIRED");
  if (
    href.origin !== new URL(SELLER_ORDERS).origin ||
    href.pathname.replace(/\/$/, "") !== "/g2g-user/sale"
  )
    throw fail("SELLER_UI_UNAVAILABLE");
  if (!response) throw fail("UNVERIFIED_SELLER");
  const id = new URL(response.url()).searchParams.get("seller_id");
  if (!id) throw fail("UNVERIFIED_SELLER");
  if (id !== sellerId) throw fail("WRONG_SELLER");
  const counts = await payload(response);
  await page
    .getByText("Sold Orders", { exact: true })
    .first()
    .waitFor({ timeout: 5000 });
  return {
    preparing: countValue(counts.preparing),
    delivering: countValue(counts.delivering),
  };
}

function projectOrder(item, id, sellerId) {
  if (
    String(item.order_item_id || "") !== id ||
    String(item.seller_id || "") !== sellerId
  )
    throw fail("UNVERIFIED_SELLER");
  if (
    !/^[A-Za-z0-9_-]{1,80}$/.test(String(item.offer_id || "")) ||
    typeof item.order_item_status !== "string" ||
    !item.order_item_status.trim()
  )
    throw fail("SELLER_UI_UNAVAILABLE");
  const purchasedQty = countValue(item.purchased_qty);
  const deliveredQty = countValue(item.delivered_qty);
  const refundedQty = countValue(item.refunded_qty);
  if (
    !purchasedQty ||
    deliveredQty > purchasedQty ||
    refundedQty > purchasedQty
  )
    throw fail("SELLER_UI_UNAVAILABLE");
  const price =
    item.unit_price == null || String(item.unit_price).trim() === ""
      ? NaN
      : Number(item.unit_price);
  return {
    orderItemId: id,
    buyerId: /^\d{1,20}$/.test(String(item.buyer_id || ""))
      ? String(item.buyer_id)
      : null,
    offerId: String(item.offer_id),
    serviceId: String(item.service_id || "").slice(0, 80),
    status: item.order_item_status.slice(0, 80),
    sellerStatus: String(item.seller_sub_status || "").slice(0, 80),
    purchasedQty,
    deliveredQty,
    refundedQty,
    title: String(item.offer_title || "").slice(0, 256),
    currency: String(item.offer_currency || item.checkout_currency || "").slice(
      0,
      8,
    ),
    unitPrice: Number.isFinite(price) && price >= 0 ? price : null,
  };
}

async function readNativeOrder(page, id, sellerId) {
  if (typeof id !== "string" || !ITEM_ID.test(id)) throw fail("INVALID_ORDER");
  const observed = page
    .waitForResponse((r) => matchesResponse(r, "/order/item/" + id, page), {
      timeout: 14000,
    })
    .catch(() => null);
  await page.goto(SELLER_ORDERS + "/order/item/" + id, {
    waitUntil: "domcontentloaded",
    timeout: 18000,
  });
  const response = await observed;
  const location = new URL(page.url());
  if (
    location.origin + location.pathname !==
    SELLER_ORDERS + "/order/item/" + id
  )
    throw fail("SELLER_UI_UNAVAILABLE");
  await page
    .getByText("Order item", { exact: true })
    .first()
    .waitFor({ timeout: 5000 });
  const item = await payload(response);
  if (
    String(item.order_item_id || "") !== id ||
    String(item.seller_id || "") !== sellerId
  )
    throw fail("UNVERIFIED_SELLER");
  return item;
}

async function readOrderDetail(page, id, sellerId) {
  return projectOrder(await readNativeOrder(page, id, sellerId), id, sellerId);
}

module.exports = {
  SELLER_ORDERS,
  ITEM_ID,
  fail,
  classifyLocation,
  checkSellerPage,
  projectOrder,
  readNativeOrder,
  readOrderDetail,
};
