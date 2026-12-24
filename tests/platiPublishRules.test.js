// Plati's administrator blocked the seller account on 2026-09-14. The two
// things they had asked about are pinned here at the connector: the refund
// feature stays off, and no product goes on sale without a picture.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.CRED_SECRET = process.env.CRED_SECRET || "test-secret-for-plati-rules";
const axios = require("axios");
const secretBox = require("../utils/secretBox");

// Feed the connector fake keys without touching utils/settings.json.
const realRead = fs.readFileSync;
fs.readFileSync = function (p, ...rest) {
  if (String(p).endsWith(path.join("utils", "settings.json"))) {
    return JSON.stringify({
      marketplaces: {
        digiseller: {
          sellerId: secretBox.encrypt("1"),
          apiKey: secretBox.encrypt("fake"),
        },
      },
    });
  }
  return realRead.call(this, p, ...rest);
};
const mp = require("../utils/marketplaces");

const real = { post: axios.post, get: axios.get };
let calls;
let imageFails;
const PNG = path.join(os.tmpdir(), "plati-rules-" + process.pid + ".png");
const EMPTY = PNG + ".empty";
const ARGS = {
  title: "Test drop",
  description: "тест",
  priceUsd: 2,
  categories: [{ owner: 1, categoryId: 34187 }],
};

test.before(() => {
  fs.writeFileSync(PNG, "not really a png");
  fs.writeFileSync(EMPTY, "");
});
test.beforeEach(() => {
  calls = [];
  imageFails = false;
  axios.post = async (url, body) => {
    const p = String(url).split("?")[0].replace("https://api.digiseller.com/api", "");
    if (p === "/apilogin") return { data: { retval: 0, token: "t" } };
    calls.push({ p, body });
    if (p.startsWith("/product/create")) {
      return { data: { retval: 0, content: { product_id: 77 } } };
    }
    if (p.startsWith("/product/preview/add/images") && imageFails) {
      return { data: { retval: 1, retdesc: "picture refused" } };
    }
    return { data: { retval: 0 } };
  };
});
test.after(() => {
  Object.assign(axios, real);
  fs.readFileSync = realRead;
  for (const f of [PNG, EMPTY]) fs.unlinkSync(f);
});

test("the refund feature is off on a new product", async () => {
  await mp.digisellerPublish({ ...ARGS, imagePath: PNG });
  const create = calls.find((c) => c.p.startsWith("/product/create"));
  assert.deepEqual(create.body.guarantee, { enabled: false });
});

test("the picture is on the product before publish returns", async () => {
  const r = await mp.digisellerPublish({ ...ARGS, imagePath: PNG });
  assert.equal(r.externalId, "77");
  assert.deepEqual(
    calls.map((c) => c.p),
    ["/product/create/uniquefixed", "/product/preview/add/images/77"],
  );
});

test("no picture: refused before anything is created on Plati", async () => {
  for (const imagePath of [undefined, "", PNG + ".missing", EMPTY]) {
    await assert.rejects(
      mp.digisellerPublish({ ...ARGS, imagePath }),
      /needs a picture/,
    );
  }
  assert.equal(calls.length, 0);
});

test("a refused picture switches the empty product off and throws", async () => {
  imageFails = true;
  await assert.rejects(
    mp.digisellerPublish({ ...ARGS, imagePath: PNG }),
    /got no picture.*switched off.*picture refused/s,
  );
  const last = calls[calls.length - 1];
  assert.equal(last.p, "/product/edit/base/77");
  assert.deepEqual(last.body, { enabled: false });
});

test("clearing a product reports how many units Plati deleted", async () => {
  let asked;
  axios.get = async (url, opts) => {
    asked = { url, id: opts.params.productid };
    return { data: { retval: 0, content: { deleted_count: 5 } } };
  };
  assert.deepEqual(await mp.digisellerClearContent("77"), { deleted: 5 });
  assert.equal(asked.id, 77);
  assert.match(asked.url, /\/product\/content\/delete\/all$/);
});

test("clearing never reports success without a count", async () => {
  axios.get = async () => ({ data: { retval: 0 } });
  await assert.rejects(mp.digisellerClearContent("77"), /deleted_count/);
  axios.get = async () => ({ data: { retval: 1, retdesc: "no" } });
  await assert.rejects(mp.digisellerClearContent("77"), /no/);
});

// Every caller must hand the picture to the connector, and none may upload it
// afterwards on its own, where a failure used to be swallowed.
test("all callers pass imagePath and none uploads separately", () => {
  const root = path.join(__dirname, "..");
  for (const f of [
    "utils/autoLister.js",
    "utils/unclaimedAutoList.js",
    "utils/listingRepublish.js",
    "utils/noclaimListings.js",
    "routes/marketplaceRoutes.js",
  ]) {
    const src = realRead(path.join(root, f), "utf8");
    assert.ok(!src.includes("digisellerUploadImage"), f + " uploads on its own");
    const parts = src.split("mp.digisellerPublish(").slice(1);
    assert.ok(parts.length > 0, f);
    for (const p of parts) {
      assert.match(p.slice(0, p.indexOf("});")), /imagePath/, f);
    }
  }
});

test("native Russian texts are used as given", async () => {
  await mp.digisellerPublish({ ...ARGS, titleRu: "Тест", descriptionRu: "Описание", imagePath: PNG });
  const { body } = calls.find((c) => c.p.startsWith("/product/create"));
  const ru = (k) => body[k].find((x) => x.locale === "ru-RU").value;
  assert.equal(ru("name"), "Тест");
  assert.equal(ru("description"), "Описание");
  assert.equal(body.name.find((x) => x.locale === "en-US").value, "Test drop");
});

test("a product missing from one shuffled read is not called off sale", async () => {
  const post = axios.post;
  // 3 products, 2 a page; the first pass shows product 1 twice and hides 3.
  const pages = [[1, 2], [1], [3, 2], [1]];
  let n = 0;
  axios.post = async (url, body) => {
    if (!String(url).includes("/seller-goods")) return post(url, body);
    const ids = pages[n++ % pages.length];
    return { data: { retval: 0, cnt_goods: 3, pages: 2, rows: ids.map((id) => ({ id_goods: id, visible: 1 })) } };
  };
  assert.equal(await mp.digisellerProductVisible("3"), true);
  n = 0;
  assert.equal(await mp.digisellerProductVisible("9"), false);
  n = 0;
  pages.splice(2, 1, [1, 2]);
  assert.equal(await mp.digisellerProductVisible("3"), null);
});

test("sales come back with the unit id and without the buyer", async () => {
  const post = axios.post;
  let asked;
  axios.post = async (url, body) => {
    if (!String(url).includes("/seller-sells")) return post(url, body);
    asked = body;
    return { data: { retval: 0, pages: 1, rows: [{ invoice_id: 5, product_id: 7, product_entry_id: 9, product_entry: "login:pass", email: "a@example.com", ip: "192.0.2.1", date_pay: "2026-12-23 20:00:00", amount_in: 1.5, amount_out: 1.2, returned: 0 }] } };
  };
  const [s] = await mp.digisellerSales({ since: new Date("2026-12-23T00:00:00Z") });
  assert.equal(asked.date_start, "2026-12-23 03:00:00");
  assert.equal(s.paidAt.toISOString(), "2026-12-23T17:00:00.000Z");
  assert.deepEqual([s.invoiceId, s.productId, s.contentId, s.returned], ["5", "7", "9", false]);
  assert.doesNotMatch(JSON.stringify(s), /example|192\.0|login/);
});
