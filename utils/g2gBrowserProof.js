"use strict";

const { fail, ITEM_ID } = require("./g2gBrowserDetail");

const GALLERY = '[data-attr="order-item-proof-gallery-btn"]';
const REMAINING = '[data-attr="order-item-remaining-delivery-proof"]';
const SUBMIT = '[data-attr="order-item-delivery-proof-dialog-submit-btn"]';
const LIMIT = 150;

function eligible(record, expected) {
  const qty = (value) =>
    typeof value === "number" ||
    (typeof value === "string" && /^\d+$/.test(value))
      ? Number(value)
      : NaN;
  const same = (left, right) =>
    right != null && String(right) !== "" && String(left) === String(right);
  if (
    !record ||
    !ITEM_ID.test(expected.orderItemId) ||
    !same(record.order_item_id, expected.orderItemId) ||
    !same(record.seller_id, expected.sellerId) ||
    !same(record.buyer_id, expected.buyerId) ||
    !same(record.offer_id, expected.offerId)
  )
    throw fail("PROOF_REQUIRED_FIELDS");
  const purchased = qty(record.purchased_qty),
    refunded = qty(record.refunded_qty),
    delivered = qty(record.delivered_qty);
  if (
    ![purchased, refunded, delivered].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    purchased !== expected.purchasedQty ||
    refunded !== expected.refundedQty ||
    delivered !== expected.deliveredQty ||
    purchased <= refunded ||
    delivered !== purchased - refunded ||
    !["completed", "delivering"].includes(record.order_item_status) ||
    !(
      record.require_delivery_proof_to_credit_income === true ||
      record.require_delivery_proof === true ||
      qty(record.total_uploaded_proofs) > 0
    )
  )
    throw fail("PROOF_REQUIRED_FIELDS");
  const count = qty(record.total_uploaded_proofs);
  if (!Number.isSafeInteger(count) || count < 0 || count > LIMIT)
    throw fail("PROOF_REQUIRED_FIELDS");
  return count;
}

function remainingCount(label) {
  const numbers = String(label).match(/\d+/g);
  if (numbers?.length !== 1) throw fail("PROOF_UI_UNAVAILABLE");
  return Number(numbers[0]);
}

function matchesAttachment(response, page, expected) {
  try {
    const url = new URL(response.url());
    const request = response.request();
    return (
      url.origin === "https://sls.g2g.com" &&
      url.pathname ===
        "/order/item/" + expected.orderItemId + "/delivery_proof" &&
      request.method() === "POST" &&
      request.frame() === page.mainFrame()
    );
  } catch {
    return false;
  }
}

async function uploadEvidence(page, expected, options = {}) {
  const readOrder =
    typeof options === "function"
      ? options
      : require("./g2gBrowserFulfillment").readFulfillmentOrder;
  let before;
  try {
    before = eligible(
      await readOrder(page, expected.orderItemId, expected.sellerId),
      expected,
    );
  } catch (error) {
    if (
      [
        "SIGN_IN_REQUIRED",
        "VERIFICATION_REQUIRED",
        "WRONG_SELLER",
        "UNVERIFIED_SELLER",
        "PROOF_REQUIRED_FIELDS",
      ].includes(error.code)
    )
      throw error;
    throw fail("PROOF_BEFORE_SUBMIT");
  }
  if (before !== expected.proofCount || before >= LIMIT)
    throw fail("PROOF_COUNT_CHANGED");
  if (!expected.path || !/^[0-9a-f]{64}$/.test(expected.sha256))
    throw fail("PROOF_REQUIRED_FIELDS");
  let submit;
  try {
    const gallery = page.locator(GALLERY);
    await gallery.click({ timeout: 10000 });
    const counter = page.locator(REMAINING);
    await counter.waitFor({ state: "visible", timeout: 10000 });
    if (remainingCount(await counter.innerText()) !== LIMIT - before)
      throw fail("PROOF_COUNT_CHANGED");
    const dialog = page
      .locator(".q-dialog, [role=dialog]")
      .filter({ has: counter });
    const file = dialog.locator("input#fileUploader[type=file]");
    submit = dialog.locator(SUBMIT);
    if ((await file.count()) !== 1 || (await submit.count()) !== 1)
      throw fail("PROOF_UI_UNAVAILABLE");

    // G2G first stages the original on its storage host. Its remaining-slot
    // label changes only after the upload promise succeeds. The later Submit
    // action attaches the staged file to the order.
    await file.setInputFiles(expected.path, { timeout: 15000 });
    await page.waitForFunction(
      ({ selector, want }) => {
        const text = document.querySelector(selector)?.innerText || "";
        const count = text.match(/\d+/g);
        return count?.length === 1 && Number(count[0]) === want;
      },
      { selector: REMAINING, want: LIMIT - before - 1 },
      { timeout: 120000, polling: 150 },
    );
  } catch (error) {
    if (["PROOF_COUNT_CHANGED", "PROOF_UI_UNAVAILABLE"].includes(error.code))
      throw error;
    throw fail("PROOF_BEFORE_SUBMIT");
  }
  const ack = page
    .waitForResponse((r) => matchesAttachment(r, page, expected), {
      timeout: 25000,
    })
    .catch(() => null);
  try {
    await submit.click({ timeout: 10000 });
    const response = await ack;
    if (!response?.ok()) throw fail("PROOF_UPLOAD_UNCONFIRMED");
    const sent = response.request().postDataJSON();
    const reply = await response.json();
    const item = sent?.upload_list?.length === 1 ? sent.upload_list[0] : null;
    const files = reply?.payload?.results;
    if (
      String(sent?.seller_id) !== expected.sellerId ||
      Number(reply?.code) !== 2000 ||
      typeof item !== "string" ||
      !item ||
      !Array.isArray(files) ||
      !files.some((f) => f === item || f === item.split("/").pop())
    )
      throw fail("PROOF_UPLOAD_UNCONFIRMED");
    const after = eligible(
      await readOrder(page, expected.orderItemId, expected.sellerId),
      expected,
    );
    if (after <= before) throw fail("PROOF_UPLOAD_UNCONFIRMED");
    return {
      orderItemId: expected.orderItemId,
      uploaded: true,
      proofCount: after,
    };
  } catch {
    throw fail("PROOF_UPLOAD_UNCONFIRMED");
  }
}

module.exports = { uploadEvidence, eligible };
