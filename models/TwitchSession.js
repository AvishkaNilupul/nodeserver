const mongoose = require("mongoose");

const schema = new mongoose.Schema(
  {
    login: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    version: { type: String, required: true },
    jarCipher: { type: String, required: true, select: false },
    cookieCount: Number,
    cookieNames: [String],
    authExpiresAt: Date,
    hasPersistent: Boolean,
    capturedAt: Date,
    validatedAt: Date,
    validationStatus: String,
    validationError: String,
    source: String,
  },
  { timestamps: true },
);

module.exports = mongoose.model("TwitchSession", schema);
