const Spent = require("../models/NoclaimSpentAccount");

// One atomic per-login upsert. The previous flat record is retained without
// recursively embedding its history. Pipeline literals also preserve strings
// beginning with '$'. Mongo supplies the upsert identity from the filter.
async function recordSpent(filter, fields) {
  const now = new Date();
  return Spent.updateOne(filter, [{ $set: {
    history: { $cond: [
      { $ne: [{ $type: "$_id" }, "missing"] },
      { $slice: [{ $concatArrays: [
        { $ifNull: ["$history", []] },
        [{ $arrayToObject: { $filter: { input: { $objectToArray: "$$ROOT" }, as: "field", cond: { $ne: ["$$field.k", "history"] } } } }],
      ] }, -10] },
      { $ifNull: ["$history", []] },
    ] },
    ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { $literal: value }])),
    createdAt: { $ifNull: ["$createdAt", { $literal: now }] },
    updatedAt: { $literal: now },
  } }], { upsert: true, updatePipeline: true, timestamps: false });
}

module.exports = { recordSpent };
