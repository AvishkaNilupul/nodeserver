"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os");
const { chromium } = require("playwright");
const {
  submitClaimedAccountUnit,
  referenceHash,
} = require("../utils/g2gBrowserAccountForm");
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => browser?.close());
const id = "1700000000000TEST-1",
  sellerId = "123",
  buyerId = "456",
  offerId = "GTEST",
  brandId = "testgame";
const service = "f6a1aba5-473a-4044-836a-8968bbab16d7";
const values = {
  login: "unit@example.test",
  email: "unit@example.test",
  password: "fixture-game",
  mailPassword: "fixture-mail",
  firstName: "",
  lastName: "",
  country: "",
  dob: "1998-03-05",
  note: "fixture note",
};
const input = {
  orderItemId: id,
  sellerId,
  offerId,
  buyerId,
  brandId,
  purchasedQty: 1,
  refundedQty: 0,
  unitIndex: 0,
  claimedRefs: [referenceHash(values.login)],
  values,
};
const template = [
  { form_content_type: "header" },
  { form_content_type: "section" },
  ...[
    ["Account ID", "text"],
    ["Password", "password"],
    ["Date of Birth", "date"],
    ["Account Email", "text"],
    ["Email Password", "password"],
    ["Additional Note", "textarea"],
  ].map(([name, type], i) => ({
    form_content_type: "collection",
    collection_id: "f" + i,
    input_field: type,
    is_required: i < 5,
    is_reference: !i,
    label: { en: name },
  })),
];
function pageScript() {
  const url = "https://sls.g2g.com";
  async function mount() {
    const row = (
      await (
        await fetch(
          url +
            "/order/item/" +
            location.pathname.split("/").pop() +
            "?seller_id=123",
        )
      ).json()
    ).payload;
    document.body.innerHTML = "<div>Order item</div>";
    const entries = (
      await (
        await fetch(
          url +
            "/offer/form_template/service/" +
            row.service_id +
            "/brand/" +
            row.brand_id,
        )
      ).json()
    ).payload.results;
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div data-attr="undelivered-stock-item-0"><a data-attr="stock-add-button">Submit account</a></div>',
    );
    document.querySelector("a").onclick = () => {
      const modal = document.createElement("div");
      modal.className = "q-dialog";
      const form = document.createElement("div");
      form.id = "form";
      modal.append(form);
      for (const [index, f] of entries
        .filter((e) => e.form_content_type !== "header")
        .entries()) {
        if (!f.collection_id) continue;
        const wrap = document.createElement("label");
        wrap.dataset.attr = "field-" + index + "-" + f.collection_id;
        const c = document.createElement(
          f.input_field === "textarea" ? "textarea" : "input",
        );
        if (f.input_field === "date") {
          c.readOnly = true;
          c.onclick = () => {
            const picker = document.createElement("div");
            picker.className = "q-date";
            const nav = () => {
              picker.innerHTML =
                '<div class="q-date__navigation"><button>December</button><button>2026</button></div>';
              picker.querySelectorAll("button")[1].onclick = () => {
                picker.innerHTML =
                  '<div class="q-date__years"><div class="col-auto"><button>back</button></div><div class="q-date__years-item"><button>2026</button></div><div class="col-auto"><button>next</button></div></div>';
                picker.querySelector("button").onclick = () => {
                  const y = picker.querySelector(".q-date__years-item button");
                  y.textContent = "1998";
                  y.onclick = nav;
                };
              };
              picker.querySelector("button").onclick = () => {
                picker.innerHTML =
                  '<div class="q-date__months"><button>Mar</button></div>';
                picker.querySelector("button").onclick = () => {
                  picker.innerHTML =
                    '<div class="q-date__calendar-days"><button>5</button></div>';
                  picker.querySelector("button").onclick = () => {
                    c.value = "05 Mar 1998";
                    picker.remove();
                  };
                };
              };
            };
            nav();
            document.body.append(picker);
          };
        }
        c.name = f.label.en;
        wrap.append(c);
        form.append(wrap);
      }
      const btn = document.createElement("button");
      btn.textContent = "Submit";
      btn.onclick = async () => {
        const fields = Object.fromEntries(
          Array.from(form.querySelectorAll("input,textarea")).map((c) => [
            c.name,
            c.value,
          ]),
        );
        await fetch(url + "/inventory", {
          method: "POST",
          body: JSON.stringify(fields),
        });
        modal.innerHTML =
          "<p>Your account has been added successfully.</p><button>OK</button>";
        modal.querySelector("button").onclick = () => modal.remove();
      };
      modal.append(btn);
      document.body.append(modal);
    };
  }
  mount();
}
async function fixture(t) {
  const page = await browser.newPage(),
    journalDir = await fs.mkdtemp(path.join(os.tmpdir(), "g2g-account-"));
  t.after(() => page.close());
  t.after(() => fs.rm(journalDir, { recursive: true, force: true }));
  const row = {
    order_item_id: id,
    seller_id: sellerId,
    buyer_id: buyerId,
    offer_id: offerId,
    brand_id: brandId,
    service_id: service,
    order_item_status: "delivering",
    seller_sub_status: "delivering",
    purchased_qty: 1,
    refunded_qty: 0,
    delivered_qty: 0,
    delivery_speed: "manual",
    payment_status: "paid",
    order_inventories: [],
  };
  const fixture = {
    row,
    page,
    options: { journalDir },
    lag: false,
    posts: [],
    template: structuredClone(template),
  };
  await page.route("https://www.g2g.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<body><script>(" + String(pageScript) + ")()</script></body>",
    }),
  );
  await page.route("https://sls.g2g.com/**", (route) => {
    const request = route.request(),
      u = new URL(request.url());
    let payload;
    if (u.pathname.startsWith("/order/item/")) payload = row;
    else if (u.pathname.startsWith("/offer/form_template/"))
      payload = { results: fixture.template };
    else if (u.pathname === "/inventory" && request.method() === "POST") {
      const fields = JSON.parse(request.postData());
      fixture.posts.push(fields);
      if (!fixture.lag) {
        row.order_inventories.push({ upload_reference: fields["Account ID"] });
        row.delivered_qty++;
      }
      payload = { upload_requested_at: Date.now() };
    } else throw Error("unexpected action");
    return route.fulfill({
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
      body: JSON.stringify({ code: 2000, payload }),
    });
  });
  return fixture;
}

test("order-bound account form fills the current fields and date picker and confirms stock ref plus quantity", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await submitClaimedAccountUnit(f.page, input, f.options), {
    order_item_id: id,
    delivered_qty: 1,
    unitIndex: 0,
  });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0]["Date of Birth"], "05 Mar 1998");
  assert.equal(f.posts[0]["Email Password"], values.mailPassword);
  const marker = await fs.readdir(f.options.journalDir);
  assert.equal(marker.length, 1);
  assert.equal(
    await fs.readFile(path.join(f.options.journalDir, marker[0]), "utf8"),
    input.claimedRefs[0],
  );
  await submitClaimedAccountUnit(f.page, input, f.options);
  assert.equal(f.posts.length, 1);
});

test("acknowledged request with missing canonical ref stays quarantined across retries until readback agrees", async (t) => {
  const f = await fixture(t);
  f.lag = true;
  await assert.rejects(submitClaimedAccountUnit(f.page, input, f.options), {
    code: "ACCOUNT_SUBMIT_UNKNOWN",
  });
  await assert.rejects(submitClaimedAccountUnit(f.page, input, f.options), {
    code: "ACCOUNT_SUBMIT_UNKNOWN",
  });
  f.row.order_inventories = [{ upload_reference: values.login }];
  await assert.rejects(submitClaimedAccountUnit(f.page, input, f.options), {
    code: "ACCOUNT_SUBMIT_UNKNOWN",
  });
  f.row.delivered_qty = 1;
  assert.equal(
    (await submitClaimedAccountUnit(f.page, input, f.options)).delivered_qty,
    1,
  );
  assert.equal(f.posts.length, 1);
});

test("other recipient, changed claim, foreign stock, drifted template never submit", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    submitClaimedAccountUnit(f.page, { ...input, buyerId: "999" }, f.options),
    { code: "ORDER_CHANGED" },
  );
  await assert.rejects(
    submitClaimedAccountUnit(
      f.page,
      { ...input, claimedRefs: [referenceHash("other")] },
      f.options,
    ),
    { code: "ACCOUNT_CLAIM_MISMATCH" },
  );
  f.row.order_inventories = [{ upload_reference: "other" }];
  f.row.delivered_qty = 1;
  await assert.rejects(submitClaimedAccountUnit(f.page, input, f.options), {
    code: "ACCOUNT_CLAIM_MISMATCH",
  });
  f.row.order_inventories = [];
  f.row.delivered_qty = 0;
  f.template[2].is_reference = false;
  await assert.rejects(submitClaimedAccountUnit(f.page, input, f.options), {
    code: "ACCOUNT_FORM_UNAVAILABLE",
  });
  assert.equal(f.posts.length, 0);
});

test("the next account is submitted only after G2G confirms the preceding unit on the same order", async (t) => {
  const f = await fixture(t);
  f.row.purchased_qty = 2;
  const second = {
    ...values,
    login: "next@example.test",
    email: "next@example.test",
  };
  const first = {
    ...input,
    purchasedQty: 2,
    claimedRefs: [...input.claimedRefs, referenceHash(second.login)],
  };
  const next = { ...first, unitIndex: 1, values: second };
  await assert.rejects(submitClaimedAccountUnit(f.page, next, f.options), {
    code: "ACCOUNT_CLAIM_MISMATCH",
  });
  await submitClaimedAccountUnit(f.page, first, f.options);
  const result = await submitClaimedAccountUnit(f.page, next, f.options);
  assert.equal(result.delivered_qty, 2);
  await submitClaimedAccountUnit(f.page, first, f.options);
  assert.deepEqual(
    f.posts.map((x) => x["Account ID"]),
    [values.login, second.login],
  );
});
