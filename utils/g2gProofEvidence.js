"use strict";

const fs = require("node:fs/promises");
const { createReadStream } = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { ITEM_ID } = require("./g2gBrowserClient");

const IMAGE_LIMIT = 25 * 1024 * 1024;
const VIDEO_LIMIT = 100_000_000;
// One immutable slot per order, independent of image bytes, fonts or restarts.
// Legacy readers only recognize hash-named original media directories.
const RECEIPT_DIR = "seller-receipt";
const TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/quicktime": "mov",
  "video/x-ms-wmv": "wmv",
  "video/x-msvideo": "avi",
  "video/x-flv": "flv",
};
const mediaName = (record) =>
  record.receiptFingerprint
    ? "seller-receipt.png"
    : "original." + TYPES[record.contentType];

function failure(code) {
  return Object.assign(new Error(code), { code });
}
function sniff(bytes) {
  const prefix = bytes.toString("hex", 0, 8);
  const ascii = (s, e) => bytes.toString("ascii", s, e);
  if (prefix === "89504e470d0a1a0a") return "image/png";
  if (prefix.startsWith("ffd8ff")) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
  if (ascii(4, 8) === "ftyp") {
    if (/^3g/.test(ascii(8, 12))) return "video/3gpp";
    if (ascii(8, 12) === "qt  ") return "video/quicktime";
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash)$/.test(ascii(8, 12)))
      return "video/mp4";
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "AVI ")
    return "video/x-msvideo";
  if (ascii(0, 4) === "FLV\x01") return "video/x-flv";
  if (
    bytes.subarray(0, 16).toString("hex") === "3026b2758e66cf11a6d900aa0062ce6c"
  )
    return "video/x-ms-wmv";
  throw failure("PROOF_FILE_TYPE");
}

function bind(item) {
  const id = String(item?.order_item_id || ""),
    seller = String(item?.seller_id || "");
  const buyer = String(item?.buyer_id || ""),
    offer = String(item?.offer_id || "");
  if (
    !ITEM_ID.test(id) ||
    !/^\d{1,20}$/.test(seller) ||
    !/^\d{1,20}$/.test(buyer) ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(offer)
  )
    throw failure("PROOF_REQUIRED_FIELDS");
  return { orderItemId: id, sellerId: seller, buyerId: buyer, offerId: offer };
}

function createStore(
  base = process.env.G2G_EVIDENCE_DIR ||
    path.join(os.homedir(), ".local", "share", "nodeserver", "g2g-evidence"),
) {
  const privateDir = async (dir) => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const temp = () => privateDir(path.join(base, "incoming"));
  const orderDir = (ref) =>
    path.join(base, "orders", ref.sellerId, ref.orderItemId);
  const readyDir = path.join(base, "pending");

  async function list(ref) {
    let entries;
    try {
      entries = await fs.readdir(orderDir(ref), { withFileTypes: true });
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    const records = [];
    for (const entry of entries.filter(
      (e) =>
        e.isDirectory() &&
        (e.name === RECEIPT_DIR || /^[a-f0-9]{64}$/.test(e.name)),
    )) {
      const dir = path.join(orderDir(ref), entry.name);
      const info = JSON.parse(
        await fs.readFile(path.join(dir, "metadata.json"), "utf8"),
      );
      const generated = entry.name === RECEIPT_DIR;
      if (
        (generated
          ? info.contentType !== "image/png" ||
            !/^[a-f0-9]{64}$/.test(info.sha256) ||
            !/^[a-f0-9]{64}$/.test(info.receiptFingerprint)
          : info.sha256 !== entry.name || info.receiptFingerprint != null) ||
        !Object.hasOwn(TYPES, info.contentType) ||
        ["orderItemId", "sellerId", "buyerId", "offerId"].some(
          (k) => info[k] !== ref[k],
        )
      )
        throw failure("PROOF_REQUIRED_FIELDS");
      const names = await fs.readdir(dir);
      records.push({
        ...info,
        dir,
        state: names.includes("confirmed")
          ? "uploaded"
          : names.includes("sending")
            ? "review"
            : generated && names.includes("superseded")
              ? "superseded"
              : "queued",
      });
    }
    // An operator may re-stage the downloaded receipt while a sweep is
    // committing it. The receipt's claim always governs those exact bytes.
    const receipt = records.find((r) => r.receiptFingerprint);
    return records
      .filter(
        (r) =>
          !receipt ||
          r === receipt ||
          r.sha256 !== receipt.sha256 ||
          r.state !== "queued",
      )
      .sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) ||
          a.sha256.localeCompare(b.sha256),
      );
  }

  async function stage(item, file) {
    const ref = bind(item);
    const header = Buffer.alloc(32);
    const handle = await fs.open(file.path, "r");
    try {
      await handle.read(header, 0, header.length, 0);
    } finally {
      await handle.close();
    }
    const contentType = sniff(header);
    if (
      file.size < 16 ||
      file.size > (contentType.startsWith("image/") ? IMAGE_LIMIT : VIDEO_LIMIT)
    )
      throw failure("PROOF_FILE_SIZE");
    const hash = createHash("sha256");
    for await (const part of createReadStream(file.path)) hash.update(part);
    const sha256 = hash.digest("hex");
    const receipt = (await list(ref)).find(
      (r) => r.receiptFingerprint && r.sha256 === sha256,
    );
    if (receipt) {
      await fs.rm(file.path, { force: true });
      return { state: receipt.state, sha256 };
    }
    return storeFile(ref, file, contentType, sha256);
  }

  async function storeFile(ref, file, contentType, sha256, receiptFingerprint) {
    const dir = await privateDir(orderDir(ref));
    const scratch = await fs.mkdtemp(path.join(dir, ".new-"));
    const info = {
      ...ref,
      sha256,
      contentType,
      size: file.size,
      createdAt: new Date().toISOString(),
      ...(receiptFingerprint ? { receiptFingerprint } : {}),
    };
    try {
      const target = path.join(scratch, mediaName(info));
      if (receiptFingerprint) {
        await fs.writeFile(target, file.bytes, { mode: 0o600, flag: "wx" });
      } else {
        await fs.chmod(file.path, 0o600);
        await fs.rename(file.path, target);
      }
      await fs.writeFile(
        path.join(scratch, "metadata.json"),
        JSON.stringify(info),
        { mode: 0o600 },
      );
      try {
        await fs.rename(
          scratch,
          path.join(dir, receiptFingerprint ? RECEIPT_DIR : sha256),
        );
      } catch (e) {
        if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
      }
      await privateDir(readyDir);
      await fs.writeFile(path.join(readyDir, ref.orderItemId), "", {
        mode: 0o600,
      });
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
    if (receiptFingerprint) return;
    const existing = (await list(ref)).find((r) => r.sha256 === sha256);
    return { state: existing.state, sha256 };
  }

  // Operator holds live outside the checkout and survive restarts. A marker
  // is named for the complete item ID, including its line-item suffix.
  async function heldOrderIds() {
    try {
      const names = await fs.readdir(path.join(base, "holds"));
      return new Set(names.map((name) => name.toUpperCase()));
    } catch (e) {
      if (e.code === "ENOENT") return new Set();
      throw e;
    }
  }

  async function pendingOrderIds() {
    await chunks.expire();
    try {
      return (await fs.readdir(readyDir)).filter((n) => ITEM_ID.test(n));
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  }

  async function submitOriginals(
    item,
    client,
    { maxUploads = 8, prepareReceipt } = {},
  ) {
    const ref = bind(item);
    let records = await list(ref);
    if (records.some((r) => r.state === "review"))
      throw failure("PROOF_UPLOAD_UNCONFIRMED");
    const price =
      item.amount != null
        ? Number(item.amount)
        : Number(item.unit_price) * Number(item.purchased_qty);
    const needsVideo =
      item.service_id === "0765978e-3fdf-48b4-bed3-184823aa439e" &&
      String(item.offer_currency).toUpperCase() === "USD" &&
      price > 500;
    if (
      needsVideo &&
      !records.some((record) => record.contentType.startsWith("video/"))
    ) {
      // The next genuine video intake reopens this order immediately. Avoid
      // paging the operator on each tick while only a screenshot is present.
      const marker = path.join(readyDir, ref.orderItemId);
      await fs.rm(marker, { force: true });
      if (
        (await list(ref)).some((record) =>
          record.contentType.startsWith("video/"),
        )
      ) {
        await privateDir(readyDir);
        await fs.writeFile(marker, "", { mode: 0o600 });
      }
      return { missing: true, requiresVideo: true };
    }
    let plan;
    if (
      prepareReceipt &&
      maxUploads > 0 &&
      !needsVideo &&
      [0, "0"].includes(item.total_uploaded_proofs) &&
      records.every((r) => r.receiptFingerprint && r.state === "queued")
    ) {
      // Refresh the handover evidence even for an existing, retryable file.
      plan = await prepareReceipt(ref);
      if (plan && !records.length) {
        const bytes = await plan.render();
        if (
          !Buffer.isBuffer(bytes) ||
          bytes.length < 16 ||
          bytes.length > IMAGE_LIMIT ||
          sniff(bytes) !== "image/png" ||
          !/^[a-f0-9]{64}$/.test(plan.fingerprint)
        )
          throw failure("INVALID_EVIDENCE");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        await storeFile(
          ref,
          { bytes, size: bytes.length },
          "image/png",
          sha256,
          plan.fingerprint,
        );
      }
      // Another sweep may have won the slot, or an original may have arrived.
      records = await list(ref);
      if (records.some((r) => r.state === "review"))
        throw failure("PROOF_UPLOAD_UNCONFIRMED");
    }
    if (!records.length) return { missing: true };
    let proofCount = Number(item.total_uploaded_proofs);
    if (
      item.total_uploaded_proofs == null ||
      !Number.isSafeInteger(proofCount) ||
      proofCount < 0 ||
      proofCount > 150
    )
      throw failure("PROOF_REQUIRED_FIELDS");
    let uploaded = 0;
    const hasOriginal = records.some((r) => !r.receiptFingerprint);
    for (const record of records) {
      if (record.state === "superseded") continue;
      if (record.state === "uploaded") {
        const confirmed = Number(
          await fs.readFile(path.join(record.dir, "confirmed"), "utf8"),
        );
        if (
          !Number.isSafeInteger(confirmed) ||
          confirmed <= 0 ||
          proofCount < confirmed
        )
          throw failure("PROOF_COUNT_CHANGED");
        // Recover a crash after saving the acknowledgement and before file cleanup.
        await fs.rm(path.join(record.dir, mediaName(record)), { force: true });
        continue;
      }
      if (uploaded >= maxUploads) break;
      if (record.receiptFingerprint) {
        // A new original, a gallery upload or changed delivery facts retire
        // the queued image. Never regenerate a different receipt for this ID.
        if (
          proofCount > 0 ||
          hasOriginal ||
          record.receiptFingerprint !== plan?.fingerprint
        ) {
          await fs.writeFile(path.join(record.dir, "superseded"), "", {
            mode: 0o600,
          });
          continue;
        }
      }
      // An unmatched send claim survives process/socket failure until the
      // operator checks the gallery. Never resubmit an uncertain attachment.
      const marker = path.join(record.dir, "sending");
      try {
        await fs.writeFile(marker, String(proofCount), {
          flag: "wx",
          mode: 0o600,
        });
      } catch (e) {
        if (e.code === "EEXIST") throw failure("PROOF_UPLOAD_UNCONFIRMED");
        throw e;
      }
      const data = {
        ...ref,
        proofCount,
        path: path.join(record.dir, mediaName(record)),
        sha256: record.sha256,
        contentType: record.contentType,
        purchasedQty: Number(item.purchased_qty),
        refundedQty: Number(item.refunded_qty),
        deliveredQty: Number(item.delivered_qty),
      };
      let receipt;
      try {
        receipt = await client.uploadEvidence(
          ref.orderItemId,
          data,
          record.receiptFingerprint ? plan.matches : undefined,
        );
      } catch (error) {
        if (
          [
            "SIGN_IN_REQUIRED",
            "VERIFICATION_REQUIRED",
            "WORKER_BUSY",
            "PROOF_REQUIRED_FIELDS",
            "PROOF_UI_UNAVAILABLE",
            "PROOF_COUNT_CHANGED",
            "WRONG_SELLER",
            "UNVERIFIED_SELLER",
            "PROOF_BEFORE_SUBMIT",
            "INVALID_EVIDENCE",
          ].includes(error.code)
        )
          await fs.unlink(marker);
        throw error;
      }
      if (
        !receipt?.uploaded ||
        receipt.orderItemId !== ref.orderItemId ||
        !Number.isSafeInteger(receipt.proofCount) ||
        receipt.proofCount <= proofCount
      )
        throw failure("PROOF_UPLOAD_UNCONFIRMED");
      await fs.writeFile(
        path.join(record.dir, "confirmed"),
        String(receipt.proofCount),
        { flag: "wx", mode: 0o600 },
      );
      await fs.rm(data.path, { force: true });
      proofCount = receipt.proofCount;
      uploaded++;
    }
    // A new upload could have arrived during this sweep. Keep a pending
    // marker through reconciliation to avoid racing an intake.
    const pending = path.join(readyDir, ref.orderItemId);
    await fs.rm(pending, { force: true });
    const remaining = (await list(ref)).some(
      (r) => r.state === "queued" || r.state === "review",
    );
    if (remaining) {
      await privateDir(readyDir);
      await fs.writeFile(pending, "", { mode: 0o600 });
    }
    if (!remaining && !proofCount && !hasOriginal) return { missing: true };
    return { uploaded, proofCount, remaining };
  }
  async function originalForReview(item, sha256) {
    const record = (await list(bind(item))).find(
      (r) => r.sha256 === sha256 && r.state === "review",
    );
    if (!record) throw failure("PROOF_REVIEW_CONFLICT");
    const ext = TYPES[record.contentType];
    return {
      path: path.join(record.dir, mediaName(record)),
      name: sha256.slice(0, 16) + "." + ext,
      contentType: record.contentType,
    };
  }
  async function resolveReview(item, sha256, disposition) {
    const ref = bind(item);
    const record = (await list(ref)).find(
      (r) => r.sha256 === sha256 && r.state === "review",
    );
    if (!record || !["in_gallery", "absent"].includes(disposition))
      throw failure("PROOF_REVIEW_CONFLICT");
    const marker = path.join(record.dir, "sending");
    const stat = await fs.stat(marker);
    // Socket and browser operations have bounded deadlines below six minutes.
    // A living upload must finish before the operator can reconcile its marker.
    if (Date.now() - stat.mtimeMs < 6 * 60_000)
      throw failure("PROOF_REVIEW_BUSY");
    const lock = path.join(record.dir, "reviewing");
    try {
      await fs.mkdir(lock, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const held = await fs.stat(lock);
      if (Date.now() - held.mtimeMs < 6 * 60_000)
        throw failure("PROOF_REVIEW_BUSY");
      // A prior app process stopped while reconciling. Keep the send marker
      // in place so neither the sweep nor this recovery can submit a duplicate.
      await fs.rmdir(lock);
      throw failure("PROOF_REVIEW_CONFLICT");
    }
    try {
      const markerNow = await fs.stat(marker);
      if (markerNow.ino !== stat.ino || markerNow.mtimeMs !== stat.mtimeMs)
        throw failure("PROOF_REVIEW_CONFLICT");
      const baseline = Number(await fs.readFile(marker, "utf8")),
        count = Number(item.total_uploaded_proofs);
      if (
        item.total_uploaded_proofs == null ||
        !Number.isSafeInteger(baseline) ||
        !Number.isSafeInteger(count) ||
        (disposition === "in_gallery" ? count <= baseline : count !== baseline)
      )
        throw failure("PROOF_REVIEW_CONFLICT");
      if (disposition === "in_gallery") {
        await fs.writeFile(path.join(record.dir, "confirmed"), String(count), {
          flag: "wx",
          mode: 0o600,
        });
        await fs.rm(path.join(record.dir, mediaName(record)), { force: true });
      }
      await privateDir(readyDir);
      await fs.writeFile(path.join(readyDir, ref.orderItemId), "", {
        mode: 0o600,
      });
      await fs.unlink(marker);
    } finally {
      await fs.rmdir(lock);
    }
    return { state: disposition === "in_gallery" ? "uploaded" : "queued" };
  }
  const chunks = require("./g2gEvidenceChunks").createChunks(
    base,
    VIDEO_LIMIT,
    bind,
    stage,
  );
  return {
    temp,
    stage,
    heldOrderIds,
    pendingOrderIds,
    submitOriginals,
    list,
    originalForReview,
    resolveReview,
    chunks,
  };
}
const store = createStore();
const expiry = setInterval(() => {
  store.chunks
    .expire()
    .catch(() => console.error("G2G partial evidence cleanup failed"));
}, 30 * 60_000);
expiry.unref();

module.exports = {
  ...store,
  createStore,
  bind,
  sniff,
  IMAGE_LIMIT,
  VIDEO_LIMIT,
};
