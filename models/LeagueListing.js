const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    productKey: { type: String, required: true, unique: true },
    product: { type: mongoose.Schema.Types.Mixed, required: true },
    section: { type: mongoose.Schema.Types.Mixed, required: true },
    externalId: { type: String, default: "", index: true },
    url: { type: String, default: "" },
    title: { type: String, required: true },
    description: { type: String, required: true },
    priceUsd: { type: Number, required: true },
    mainOfferImage: { type: mongoose.Schema.Types.Mixed, default: null },
    status: {
      type: String,
      enum: ["draft", "active", "paused", "sold_out", "attention"],
      default: "draft",
    },
    activeOperationId: { type: String, default: "" },
    auditPauseUntil: { type: Date, default: null },
    remoteQuantity: { type: Number, default: null },
    lastCheckedAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
  },
  { timestamps: true },
);
module.exports =
  mongoose.models.LeagueListing || mongoose.model("LeagueListing", schema);
