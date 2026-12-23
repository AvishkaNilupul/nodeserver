const mongoose = require("mongoose");

// One routing decision per merchant/order/part. Only hashes and transport
// state are retained; the delivery text belongs to the reserved inventory.
const schema = new mongoose.Schema(
  {
    _id: String,
    orderKey: { type: String, required: true, index: true },
    messageHash: { type: String, required: true },
    transport: { type: String, enum: ["legacy", "browser"], required: true },
    legacySubmitted: { type: Boolean, default: false },
    confirmed: { type: Boolean, default: false },
    lastSendOutcome: { type: String, default: "" },
    domainRejectedTextHash: { type: String, default: "" },
    domainNoticeAt: { type: Date, default: null },
    domainRepreparedFrom: { type: String, default: "" },
    domainRepreparedTo: { type: String, default: "" },
  },
  { versionKey: false },
);
module.exports =
  mongoose.models.G2gHandoverIntent ||
  mongoose.model("G2gHandoverIntent", schema);
