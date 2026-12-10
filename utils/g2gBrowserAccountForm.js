"use strict";

const { referenceHash } = require("./g2gBrowserJobWire");
const fs = require("node:fs/promises");
const path = require("node:path");
const { ITEM_ID, fail } = require("./g2gBrowserDetail");
const { readFulfillmentOrder } = require("./g2gBrowserFulfillment");

const GAME_ACCOUNTS_SERVICE = "f6a1aba5-473a-4044-836a-8968bbab16d7";
const WAIT = 9000;
const fields = new Map([
  ["Account ID", ["login", "text"]],
  ["Password", ["password", "password"]],
  ["First Name", ["firstName", "text"]],
  ["Last Name", ["lastName", "text"]],
  ["Account Country", ["country", "text"]],
  ["Date of Birth", ["dob", "date"]],
  ["Account Email", ["email", "text"]],
  ["Email Password", ["mailPassword", "password"]],
  ["Additional Note", ["note", "textarea"]],
]);
const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function validate(input) {
  const {
    orderItemId,
    sellerId,
    buyerId,
    purchasedQty,
    refundedQty,
    offerId,
    brandId,
    unitIndex,
    claimedRefs,
    values,
  } = input || {};
  if (
    typeof orderItemId !== "string" ||
    !ITEM_ID.test(orderItemId) ||
    !/^\d{1,20}$/.test(sellerId || "") ||
    !/^\d{1,20}$/.test(buyerId || "") ||
    buyerId === sellerId ||
    !/^G[A-Za-z0-9]{2,64}$/.test(offerId || "") ||
    !/^[\w-]{1,80}$/.test(brandId || "") ||
    !Number.isSafeInteger(purchasedQty) ||
    purchasedQty < 1 ||
    purchasedQty > 5 ||
    refundedQty !== 0 ||
    !Number.isSafeInteger(unitIndex) ||
    unitIndex < 0 ||
    unitIndex >= purchasedQty ||
    !Array.isArray(claimedRefs) ||
    claimedRefs.length !== purchasedQty ||
    new Set(claimedRefs).size !== purchasedQty ||
    claimedRefs.some(
      (h) => typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h),
    ) ||
    !values ||
    typeof values !== "object" ||
    Array.isArray(values)
  )
    throw fail("ACCOUNT_CLAIM_MISMATCH");
  for (const [key] of fields.values()) {
    if (
      typeof values[key] !== "string" ||
      values[key].length > (key === "note" ? 4000 : 512)
    )
      throw fail("ACCOUNT_CLAIM_MISMATCH");
  }
  if (
    !values.login ||
    values.login !== values.email ||
    !values.password ||
    !values.mailPassword ||
    claimedRefs[unitIndex] !== referenceHash(values.login)
  )
    throw fail("ACCOUNT_CLAIM_MISMATCH");
}

// Every stock row already present must belong to this sale. Neither its private
// contents nor G2G's separate "view account" operation are needed.
function verifyOrder(item, input) {
  if (
    item.order_item_id !== input.orderItemId ||
    item.seller_id !== input.sellerId ||
    item.buyer_id !== input.buyerId ||
    item.offer_id !== input.offerId ||
    item.brand_id !== input.brandId ||
    item.service_id !== GAME_ACCOUNTS_SERVICE ||
    item.purchased_qty !== input.purchasedQty ||
    item.refunded_qty !== input.refundedQty
  )
    throw fail("ORDER_CHANGED");
  if (
    item.payment_status !== "paid" ||
    item.delivery_speed !== "manual" ||
    !["delivering", "completed"].includes(item.order_item_status) ||
    item.payment_dispute === "open" ||
    item.is_seller_refund ||
    (item.report_case && item.report_case_status !== "close")
  )
    throw fail("ORDER_NOT_ACTIONABLE");
  if (!Array.isArray(item.order_inventories))
    throw fail("ACCOUNT_FORM_UNAVAILABLE");
  const refs = item.order_inventories.map((i) =>
    referenceHash(i.upload_reference || i.account_id || i.reference),
  );
  if (
    new Set(refs).size !== refs.length ||
    refs.some((ref) => !input.claimedRefs.includes(ref))
  )
    throw fail("ACCOUNT_CLAIM_MISMATCH");
  const current = input.claimedRefs[input.unitIndex];
  if (refs.includes(current)) {
    if (item.delivered_qty !== refs.length)
      throw fail("ACCOUNT_SUBMIT_UNKNOWN");
    return true;
  }
  if (
    item.order_item_status !== "delivering" ||
    item.delivered_qty !== input.unitIndex ||
    refs.length !== input.unitIndex ||
    input.claimedRefs
      .slice(0, input.unitIndex)
      .some((ref) => !refs.includes(ref))
  )
    throw fail("ACCOUNT_CLAIM_MISMATCH");
  return false;
}

async function chooseDate(page, control, iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) throw fail("ACCOUNT_FORM_UNAVAILABLE");
  const [, year, month, day] = match;
  const date = new Date(iso + "T00:00:00Z");
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== iso
  )
    throw fail("ACCOUNT_FORM_UNAVAILABLE");
  await control.click({ timeout: WAIT });
  const picker = page.locator(".q-date:visible");
  await picker
    .locator(".q-date__navigation")
    .getByRole("button", { name: /^\d{4}$/ })
    .click({ timeout: WAIT });
  const years = picker.locator(".q-date__years:visible");
  const yearButton = years.getByRole("button", { name: year, exact: true });
  let previous = "";
  for (;;) {
    const first = await years
      .locator(".q-date__years-item button")
      .first()
      .innerText({ timeout: WAIT });
    if (await yearButton.isVisible()) break;
    if (previous === first || !/^\d{4}$/.test(first))
      throw fail("ACCOUNT_FORM_UNAVAILABLE");
    previous = first;
    const arrows = years.locator(":scope > .col-auto button");
    await arrows
      .nth(Number(year) < Number(first) ? 0 : 1)
      .click({ timeout: WAIT });
    await years
      .locator(".q-date__years-item button")
      .first()
      .filter({ hasText: first })
      .waitFor({ state: "hidden", timeout: WAIT });
  }
  await yearButton.click({ timeout: WAIT });
  const calendar = picker.locator(".q-date__navigation:visible");
  await calendar
    .getByRole("button", {
      name: /^(January|February|March|April|May|June|July|August|September|October|November|December)$/,
    })
    .click({ timeout: WAIT });
  await picker
    .locator(".q-date__months:visible")
    .getByRole("button", { name: months[Number(month) - 1], exact: true })
    .click({ timeout: WAIT });
  await picker
    .locator(".q-date__calendar-days:visible")
    .getByRole("button", { name: String(Number(day)), exact: true })
    .click({ timeout: WAIT });
  if (
    (await control.inputValue()) !==
    day + " " + months[Number(month) - 1] + " " + year
  )
    throw fail("ACCOUNT_FORM_UNAVAILABLE");
}

async function fillTemplate(page, dialog, template, values) {
  if (!Array.isArray(template) || !template.length || template.length > 100)
    throw fail("ACCOUNT_FORM_UNAVAILABLE");
  const entries = template.filter(
    (f) => f && (f.input_field || f.form_content_type) !== "header",
  );
  const seen = new Set();
  for (const [index, field] of entries.entries()) {
    if (!field.input_field || field.form_content_type !== "collection")
      continue;
    const mapped = fields.get(field.label?.en);
    if (!mapped) {
      if (field.is_required || field.is_reference)
        throw fail("ACCOUNT_FORM_UNAVAILABLE");
      continue;
    }
    const [key, type] = mapped;
    if (
      seen.has(key) ||
      type !== field.input_field ||
      !/^[\w-]{1,100}$/.test(field.collection_id || "") ||
      (key === "login" && !field.is_reference) ||
      (key !== "login" && field.is_reference)
    )
      throw fail("ACCOUNT_FORM_UNAVAILABLE");
    seen.add(key);
    const attribute = "field-" + index + "-" + field.collection_id;
    const root = dialog.locator('#form [data-attr="' + attribute + '"]');
    const control = root.locator(type === "textarea" ? "textarea" : "input");
    if ((await control.inputValue({ timeout: WAIT })) !== "")
      throw fail("ACCOUNT_FORM_UNAVAILABLE");
    if (!values[key]) {
      if (field.is_required) throw fail("ACCOUNT_FORM_UNAVAILABLE");
      continue;
    }
    if (type === "date") await chooseDate(page, control, values[key]);
    else await control.fill(values[key], { timeout: WAIT });
  }
  if (!["login", "password", "email", "mailPassword"].every((k) => seen.has(k)))
    throw fail("ACCOUNT_FORM_UNAVAILABLE");
}

function templateResponse(page, input) {
  return page
    .waitForResponse(
      (r) => {
        const url = new URL(r.url());
        return (
          r.request().method() === "GET" &&
          r.request().frame() === page.mainFrame() &&
          url.origin === "https://sls.g2g.com" &&
          url.pathname ===
            "/offer/form_template/service/" +
              GAME_ACCOUNTS_SERVICE +
              "/brand/" +
              input.brandId
        );
      },
      { timeout: WAIT },
    )
    .then(async (r) => {
      if (r.status() !== 200) return null;
      const envelope = await r.json();
      return Number(envelope?.code) === 2000 ? envelope.payload?.results : null;
    })
    .catch(() => null);
}

function intentFile(dir, input) {
  if (!dir || !path.isAbsolute(dir)) throw fail("ACCOUNT_FORM_UNAVAILABLE");
  return path.join(
    dir,
    "account-" +
      referenceHash(
        [input.sellerId, input.orderItemId, input.unitIndex].join("/"),
      ),
  );
}

async function recordIntent(dir, input) {
  const file = intentFile(dir, input);
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const handle = await fs.open(file, "wx", 0o600);
    try {
      await handle.writeFile(input.claimedRefs[input.unitIndex]);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const parent = await fs.open(dir, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    return file;
  } catch (e) {
    throw fail(
      e.code === "EEXIST"
        ? "ACCOUNT_SUBMIT_UNKNOWN"
        : "ACCOUNT_FORM_UNAVAILABLE",
    );
  }
}

async function submitClaimedAccountUnit(page, input, { journalDir } = {}) {
  validate(input);
  const template = templateResponse(page, input);
  const read = () =>
    readFulfillmentOrder(page, input.orderItemId, input.sellerId);
  let item = await read();
  const result = () => ({
    order_item_id: item.order_item_id,
    delivered_qty: item.delivered_qty,
    unitIndex: input.unitIndex,
  });
  let previous;
  try {
    previous = await fs.readFile(intentFile(journalDir, input), "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw fail("ACCOUNT_FORM_UNAVAILABLE");
  }
  if (previous !== undefined && previous !== input.claimedRefs[input.unitIndex])
    throw fail("ACCOUNT_CLAIM_MISMATCH");
  if (verifyOrder(item, input)) return result();
  if (previous !== undefined) throw fail("ACCOUNT_SUBMIT_UNKNOWN");
  let intent;
  try {
    const add = page.locator(
      '[data-attr="undelivered-stock-item-0"] [data-attr="stock-add-button"]:visible',
    );
    if (
      !/^Submit (?:game )?accounts?$/i.test(
        (await add.innerText({ timeout: WAIT })).trim(),
      )
    )
      throw fail("ACCOUNT_FORM_UNAVAILABLE");
    await add.click({ timeout: WAIT });
    const dialog = page
      .locator(".q-dialog:visible")
      .filter({ has: page.locator("#form") });
    await fillTemplate(page, dialog, await template, input.values);
    const submit = dialog.getByRole("button", { name: "Submit", exact: true });
    await submit.click({ trial: true, timeout: WAIT });
    intent = await recordIntent(journalDir, input);
    await submit.click({ timeout: WAIT });
    // The website opens this dialog only after BOTH its stock upload and its
    // order delivery have been acknowledged. A plain HTTP 200 only queues it.
    const done = page.locator(".q-dialog:visible").filter({
      hasText: /Your (?:game )?accounts? has been added successfully\./i,
    });
    await done
      .getByRole("button", { name: "OK", exact: true })
      .click({ timeout: 65000 });
    item = await read();
    if (!verifyOrder(item, input)) throw fail("ACCOUNT_SUBMIT_UNKNOWN");
    return result();
  } catch (e) {
    if (intent) throw fail("ACCOUNT_SUBMIT_UNKNOWN");
    if (
      e.code &&
      [
        "ACCOUNT_CLAIM_MISMATCH",
        "ACCOUNT_SUBMIT_UNKNOWN",
        "ACCOUNT_FORM_UNAVAILABLE",
      ].includes(e.code)
    )
      throw e;
    // Playwright call logs can include text being entered.
    throw fail("ACCOUNT_FORM_UNAVAILABLE");
  }
}

module.exports = { submitClaimedAccountUnit, referenceHash };
