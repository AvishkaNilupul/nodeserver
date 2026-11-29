const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, unique: true },
    listingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LeagueListing",
      required: true,
    },
    accountIds: [
      { type: mongoose.Schema.Types.ObjectId, ref: "LeagueAccount" },
    ],
    state: { type: String, default: "" },
    soldAt: { type: Date, required: true },
    appliedAt: { type: Date, default: null },
    needsAttention: { type: Boolean, default: false },
  },
  { timestamps: true },
);
schema.index(
  { accountIds: 1 },
  { unique: true, name: "one_sale_per_league_account" },
);
module.exports =
  mongoose.models.LeagueSale || mongoose.model("LeagueSale", schema);
