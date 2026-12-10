"use strict";

const SITE = "https://www.g2g.com";
const API = "https://sls.g2g.com";
const LIST = SITE + "/offers/list";
const GAME_ITEMS = "0765978e-3fdf-48b4-bed3-184823aa439e";
const TIMEOUT = 12000;

function failure(message, code = "SELLER_UI_UNAVAILABLE") {
  return Object.assign(new Error(message), { code });
}

function identifiers(input) {
  if (!/^\d{1,32}$/.test(input?.sellerId) || !/^G[A-Za-z0-9]{2,64}$/.test(input?.offerId))
    throw failure("Invalid G2G seller or offer ID", "INVALID_REQUEST");
  return { sellerId: String(input.sellerId), offerId: input.offerId };
}

function number(value) {
  if (!["string", "number"].includes(typeof value)) return null;
  const clean = String(value).trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(clean)) return null;
  const n = Number(clean.replaceAll(",", ""));
  return Number.isFinite(n) ? n : null;
}

function project(row, { sellerId, offerId }, sellerList) {
  if (!row || row.offer_id !== offerId || (row.seller_id == null ? !sellerList : String(row.seller_id) !== sellerId))
    throw failure("The seller website returned a different offer or seller");
  return {
    externalId: row.offer_id, title: String(row.title || "").slice(0, 150),
    status: typeof row.status === "string" ? row.status : null,
    stock: number(row.actual_qty), reservedQty: number(row.reserved_qty), minQty: number(row.min_qty),
    unitPrice: number(row.unit_price), currency: row.offer_currency || row.currency || null,
    serviceId: typeof row.service_id === "string" ? row.service_id : null,
    deliverySpeed: typeof row.delivery_speed === "string" ? row.delivery_speed : null,
  };
}

function checkPage(page, path) {
  const url = new URL(page.url());
  if (url.hostname.endsWith(".g2g.com") && (url.hostname === "id.g2g.com" || /\/(login|sign-in|signin)(?:\/|$)/i.test(url.pathname)))
    throw failure("Sign in to G2G in the seller browser", "SIGN_IN_REQUIRED");
  if (url.origin !== SITE || url.pathname.replace(/\/$/, "") !== path)
    throw failure("The seller website did not open the expected offer page");
}

async function readWhile(page, path, matcher, action, allowEmptyList = false) {
  const observed = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === API && response.request().method() === "GET" && matcher.test(url.pathname);
  }, { timeout: TIMEOUT }).catch(() => null);
  await action();
  checkPage(page, path);
  const response = await observed;
  checkPage(page, path);
  if ([401, 440].includes(response?.status())) throw failure("Sign in to G2G in the seller browser", "SIGN_IN_REQUIRED");
  if (!response || (response.status() !== 200 && !(allowEmptyList && response.status() === 404)))
    throw failure("The seller website could not read this offer");
  const body = await response.json();
  if (allowEmptyList && response.status() === 404 && Number(body?.code) === 4041)
    return { path: new URL(response.url()).pathname, data: { results: [] } };
  if (response.status() !== 200) throw failure("The seller website could not read this offer");
  if (!body || Number(body.code) >= 4000 || !body.payload) throw failure("The seller website rejected its offer read");
  return { path: new URL(response.url()).pathname, data: body.payload };
}

async function lookupList(page, ids) {
  const path = "/offers/list";
  const operation = /^\/(?:v\d+\/)?offer\/seller\/\d+\/my_offers\/?$/;
  async function capture(action) {
    const result = await readWhile(page, path, operation, action, true);
    if (result.path.replace(/\/$/, "").split("/").at(-2) !== ids.sellerId) throw failure("The seller browser is signed into a different G2G account", "WRONG_SELLER");
    const rows = result.data.results || result.data.offers;
    if (!Array.isArray(rows)) throw failure("The seller website returned an unfamiliar offer list");
    const matches = rows.filter(row => row.offer_id === ids.offerId);
    if (matches.length > 1) throw failure("More than one seller row has this offer ID");
    return matches.length ? project(matches[0], ids, true) : null;
  }
  let offer = await capture(() => page.goto(LIST, { waitUntil: "domcontentloaded", timeout: TIMEOUT }));
  if (!offer) {
    const search = page.getByPlaceholder("Search title or offer number", { exact: true });
    offer = await capture(async () => {
      await search.fill(ids.offerId, { timeout: TIMEOUT });
      await search.press("Enter", { timeout: TIMEOUT });
    });
  }
  return offer;
}

async function detail(page, ids) {
  const route = "/offers/" + ids.offerId + "/edit";
  const target = new RegExp("^/(?:v\\d+/)?offer/" + ids.offerId + "/?$");
  const result = await readWhile(page, route, target,
    () => page.goto(SITE + route, { waitUntil: "domcontentloaded", timeout: TIMEOUT }));
  return project(result.data, ids, false);
}

async function readSellerOffer(page, input) {
  const ids = identifiers(input);
  try {
    const offer = await lookupList(page, ids);
    // The list's current filter can exclude a paused offer. Its actual editor
    // still identifies the owner even if the public storefront is empty.
    return offer || await detail(page, ids);
  } catch (e) {
    if (["SIGN_IN_REQUIRED", "SELLER_UI_UNAVAILABLE", "WRONG_SELLER"].includes(e.code)) throw e;
    throw failure("Could not read the seller offer");
  }
}

function requestedField(input) {
  const fields = Object.keys(input).filter(key => !["sellerId", "offerId"].includes(key));
  if (fields.length !== 1 || !["stock", "unitPrice"].includes(fields[0]))
    throw failure("Choose exactly one stock or unit-price change", "INVALID_REQUEST");
  const field = fields[0], value = number(input[field]);
  if (value == null || value < 1 ||
      (field === "stock" ? !Number.isSafeInteger(value) : Math.abs(value * 1e6 - Math.round(value * 1e6)) > 1e-5))
    throw failure("Invalid seller stock or unit price", "INVALID_REQUEST");
  return { field, value };
}

function approved(offer, field, value) {
  if (!offer || offer.status !== "live" || offer.serviceId !== GAME_ITEMS || offer.deliverySpeed !== "manual" ||
      !offer.title || /automatic\s+farming|rent[ -]?farm/i.test(offer.title) || offer.currency !== "USD" ||
      !Number.isSafeInteger(offer.stock) || !Number.isSafeInteger(offer.minQty) || offer.minQty < 1 ||
      !Number.isSafeInteger(offer.reservedQty) || !(offer.unitPrice > 0))
    throw failure("This offer is outside active manual Game Items updates", "OFFER_UPDATE_UNAVAILABLE");
  if (field === "stock" && value < offer.minQty + offer.reservedQty)
    throw failure("Stock would fall below the reserved and minimum quantities", "OFFER_UPDATE_UNAVAILABLE");
}

async function editControl(page, ids, offer, field) {
  const row = page.getByRole("row").filter({ has: page.getByText("#" + ids.offerId, { exact: true }) });
  await row.waitFor({ state: "visible", timeout: TIMEOUT });
  if (!/Digital Products\s*-\s*Gaming\s*-\s*Game Items(?:\s*-|$)/i.test(await row.innerText()))
    throw failure("The visible seller row is outside Game Items");
  const headers = await row.locator("xpath=ancestor::table[1]").getByRole("columnheader").allInnerTexts();
  const header = field === "stock" ? "stock" : "unit price";
  const matching = headers.map((text, i) => text.trim().toLowerCase() === header ? i : -1).filter(i => i >= 0);
  if (matching.length !== 1) throw failure("Could not identify the seller offer column");
  const cell = row.getByRole("cell").nth(matching[0]);
  // Stock can have a separate reserved count; only the exact actual quantity
  // may open Restock. Price may show extra decimal places.
  const numbers = cell.getByText(/^[\d,]+(?:\.\d+)?$/);
  const texts = await numbers.allInnerTexts();
  const indices = texts.map((text, i) => number(text) === offer[field] ? i : -1).filter(i => i >= 0);
  if (indices.length !== 1) throw failure("The seller's visible value changed");
  await numbers.nth(indices[0]).click({ timeout: TIMEOUT });
  const title = field === "stock" ? "Restock" : "Price setting";
  const label = field === "stock" ? "Stock *" : "Selling price (unit) *";
  const dialog = page.locator('[role="dialog"]:visible, .q-dialog:visible').filter({
    has: page.getByText(title, { exact: true }),
  }).filter({ has: page.getByText(label, { exact: true }) });
  // A q-dialog can also wrap a child with role=dialog. Target its one actual
  // visible input and Update button, which are the same nodes in both scopes.
  const input = dialog.locator('input:visible:not([type="hidden"])');
  const update = dialog.getByRole("button", { name: "Update", exact: true });
  await input.waitFor({ state: "visible", timeout: TIMEOUT });
  if (await input.count() !== 1 || await update.count() !== 1 || number(await input.inputValue()) !== offer[field])
    throw failure("The seller editor no longer matches the verified offer");
  return { input, update };
}

async function updateSellerOffer(page, input) {
  const ids = identifiers(input), { field, value } = requestedField(input);
  let submitted = false;
  try {
    let offer = await lookupList(page, ids);
    if (offer && (!offer.deliverySpeed || offer.minQty == null || offer.reservedQty == null)) {
      // Some list versions omit delivery settings. Verify them on the owned
      // editor, then select the exact live row again and compare its state.
      const full = await detail(page, ids);
      const fresh = await lookupList(page, ids);
      if (!fresh || fresh.title !== full.title || fresh.status !== full.status ||
          fresh.stock !== full.stock || fresh.unitPrice !== full.unitPrice)
        throw failure("The offer changed before its editor opened");
      offer = { ...full, ...Object.fromEntries(Object.entries(fresh).filter(([, v]) => v != null)) };
    }
    approved(offer, field, value);
    if (offer[field] === value) return { ...offer, changed: false };
    const { input: editor, update } = await editControl(page, ids, offer, field);
    await editor.fill(String(value), { timeout: TIMEOUT });
    if (number(await editor.inputValue()) !== value) throw failure("The seller editor rejected the requested value");
    const expected = new RegExp("^/(?:v\\d+/)?offer/" + ids.offerId + "(?:/(?:price|stock|quantity))?/?$");
    const ack = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === API && ["PATCH", "PUT", "POST"].includes(response.request().method()) && expected.test(url.pathname);
    }, { timeout: TIMEOUT }).catch(() => null);
    submitted = true;
    await update.click({ timeout: TIMEOUT });
    const receipt = await ack;
    const body = receipt?.ok() ? await receipt.json().catch(() => null) : null;
    const after = await readSellerOffer(page, ids);
    if (!body || !Number.isInteger(Number(body.code)) || Number(body.code) < 2000 || Number(body.code) >= 3000)
      throw failure("G2G did not acknowledge this offer edit", "OFFER_UPDATE_UNCONFIRMED");
    if (after[field] !== value || after.status !== "live" || after.currency !== offer.currency)
      throw failure("The seller offer read-back did not confirm the change", "OFFER_UPDATE_UNCONFIRMED");
    return { ...after, changed: true };
  } catch (e) {
    if (submitted) throw failure("G2G offer update is unconfirmed. Read the current offer before retrying.", "OFFER_UPDATE_UNCONFIRMED");
    if (["SELLER_UI_UNAVAILABLE", "SIGN_IN_REQUIRED", "WRONG_SELLER", "OFFER_UPDATE_UNAVAILABLE"].includes(e.code)) throw e;
    throw failure("Could not open the verified seller offer editor");
  }
}

module.exports = { readSellerOffer, updateSellerOffer };
