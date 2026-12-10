"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  SELLER_ORDERS,
  ITEM_ID,
  fail,
  projectOrder,
  readNativeOrder,
} = require("./g2gBrowserDetail");

const API = "https://sls.g2g.com";
const WAIT = 12000;
const SELLER = /^\d{1,20}$/;
const QUEUES = {
  all: "All",
  cancelled: "Cancelled",
  verifying_payment: "Verify payment",
  to_pay: "Pending Buyer Payment",
  preparing: "Preparing",
  delivering: "Delivering",
  completed: "Completed",
};

function safeScalar(value, max = 140) {
  return (
    (typeof value === "string" && value.length <= max) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function optionalBoolean(value) {
  if (value === true || value === false) return value;
  if (value === 1 || value === "1") return true;
  if (value === 0 || value === "0") return false;
  if (value != null) throw fail("SELLER_UI_UNAVAILABLE");
}

// Keep an order-shaped projection for existing claim/refund/proof guards.
// The order endpoint can return account contents, buyer contact and form fields.
function orderFields(item, sellerId) {
  const id = item?.order_item_id;
  if (typeof id !== "string" || !ITEM_ID.test(id))
    throw fail("SELLER_UI_UNAVAILABLE");
  const summary = projectOrder(item, id, sellerId);
  if (!summary.buyerId || summary.buyerId === sellerId)
    throw fail("UNVERIFIED_SELLER");
  const row = {
    order_item_id: id,
    seller_id: sellerId,
    buyer_id: summary.buyerId,
    offer_id: summary.offerId,
    order_item_status: summary.status,
    seller_sub_status: summary.sellerStatus,
    purchased_qty: summary.purchasedQty,
    delivered_qty: summary.deliveredQty,
    refunded_qty: summary.refundedQty,
    offer_title: summary.title,
    service_id: summary.serviceId,
    unit_price: summary.unitPrice,
    offer_currency: summary.currency,
  };
  for (const key of [
    "order_id",
    "brand_id",
    "created_at",
    "payment_success_at",
    "order_delivered_at",
    "payment_status",
    "payment_dispute",
    "report_case_status",
    "delivery_speed",
    "amount",
    "processed_qty",
  ]) {
    if (safeScalar(item[key])) row[key] = item[key];
  }
  for (const key of [
    "require_delivery_proof_to_credit_income",
    "require_delivery_proof",
    "is_seller_refund",
  ]) {
    const value = optionalBoolean(item[key]);
    if (value !== undefined) row[key] = value;
  }
  row.report_case = Boolean(item.report_case);
  if (item.total_uploaded_proofs != null) {
    const parsed =
      typeof item.total_uploaded_proofs === "string" &&
      /^\d+$/.test(item.total_uploaded_proofs)
        ? Number(item.total_uploaded_proofs)
        : item.total_uploaded_proofs;
    if (!Number.isSafeInteger(parsed) || parsed < 0)
      throw fail("SELLER_UI_UNAVAILABLE");
    row.total_uploaded_proofs = parsed;
  }
  if (Array.isArray(item.order_inventories)) {
    row.order_inventories = item.order_inventories.map((inv) => {
      const ref = {};
      for (const key of ["upload_reference", "account_id", "reference"])
        if (safeScalar(inv?.[key], 256)) ref[key] = inv[key];
      return ref;
    });
  }
  return row;
}

async function readFulfillmentOrder(page, id, sellerId) {
  return orderFields(await readNativeOrder(page, id, sellerId), sellerId);
}

function cursorDigest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function staleCursor() {
  const error = fail("BROWSER_CURSOR_EXPIRED");
  error.status = 410;
  return error;
}

// Each call controls a fresh tab. Revisit the real pagination buttons until
// reaching the same native continuation that was offered on the last poll.
// A shifting queue explicitly invalidates its continuation so the job rescans.
async function readFulfillmentPage(
  page,
  { sellerId, status, pendingProofOnly = false, nextKey },
) {
  if (
    typeof sellerId !== "string" ||
    !SELLER.test(sellerId) ||
    !Object.hasOwn(QUEUES, status) ||
    typeof pendingProofOnly !== "boolean"
  )
    throw fail("INVALID_REQUEST");
  const nativeFilter = pendingProofOnly && status === "completed";
  let wantedPage = 1;
  if (nextKey != null) {
    if (
      nextKey.g2gBrowser !== 1 ||
      nextKey.sellerId !== sellerId ||
      nextKey.status !== status ||
      nextKey.pendingProofOnly !== pendingProofOnly ||
      !Number.isSafeInteger(nextKey.page) ||
      nextKey.page < 2 ||
      !/^[0-9a-f]{64}$/.test(nextKey.cursor || "")
    )
      throw staleCursor();
    wantedPage = nextKey.page;
  }

  async function capture(action, proof, continuation) {
    const pending = page
      .waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.origin === API &&
            url.pathname === "/order/list_my_order" &&
            response.request().method() === "GET" &&
            response.request().frame() === page.mainFrame() &&
            (url.searchParams.get("status") || "") ===
              (status === "all" ? "" : status) &&
            (url.searchParams.get("include_pending_proof_only") === "1") ===
              proof &&
            Boolean(
              url.searchParams.get("next_key") ||
              url.searchParams.has("next_key[]") ||
              [...url.searchParams.keys()].some((k) =>
                k.startsWith("next_key["),
              ),
            ) === continuation
          );
        },
        { timeout: WAIT },
      )
      .catch(() => null);
    await action();
    const response = await pending;
    if (!response || !page.url().startsWith(SELLER_ORDERS + "?"))
      throw fail("SELLER_UI_UNAVAILABLE");
    const active = new URL(page.url());
    if (
      active.origin + active.pathname !== SELLER_ORDERS ||
      active.searchParams.get("status") !== status
    )
      throw fail("SELLER_UI_UNAVAILABLE");
    if (new URL(response.url()).searchParams.get("seller_id") !== sellerId)
      throw fail("WRONG_SELLER");
    if ([401, 440].includes(response.status())) throw fail("SIGN_IN_REQUIRED");
    const body = await response.json().catch(() => null);
    const tab = page.getByRole("tab", {
      name: new RegExp("^" + QUEUES[status] + "(?:\\s*\\([\\d,]+\\))?$", "i"),
      selected: true,
    });
    await tab.waitFor({ timeout: WAIT });
    if (response.status() === 404 && Number(body?.code) === 4041) {
      await page
        .getByText(/^No results found[.!]?$/i)
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: WAIT });
      return { results: [], next: null };
    }
    if (
      response.status() !== 200 ||
      Number(body?.code) !== 2000 ||
      !Array.isArray(body.payload?.results)
    )
      throw fail("SELLER_UI_UNAVAILABLE");
    return body.payload;
  }

  let native = await capture(
    () =>
      page.goto(SELLER_ORDERS + "?status=" + status, {
        waitUntil: "domcontentloaded",
        timeout: WAIT,
      }),
    false,
    false,
  );
  if (nativeFilter) {
    const checkbox = page.getByRole("checkbox", {
      name: "Orders pending for proof upload",
      exact: true,
    });
    await checkbox.waitFor({ timeout: WAIT });
    native = await capture(
      () => checkbox.click({ timeout: WAIT }),
      true,
      false,
    );
    if (!(await checkbox.isChecked())) throw fail("SELLER_UI_UNAVAILABLE");
  }
  const seen = new Set();
  for (let n = 2; n <= wantedPage; n++) {
    if (!native.next) throw staleCursor();
    const cursor = cursorDigest(native.next);
    if (seen.has(cursor) || (n === wantedPage && nextKey.cursor !== cursor))
      throw staleCursor();
    seen.add(cursor);
    const next = page.locator(".g-pagination button").filter({
      has: page.locator("i").filter({ hasText: /^navigate_next$/ }),
    });
    await next.waitFor({ timeout: WAIT });
    native = await capture(
      () => next.click({ timeout: WAIT }),
      nativeFilter,
      true,
    );
  }
  const cursor = native.next ? cursorDigest(native.next) : null;
  if (cursor && seen.has(cursor)) throw staleCursor();
  const ids = new Set(),
    rows = [];
  for (const item of native.results) {
    if (item?.seller_id != null && String(item.seller_id) !== sellerId)
      throw fail("WRONG_SELLER");
    if (
      typeof item?.order_item_id !== "string" ||
      !ITEM_ID.test(item.order_item_id) ||
      ids.has(item.order_item_id)
    )
      throw fail("SELLER_UI_UNAVAILABLE");
    ids.add(item.order_item_id);
    // A list item can omit fields that the canonical detail carries. Never
    // coerce these into zero quantities before passing them into a claim.
    let row;
    try {
      row = orderFields({ ...item, seller_id: sellerId }, sellerId);
    } catch {
      row = await readFulfillmentOrder(page, item.order_item_id, sellerId);
    }
    rows.push(row);
  }
  return {
    rows,
    nextKey: cursor
      ? {
          g2gBrowser: 1,
          sellerId,
          status,
          pendingProofOnly,
          page: wantedPage + 1,
          cursor,
        }
      : null,
  };
}

function sameOrder(row, input) {
  if (
    row.order_item_id !== input.orderItemId ||
    row.seller_id !== input.sellerId ||
    row.offer_id !== input.offerId ||
    row.buyer_id !== input.buyerId ||
    row.purchased_qty !== input.purchasedQty ||
    row.refunded_qty !== input.refundedQty
  )
    throw fail("ORDER_CHANGED");
}

function actionable(row) {
  if (
    row.payment_status !== "paid" ||
    row.delivery_speed !== "manual" ||
    !["preparing", "delivering"].includes(row.order_item_status) ||
    row.payment_dispute === "open" ||
    row.is_seller_refund ||
    (row.report_case && row.report_case_status !== "close") ||
    row.purchased_qty <= row.delivered_qty + row.refunded_qty
  )
    throw fail("ORDER_NOT_ACTIONABLE");
}

function quantityResult(row) {
  return {
    order_item_id: row.order_item_id,
    delivered_qty: row.delivered_qty,
    purchased_qty: row.purchased_qty,
    seller_sub_status: row.seller_sub_status,
  };
}

// The quantity form adds, rather than replaces. A persisted intent quarantines
// an unknown result across worker restarts until G2G confirms the same target.
async function quantityIntent(dir, input) {
  if (!dir || !path.isAbsolute(dir)) throw fail("DELIVERY_JOURNAL_UNAVAILABLE");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(
    dir,
    "qty-" + cursorDigest([input.sellerId, input.orderItemId]),
  );
  let handle;
  try {
    handle = await fs.open(file, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ targetQty: input.targetQty }));
    await handle.sync();
    const parent = await fs.open(dir, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (error) {
    if (error.code === "EEXIST") throw fail("DELIVERY_RESULT_UNKNOWN");
    throw fail("DELIVERY_JOURNAL_UNAVAILABLE");
  } finally {
    if (handle) await handle.close();
  }
  return file;
}

async function advanceDelivery(page, input, { journalDir } = {}) {
  const { stage, orderItemId: id, sellerId, targetQty } = input || {};
  if (
    !["view", "start", "confirm"].includes(stage) ||
    !ITEM_ID.test(id || "") ||
    !SELLER.test(sellerId || "") ||
    !SELLER.test(input.buyerId || "") ||
    typeof input.offerId !== "string" ||
    !Number.isSafeInteger(input.purchasedQty) ||
    !Number.isSafeInteger(input.refundedQty) ||
    (stage === "confirm" &&
      (!Number.isSafeInteger(targetQty) ||
        targetQty < 1 ||
        targetQty > input.purchasedQty - input.refundedQty))
  )
    throw fail("INVALID_REQUEST");
  let row = await readFulfillmentOrder(page, id, sellerId);
  sameOrder(row, input);
  const journalFile =
    journalDir && path.isAbsolute(journalDir)
      ? path.join(journalDir, "qty-" + cursorDigest([sellerId, id]))
      : null;
  if (stage === "confirm") {
    if (journalFile) {
      let existing;
      try {
        existing = await fs.readFile(journalFile, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw fail("DELIVERY_JOURNAL_UNAVAILABLE");
      }
      if (existing !== undefined) {
        let intent;
        try {
          intent = JSON.parse(existing);
        } catch {
          throw fail("DELIVERY_RESULT_UNKNOWN");
        }
        if (!Number.isSafeInteger(intent.targetQty) || intent.targetQty < 1)
          throw fail("DELIVERY_RESULT_UNKNOWN");
        if (row.delivered_qty >= intent.targetQty)
          await fs.unlink(journalFile).catch((e) => {
            if (e.code !== "ENOENT") throw fail("DELIVERY_JOURNAL_UNAVAILABLE");
          });
        else if (row.delivered_qty < targetQty)
          throw fail("DELIVERY_RESULT_UNKNOWN");
      }
    }
    if (row.delivered_qty >= targetQty) return quantityResult(row);
  }
  actionable(row);
  if (stage !== "confirm" && row.order_item_status === "delivering")
    return quantityResult(row);
  const view = page.locator(
    'button[data-attr="order-item-delivery-details-btn"]:visible',
  );
  const ack = (suffix, action) => {
    const result = page
      .waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.origin === API &&
            url.pathname === "/order/item/" + id + "/" + suffix &&
            url.searchParams.get("seller_id") === sellerId &&
            response.request().method() === "PUT" &&
            response.request().frame() === page.mainFrame()
          );
        },
        { timeout: WAIT },
      )
      .catch(() => null);
    return Promise.all([result, action()]).then(([response]) => response);
  };
  async function refresh() {
    const fresh = await readFulfillmentOrder(page, id, sellerId);
    sameOrder(fresh, input);
    return fresh;
  }
  if (row.order_item_status === "preparing") {
    if (
      !["start_deliver", "to_deliver"].includes(row.seller_sub_status) ||
      stage === "confirm"
    )
      throw fail("ORDER_NOT_ACTIONABLE");
    if (row.seller_sub_status === "to_deliver") {
      await ack("start_deliver", () => view.click({ timeout: WAIT }));
      row = await refresh();
      if (
        row.order_item_status !== "delivering" &&
        row.seller_sub_status !== "start_deliver"
      )
        throw fail("DELIVERY_STATE_UNCONFIRMED");
    }
    if (stage === "view" || row.order_item_status === "delivering")
      return quantityResult(row);
    actionable(row);
    await view.click({ timeout: WAIT });
    const start = page.locator(
      '[data-attr="order-item-start-deliver-btn"]:visible',
    );
    await ack("mark_as_delivering", () => start.click({ timeout: WAIT }));
    row = await refresh();
    if (row.order_item_status !== "delivering")
      throw fail("DELIVERY_STATE_UNCONFIRMED");
    return quantityResult(row);
  }
  if (
    stage !== "confirm" ||
    !["delivering", "delivering_in_progress", "partial_delivered"].includes(
      row.seller_sub_status,
    )
  )
    throw fail("ORDER_NOT_ACTIONABLE");
  const inputBox = page.locator(
    '[data-attr="order-item-add-delivered-qty-input"] input:visible, input[data-attr="order-item-add-delivered-qty-input"]:visible',
  );
  const submit = page.locator(
    'button[data-attr="order-item-add-delivered-qty-submit-btn"]:visible',
  );
  await inputBox.fill(String(targetQty - row.delivered_qty), { timeout: WAIT });
  await submit.click({ trial: true, timeout: WAIT });
  const intent = await quantityIntent(journalDir, input);
  let response;
  try {
    response = await ack("delivered_qty", () =>
      submit.click({ timeout: WAIT }),
    );
    row = await refresh();
  } catch {
    throw fail("DELIVERY_RESULT_UNKNOWN");
  }
  if (row.delivered_qty < targetQty) {
    // Known validation/auth rejection guarantees this increment did not land.
    // A timeout, 5xx, or 2xx followed by a stale read stays quarantined.
    if (response && [400, 401, 403, 422].includes(response.status())) {
      await fs.unlink(intent);
      throw fail("DELIVERY_STATE_REJECTED");
    }
    throw fail("DELIVERY_RESULT_UNKNOWN");
  }
  await fs.unlink(intent);
  return quantityResult(row);
}

module.exports = { readFulfillmentOrder, readFulfillmentPage, advanceDelivery, actionable };
