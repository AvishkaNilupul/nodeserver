"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { uploadEvidence, eligible } = require("../utils/g2gBrowserProof");
const { createStore } = require("../utils/g2gProofEvidence");
const id = "1700000000000ABC1-1";
const canonical = {
  order_item_id: id,
  buyer_id: "201",
  seller_id: "301",
  offer_id: "GABC",
  purchased_qty: 3,
  delivered_qty: 2,
  refunded_qty: 1,
  order_item_status: "completed",
  require_delivery_proof: true,
  total_uploaded_proofs: 0,
};
const expected = {
  orderItemId: id,
  buyerId: "201",
  sellerId: "301",
  offerId: "GABC",
  purchasedQty: 3,
  deliveredQty: 2,
  refundedQty: 1,
  proofCount: 0,
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO97M+UAAAAASUVORK5CYII=",
  "base64",
);
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g2g-proof-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("proof requires fresh merchant, item, offer, buyer, canonical proof count and net delivery", () => {
  assert.equal(eligible(canonical, expected), 0);
  for (const change of [
    { refunded_qty: null },
    { buyer_id: "302" },
    { offer_id: "GFG" },
    { seller_id: "888" },
    { order_item_status: "cancelled" },
    { require_delivery_proof: false },
    { delivered_qty: 1 },
    { total_uploaded_proofs: null },
  ]) {
    assert.throws(() => eligible({ ...canonical, ...change }, expected), {
      code: "PROOF_REQUIRED_FIELDS",
    });
  }
});

test("private original-media queue deduplicates files, streams only staged originals and preserves ambiguous sends across restarts", async (t) => {
  const dir = await temp(t),
    store = createStore(dir);
  async function attach(data) {
    const file = path.join(await store.temp(), "upload");
    await fs.writeFile(file, data);
    try {
      return await store.stage(canonical, { path: file, size: data.length });
    } finally {
      await fs.rm(file, { force: true });
    }
  }
  assert.equal((await store.submitOriginals(canonical, {})).missing, true);
  await assert.rejects(
    attach(Buffer.from("This is HTML masquerading as an image.")),
    { code: "PROOF_FILE_TYPE" },
  );
  assert.equal((await attach(png)).state, "queued");
  assert.equal((await attach(png)).state, "queued");
  assert.deepEqual(await store.pendingOrderIds(), [id]);
  let calls = 0;
  const receipt = await store.submitOriginals(canonical, {
    uploadEvidence: async (order, evidence) => {
      calls++;
      assert.equal(order, id);
      assert.deepEqual(await fs.readFile(evidence.path), png);
      assert.equal(
        evidence.sha256,
        createHash("sha256").update(png).digest("hex"),
      );
      return { orderItemId: id, proofCount: 1, uploaded: true };
    },
  });
  assert.equal(receipt.uploaded, 1);
  assert.deepEqual(await store.pendingOrderIds(), []);
  assert.equal((await attach(png)).state, "uploaded");
  assert.equal(
    (
      await store.submitOriginals(
        { ...canonical, total_uploaded_proofs: 1 },
        {},
      )
    ).uploaded,
    0,
  );
  await attach(Buffer.concat([png, Buffer.from("fixture2")]));
  await assert.rejects(
    store.submitOriginals(
      { ...canonical, total_uploaded_proofs: 1 },
      {
        uploadEvidence: async () => {
          calls++;
          throw Object.assign(new Error("rejected before submission"), {
            code: "SIGN_IN_REQUIRED",
          });
        },
      },
    ),
    { code: "SIGN_IN_REQUIRED" },
  );
  await assert.rejects(
    store.submitOriginals(
      { ...canonical, total_uploaded_proofs: 1 },
      {
        uploadEvidence: async () => {
          calls++;
          throw Object.assign(new Error("could have completed"), {
            code: "PROOF_UPLOAD_UNCONFIRMED",
          });
        },
      },
    ),
    { code: "PROOF_UPLOAD_UNCONFIRMED" },
  );
  await assert.rejects(
    createStore(dir).submitOriginals(
      { ...canonical, total_uploaded_proofs: 2 },
      {},
    ),
    { code: "PROOF_UPLOAD_UNCONFIRMED" },
  );
  assert.equal(calls, 3);
});

test("the native gallery requires staged-file readiness, exact attachment ACK and fresh proof count", async (t) => {
  const dir = await temp(t),
    file = path.join(dir, "original.png");
  await fs.writeFile(file, png);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const doc = "https://www.g2g.com/g2g-user/sale/order/item/" + id;
  const endpoint = "https://sls.g2g.com/order/item/" + id + "/delivery_proof";
  let sent = 0,
    count = 0,
    mode = "ok";
  const readOrder = async () => {
    await page.goto(doc);
    return { ...canonical, total_uploaded_proofs: count };
  };
  await page.route(doc, (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<button data-attr="order-item-proof-gallery-btn">Proof gallery</button>
    <div role="dialog" hidden><b data-attr="order-item-remaining-delivery-proof">You can upload ${150 - count} more files</b>
    <input type="file" id="fileUploader" hidden><button data-attr="order-item-delivery-proof-dialog-submit-btn">Submit</button></div>
    <script>
    const panel=document.querySelector('[role="dialog"]');
    document.querySelector('button').onclick=()=>panel.hidden=false;
    document.querySelector('input').onchange=()=>setTimeout(()=>document.querySelector('b').textContent='You can upload ${149 - count} more files',80);
    panel.querySelector('button').onclick=()=>fetch('${endpoint}',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({seller_id:'301',upload_list:['delivery_proof/file.png']})});
    </script>`,
    }),
  );
  await page.route(endpoint, (r) => {
    if (r.request().method() === "OPTIONS")
      return r.fulfill({
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers": "content-type",
        },
      });
    sent++;
    if (mode !== "no-count") count++;
    return r.fulfill({
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({
        code: 2000,
        payload: {
          results: [mode === "wrong-file" ? "other.png" : "file.png"],
        },
      }),
    });
  });
  const args = {
    ...expected,
    path: file,
    sha256: createHash("sha256").update(png).digest("hex"),
    contentType: "image/png",
  };
  assert.deepEqual(await uploadEvidence(page, args, readOrder), {
    orderItemId: id,
    uploaded: true,
    proofCount: 1,
  });
  await assert.rejects(uploadEvidence(page, args, readOrder), {
    code: "PROOF_COUNT_CHANGED",
  });
  mode = "wrong-file";
  await assert.rejects(
    uploadEvidence(page, { ...args, proofCount: 1 }, readOrder),
    { code: "PROOF_UPLOAD_UNCONFIRMED" },
  );
  mode = "no-count";
  await assert.rejects(
    uploadEvidence(page, { ...args, proofCount: 2 }, readOrder),
    { code: "PROOF_UPLOAD_UNCONFIRMED" },
  );
  assert.equal(sent, 3);
});

test("manual gallery reconciliation requires an expired send claim and a consistent canonical count", async (t) => {
  const store = createStore(await temp(t));
  async function makeAmbiguous(body, count) {
    const file = path.join(await store.temp(), "input");
    await fs.writeFile(file, body);
    const { sha256 } = await store.stage(canonical, {
      path: file,
      size: body.length,
    });
    await assert.rejects(
      store.submitOriginals(
        { ...canonical, total_uploaded_proofs: count },
        {
          uploadEvidence: async () => {
            throw new Error("lost connection");
          },
        },
      ),
    );
    const original = await store.originalForReview(canonical, sha256);
    assert.equal((await fs.stat(original.path)).mode & 0o777, 0o600);
    const sending = path.join(path.dirname(original.path), "sending");
    await assert.rejects(store.resolveReview(canonical, sha256, "absent"), {
      code: "PROOF_REVIEW_BUSY",
    });
    const ago = new Date(Date.now() - 10 * 60000);
    await fs.utimes(sending, ago, ago);
    return sha256;
  }
  const hash = await makeAmbiguous(png, 0);
  await assert.rejects(store.resolveReview(canonical, hash, "in_gallery"), {
    code: "PROOF_REVIEW_CONFLICT",
  });
  await assert.rejects(
    store.resolveReview(
      { ...canonical, total_uploaded_proofs: 1 },
      hash,
      "absent",
    ),
    { code: "PROOF_REVIEW_CONFLICT" },
  );
  assert.deepEqual(await store.resolveReview(canonical, hash, "absent"), {
    state: "queued",
  });
  const saved = await store.submitOriginals(canonical, {
    uploadEvidence: async () => ({
      orderItemId: id,
      proofCount: 1,
      uploaded: true,
    }),
  });
  assert.equal(saved.uploaded, 1);
  const second = await makeAmbiguous(
    Buffer.concat([png, Buffer.from("second")]),
    1,
  );
  assert.deepEqual(
    await store.resolveReview(
      { ...canonical, total_uploaded_proofs: 2 },
      second,
      "in_gallery",
    ),
    { state: "uploaded" },
  );
  assert.equal(
    (
      await store.submitOriginals(
        { ...canonical, total_uploaded_proofs: 2 },
        {},
      )
    ).uploaded,
    0,
  );
});

test("Game Items over USD 500 wait for a video before submitting original media", async (t) => {
  const store = createStore(await temp(t)),
    file = path.join(await store.temp(), "upload");
  await fs.writeFile(file, png);
  const item = {
    ...canonical,
    service_id: "0765978e-3fdf-48b4-bed3-184823aa439e",
    offer_currency: "USD",
    amount: 501,
  };
  await store.stage(item, { path: file, size: png.length });
  assert.deepEqual(await store.submitOriginals(item, {}), {
    missing: true,
    requiresVideo: true,
  });
  assert.deepEqual(await store.pendingOrderIds(), []);
  const video = Buffer.from("000000186674797069736f6d0000000069736f6d", "hex");
  await fs.writeFile(file, video);
  await store.stage(item, { path: file, size: video.length });
  assert.deepEqual(await store.pendingOrderIds(), [id]);
  const receipt = await store.submitOriginals(item, {
    uploadEvidence: async (orderItemId, meta) => ({
      orderItemId,
      uploaded: true,
      proofCount: meta.proofCount + 1,
    }),
  });
  assert.equal(receipt.uploaded, 2);
});

test("abandoned partial video uploads expire without affecting queued originals", async (t) => {
  const dir = await temp(t),
    initial = createStore(dir);
  const { uploadId } = await initial.chunks.start(canonical, "owner", {
    size: png.length,
    sha256: createHash("sha256").update(png).digest("hex"),
  });
  const source = path.join(await initial.temp(), "source");
  await fs.writeFile(source, png);
  await initial.stage(canonical, { path: source, size: png.length });
  const stale = new Date(Date.now() - 3 * 60 * 60_000);
  await fs.utimes(path.join(dir, "partial", uploadId), stale, stale);
  const restarted = createStore(dir);
  await restarted.chunks.expire();
  await assert.rejects(restarted.chunks.put(id, "owner", uploadId, 0, png), {
    code: "PROOF_UPLOAD_SESSION",
  });
  assert.deepEqual(await restarted.pendingOrderIds(), [id]);
});

test("multiple originals honor a pass budget and continue at the next verified canonical count", async (t) => {
  const store = createStore(await temp(t)),
    file = path.join(await store.temp(), "input");
  for (const suffix of ["1", "2"]) {
    const body = Buffer.concat([png, Buffer.from(suffix)]);
    await fs.writeFile(file, body);
    await store.stage(canonical, { path: file, size: body.length });
  }
  let sent = 0;
  const client = {
    uploadEvidence: async (orderItemId, meta) => {
      assert.equal(meta.proofCount, sent++);
      return { orderItemId, uploaded: true, proofCount: sent };
    },
  };
  assert.deepEqual(
    await store.submitOriginals(canonical, client, { maxUploads: 1 }),
    { uploaded: 1, proofCount: 1, remaining: true },
  );
  assert.deepEqual(await store.pendingOrderIds(), [id]);
  assert.deepEqual(
    await store.submitOriginals(
      { ...canonical, total_uploaded_proofs: 1 },
      client,
      { maxUploads: 1 },
    ),
    { uploaded: 1, proofCount: 2, remaining: false },
  );
  assert.equal(sent, 2);
  assert.deepEqual(await store.pendingOrderIds(), []);
});
