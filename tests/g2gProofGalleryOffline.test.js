"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runInNewContext } = require("node:vm");
const { uploadEvidence } = require("../utils/g2gBrowserProof");

const id = "1700000000000ABC1-1";
const expected = {
  orderItemId: id, sellerId: "301", buyerId: "201", offerId: "GABC",
  purchasedQty: 3, deliveredQty: 2, refundedQty: 1, proofCount: 0,
  path: "seller-receipt.png", sha256: "a".repeat(64),
};
const item = {
  order_item_id: id, seller_id: "301", buyer_id: "201", offer_id: "GABC",
  purchased_qty: 3, delivered_qty: 2, refunded_qty: 1,
  order_item_status: "completed", require_delivery_proof: true,
  total_uploaded_proofs: 0,
};
const endpoint = "https://sls.g2g.com/order/item/" + id + "/delivery_proof";
const remaining = '[data-attr="order-item-remaining-delivery-proof"]';

// Exercise the shipping uploadEvidence sequence without a Playwright binary.
// No network, browser profile, actual files, or timers. The native browser
// test separately covers page events and its DOM/Playwright integration.
function gallery(scenario = {}) {
  const steps = [], frame = {};
  let resolveAck;
  const counter = {
    waitFor: async () => {},
    innerText: async () => "You can upload 150 more files",
  };
  const file = {
    count: async () => 1,
    setInputFiles: async path => steps.push(path),
  };
  const submit = {
    count: async () => 1,
    click: async () => {
      steps.push("submit");
      resolveAck();
    },
  };
  const dialog = {
    filter({ has }) { assert.equal(has, counter); return this; },
    locator(name) {
      if (name === "input#fileUploader[type=file]") return file;
      assert.equal(name, '[data-attr="order-item-delivery-proof-dialog-submit-btn"]');
      return submit;
    },
  };
  const page = {
    mainFrame: () => frame,
    locator(selector) {
      if (selector === remaining) return counter;
      if (selector === ".q-dialog, [role=dialog]") return dialog;
      assert.equal(selector, '[data-attr="order-item-proof-gallery-btn"]');
      return { click: async () => steps.push("gallery") };
    },
    async waitForFunction(predicate, args) {
      const document = { querySelector: name => name === remaining ? {
        innerText: "You can upload " + (scenario.slots ?? 149) + " more files",
      } : null };
      if (!runInNewContext("(" + predicate + ")(args)", { document, args }))
        throw Error("staging timed out");
      steps.push("ready");
    },
    waitForResponse(matches) {
      steps.push("listen");
      return new Promise((resolve, reject) => {
        resolveAck = () => {
          const response = {
            url: () => scenario.url ?? endpoint,
            ok: () => scenario.ok ?? true,
            request: () => ({
              method: () => scenario.method ?? "POST",
              frame: () => scenario.subframe ? {} : frame,
              postDataJSON: () => ({
                seller_id: scenario.seller ?? "301",
                upload_list: ["delivery_proof/file.png"],
              }),
            }),
            json: async () => ({
              code: 2000,
              payload: { results: [scenario.filename ?? "file.png"] },
            }),
          };
          if (scenario.lost || !matches(response)) reject(Error("no matching response"));
          else resolve(response);
        };
      });
    },
  };
  async function readOrder(actualPage, actualId, seller) {
    assert.equal(actualPage, page);
    assert.equal(actualId, id);
    assert.equal(seller, "301");
    const after = steps.includes("submit");
    steps.push(after ? "read-back" : "read");
    const code = after ? scenario.afterDenied : scenario.denied;
    if (code) throw Object.assign(Error(code), { code });
    if (after) return { ...item, total_uploaded_proofs: scenario.after ?? 1 };
    return { ...item, ...scenario.before };
  }
  return { steps, send: () => uploadEvidence(page, expected, readOrder) };
}

test("gallery waits for storage, the exact attachment and an increased count", async () => {
  const { send, steps } = gallery();
  assert.deepEqual(await send(), { orderItemId: id, uploaded: true, proofCount: 1 });
  assert.deepEqual(steps, ["read", "gallery", expected.path, "ready", "listen", "submit", "read-back"]);
});

test("denied access, a different buyer or a stale count stops before gallery interaction", async () => {
  for (const [scenario, code] of [
    [{ denied: "SIGN_IN_REQUIRED" }, "SIGN_IN_REQUIRED"],
    [{ denied: "VERIFICATION_REQUIRED" }, "VERIFICATION_REQUIRED"],
    [{ before: { buyer_id: "202" } }, "PROOF_REQUIRED_FIELDS"],
    [{ before: { total_uploaded_proofs: 1 } }, "PROOF_COUNT_CHANGED"],
  ]) {
    const { send, steps } = gallery(scenario);
    await assert.rejects(send(), { code });
    assert.deepEqual(steps, ["read"]);
  }
});

test("gallery cannot submit a file until the remaining slot count changes", async () => {
  const { send, steps } = gallery({ slots: 150 });
  await assert.rejects(send(), { code: "PROOF_BEFORE_SUBMIT" });
  assert.deepEqual(steps, ["read", "gallery", expected.path]);
});

test("an absent, unrelated or invalid attachment response leaves a single uncertain submission", async () => {
  for (const scenario of [
    { lost: true }, { url: endpoint.replace("-1/", "-2/") },
    { url: endpoint.replace("sls.g2g.com", "unrelated.invalid") },
    { method: "GET" }, { subframe: true }, { ok: false },
    { filename: "other.png" }, { seller: "999" },
  ]) {
    const { send, steps } = gallery(scenario);
    await assert.rejects(send(), { code: "PROOF_UPLOAD_UNCONFIRMED" });
    assert.deepEqual(steps, ["read", "gallery", expected.path, "ready", "listen", "submit"]);
  }
});

test("a successful attachment still requires confirmed read-back after Submit", async () => {
  for (const scenario of [{ after: 0 }, { afterDenied: "SIGN_IN_REQUIRED" }]) {
    const { send, steps } = gallery(scenario);
    await assert.rejects(send(), { code: "PROOF_UPLOAD_UNCONFIRMED" });
    assert.deepEqual(steps.slice(4), ["listen", "submit", "read-back"]);
  }
});
