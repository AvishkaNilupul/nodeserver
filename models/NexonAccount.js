// JavaScript, Nexon Studio, Node.js 20, MapleStory Global.
const mongoose = require("mongoose");
const schema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: { type: String, required: true, select: false },
    nexonTag: { type: String, required: true, maxlength: 100 },
    fullName: { type: String, default: "", maxlength: 100 },
    country: { type: String, default: "US" },
    dateOfBirth: { type: String, select: false },
    emailVerifiedAt: { type: Date, default: null },
    freshLoginVerifiedAt: { type: Date, default: null },
    gameAccess: {
      type: String,
      enum: ["untested", "verified"],
      default: "untested",
    },
    saleProfile: {
      type: String,
      enum: ["maple-na", "maple-kronos-lethe-88"],
      default: "maple-na",
    },
    notes: { type: String, default: "", maxlength: 1000 },
    source: { type: String, default: "nexon-studio" },
    signupJobId: { type: String, default: "" },
  },
  { timestamps: true },
);
module.exports =
  mongoose.models.NexonAccount || mongoose.model("NexonAccount", schema);
