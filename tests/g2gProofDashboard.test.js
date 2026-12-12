"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Run the shipping panel's event handlers without a seller browser or network.
const script = fs.readFileSync(path.join(__dirname, "../public/g2g-seller-browser.js"), "utf8");
const id = "1700000000000ABC1-1";
function element(tag) {
  const events = {};
  return {
    tag, children: [], dataset: {}, setAttribute() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(type, fn) { events[type] = fn; },
    fire(type) { return events[type]({ preventDefault() {} }); },
  };
}

async function panel(state, source, records = []) {
  const nodes = {};
  const find = name => nodes[name] ||= element("div");
  for (const [name, field] of [["orders", "queue"], ["lookup", "orderItemId"], ["offer", "offerId"]]) {
    const form = find("[data-browser-" + name + "]");
    form.elements = { [field]: element("input") };
    form.button = element("button");
    form.querySelector = () => form.button;
  }
  const container = { ...element("div"), querySelector: find, querySelectorAll: () => [] };
  const context = {
    FormData,
    document: {
      getElementById: () => ({ content: { cloneNode() {} } }),
      createElement: element,
    },
  };
  vm.runInNewContext(script, context);
  const calls = [];
  context.mountG2gSellerBrowser(container, async (url, options) => {
    const route = url.replace("/marketplaces/g2g/browser", "");
    calls.push(route);
    if (route === "/status") return { data: { state } };
    if (route === "/order") {
      assert.equal(options.body.orderItemId, id);
      return { data: { orderItemId: id, status: "delivering", purchasedQty: 1, deliveredQty: 0, refundedQty: 0, source } };
    }
    assert.equal(route, "/evidence/" + id);
    if (!options) return { data: records };
    assert.equal(options.body.get("media").name, "original.png");
    return { data: { state: "queued" } };
  });
  await new Promise(resolve => setImmediate(resolve));
  const lookup = find("[data-browser-lookup]");
  lookup.elements.orderItemId.value = id;
  return { lookup, calls, result: find("[data-browser-lookup-result]"),
    queue: find("[data-browser-orders]").button, offer: find("[data-browser-offer]").button };
}

for (const state of ["sign_in_required", "ready"]) {
  test("dashboard allows original proof without desktop actions after sign-out from " + state, async () => {
    const { lookup, result, calls, queue, offer } = await panel(state, "main_session");
    assert.equal(lookup.button.disabled, false);
    await lookup.fire("submit");
    assert.ok(queue.disabled && offer.disabled);
    assert.equal(lookup.button.disabled, false);
    const actions = result.children[0];
    assert.deepEqual(actions.children.map(el => el.tag), ["form"]);
    const [form] = actions.children;
    const [label, , feedback] = form.children;
    label.children[0].files = [new File(["fixture"], "original.png")];
    await form.fire("submit");
    assert.match(feedback.textContent, /queued.+full delivery/i);
    assert.deepEqual(calls, ["/status", "/order", "/evidence/" + id]);
  });
}

test("review identifies generated receipts separately from original screenshots", async () => {
  const file = { contentType: "image/png", size: 200, createdAt: "2026-12-12T10:00:00Z", state: "review" };
  const { lookup, result } = await panel("sign_in_required", "main_session", [
    { ...file, sha256: "a".repeat(64), kind: "seller_receipt" },
    { ...file, sha256: "b".repeat(64) },
  ]);
  await lookup.fire("submit");
  const [, , feedback, review] = result.children[0].children[0].children;
  await review.fire("click");
  const [receipt, original] = feedback.children;
  assert.match(receipt.textContent, /^Seller-generated receipt · image\/png/);
  assert.match(original.textContent, /^Original media · image\/png/);
  const link = row => row.children.find(child => child.tag === "a");
  assert.equal(link(receipt).textContent, "Download seller receipt for comparison");
  assert.equal(link(original).textContent, "Download original for comparison");
  assert.ok(link(receipt).href.endsWith("/" + "a".repeat(64) + "/original"));
  assert.ok(link(original).href.endsWith("/" + "b".repeat(64) + "/original"));
});

test("desktop-only controls stay available for the verified browser", async () => {
  const { lookup, result, queue, offer } = await panel("ready");
  await lookup.fire("submit");
  assert.ok(!queue.disabled && !offer.disabled);
  assert.deepEqual(result.children[0].children.map(el => el.dataset.action).filter(Boolean), ["open-order", "open-chat"]);
});

test("verification failures and unknown states block even direct form submission", async () => {
  for (const state of ["wrong_seller", "unverified_seller", "verification_required", "unavailable", "unknown"]) {
    const { lookup, calls, queue, offer } = await panel(state);
    assert.ok(lookup.button.disabled && queue.disabled && offer.disabled);
    await lookup.fire("submit");
    assert.deepEqual(calls, ["/status"]);
  }
});
