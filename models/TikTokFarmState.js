const mongoose = require("mongoose");

// Small durable facts about the farm as a whole, one row per key:
//   host:main / host:backup   when each computer was last in contact
//   alert-pass                when the alert loop last finished
//   problem:<name>            a problem the alert loop is following
// Never holds codes, sessions or logins.
const schema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  at: Date, // last contact (hosts), last pass (loop)
  since: Date, // problems: first seen
  toldAt: Date, // problems: when Telegram took the message
  data: mongoose.Schema.Types.Mixed,
});

module.exports = mongoose.models.TikTokFarmState || mongoose.model("TikTokFarmState", schema);
