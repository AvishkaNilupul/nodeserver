"use strict";

const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const MAX_PROOF = 100 * 1024 * 1024;
const MAX_JOB = 32 * 1024;
const JOB_ERRORS = [
  "INVALID_REQUEST",
  "INVALID_CURSOR",
  "BROWSER_CURSOR_EXPIRED",
  "ORDER_CHANGED",
  "ORDER_NOT_FOUND",
  "ORDER_NOT_ACTIONABLE",
  "DELIVERY_RESULT_UNKNOWN",
  "DELIVERY_STATE_REJECTED",
  "DELIVERY_STATE_UNCONFIRMED",
  "DELIVERY_JOURNAL_UNAVAILABLE",
  "INVALID_HANDOVER",
  "HANDOVER_ORDER_CHANGED",
  "CHAT_HISTORY_UNVERIFIED",
  "HANDOVER_UNCONFIRMED",
  "HANDOVER_CHANGED",
  "CHAT_COMPOSER_UNVERIFIED",
  "HANDOVER_UNAVAILABLE",
  "PROOF_REQUIRED_FIELDS",
  "PROOF_UPLOAD_UNCONFIRMED",
  "PROOF_UI_UNAVAILABLE",
  "PROOF_BEFORE_SUBMIT",
  "PROOF_COUNT_CHANGED",
  "INVALID_EVIDENCE",
  "ACCOUNT_FORM_UNAVAILABLE",
  "ACCOUNT_SUBMIT_UNKNOWN",
  "ACCOUNT_CLAIM_MISMATCH",
];
const types = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "video/quicktime": "mov",
  "video/x-ms-wmv": "wmv",
  "video/x-msvideo": "avi",
  "video/x-flv": "flv",
});
function failure(code) {
  return Object.assign(new Error(code), { code });
}
function contentLength(req, limit) {
  const s = req.headers["content-length"];
  const n = Number(s);
  if (
    !/^\d+$/.test(s || "") ||
    !Number.isSafeInteger(n) ||
    n < 1 ||
    n > limit ||
    req.headers["transfer-encoding"]
  )
    throw failure("INVALID_REQUEST");
  return n;
}
async function readJob(req) {
  if (req.headers["content-type"] !== "application/json")
    throw failure("INVALID_REQUEST");
  const size = contentLength(req, MAX_JOB),
    chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > size) throw failure("INVALID_REQUEST");
    chunks.push(chunk);
  }
  if (total !== size) throw failure("INVALID_REQUEST");
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw failure("INVALID_REQUEST");
    return value;
  } catch {
    throw failure("INVALID_REQUEST");
  }
}
function referenceHash(value) {
  return crypto
    .createHash("sha256")
    .update(
      String(value || "")
        .trim()
        .toLowerCase(),
    )
    .digest("hex");
}

function proofMetadata(input) {
  const fields = [
    "buyerId",
    "offerId",
    "purchasedQty",
    "deliveredQty",
    "refundedQty",
    "proofCount",
    "contentType",
    "sha256",
  ];
  if (
    !input ||
    typeof input.contentType !== "string" ||
    !Object.hasOwn(types, input.contentType) ||
    typeof input.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.sha256) ||
    typeof input.buyerId !== "string" ||
    !/^\d{1,20}$/.test(input.buyerId) ||
    typeof input.offerId !== "string" ||
    !/^[a-z0-9_-]{1,80}$/i.test(input.offerId) ||
    !["purchasedQty", "deliveredQty", "refundedQty", "proofCount"].every(
      (k) => Number.isSafeInteger(input[k]) && input[k] >= 0,
    )
  )
    throw failure("INVALID_EVIDENCE");
  return Object.fromEntries(fields.map((k) => [k, input[k]]));
}
async function receiveProof(req, useEvidence) {
  if (req.headers["content-type"] !== "application/octet-stream")
    throw failure("INVALID_EVIDENCE");
  const size = contentLength(req, MAX_PROOF);
  const encoded = req.headers["x-g2g-evidence"];
  if (typeof encoded !== "string" || encoded.length > 2048)
    throw failure("INVALID_EVIDENCE");
  let meta;
  try {
    meta = proofMetadata(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
  } catch {
    throw failure("INVALID_EVIDENCE");
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "g2g-evidence-"));
  try {
    const filename = path.join(
      directory,
      "evidence." + types[meta.contentType],
    );
    const hash = crypto.createHash("sha256");
    let received = 0;
    const verify = new Transform({
      transform(chunk, encoding, next) {
        received += chunk.length;
        if (received > size) return next(failure("INVALID_EVIDENCE"));
        hash.update(chunk);
        next(null, chunk);
      },
    });
    const file = await fs.open(filename, "wx", 0o600);
    try {
      await pipeline(req, verify, file.createWriteStream());
    } finally {
      await file.close();
    }
    if (received !== size || hash.digest("hex") !== meta.sha256)
      throw failure("INVALID_EVIDENCE");
    return await useEvidence({ ...meta, path: filename });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
module.exports = {
  MAX_PROOF,
  MAX_JOB,
  JOB_ERRORS,
  types,
  failure,
  referenceHash,
  proofMetadata,
  readJob,
  receiveProof,
};
