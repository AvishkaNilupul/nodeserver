const mongoose = require("mongoose");

// Durable publication intent. No plaintext game/mail credentials are persisted.
// A sending/unknown intent owns its accounts until definite remote evidence.
const schema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    requestKey: { type: String, required: true, unique: true },
    listingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LeagueListing",
      required: true,
      index: true,
    },
    accountIds: [
      { type: mongoose.Schema.Types.ObjectId, ref: "LeagueAccount" },
    ],
    state: {
      type: String,
      enum: [
        "preparing",
        "prepared",
        "sending",
        "unknown",
        "confirmed",
        "rejected",
      ],
      required: true,
    },
    externalId: { type: String, default: "" },
    resumeAfter: { type: Boolean, default: false },
    pauseRequested: { type: Boolean, default: false },
    error: { type: String, default: "" },
    createdBy: { type: String, default: "" },
    reconcileOwner: { type: String, default: "", select: false },
    reconcileUntil: { type: Date, default: null, select: false },
  },
  { timestamps: true },
);
module.exports =
  mongoose.models.LeagueSalesOperation ||
  mongoose.model("LeagueSalesOperation", schema);
