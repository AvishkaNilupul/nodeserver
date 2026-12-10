"use strict";

const SITE = "https://www.g2g.com";
const SELLER_ORDERS = SITE + "/g2g-user/sale";
const ITEM_PREFIX = "/g2g-user/sale/order/item/";
const ITEM_ID = /^[A-Za-z0-9]+-\d+$/;
const WAIT_MS = 12000;

const QUEUES = Object.freeze({
  all: "All",
  verifying_payment: "Verify payment",
  preparing: "Preparing",
  delivering: "Delivering",
  completed: "Completed",
  cancelled: "Cancelled",
  issues: "Resolution",
  to_pay: "Pending Buyer Payment",
});

function unavailable(message, code = "SELLER_UI_UNAVAILABLE") {
  return Object.assign(new Error(message), { code });
}

function tabName(text) {
  const match = String(text || "").trim().match(/^([a-z ]+?)(?:\s*\(\s*([\d,]+)\s*\)|\s+([\d,]+))?$/i);
  if (!match) return {};
  const name = match[1].trim().toLowerCase().replace(/\s+/g, " ");
  const key = Object.keys(QUEUES).find(key => QUEUES[key].toLowerCase() === name);
  const badge = match[2] || match[3];
  const count = badge && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(badge)
    ? Number(badge.replaceAll(",", "")) : null;
  return { key, count: Number.isSafeInteger(count) ? count : null };
}

function orderCard({ href, text }) {
  const url = new URL(href, SITE);
  if (url.origin !== SITE || !url.pathname.startsWith(ITEM_PREFIX))
    throw unavailable("Unexpected seller order link");
  const id = url.pathname.slice(ITEM_PREFIX.length);
  if (id.length > 128 || !ITEM_ID.test(id)) throw unavailable("Unexpected order item ID");
  const caption = String(text || "").replace(/\s+/g, " ").trim();
  if (!caption) return null; // Some cards have a second link on their image.
  const printed = [...caption.matchAll(/#\s*([A-Za-z0-9]+-\d+)\b/g)].at(-1);
  if (!printed || printed[1] !== id) throw unavailable("Seller order link and printed item ID do not match");
  const title = caption.slice(0, printed.index).trim();
  if (!title) return null; // The secondary item-number link supplies no summary.
  const tail = caption.slice(printed.index + printed[0].length).trim();
  const quantity = tail.match(/^[×x]\s*(\d+)\b/i);
  const money = quantity && tail.slice(quantity[0].length).trim()
    .match(/^((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)\s+([A-Z]{3})(?:\s+(.+))?$/);
  const purchasedQty = quantity && Number(quantity[1]);
  const amount = money && Number(money[1].replaceAll(",", ""));
  return {
    orderItemId: id,
    title: title.slice(0, 1000),
    purchasedQty: Number.isSafeInteger(purchasedQty) && purchasedQty > 0 ? purchasedQty : null,
    amount: Number.isFinite(amount) ? amount : null,
    currency: money ? money[2] : null,
    status: money?.[3]?.slice(0, 100) || null,
  };
}

// This runs in a dedicated browser page. Only text from the order tablist and
// item links is returned. Buyer names, form contents and account menus are outside it.
function readVisibleList(returnNext = false) {
  const visible = e => Boolean(e.getClientRects().length) && getComputedStyle(e).visibility !== "hidden";
  const tabs = [...document.querySelectorAll('[role="tablist"] [role="tab"]')].filter(visible);
  const cards = [...document.querySelectorAll('a[href*="/g2g-user/sale/order/item/"]')].filter(visible);
  const body = document.body?.innerText || "";
  const controls = [...document.querySelectorAll('button, a[rel="next"], [role="button"]')].filter(visible);
  // Quasar sometimes uses an icon without an accessible button name. A
  // directional glyph by itself is evidence only inside a pagination control.
  const nextButtons = controls.filter(control => {
    if (control.getAttribute("rel") === "next") return true;
    const name = (control.getAttribute("aria-label") || control.getAttribute("title") || "").trim();
    if (/^next page$/i.test(name)) return true;
    const parent = control.closest('.q-pagination, [aria-label*="pagination" i], [class*="pagination" i]');
    const hasPageLabel = /^Page\s+\d+\b/i.test((control.parentElement?.innerText || "").trim());
    if (!parent && !hasPageLabel) return false;
    const icon = (control.innerText || "").trim();
    return /^next$/i.test(name) || /^(next(?: page)?|chevron_right|navigate_next|keyboard_arrow_right|arrow_forward_ios|[›»→])$/i.test(icon);
  });
  const next = nextButtons.length === 1 ? nextButtons[0] : null;
  if (returnNext) return next;
  const disabled = next && (next.matches(":disabled") || next.getAttribute("aria-disabled") === "true" ||
    next.classList.contains("disabled"));
  return {
    tabs: tabs.map(tab => ({
      text: tab.innerText.trim(),
      selected: tab.getAttribute("aria-selected") === "true" || tab.classList.contains("q-tab--active"),
    })),
    cards: cards.map(card => ({ href: card.href, text: card.innerText })),
    empty: /(?:^|\n)\s*No results found[.!]?\s*(?:$|\n)/i.test(body),
    loading: [...document.querySelectorAll('[aria-busy="true"], .q-inner-loading--showing, .q-skeleton')].some(visible),
    next: !next ? "unknown" : disabled ? "end" : "more",
  };
}

function loginUrl(raw) {
  const url = new URL(raw);
  return (url.hostname === "g2g.com" || url.hostname.endsWith(".g2g.com")) &&
    (url.hostname === "id.g2g.com" || /\/(login|sign-in|signin)(?:\/|$)/i.test(url.pathname));
}

function checkUrl(page) {
  const url = new URL(page.url());
  if (loginUrl(url.href))
    throw unavailable("Sign in to G2G in the seller browser", "SIGN_IN_REQUIRED");
  if (url.origin !== SITE || url.pathname.replace(/\/$/, "") !== "/g2g-user/sale")
    throw unavailable("The seller browser did not reach Sold Orders");
}

function listResponse(response) {
  const url = new URL(response.url());
  return response.request().method() === "GET" && url.origin === "https://sls.g2g.com" &&
    url.pathname.replace(/\/$/, "") === "/order/list_my_order";
}

async function changeView(page, seller, action) {
  // Watch the page's *own* list read settle before accepting the rendered
  // results. During tab changes G2G may leave the previous queue on screen.
  const result = page.waitForResponse(response => listResponse(response) &&
    response.request().frame() === page.mainFrame(), { timeout: WAIT_MS }).catch(() => null);
  await action();
  checkUrl(page);
  const response = await result;
  checkUrl(page);
  if (!response || await response.finished()) throw unavailable("The seller order list did not finish loading");
  const status = response.status();
  const observedSeller = new URL(response.url()).searchParams.get("seller_id");
  if (!/^\d{1,32}$/.test(observedSeller || "")) throw unavailable("The order list did not identify its seller");
  if (seller.id && seller.id !== observedSeller) throw unavailable("The browser read another seller's order list", "WRONG_SELLER");
  seller.id = observedSeller;
  if ([401, 440].includes(status)) throw unavailable("Sign in to G2G in the seller browser", "SIGN_IN_REQUIRED");
  // The seller returns HTTP 404/code 4041 for an empty Delivering list. This
  // exception belongs only to the exact list read and must agree with the UI.
  const empty = status === 404 && Number((await response.json().catch(() => null))?.code) === 4041;
  if (status !== 200 && !empty) throw unavailable("The seller website did not confirm the order list read");
  // The operator can keep a different tab in front. Chromium suspends animation
  // frames on a background tab; wait from Node so a read always has a deadline.
  await new Promise(resolve => setTimeout(resolve, 150));
  return empty;
}

async function snapshot(page, queue, expectEmpty) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    checkUrl(page);
    const view = await page.evaluate(readVisibleList);
    const tabs = view.tabs.map(tab => ({ ...tab, ...tabName(tab.text) }));
    const selected = tabs.filter(tab => tab.selected);
    const ready = tabs.some(tab => tab.key === "all") && tabs.some(tab => tab.key === "preparing");
    if (ready && selected.length === 1 && selected[0].key === queue && !view.loading) {
      const counts = Object.fromEntries(tabs.filter(tab => tab.key && tab.count !== null).map(tab => [tab.key, tab.count]));
      const orders = new Map();
      for (const card of view.cards) {
        const order = orderCard(card);
        if (order) orders.set(order.orderItemId, order);
      }
      if (expectEmpty && (orders.size || counts[queue] > 0))
        throw unavailable("The visible order queue disagrees with G2G's empty-list response");
      if ((orders.size && !view.empty && !expectEmpty) || (view.empty && !view.cards.length)) {
        return { counts, orders: [...orders.values()], empty: view.empty, next: view.next };
      }
    }
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  throw unavailable("The seller website has not shown a confirmed order list or empty result");
}

async function readSellerOrders(page, { queue = "all", maxPages = 1, sellerId } = {}) {
  if ((sellerId != null && !/^\d{1,32}$/.test(String(sellerId))) || !Object.hasOwn(QUEUES, queue) || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10)
    throw unavailable("Invalid seller order queue or page limit", "INVALID_REQUEST");
  try {
    const seller = { id: sellerId && String(sellerId) };
    let expectEmpty = await changeView(page, seller, () => page.goto(SELLER_ORDERS, { waitUntil: "domcontentloaded", timeout: WAIT_MS }));
    if (queue !== "all") {
      const name = new RegExp("^" + QUEUES[queue] + "(?:\\s*(?:\\([\\d,]+\\)|[\\d,]+))?$", "i");
      const tab = page.getByRole("tab", { name });
      if ((await tab.getAttribute("aria-selected", { timeout: WAIT_MS })) !== "true")
        expectEmpty = await changeView(page, seller, () => tab.click({ timeout: WAIT_MS }));
    }
    let pagesRead = 0, counts, complete = false;
    const orders = new Map();
    while (pagesRead < maxPages) {
      const current = await snapshot(page, queue, expectEmpty);
      pagesRead++;
      counts ??= current.counts;
      if (current.empty && pagesRead !== 1) throw unavailable("Seller order pagination returned an unexpected empty page");
      for (const order of current.orders) {
        if (orders.has(order.orderItemId)) throw unavailable("Seller order pagination repeated an item");
        orders.set(order.orderItemId, order);
      }
      complete = current.empty || current.next === "end";
      if (complete || current.next !== "more" || pagesRead === maxPages) break;
      const handle = await page.evaluateHandle(readVisibleList, true);
      try {
        const next = handle.asElement();
        if (!next || !await next.isEnabled()) throw unavailable("The seller order pagination control changed");
        expectEmpty = await changeView(page, seller, () => next.click({ timeout: WAIT_MS }));
      } finally {
        await handle.dispose();
      }
    }
    if (complete && counts[queue] == null) counts[queue] = orders.size;
    return { queue, counts, orders: [...orders.values()], pagesRead, complete };
  } catch (error) {
    if (["SIGN_IN_REQUIRED", "SELLER_UI_UNAVAILABLE", "WRONG_SELLER"].includes(error.code)) throw error;
    // Playwright errors can contain a page dump or a login redirect in their call log.
    throw unavailable("Could not read Sold Orders in the seller browser");
  }
}

module.exports = { QUEUES, readSellerOrders };
