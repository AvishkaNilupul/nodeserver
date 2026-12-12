"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const express = require("express");
const { createRouter, readEvidenceOrder } = require("../routes/g2gBrowserRoutes");
const { createStore, bind } = require("../utils/g2gProofEvidence");
const id = "1700000000000ABC1-1",
  other = "1700000000000ABC1-2";
const canonical = {
  order_item_id: id,
  buyer_id: "201",
  seller_id: "301",
  offer_id: "G123",
  order_item_status: "completed",
  offer_title: "Game item",
  purchased_qty: "1",
  delivered_qty: "1",
  refunded_qty: "0",
  unit_price: "2.55",
  offer_currency: "USD",
  require_delivery_proof: true,
  total_uploaded_proofs: 0,
};
const hash = (buf) => createHash("sha256").update(buf).digest("hex");
async function harness(t, fixture = readerFixture()) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "g2g-proof-routes-"),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createStore(directory);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = {
      admin: {
        id: req.get("x-actor") || "me",
        role: "superadmin",
        tfa: req.get("x-tfa") !== "off",
      },
    };
    next();
  });
  app.use(createRouter(fixture.client, store, fixture.mp));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const url = "http://127.0.0.1:" + server.address().port,
    origin = process.env.PUBLIC_BASE_URL
      ? new URL(process.env.PUBLIC_BASE_URL).origin
      : url;
  async function call(route, method, body, headers = {}, orderId = id) {
    const request = { method, headers: { origin, ...headers } };
    if (body instanceof FormData || Buffer.isBuffer(body)) request.body = body;
    else if (body) {
      request.headers["content-type"] = "application/json";
      request.body = JSON.stringify(body);
    }
    const res = await fetch(url + "/evidence/" + orderId + route, request);
    return { status: res.status, body: await res.json() };
  }
  async function lookup(orderItemId = id) {
    const res = await fetch(url + "/order", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ orderItemId }),
    });
    return { status: res.status, body: await res.json() };
  }
  return { store, call, lookup, reads: fixture.reads };
}
test("2FA and same-origin evidence intake verifies the canonical item and never returns file paths or contents", async (t) => {
  const { store, call, reads } = await harness(t);
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445254657374", "hex");
  const form = (buf) => {
    const f = new FormData();
    f.append("media", new Blob([buf]), "customer-identifying-filename.png");
    return f;
  };
  assert.equal(
    (await call("", "POST", form(png), { origin: "https://elsewhere.example" }))
      .status,
    403,
  );
  assert.equal(
    (await call("", "POST", form(png), { "x-tfa": "off" })).status,
    403,
  );
  assert.equal((await call("", "POST", { invalid: true })).status, 415);
  assert.equal(reads.length, 0);
  assert.equal((await call("", "POST", form(png), {}, other)).status, 409);
  assert.equal((await call("", "POST", form(Buffer.alloc(35)))).status, 415);
  assert.deepEqual((await call("", "POST", form(png))).body, {
    success: true,
    data: { state: "queued" },
  });
  assert.deepEqual((await call("", "POST", form(png))).body, {
    success: true,
    data: { state: "queued" },
  });
  const list = (await call("", "GET")).body.data;
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), [
    "contentType",
    "createdAt",
    "sha256",
    "size",
    "state",
  ]);
  assert.equal(list[0].sha256, hash(png));
  assert.equal(
    (
      await call("/review", "POST", {
        sha256: hash(png),
        disposition: "in_gallery",
      })
    ).status,
    409,
  );
  assert.deepEqual(await fs.readdir(await store.temp()), []);
});
test("the evidence list labels a generated receipt without exposing its private metadata", async (t) => {
  const { store, call } = await harness(t);
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445254657374", "hex");
  await assert.rejects(store.submitOriginals(canonical, {
    uploadEvidence: async () => { throw Object.assign(Error(), { code: "PROOF_UPLOAD_UNCONFIRMED" }); },
  }, {
    prepareReceipt: async () => ({ fingerprint: "a".repeat(64), render: async () => png }),
  }), { code: "PROOF_UPLOAD_UNCONFIRMED" });
  const listed = await call("", "GET");
  assert.equal(listed.status, 200);
  const [stored] = await store.list(bind(canonical));
  assert.deepEqual(listed.body.data, [{
    kind: "seller_receipt", state: "review", sha256: hash(png),
    contentType: "image/png", size: png.length, createdAt: stored.createdAt,
  }]);
});
test("a 26 MiB video crosses a 25 MiB ingress cap in bounded, resumable, order- and operator-bound pieces", async (t) => {
  const { store, call } = await harness(t);
  const media = Buffer.alloc(26 * 1024 * 1024);
  Buffer.from("000000186674797069736f6d0000000069736f6d", "hex").copy(media);
  const descriptor = { size: media.length, sha256: hash(media) };
  const {
    body: {
      data: { uploadId, chunkSize },
    },
  } = await call("/uploads", "POST", descriptor);
  assert.ok(chunkSize < 25 * 1024 * 1024);
  const endpoint = "/uploads/" + uploadId,
    headers = { "content-type": "application/octet-stream" };
  const part = media.subarray(0, chunkSize);
  assert.equal(
    (
      await call(endpoint + "/0", "PUT", part, {
        ...headers,
        "x-actor": "different-admin",
      })
    ).status,
    404,
  );
  assert.equal(
    (await call(endpoint + "/0", "PUT", part, headers, other)).status,
    404,
  );
  assert.equal((await call(endpoint + "/finish", "POST", {})).status, 409);
  assert.equal((await call(endpoint + "/0", "PUT", part, headers)).status, 200);
  assert.equal((await call(endpoint + "/0", "PUT", part, headers)).status, 200);
  const changed = Buffer.from(part);
  changed[20] ^= 255;
  assert.equal(
    (await call(endpoint + "/0", "PUT", changed, headers)).status,
    409,
  );
  assert.equal(
    (await call("/uploads", "POST", descriptor)).body.data.uploadId,
    uploadId,
  );
  for (let off = chunkSize, i = 1; off < media.length; off += chunkSize, i++)
    assert.equal(
      (
        await call(
          endpoint + "/" + i,
          "PUT",
          media.subarray(off, off + chunkSize),
          headers,
        )
      ).status,
      200,
    );
  assert.deepEqual((await call(endpoint + "/finish", "POST", {})).body, {
    success: true,
    data: { state: "queued" },
  });
  const [record] = await store.list(bind(canonical));
  assert.equal(record.contentType, "video/mp4");
  assert.equal(record.size, media.length);
  assert.equal(
    hash(await fs.readFile(path.join(record.dir, "original.mp4"))),
    descriptor.sha256,
  );
  // Corruption is rejected before a second file can reach the proof queue.
  const bad = Buffer.alloc(17);
  const { data: s } = (
    await call("/uploads", "POST", {
      size: bad.length,
      sha256: hash(Buffer.alloc(16)),
    })
  ).body;
  assert.equal(
    (await call("/uploads/" + s.uploadId + "/0", "PUT", bad, headers)).status,
    200,
  );
  assert.equal(
    (await call("/uploads/" + s.uploadId + "/finish", "POST", {})).status,
    409,
  );
  assert.equal((await store.list(bind(canonical))).length, 1);
});

function readerFixture(state = "sign_in_required") {
  const reads = [];
  let statusReads = 0;
  const client = {
    installed: () => true,
    status: async () => {
      statusReads++;
      return { state };
    },
  };
  const mp = {
    g2gSellerId: () => canonical.seller_id,
    g2gOrder: async (orderId, options) => {
      reads.push({ orderId, source: options?.source });
      return canonical;
    },
  };
  return {
    client,
    mp,
    reads,
    statusReads: () => statusReads,
    read: (orderId) => readEvidenceOrder(orderId, client, mp),
  };
}

test("signed-out installed browser uses the main login for proof order reads", async () => {
  const f = readerFixture();
  assert.equal(await f.read(id), canonical);
  assert.deepEqual(f.reads, [{ orderId: id, source: "main_session" }]);
  assert.equal(f.statusReads(), 1);
});
test("ready installed browser retains seller-browser proof order reads", async () => {
  const f = readerFixture("ready");
  await f.read(id);
  assert.deepEqual(f.reads, [{ orderId: id, source: "seller_browser" }]);
});
test("without a browser installation proof reads use the main login without a status call", async () => {
  const f = readerFixture();
  f.client.installed = () => false;
  await f.read(id);
  assert.equal(f.statusReads(), 0);
  assert.deepEqual(f.reads, [{ orderId: id, source: "main_session" }]);
});
test("sign-out between status and the order read falls back once", async () => {
  const f = readerFixture("ready");
  f.mp.g2gOrder = async (orderId, opts) => {
    f.reads.push({ orderId, source: opts?.source });
    if (opts?.source === "seller_browser")
      throw Object.assign(Error("signed out"), { code: "SIGN_IN_REQUIRED" });
    return canonical;
  };
  await f.read(id);
  assert.deepEqual(f.reads, [
    { orderId: id, source: "seller_browser" },
    { orderId: id, source: "main_session" },
  ]);
});
for (const code of [
  "VERIFICATION_REQUIRED",
  "WRONG_SELLER",
  "WORKER_OFFLINE",
  "SELLER_UI_UNAVAILABLE",
]) {
  test(
    "proof reader does not hide " + code + " behind the main login",
    async () => {
      const f = readerFixture("ready");
      f.mp.g2gOrder = async (orderId, opts) => {
        f.reads.push({ orderId, source: opts?.source });
        throw Object.assign(Error(code), { code });
      };
      await assert.rejects(f.read(id), { code });
      assert.equal(f.reads.length, 1);
    },
  );
}
test("failed browser status and failed main reads are propagated without repeated fallback", async () => {
  const a = readerFixture();
  a.client.status = async () => {
    throw Error("status failed");
  };
  await assert.rejects(a.read(id), /status failed/);
  assert.equal(a.reads.length, 0);
  const b = readerFixture();
  b.mp.g2gOrder = async () => {
    b.reads.push(1);
    throw Error("main read failed");
  };
  await assert.rejects(b.read(id), /main read failed/);
  assert.equal(b.reads.length, 1);
});
test("signed-out order lookup, original screenshot intake and queue review use the same seller", async (t) => {
  const f = readerFixture(),
    { call, lookup } = await harness(t, f);
  const detail = await lookup();
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data, {
    source: "main_session", orderItemId: id, title: "Game item", status: "completed",
    offerId: "G123", serviceId: null, sellerStatus: null, purchasedQty: 1, deliveredQty: 1,
    refundedQty: 0, currency: "USD", unitPrice: 2.55,
  });
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445254657374", "hex");
  const form = new FormData();
  form.append("media", new Blob([png]), "original.png");
  assert.deepEqual((await call("", "POST", form)).body, {
    success: true,
    data: { state: "queued" },
  });
  const listed = await call("", "GET");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.data.length, 1);
  assert.equal(f.reads.length, 3);
  assert.ok(f.reads.every((r) => r.source === "main_session" && r.orderId === id));
});
test("signed-out fallback still refuses a different order before staging a screenshot", async (t) => {
  const f = readerFixture(),
    { call, store, lookup } = await harness(t, f);
  assert.equal((await lookup(other)).status, 409);
  const form = new FormData();
  form.append("media", new Blob([Buffer.alloc(16)]), "original.png");
  assert.equal((await call("", "POST", form, {}, other)).status, 409);
  assert.deepEqual(await store.list(bind(canonical)), []);
});

test("lookup recovers once if the browser signs out after the ready check", async (t) => {
  const f = readerFixture("ready");
  let attempts = 0;
  f.client.detail = async () => {
    attempts++;
    throw Object.assign(Error(), { code: "SIGN_IN_REQUIRED" });
  };
  const { lookup } = await harness(t, f);
  const result = await lookup();
  assert.equal(result.body.data.source, "main_session");
  assert.equal(attempts, 1);
  assert.deepEqual(f.reads, [{ orderId: id, source: "main_session" }]);
});

test("a busy desktop closing its status tab retries the read once without switching sessions", async (t) => {
  const f = readerFixture("ready");
  let attempts = 0;
  f.client.detail = async () => {
    if (++attempts === 1) throw Object.assign(Error(), { code: "WORKER_BUSY" });
    return { orderItemId: id, status: "completed" };
  };
  const { lookup } = await harness(t, f);
  assert.equal((await lookup()).status, 200);
  assert.equal(attempts, 2);
  assert.deepEqual(f.reads, []);
});

test("a mismatched seller cannot expose order details, list files or stage proof", async (t) => {
  const f = readerFixture();
  f.mp.g2gSellerId = () => "777";
  const { lookup, call, store } = await harness(t, f);
  const form = new FormData();
  form.append("media", new Blob([Buffer.alloc(16)]), "original.png");
  for (const result of [await lookup(), await call("", "GET"), await call("", "POST", form)]) {
    assert.equal(result.status, 409);
    assert.equal(result.body.data, undefined);
    assert.doesNotMatch(JSON.stringify(result.body), /777|Game item|201/);
  }
  assert.deepEqual(await store.pendingOrderIds(), []);
});

test("lookup and evidence reads block verification, unknown states and browser failures", async (t) => {
  const f = readerFixture();
  const { lookup, call } = await harness(t, f);
  for (const state of ["wrong_seller", "unverified_seller", "verification_required", "unavailable", "unknown"]) {
    f.client.status = async () => ({ state });
    assert.ok([409, 502].includes((await lookup()).status));
    assert.ok([409, 502].includes((await call("", "GET")).status));
  }
  f.client.status = async () => ({ state: "ready" });
  for (const code of ["WORKER_OFFLINE", "WORKER_BUSY", "VERIFICATION_REQUIRED", "WRONG_SELLER"]) {
    f.client.detail = async () => { throw Object.assign(Error(), { code }); };
    assert.ok([409, 429, 503].includes((await lookup()).status));
  }
  assert.deepEqual(f.reads, []);
});
