const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    _id: { type: String, default: "primary" },
    tokenHash: { type: String, select: false },
    paused: { type: Boolean, default: true },
    currentJobId: mongoose.Schema.Types.ObjectId,
    lastSeenAt: Date,
    version: String,
    status: String,
    lastExitHash: { type: String, select: false },
    exitChanged: Boolean,
    lastCaptureAt: Date,
  },
  { timestamps: true },
);
module.exports = mongoose.model("TwitchCaptureDevice", schema);
