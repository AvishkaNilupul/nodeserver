const mongoose = require("mongoose");

// Marketplace outcome, independent of credential handover history. A replacement
// handover is not another paid sale; every reference resolves to one receipt.
const schema = new mongoose.Schema({
  orderItemId: { type: String, required: true, unique: true },
  offerId: { type: String, default: "" },
  status: { type: String, default: "" },
  purchasedQty: { type: Number, default: 0 },
  deliveredQty: { type: Number, default: 0 },
  refundedQty: { type: Number, default: 0 },
  currency: { type: String, default: "" },
  unitPriceUsd: { type: Number, default: null },
  deliveredAt: { type: Date, default: null },
  // Last successful outcome read; failed reads never rewrite that outcome.
  checkedAt: { type: Date, required: true },
  attemptedAt: { type: Date, default: null },
  lastReadFailedAt: { type: Date, default: null },
  lastReadErrorKind: { type: String, default: "" },
  source: { type: String, default: "seller_api" },
});
schema.index({ checkedAt: 1 });
module.exports = mongoose.model("G2gOrderReceipt", schema);
