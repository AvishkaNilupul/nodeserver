"use strict";

const { ITEM_ID, SELLER_ORDERS, readOrderDetail, fail } = require("./g2gBrowserDetail");
const SELLER_ORIGIN = new URL(SELLER_ORDERS).origin;
const PARTY_ID = /^\d{1,20}$/;

async function nativeChatLink(page, id) {
  const expected = SELLER_ORIGIN + "/chat/#/order-item/" + id;
  for (const link of await page.getByRole("link", { name: "Chat", exact: true }).all()) {
    if (!await link.isVisible()) continue;
    const absolute = await link.evaluate(a => a.href);
    if (absolute === expected) return absolute;
  }
  throw fail("CHAT_LINK_UNAVAILABLE");
}

async function buyerProfile(page) {
  const label = page.getByText("Bought by", { exact: true });
  if (await label.count() !== 1 || !await label.isVisible()) return null;
  return label.evaluate(node => {
    // Stay within the first local row containing a link. A page-wide match
    // could be the seller's own profile or a link in a product description.
    let row = node;
    for (let level = 0; level < 4; level++, row = row.parentElement) {
      if (!row || ["MAIN","BODY","HTML"].includes(row.tagName)) return null;
      const links = [...row.querySelectorAll("a[href]")].filter(a => a.getClientRects().length);
      if (!links.length) continue;
      if (links.length !== 1) return null;
      const [link] = links;
      const url = new URL(link.href);
      const nickname = link.innerText.trim();
      if (url.origin !== location.origin || url.search || url.hash ||
          !/^\/[A-Za-z0-9_.-]{1,80}\/?$/.test(url.pathname) ||
          url.pathname.replace(/^\/|\/$/g,"") !== nickname) return null;
      return { href: url.href, nickname };
    }
    return null;
  });
}

async function confirmedChatHeader(page, profile) {
  // Only the active conversation header can identify the selected recipient.
  // Inbox rows and arbitrary links inside buyer messages are never evidence.
  const link = page.locator("header, [role='banner']").getByRole("link", {
    name: profile.nickname, exact: true,
  });
  const handle = await link.elementHandle({ timeout: 4500 }).catch(() => null);
  if (!handle) return false;
  try {
    return await handle.evaluate((a, href) => {
      return a.href === href && Boolean(a.getClientRects().length);
    },profile.href);
  } finally { await handle.dispose(); }
}

// The caller explicitly requested Chat in the private desktop. The only
// website action here is navigation; the merchant controls the composer.
async function openOrderChat(page, id, sellerId, readDetail = readOrderDetail) {
  if (typeof id !== "string" || !ITEM_ID.test(id) || typeof sellerId !== "string" || !PARTY_ID.test(sellerId))
    throw fail("INVALID_ORDER");
  const item = await readDetail(page,id,sellerId);
  if (!item || item.orderItemId !== id) throw fail("UNVERIFIED_SELLER");
  const chat = await nativeChatLink(page,id);
  const orderOpen = { orderItemId: id, state: "order_chat_link" };
  if (!PARTY_ID.test(item.buyerId || "") || item.buyerId === sellerId) return orderOpen;
  const profile = await buyerProfile(page);
  if (!profile) return orderOpen;
  let confirmed = false;
  try {
    await page.goto(chat,{waitUntil:"domcontentloaded",timeout:12000});
    await page.waitForURL(SELLER_ORIGIN + "/chat/#/", {timeout:8500});
    confirmed = await confirmedChatHeader(page,profile);
  } catch {
    // Any unexpected navigation returns the operator to the validated order.
  }
  if (!confirmed) {
    const restored = await readDetail(page,id,sellerId);
    if (!restored || restored.orderItemId !== id || restored.buyerId !== item.buyerId)
      throw fail("UNVERIFIED_SELLER");
    await nativeChatLink(page,id);
    return orderOpen;
  }
  return { orderItemId: id, state: "operator_chat" };
}

module.exports = { openOrderChat };
