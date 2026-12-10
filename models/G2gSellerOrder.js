const mongoose = require("mongoose");

// Each _id combines the issuing seller and the upstream order item, so the
// first concurrent upsert is protected even before secondary indexes build.
const schema = new mongoose.Schema({
  _id: String,
  seller_id: { type: String, required: true },
  order_id: { type: String, required: true },
  order_status: { type: String, required: true },
  updated_at: { type: Number, required: true },
  created_at: Number,
  purchased_qty: Number,
  delivered_qty: Number,
  refunded_qty: Number,
  defected_qty: Number,
  replacement_qty: Number,
  currency: String,
  amount: Number,
  unit_price: Number,
}, { versionKey: false });

schema.index({ seller_id: 1, updated_at: -1, _id: 1 });

module.exports = mongoose.model("G2gSellerOrder", schema);
