"use strict";

const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { bind, sniff, IMAGE_LIMIT, VIDEO_LIMIT } = require("./g2gProofEvidence");
const { eligible } = require("./g2gBrowserProof");
const fail = code => Object.assign(new Error(code), { code });

function createClient(mp) {
  return {
    async uploadEvidence(id, input, matchesReceipt) {
      let submitted = false;
      try {
        const before = await mp.g2gOrder(id, { source: "main_session" });
        const ref = bind(before);
        const expected = { ...input, orderItemId: id };
        // Apply the same seller, buyer, offer, proof requirement, quantities
        // and gallery checks as the browser, including after the attachment.
        if (String(mp.g2gSellerId()) !== ref.sellerId ||
            eligible(before, expected) !== input.proofCount || input.proofCount >= 150 ||
            (matchesReceipt && !matchesReceipt(before)))
          throw fail("PROOF_BEFORE_SUBMIT");
        const file = await fs.open(input.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        let bytes;
        try {
          const stat = await file.stat();
          const limit = input.contentType?.startsWith("video/") ? VIDEO_LIMIT : IMAGE_LIMIT;
          if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw fail("INVALID_EVIDENCE");
          bytes = await file.readFile();
        } finally { await file.close(); }
        if (sniff(bytes) !== input.contentType ||
            createHash("sha256").update(bytes).digest("hex") !== input.sha256)
          throw fail("INVALID_EVIDENCE");
        // Only the connector can certify that staging stopped before
        // attachment. Never interpret a failed gallery read as a safe retry.
        submitted = true;
        try {
          await mp.g2gUploadDeliveryProof(id, bytes, {
            sellerId: ref.sellerId, fileName: path.basename(input.path), contentType: input.contentType,
          });
        } catch (error) {
          if (error?.code === "PROOF_BEFORE_SUBMIT") submitted = false;
          throw error;
        }
        const after = await mp.g2gOrder(id, { source: "main_session" });
        const count = eligible(after, expected);
        if (count <= input.proofCount) throw fail("PROOF_UPLOAD_UNCONFIRMED");
        return { uploaded: true, orderItemId: id, proofCount: count };
      } catch (error) {
        if (submitted) throw fail("PROOF_UPLOAD_UNCONFIRMED");
        throw fail(error?.code === "INVALID_EVIDENCE" ? "INVALID_EVIDENCE" : "PROOF_BEFORE_SUBMIT");
      }
    },
  };
}
// The native worker receives only projected fields. Verify receipt-specific
// conditions against the full order on the app before handing it any bytes.
// Keep the native upload outside the catch: a lost reply may follow a POST.
function createDesktopClient(mp, browser) {
  return {
    async uploadEvidence(id, input, matchesReceipt) {
      if (matchesReceipt) {
        try {
          const before = await mp.g2gOrder(id, { source: "main_session" });
          if (eligible(before, { ...input, orderItemId: id }) !== input.proofCount ||
              !matchesReceipt(before)) throw fail("PROOF_BEFORE_SUBMIT");
        } catch {
          throw fail("PROOF_BEFORE_SUBMIT");
        }
      }
      return browser.uploadEvidence(id, input);
    },
  };
}
module.exports = { createClient, createDesktopClient };
