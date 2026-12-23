"use strict";

const fs = require("node:fs/promises");
const { createReadStream, createWriteStream } = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { createHash, randomUUID } = require("node:crypto");
const path = require("node:path");

const CHUNK_SIZE = 4 * 1024 * 1024;
const TTL = 2 * 60 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/;
const failure = (code) => Object.assign(new Error(code), { code });
const hash = (value) => createHash("sha256").update(value).digest("hex");

function createChunks(base, limit, bind, stage) {
  const home = path.join(base, "partial");
  const metaPath = (id) => path.join(home, id, "meta");
  let lastExpiry = -Infinity;
  async function expire() {
    if (Date.now() - lastExpiry < 60_000) return;
    let entries;
    try {
      entries = await fs.readdir(home, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !(HASH.test(entry.name) || entry.name.startsWith(".new-"))
      )
        continue;
      const dir = path.join(home, entry.name);
      const stat = await fs.stat(dir).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (stat && Date.now() - stat.mtimeMs > TTL)
        await fs.rm(dir, { recursive: true, force: true });
    }
    lastExpiry = Date.now();
  }
  function actorKey(actor) {
    if (typeof actor !== "string" || !actor || actor.length > 256)
      throw failure("PROOF_UPLOAD_SESSION");
    return hash(actor);
  }
  async function get(id, orderId, actor) {
    if (typeof id !== "string" || !HASH.test(id))
      throw failure("PROOF_UPLOAD_SESSION");
    let record;
    try {
      record = JSON.parse(await fs.readFile(metaPath(id), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") throw failure("PROOF_UPLOAD_SESSION");
      throw error;
    }
    if (record.ref.orderItemId !== orderId || record.actor !== actorKey(actor))
      throw failure("PROOF_UPLOAD_SESSION");
    return record;
  }
  async function start(item, actor, { size, sha256 } = {}) {
    if (
      !Number.isSafeInteger(size) ||
      size < 16 ||
      size > limit ||
      typeof sha256 !== "string" ||
      !HASH.test(sha256)
    )
      throw failure("PROOF_FILE_SIZE");
    const ref = bind(item);
    const record = { ref, actor: actorKey(actor), size, sha256 };
    const id = hash(JSON.stringify(record));
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await expire();
    try {
      await get(id, ref.orderItemId, actor);
    } catch (error) {
      if (error.code !== "PROOF_UPLOAD_SESSION") throw error;
      // Limit simultaneous partial files on the app host. Concurrent starts by
      // this operator reuse the same content-bound session for the same media.
      if (
        (await fs.readdir(home)).filter((name) => HASH.test(name)).length >= 8
      )
        throw failure("PROOF_UPLOAD_CAPACITY");
      const scratch = await fs.mkdtemp(path.join(home, ".new-"));
      try {
        await fs.writeFile(path.join(scratch, "meta"), JSON.stringify(record), {
          mode: 0o600,
        });
        try {
          await fs.rename(scratch, path.join(home, id));
        } catch (e) {
          if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
        }
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
    return { uploadId: id, chunkSize: CHUNK_SIZE };
  }
  async function put(orderId, actor, id, index, data) {
    const rec = await get(id, orderId, actor);
    const count = Math.ceil(rec.size / CHUNK_SIZE);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= count ||
      !Buffer.isBuffer(data) ||
      data.length !== Math.min(CHUNK_SIZE, rec.size - index * CHUNK_SIZE)
    )
      throw failure("PROOF_CHUNK_INVALID");
    const directory = path.join(home, id);
    const part = path.join(directory, String(index)),
      scratch = path.join(directory, ".part-" + randomUUID());
    try {
      await fs.writeFile(scratch, data, { flag: "wx", mode: 0o600 });
      try {
        await fs.link(scratch, part);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (!(await fs.readFile(part)).equals(data))
          throw failure("PROOF_CHUNK_INVALID");
      }
    } finally {
      await fs.rm(scratch, { force: true });
    }
  }
  async function finish(item, actor, id) {
    const ref = bind(item),
      rec = await get(id, ref.orderItemId, actor);
    if (Object.keys(ref).some((key) => ref[key] !== rec.ref[key]))
      throw failure("PROOF_UPLOAD_SESSION");
    const directory = path.join(home, id),
      assembled = path.join(directory, ".assemble-" + randomUUID());
    const digest = createHash("sha256");
    let size = 0;
    async function* readParts() {
      for (let i = 0; i < Math.ceil(rec.size / CHUNK_SIZE); i++) {
        try {
          for await (const bytes of createReadStream(
            path.join(directory, String(i)),
          )) {
            size += bytes.length;
            if (size > rec.size) throw failure("PROOF_CHUNK_INVALID");
            digest.update(bytes);
            yield bytes;
          }
        } catch (error) {
          if (error.code === "ENOENT") throw failure("PROOF_CHUNK_MISSING");
          throw error;
        }
      }
    }
    try {
      await pipeline(
        readParts(),
        createWriteStream(assembled, { flags: "wx", mode: 0o600 }),
      );
      if (size !== rec.size || digest.digest("hex") !== rec.sha256)
        throw failure("PROOF_CHUNK_INVALID");
      const result = await stage(item, { path: assembled, size });
      // A lost final response is recoverable by restarting with the same digest.
      await fs.rm(directory, { recursive: true, force: true });
      return result;
    } finally {
      await fs.rm(assembled, { force: true });
    }
  }
  return { start, put, finish, expire };
}
module.exports = { createChunks, CHUNK_SIZE };
