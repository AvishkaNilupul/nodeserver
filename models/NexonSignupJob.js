const mongoose = require("mongoose");
const eventSchema = new mongoose.Schema(
  { at: Date, type: String, detail: String },
  { _id: false },
);
const schema = new mongoose.Schema(
  {
    active: { type: Boolean, default: true },
    status: { type: String, default: "preparing" },
    email: { type: String, default: "" },
    password: { type: String, select: false, required: true },
    fullName: { type: String, required: true },
    country: { type: String, required: true },
    dateOfBirth: { type: String, required: true, select: false },
    acceptTerms: { type: Boolean, required: true },
    nexonTag: { type: String, default: "" },
    emailRequestedAt: { type: Date, default: null },
    emailVerifiedAt: { type: Date, default: null },
    freshLoginVerifiedAt: { type: Date, default: null },
    error: { type: String, default: "", maxlength: 200 },
    events: {
      type: [eventSchema],
      default: [],
    },
  },
  { timestamps: true },
);
schema.index(
  { active: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
module.exports =
  mongoose.models.NexonSignupJob || mongoose.model("NexonSignupJob", schema);
