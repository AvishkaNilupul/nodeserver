"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { openOrderChat } = require("../utils/g2gBrowserChat");
const { SELLER_ORDERS } = require("../utils/g2gBrowserDetail");

const ID = "1234567890123ABCD-2";
const SELLER = "1111";
const DETAIL = SELLER_ORDERS + "/order/item/" + ID;
const CHAT = "/chat/#/order-item/" + ID;
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.G2G_TEST_CHROMIUM || undefined }); });
after(async () => { await browser?.close(); });

async function fixture(t, options = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const seen = [];
  const buyer = '<a href="/FixtureBuyer">FixtureBuyer</a>';
  const buyerRow = options.buyerRow ?? '<div><span>Bought by</span>' + buyer + '</div>';
  const chatAnchor = options.chatAnchor ?? '<a href="' + CHAT + '">Chat</a>';
  const header = options.header ?? '<header>' + buyer + '</header>';
  await page.route("**/*", route => {
    const request = route.request(), url = new URL(request.url());
    seen.push([request.method(),url.pathname]);
    if (request.method() !== "GET") return route.abort();
    const html = url.href === DETAIL ? buyerRow + chatAnchor : url.pathname === "/chat/" ?
      '<script>history.replaceState(null,"","/chat/#/")</script>' + header +
      '<article>' + buyer + '</article><textarea>I would like to follow up.</textarea>' : "";
    return html ? route.fulfill({contentType:"text/html",body:html}) : route.abort();
  });
  let lookups = 0;
  async function readDetail(page,id,seller) {
    assert.equal(id,ID);assert.equal(seller,SELLER);
    await page.goto(DETAIL);
    lookups++;
    return {orderItemId:ID, buyerId:"2222", status:"completed", ...options.detail,
      ...(lookups > 1 ? options.restored : {})};
  }
  return { page, readDetail, seen, lookups: () => lookups };
}

test("opens the completed order's native chat and verifies the active profile without submitting anything",async t => {
  const f = await fixture(t);
  assert.deepEqual(await openOrderChat(f.page,ID,SELLER,f.readDetail),{orderItemId:ID,state:"operator_chat"});
  assert.equal(f.lookups(),1);
  assert.equal(await f.page.locator("textarea").inputValue(),"I would like to follow up.");
  assert.ok(f.seen.every(([method])=>method==="GET"));
});
test("links inside a buyer's message never identify the active chat",async t => {
  const f = await fixture(t,{header:'<header><a href="/OtherBuyer">OtherBuyer</a></header>'});
  assert.deepEqual(await openOrderChat(f.page,ID,SELLER,f.readDetail),{orderItemId:ID,state:"order_chat_link"});
  assert.equal(f.lookups(),2);assert.equal(f.page.url(),DETAIL);
});
test("correct-looking nickname in the header with wrong profile href returns to the order",async t => {
  const f = await fixture(t,{header:'<header><a href="/OtherBuyer">FixtureBuyer</a></header>'});
  assert.equal((await openOrderChat(f.page,ID,SELLER,f.readDetail)).state,"order_chat_link");
  assert.equal(f.page.url(),DETAIL);
});
test("ambiguous order profile and absent numeric buyer leave the verified order on screen",async t => {
  for (const options of [
    {buyerRow:'<div><b>Bought by</b><a href="/Buyer">Buyer</a><a href="/Other">Other</a></div>'},
    {detail:{buyerId:""}}, {detail:{buyerId:SELLER}},
  ]) {
    const f=await fixture(t,options);
    assert.equal((await openOrderChat(f.page,ID,SELLER,f.readDetail)).state,"order_chat_link");
    assert.equal(f.lookups(),1);assert.equal(f.page.url(),DETAIL);
  }
});
test("rejects a forged chat link and a changed seller item",async t => {
  const bad=await fixture(t,{chatAnchor:'<a href="https://example.org'+CHAT+'">Chat</a>'});
  await assert.rejects(openOrderChat(bad.page,ID,SELLER,bad.readDetail),{code:"CHAT_LINK_UNAVAILABLE"});
  const other=await fixture(t,{detail:{orderItemId:ID+"9"}});
  await assert.rejects(openOrderChat(other.page,ID,SELLER,other.readDetail),{code:"UNVERIFIED_SELLER"});
  await assert.rejects(openOrderChat(null,"../bad",SELLER),{code:"INVALID_ORDER"});
});
