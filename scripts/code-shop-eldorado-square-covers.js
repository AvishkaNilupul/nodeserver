#!/usr/bin/env node
"use strict";

const {
  createSquareCoverSwap,
  installSessionGuards,
  parseOptions,
  emptyCounters,
  safeMessage,
} = require("../utils/codeShop/squareCovers");

async function main(argv) {
  let mongoose;
  let counters = emptyCounters();
  let summary = { swapped: 0, skipped: 0, failed: 0, out: "(none)" };
  try {
    const opts = parseOptions(argv);
    require("dotenv").config({ quiet: true });
    if (opts.apply || opts.rollback) {
      counters = installSessionGuards({ axios: require("axios"), settings: require("../utils/settings") });
    }
    mongoose = require("mongoose");
    await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI, {
      autoCreate: false,
      autoIndex: false,
    });
    const swap = createSquareCoverSwap({
      models: {
        CodeProduct: require("../models/CodeProduct"),
        MarketplaceListing: require("../models/MarketplaceListing"),
      },
      counters,
      getMarketplace: () => require("../utils/marketplaces"),
      buildCover: (p, opts) => require("../utils/codeShop/cover").createCover().build(p, opts),
    });
    summary = await swap.run(argv);
  } catch (err) {
    summary.failed++;
    console.error(safeMessage(err));
  } finally {
    try {
      if (mongoose) await mongoose.disconnect();
    } catch {
      summary.failed++;
      console.error("MongoDB disconnect failed");
    }
    console.log(
      `swapped=${summary.swapped} skipped=${summary.skipped} failed=${summary.failed} out=${summary.out} refreshBlocked=${counters.refreshBlocked} cookiesStripped=${counters.cookiesStripped} savesBlocked=${counters.savesBlocked}`,
    );
  }
  return summary.failed || counters.refreshBlocked ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main };
