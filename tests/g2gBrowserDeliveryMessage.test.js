"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path");
const { deliverMessage } = require("../utils/g2gBrowserDeliveryMessage");
const { SELLER_ORDERS } = require("../utils/g2gBrowserDetail");
const SITE = "https://www.g2g.com",
  SEND = "https://api-34201740-152e-401e-ad8f-5c72eeaba386.sendbird.com";
const ID = "1700000000000ABCD-2",
  SELLER = "12345",
  BUYER = "67890",
  OFFER = "G123ABC";
const DM = "g2g_dm_" + SELLER + "_" + BUYER;
const input = {
  offerId: OFFER,
  buyerId: BUYER,
  text: "Fixture delivery line",
  since: "2025-01-01T00:00:00Z",
  purchasedQty: 2,
  refundedQty: 1,
  deliveredQty: 0,
  handoverId: "unit-1",
};
const item = {
  order_item_id: ID,
  seller_id: SELLER,
  buyer_id: BUYER,
  offer_id: OFFER,
  purchased_qty: 2,
  delivered_qty: 0,
  refunded_qty: 1,
  order_item_status: "preparing",
  service_id: "0765978e-3fdf-48b4-bed3-184823aa439e",
  payment_status: "paid",
  delivery_speed: "manual",
};
let browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser.close());

async function setup(
  t,
  {
    drop = false,
    existing = false,
    change = false,
    changeFields = {},
    initial = {},
    membership = 2,
  } = {},
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g2g-dm-"));
  t.after(async () => {
    await context.close();
    await fs.rm(dir, { force: true, recursive: true });
  });
  let sent = 0,
    fresh = 0;
  const rows = [];
  const row = {
    type: "MESG",
    user: { user_id: SELLER },
    message: input.text,
    message_id: 725,
    created_at: Date.now(),
    channel_url: DM,
  };
  if (existing) rows.push(row);
  await context.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin === SEND) {
      const payload = url.pathname.endsWith("/messages")
        ? { messages: rows }
        : {
            channels: [
              {
                channel_url: DM,
                custom_type: "dm",
                member_count: membership,
                is_super: false,
                is_broadcast: false,
                members: [{ user_id: SELLER }, { user_id: BUYER }],
              },
            ],
          };
      return route.fulfill({
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    }
    if (url.pathname === "/fixture/send" && req.method() === "POST") {
      sent++;
      assert.equal(req.postData(), input.text);
      if (!drop) rows.push(row);
      return route.fulfill({ body: "ok" });
    }
    if (url.pathname === "/g2g-user/sale/order/item/" + ID)
      return route.fulfill({
        contentType: "text/html",
        body: '<a href="/chat/#/order-item/' + ID + '">Chat</a>',
      });
    if (url.pathname !== "/chat/") return route.abort();
    return route.fulfill({
      contentType: "text/html",
      body: `<div id="g-drag-area_${DM}">
      <div class="g-chat-room"></div><form><div id="editor-${DM}"><div contenteditable="true"></div></div>
      <div class="g-send-btn"><button type="submit">Send</button></div></form></div>
      <script>history.replaceState(null,"","/chat/#/");
      fetch("${SEND}/v3/users/${SELLER}/my_group_channels");
      fetch("${SEND}/v3/group_channels/${DM}/messages?message_ts=9007199254740991&prev_limit=30&next_limit=0");
      document.querySelector("form").onsubmit=async e=>{e.preventDefault();
        const msg=document.querySelector("[contenteditable]").innerText;
        await fetch("/fixture/send",{method:"POST",body:msg});
        const bubble=document.createElement("div");
        bubble.id="message-725";bubble.textContent=msg;document.querySelector(".g-chat-room").append(bubble)};
      </script>`,
    });
  });
  const readDetail = async (p, id, seller) => {
    assert.equal(id, ID);
    assert.equal(seller, SELLER);
    await p.goto(SELLER_ORDERS + "/order/item/" + ID);
    fresh++;
    return {
      ...item,
      ...initial,
      refunded_qty: change && fresh > 1 ? 2 : 1,
      ...(fresh > 1 ? changeFields : {}),
    };
  };
  return {
    run: (patch = {}) =>
      deliverMessage(page, ID, { ...input, ...patch }, SELLER, {
        journalDir: dir,
        readDetail,
      }),
    sent: () => sent,
    dir,
  };
}
test("G2G message is stamped only after it can be read independently from the buyer DM", async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.run(), { confirmed: true, messageId: 725 });
  assert.deepEqual(await f.run(), { confirmed: true, messageId: 725 });
  assert.equal(f.sent(), 1);
  const [receipt] = await fs.readdir(f.dir);
  assert.ok(
    !(await fs.readFile(path.join(f.dir, receipt), "utf8")).includes(
      input.text,
    ),
  );
  await assert.rejects(f.run({ text: "Changed handover" }), {
    code: "HANDOVER_CHANGED",
  });
});
test("a prior manual handover can be reconciled without a second send", async (t) => {
  const f = await setup(t, { existing: true });
  assert.equal((await f.run({ verifyOnly: true })).confirmed, true);
  assert.equal(f.sent(), 0);
});
test("an optimistic bubble with no service history does not get stamped or sent again", async (t) => {
  const f = await setup(t, { drop: true });
  await assert.rejects(f.run(), { code: "HANDOVER_UNCONFIRMED" });
  await assert.rejects(f.run(), { code: "HANDOVER_UNCONFIRMED" });
  assert.equal(f.sent(), 1);
});
test("a refund during chat opening prevents disclosure, with no pending attempt recorded", async (t) => {
  const f = await setup(t, { change: true });
  await assert.rejects(f.run(), { code: "HANDOVER_ORDER_CHANGED" });
  assert.equal(f.sent(), 0);
  assert.deepEqual(await fs.readdir(f.dir), []);
});

test("a changed seller, payment, delivery mode, dispute, claim or refund at the click stops a handover", async (t) => {
  const cases = [
    { seller_id: "999" },
    { payment_status: "verifying_payment" },
    { delivery_speed: "instant" },
    { payment_dispute: "open" },
    { report_case: true, report_case_status: "open" },
    { is_seller_refund: true },
  ];
  for (const changeFields of cases) {
    const f = await setup(t, { changeFields });
    await assert.rejects(f.run(), {
      code: changeFields.seller_id
        ? "HANDOVER_ORDER_CHANGED"
        : "ORDER_NOT_ACTIONABLE",
    });
    assert.equal(f.sent(), 0);
    assert.deepEqual(await fs.readdir(f.dir), []);
  }
});
test("completed or disputed sales can still verify an existing exact message without submitting", async (t) => {
  const f = await setup(t, {
    existing: true,
    initial: {
      order_item_status: "completed",
      payment_dispute: "open",
      delivered_qty: 1,
    },
  });
  assert.equal(
    (await f.run({ verifyOnly: true, deliveredQty: 1 })).confirmed,
    true,
  );
  assert.equal(f.sent(), 0);
});
