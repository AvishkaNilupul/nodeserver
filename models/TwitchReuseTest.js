const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    login: { type: String, required: true },
    userId: String,
    sessionVersion: String,
    farmHash: { type: String, select: false },
    poolId: mongoose.Schema.Types.ObjectId,
    state: { type: String, required: true },
    active: { type: Boolean, default: true },
    plan: mongoose.Schema.Types.Mixed,
    custody: mongoose.Schema.Types.Mixed,
    result: mongoose.Schema.Types.Mixed,
    reason: String,
    actor: String,
    expiresAt: Date,
    attemptAt: Date,
    finishedAt: Date,
    holdCipher: { type: String, select: false },
    holdReleasedAt: Date,
    reuseAllowed: { type: Boolean, default: false, immutable: true },
    executionHost: { type: String, default: "server" },
    captureJobId: mongoose.Schema.Types.ObjectId,
  },
  { timestamps: true },
);
schema.index(
  { login: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
schema.index({ captureJobId: 1 });
module.exports = mongoose.model("TwitchReuseTest", schema);
