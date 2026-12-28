"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;

// One North America offer. The unit history is the reservation ledger, including
// canceled sales. No password, email address or buyer information is needed here.
const unit = new Schema(
  {
    accountId: {
      type: Schema.Types.ObjectId,
      ref: "NexonAccount",
      required: true,
    },
    sessionId: {
      type: Schema.Types.ObjectId,
      ref: "BuyerMailSession",
      required: true,
    },
    entryId: String,
    offeredAt: { type: Date, required: true },
    orderId: String,
    orderState: String,
    soldAt: Date,
  },
  { _id: false },
);
const schema = new Schema(
  {
    _id: { type: String, default: "maple-na" },
    externalId: String,
    image: {
      smallImage: String,
      largeImage: String,
      originalSizeImage: String,
    },
    units: [unit],
    queue: [{ type: Schema.Types.ObjectId, ref: "NexonAccount" }],
    phase: {
      type: String,
      enum: ["idle", "preparing", "submitted"],
      default: "idle",
    },
    command: {
      type: String,
      enum: ["", "pause", "resume", "sync"],
      default: "",
    },
    state: String,
    quantity: Number,
    checkedAt: Date,
    issue: String,
    lease: String,
    leaseUntil: Date,
    lastOrderScan: Date,
    lastHealthCheck: Date,
    // Session data and upstream error strings must never be copied here.
    lastMailIncident: {
      type: new Schema(
        {
          at: Date,
          reason: String,
          unit: Number,
          attempts: Number,
          outcome: { type: String, enum: ["blocked", "recovered"] },
        },
        { _id: false },
      ),
    },
    lastPause: {
      type: new Schema({ at: Date, reason: String }, { _id: false }),
    },
    lastRenewedAt: Date,
  },
  { timestamps: true, optimisticConcurrency: true },
);
module.exports =
  mongoose.models.NexonListing || mongoose.model("NexonListing", schema);
