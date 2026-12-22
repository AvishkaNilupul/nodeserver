const mongoose = require("mongoose");

const keySchema = new mongoose.Schema({
  giveawayId: { type: String, required: true },
  title: { type: String, required: true },
  codeEncrypted: { type: String, select: false },
  codeHash: { type: String, select: false },
  codeHint: String,
  assignedAt: Date,
  firstSavedAt: Date,
}, { _id: false });

const schema = new mongoose.Schema({
  account: { type: String, required: true, unique: true },
  emailEncrypted: { type: String, select: false },
  twitchLogin: String,
  source: { type: String, default: "phone" },
  snapshot: { type: mongoose.Schema.Types.Mixed, default: {} },
  keys: { type: [keySchema], default: [] },
  phoneReportedAt: Date,
  lastHeartbeatAt: Date,
}, { timestamps: true });

module.exports = mongoose.models.AlienwareAccount || mongoose.model("AlienwareAccount", schema);
