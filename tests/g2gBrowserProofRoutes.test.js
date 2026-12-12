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
  require_delivery_proof: true,
  total_uploaded_proofs: 0,
};
const hash = (buf) => createHash("sha256").update(buf).digest("hex");
async function harness(t, reader) {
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
  const reads = [];
  app.use(
    createRouter({}, store, async (reqId) => {
      reads.push(reqId);
      return reader ? reader(reqId) : canonical;
    }),
  );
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
  return { store, call, reads };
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
  assert.deepEqual(f.reads, [{ orderId: id, source: undefined }]);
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
  assert.deepEqual(f.reads, [{ orderId: id, source: undefined }]);
});
test("sign-out between status and the order read falls back once", async () => {
  const f = readerFixture("ready");
  f.mp.g2gOrder = async (orderId, opts) => {
    f.reads.push({ orderId, source: opts?.source });
    if (opts?.source)
      throw Object.assign(Error("signed out"), { code: "SIGN_IN_REQUIRED" });
    return canonical;
  };
  await f.read(id);
  assert.deepEqual(f.reads, [
    { orderId: id, source: "seller_browser" },
    { orderId: id, source: undefined },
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
test("manual screenshot intake/list succeeds through main login while the window is signed out", async (t) => {
  const f = readerFixture(),
    { call } = await harness(t, f.read);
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
  assert.ok(f.reads.every((r) => r.source === undefined));
});
test("signed-out fallback still refuses a different order before staging a screenshot", async (t) => {
  const f = readerFixture(),
    { call, store } = await harness(t, f.read);
  const form = new FormData();
  form.append("media", new Blob([Buffer.alloc(16)]), "original.png");
  assert.equal((await call("", "POST", form, {}, other)).status, 409);
  assert.deepEqual(await store.list(bind(canonical)), []);
});
