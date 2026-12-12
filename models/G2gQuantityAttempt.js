const mongoose = require("mongoose");

// One shared counter writer per seller/order, across both transports and app
// restarts. Pending attempts NEVER expire: an unacknowledged increment may
// still land. Only a verified read-back or operator reconciliation resolves it.
const schema = new mongoose.Schema(
  {
    _id: String,
    orderKey: { type: String, required: true },
    owner: { type: String, required: true },
    state: {
      type: String,
      enum: ["pending", "confirmed", "rejected"],
      required: true,
    },
    transport: { type: String, enum: ["", "main", "browser"], default: "" },
    targetQty: { type: Number, required: true },
    beforeQty: Number,
  },
  { timestamps: true, versionKey: false },
);

module.exports =
  mongoose.models.G2gQuantityAttempt ||
  mongoose.model("G2gQuantityAttempt", schema);
