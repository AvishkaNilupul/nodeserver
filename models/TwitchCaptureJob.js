// JavaScript, Twitch capture service, Node.js 20, engine not applicable.
const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    deviceId: {
      type: String,
      enum: ["primary", "secondary"],
      default: "primary",
    },
    login: { type: String, required: true },
    userId: String,
    poolId: mongoose.Schema.Types.ObjectId,
    state: { type: String, default: "queued" },
    active: { type: Boolean, default: true },
    reason: String,
    farmHash: { type: String, select: false },
    holdCipher: { type: String, select: false },
    holdReleasedAt: Date,
    nonceHash: { type: String, select: false },
    exitHash: { type: String, select: false },
    startedAt: Date,
    finishedAt: Date,
    cookieCount: Number,
    custody: mongoose.Schema.Types.Mixed,
    localDisconnect: { type: Boolean, default: false },
    captureOnly: { type: Boolean, default: false },
    captureBaselineHash: { type: String, select: false },
    batchId: String,
    localTestId: mongoose.Schema.Types.ObjectId,
    localOutcome: String,
  },
  { timestamps: true },
);
schema.index(
  { login: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
schema.index({ createdAt: 1 });
module.exports = mongoose.model("TwitchCaptureJob", schema);
