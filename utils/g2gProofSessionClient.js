"use strict";

const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { bind, sniff, IMAGE_LIMIT, VIDEO_LIMIT } = require("./g2gProofEvidence");
const fail = code => Object.assign(new Error(code), { code });

function createClient(mp) {
  return {
    async uploadEvidence(id, input) {
      let submitted = false;
      try {
        const before = await mp.g2gOrder(id);
        const ref = bind(before);
        if (ref.orderItemId !== id ||
            ["sellerId", "buyerId", "offerId"].some(k => ref[k] !== String(input[k])) ||
            String(mp.g2gSellerId()) !== ref.sellerId ||
            !["completed", "delivering"].includes(before.order_item_status) ||
            !Number.isSafeInteger(input.proofCount) || input.proofCount < 0 ||
            Number(before.total_uploaded_proofs) !== input.proofCount ||
            ["purchased", "refunded", "delivered"].some(k =>
              Number(before[k + "_qty"]) !== input[k + "Qty"]) ||
            ![input.purchasedQty, input.refundedQty, input.deliveredQty].every(Number.isSafeInteger) ||
            input.purchasedQty - input.refundedQty <= 0 ||
            input.deliveredQty < input.purchasedQty - input.refundedQty)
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
        // The evidence store owns the durable sending claim. Any uncertain
        // outcome after this boundary requires gallery review before retry.
        submitted = true;
        await mp.g2gUploadDeliveryProof(id, bytes, {
          fileName: path.basename(input.path), contentType: input.contentType,
        });
        const after = await mp.g2gOrder(id);
        const back = bind(after);
        const count = Number(after.total_uploaded_proofs);
        if (Object.keys(ref).some(k => ref[k] !== back[k]) ||
            !Number.isSafeInteger(count) || count <= input.proofCount)
          throw fail("PROOF_UPLOAD_UNCONFIRMED");
        return { uploaded: true, orderItemId: id, proofCount: count };
      } catch (error) {
        if (submitted) throw fail("PROOF_UPLOAD_UNCONFIRMED");
        throw fail(["INVALID_EVIDENCE", "PROOF_BEFORE_SUBMIT"].includes(error.code)
          ? error.code : "PROOF_BEFORE_SUBMIT");
      }
    },
  };
}
module.exports = { createClient };
