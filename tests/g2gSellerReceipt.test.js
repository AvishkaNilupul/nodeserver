"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { createStore, bind } = require("../utils/g2gProofEvidence");
const { planSellerReceipt } = require("../utils/g2gSellerReceipt");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO97M+UAAAAASUVORK5CYII=",
  "base64",
);
const original = Buffer.concat([png, Buffer.from("original")]);
const item = {
  order_item_id: "1700000000000ABC1-1",
  seller_id: "301",
  buyer_id: "201",
  offer_id: "G123",
  service_id: "0765978e-3fdf-48b4-bed3-184823aa439e",
  order_item_status: "completed",
  payment_status: "paid",
  delivery_speed: "manual",
  offer_currency: "USD",
  amount: 2,
  require_delivery_proof: true,
  total_uploaded_proofs: 0,
  created_at: 1700000000000,
  purchased_qty: 1,
  delivered_qty: 1,
  refunded_qty: 0,
};
const ref = bind(item);
const fail = (code) => Object.assign(Error(code), { code });
const beforeSubmit = {
  uploadEvidence: async () => {
    throw fail("PROOF_BEFORE_SUBMIT");
  },
};
const plan = (render = async () => png, hash = "a") => ({
  prepareReceipt: async () => ({ render, fingerprint: hash.repeat(64) }),
});
const forbidden = async () =>
  assert.fail("unexpected receipt render or upload");

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "g2g-receipt-"));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const store = createStore(dir),
    sent = [];
  const client = {
    async uploadEvidence(id, data) {
      assert.equal(id, ref.orderItemId);
      sent.push(await fs.readFile(data.path));
      return {
        uploaded: true,
        orderItemId: id,
        proofCount: data.proofCount + 1,
      };
    },
  };
  async function stage(bytes = original) {
    const file = path.join(dir, "sample.png");
    await fs.writeFile(file, bytes);
    return store.stage(item, { path: file, size: bytes.length });
  }
  return { store, sent, client, stage, restart: () => createStore(dir) };
}

test("seller receipts exclude non-chat, unsafe, unpriced and mismatched deliveries", async () => {
  const mp = {
    G2G_ITEMS_SERVICE: item.service_id,
    g2gSellerId: () => item.seller_id,
  };
  const handover = {
    kind: "chat",
    accounts: 1,
    listing: { externalId: item.offer_id },
    units: [{ messagedAt: new Date(item.created_at + 10) }],
  };
  const check = async (changes, local = {}, market = {}) =>
    assert.equal(
      await planSellerReceipt(
        { ...item, ...changes },
        { ...handover, ...local },
        { ...mp, ...market },
        item.created_at + 100,
        ref,
      ),
      null,
    );
  for (const changes of [
    { payment_status: "pending" },
    { delivery_speed: "instant" },
    { payment_dispute: "open" },
    { report_case: true },
    { is_seller_refund: true },
    { session_qty: 1 },
    { vod_review: true },
    { offer_currency: "JPY" },
    { service_id: "accounts" },
    { amount: null },
    { amount: true },
    { amount: null, unit_price: true },
    { amount: null, unit_price: "501" },
    { amount: "0x01" },
    { amount: 500.01 },
    { amount: 0 },
    { total_uploaded_proofs: 1 },
  ])
    await check(changes);
  await check({}, {}, { g2gSellerId: () => "999" });
  for (const local of [
    { accounts: 0 },
    { kind: "instant" },
    { units: [] },
    { listing: { externalId: "other" } },
  ])
    await check({}, local);
  for (const messagedAt of [
    true,
    null,
    new Date(NaN),
    new Date(item.created_at - 1),
    new Date(item.created_at + 101),
  ])
    await check({}, { units: [{ messagedAt }] });
  for (const changes of [
    { delivered_qty: 0 },
    { require_delivery_proof: false },
    { buyer_id: "202" },
  ])
    await assert.rejects(check(changes), { code: "PROOF_REQUIRED_FIELDS" });
});

test("existing originals, video requirements, prior gallery files and the upload cap suppress rendering", async (t) => {
  const { store, client, sent, stage } = await fixture(t);
  const opts = { prepareReceipt: forbidden };
  assert.deepEqual(
    await store.submitOriginals({ ...item, amount: 501 }, client, opts),
    { missing: true, requiresVideo: true },
  );
  await store.submitOriginals(
    { ...item, total_uploaded_proofs: 1 },
    client,
    opts,
  );
  await store.submitOriginals(item, client, { ...opts, maxUploads: 0 });
  assert.deepEqual(await store.list(ref), []);
  await stage();
  await store.submitOriginals(item, client, opts);
  assert.deepEqual(sent, [original]);
});

test("an original arriving during rendering wins before dispatch", async (t) => {
  const { store, client, sent, stage } = await fixture(t);
  await store.submitOriginals(
    item,
    client,
    plan(async () => {
      await stage();
      return png;
    }),
  );
  assert.deepEqual(sent, [original]);
  assert.equal(
    (await store.list(ref)).find((r) => r.receiptFingerprint).state,
    "superseded",
  );
  assert.deepEqual(await store.pendingOrderIds(), []);
});

test("two concurrent renderers with different bytes share exactly one send claim", async (t) => {
  const { store, client, sent, restart } = await fixture(t);
  let release,
    renders = 0;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const run = (journal, bytes) =>
    journal.submitOriginals(
      item,
      client,
      plan(async () => {
        if (++renders === 2) release();
        await gate;
        return bytes;
      }),
    );
  const results = await Promise.allSettled([
    run(store, png),
    run(restart(), original),
  ]);
  assert.equal(sent.length, 1);
  for (const result of results) {
    if (result.status === "rejected")
      assert.ok(
        ["PROOF_UPLOAD_UNCONFIRMED", "PROOF_COUNT_CHANGED"].includes(
          result.reason.code,
        ),
      );
  }
  assert.equal((await store.list(ref)).length, 1);
  assert.equal((await store.list(ref))[0].state, "uploaded");
  await restart().submitOriginals(
    { ...item, total_uploaded_proofs: 1 },
    client,
    plan(forbidden),
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(await store.pendingOrderIds(), []);
});

test("a pre-submit failure revalidates facts but reuses the original receipt bytes across restarts", async (t) => {
  const { store, client, sent, restart } = await fixture(t);
  await assert.rejects(store.submitOriginals(item, beforeSubmit, plan()), {
    code: "PROOF_BEFORE_SUBMIT",
  });
  assert.deepEqual(await store.pendingOrderIds(), [ref.orderItemId]);
  const success = await restart().submitOriginals(
    item,
    client,
    plan(forbidden),
  );
  assert.equal(success.uploaded, 1);
  assert.deepEqual(sent, [png]);
  assert.deepEqual(await store.pendingOrderIds(), []);
  await assert.rejects(
    restart().submitOriginals(item, client, plan(forbidden)),
    { code: "PROOF_COUNT_CHANGED" },
  );
  assert.equal(sent.length, 1);
});

for (const reason of ["changed", "unverified", "gallery", "original"]) {
  test("a pending receipt is retired on retry when " + reason, async (t) => {
    const { store, client, sent, restart, stage } = await fixture(t);
    await assert.rejects(store.submitOriginals(item, beforeSubmit, plan()), {
      code: "PROOF_BEFORE_SUBMIT",
    });
    if (reason === "original") await stage();
    const order =
      reason === "gallery" ? { ...item, total_uploaded_proofs: 1 } : item;
    const opts =
      reason === "unverified"
        ? { prepareReceipt: async () => null }
        : plan(forbidden, "b");
    const result = await restart().submitOriginals(order, client, opts);
    assert.equal(
      (await store.list(ref)).find((r) => r.receiptFingerprint).state,
      "superseded",
    );
    assert.deepEqual(await store.pendingOrderIds(), []);
    if (reason === "unverified" || reason === "changed") {
      assert.equal(result.missing, true);
      assert.equal(
        (await restart().submitOriginals(item, client, plan(forbidden)))
          .missing,
        true,
      );
      await stage();
      assert.deepEqual(await store.pendingOrderIds(), [ref.orderItemId]);
    }
    assert.deepEqual(sent, reason === "original" ? [original] : []);
  });
}

test("lost acknowledgement requires gallery review and re-staging that receipt cannot duplicate it", async (t) => {
  const { store, client, sent, restart, stage } = await fixture(t);
  const lost = {
    uploadEvidence: async (id, data) => {
      await client.uploadEvidence(id, data);
      throw fail("PROOF_UPLOAD_UNCONFIRMED");
    },
  };
  await assert.rejects(store.submitOriginals(item, lost, plan()), {
    code: "PROOF_UPLOAD_UNCONFIRMED",
  });
  const [record] = await store.list(ref);
  assert.equal(record.state, "review");
  const download = await store.originalForReview(item, record.sha256);
  assert.deepEqual(await fs.readFile(download.path), png);
  assert.equal((await stage(png)).state, "review");
  assert.equal((await store.list(ref)).length, 1);
  const observed = { ...item, total_uploaded_proofs: 1 };
  await assert.rejects(
    restart().submitOriginals(observed, client, plan(forbidden)),
    { code: "PROOF_UPLOAD_UNCONFIRMED" },
  );
  const old = new Date(Date.now() - 7 * 60_000);
  await fs.utimes(path.join(record.dir, "sending"), old, old);
  await restart().resolveReview(observed, record.sha256, "in_gallery");
  assert.equal((await stage(png)).state, "uploaded");
  await restart().submitOriginals(observed, client, plan(forbidden));
  assert.deepEqual(sent, [png]);
  assert.deepEqual(await store.pendingOrderIds(), []);
});
