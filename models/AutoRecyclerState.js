const mongoose = require("mongoose");

// A fixed sweep lease/status row and one digest stamp. No credentials.
const schema = new mongoose.Schema({
  _id: String,
  owner: String,
  expiresAt: Date,
  unverified: { type: [{ login: String, count: Number, at: Date, _id: false }], default: [] },
  lastTick: mongoose.Schema.Types.Mixed,
  digestDay: String,
  digestAt: Date,
  digestResult: mongoose.Schema.Types.Mixed,
}, { versionKey: false });
module.exports = mongoose.model("AutoRecyclerState", schema);
