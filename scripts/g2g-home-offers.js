"use strict";
const admin = require("./g2g-admin-client");

async function main(args, request = admin.request, log = console.log) {
  if (args.length) throw Error("Usage: node scripts/g2g-home-offers.js (read-only)");
  const data = await request("home-offers");
  log("DRY RUN • g2gOneOfferPerGame " + (data.enabled ? "on" : "off, previewing if enabled"));
  for (const { game, home, next } of data.results) {
    const current = home ? [home.offerId, "row " + home.rowId, home.sales + " sold", "set " + home.set,
      home.status + (home.paused ? " (paused)" : "")].join("  ") : "no verified home";
    log([game, current, "→", next.skip || next.action, next.set].filter(Boolean).join("  "));
  }
}

if (require.main === module) admin.run(main);
module.exports = { main };
