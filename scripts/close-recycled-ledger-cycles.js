#!/usr/bin/env node
// Dry run by default. No inventory, marketplace, host or credential reads.
const { backfillPlan, closeIds } = require("../utils/noclaimLedgerCycle");
const settings = require("../utils/settings");

async function run({ apply = false } = {}) {
  if (apply && settings.getAutoFarm().noclaimRelistRecycled !== true)
    throw new Error("autoFarm.noclaimRelistRecycled must be true for --apply");
  const rows = await backfillPlan();
  const counts = { candidates: rows.length, sold: 0, removed: 0, closed: 0 };
  for (const row of rows) counts[row.status]++;
  if (apply && rows.length) {
    const write = await closeIds(rows.map((r) => r._id), "cycle-backfill", rows);
    counts.closed = write.modifiedCount || 0;
  }
  return counts;
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    if (args.some((arg) => arg !== "--apply")) throw new Error("usage: close-recycled-ledger-cycles.js [--apply]");
    require("dotenv").config({ quiet: true });
    const mongoose = require("mongoose");
    try {
      if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
      console.log(JSON.stringify(await run({ apply: args.includes("--apply") })));
    } finally { await mongoose.disconnect(); }
  })().catch(() => { console.error("cycle backfill failed; check switch, arguments and database connection"); process.exitCode = 1; });
}
module.exports = { run };
