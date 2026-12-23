"use strict";
const admin = require("./g2g-admin-client");

async function main(args, request = admin.request, log = console.log) {
  const apply = args.includes("--apply");
  const limit = Number(args.find((arg) => arg.startsWith("--limit="))?.slice(8) ?? 5);
  if (!Number.isSafeInteger(limit) || limit < 1 || args.some((arg) => !/^(--apply|--limit=\d+)$/.test(arg))) {
    throw Error("Usage: node scripts/g2g-retitle.js [--apply] [--limit=N]");
  }
  const data = await request("retitle", apply ? { apply, limit } : undefined);
  for (const r of data.results) {
    const state = r.error ? "ERROR " + r.error : r.skipped ? "SKIP " + r.skipped : r.applied ? "APPLIED" : "DRY RUN";
    log([r.offerId, r.rowId, state, JSON.stringify(r.oldTitle),
      r.newTitle && "→ " + JSON.stringify(r.newTitle), r.actual && "read " + JSON.stringify(r.actual), r.writeError]
      .filter(Boolean).join("  "));
  }
  if (data.results.some((r) => r.error)) process.exitCode = 1;
}

if (require.main === module) admin.run(main);
module.exports = { main };
