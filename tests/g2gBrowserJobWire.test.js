"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { createHash } = require("node:crypto");
const { Readable } = require("node:stream");
const { receiveProof, readJob } = require("../utils/g2gBrowserJobWire");
const { buildClient } = require("../utils/g2gBrowserClient");
const { operation } = require("../tools/g2g-seller-browser/worker");

const id = "1700000000000TEST-1";
const bytes = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.alloc(32000),
]);
const meta = {
  buyerId: "2234",
  offerId: "G000AAA",
  purchasedQty: 1,
  deliveredQty: 1,
  refundedQty: 0,
  proofCount: 0,
  contentType: "image/png",
  sha256: createHash("sha256").update(bytes).digest("hex"),
};

test("private proof socket streams original bytes and removes the temporary file", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g2g-wire-"));
  const local = path.join(dir, "seller-original.png");
  await fs.writeFile(local, bytes, { mode: 0o600 });
  const socket = path.join(dir, "sock");
  let temp;
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(operation(req.method, req.url).name, "proof");
      assert.equal(req.headers["x-g2g-seller-id"], "1234");
      const result = await receiveProof(req, async (evidence) => {
        temp = evidence.path;
        assert.notEqual(temp, local);
        assert.equal((await fs.stat(temp)).mode & 0o777, 0o600);
        assert.deepEqual(await fs.readFile(temp), bytes);
        assert.equal(evidence.sha256, meta.sha256);
        return { uploaded: true, orderItemId: id, proofCount: 1 };
      });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ code: e.code || "INVALID_EVIDENCE" }));
    }
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const client = buildClient(socket);
  const input = { ...meta, sellerId: "1234", path: local };
  assert.deepEqual(await client.uploadEvidence(id, input), {
    uploaded: true,
    orderItemId: id,
    proofCount: 1,
  });
  await assert.rejects(fs.stat(temp), { code: "ENOENT" });
  await assert.rejects(
    client.uploadEvidence(id, { ...input, sha256: "0".repeat(64) }),
    { code: "INVALID_EVIDENCE" },
  );
  assert.deepEqual(await fs.readFile(local), bytes);
});

test("job bodies require bounded JSON objects and named order operations", async () => {
  function request(s, headers) {
    const r = Readable.from([Buffer.from(s)]);
    r.headers = {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(s)),
      ...headers,
    };
    return r;
  }
  for (const bad of [
    request("null"),
    request("[]"),
    request("{} ", { "content-length": "2" }),
    request("{}", { "content-length": "35000" }),
  ])
    await assert.rejects(readJob(bad), { code: "INVALID_REQUEST" });
  assert.deepEqual(await readJob(request('{"stage":"start"}')), {
    stage: "start",
  });
  for (const name of ["item", "advance", "message", "proof", "account-unit"])
    assert.equal(operation("POST", "/jobs/" + name + "/" + id).item, id);
  for (const target of [
    "/jobs/message/../../status",
    "/jobs/fetch/" + id,
    "/jobs/item/" + id + "?url=x",
  ])
    assert.equal(operation("POST", target), null);
});
