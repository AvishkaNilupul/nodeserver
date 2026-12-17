// Every event the code records into a pool account's usageHistory must be in
// the schema enum. recordPoolUsage uses $push, which skips validation, so a
// missing value lands in the DB and then every later doc.save() on that
// account throws (it happened with "spent", "held" and "cycle_closed").
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Pool = require("../models/AvailableAccount");

const ROOT = path.join(__dirname, "..");
function sources(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(rel));
    else if (e.name.endsWith(".js")) out.push(rel);
  }
  return out;
}

test("every recordPoolUsage event literal is allowed by the usageHistory enum", () => {
  const allowed = new Set(Pool.schema.path("usageHistory").schema.path("event").enumValues);
  const used = new Map();
  for (const file of [...sources("utils"), ...sources("routes"), "server.js"]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    for (const m of text.matchAll(/recordPoolUsage\([^;]{0,400}?\bevent:\s*"([a-z_]+)"/g)) {
      if (!used.has(m[1])) used.set(m[1], file);
    }
  }
  assert.ok(used.size >= 5, "the scan should find the known writers");
  for (const [event, file] of used) assert.ok(allowed.has(event), `"${event}" (from ${file}) is missing from the enum`);
});

test("a pool account carrying a cycle_closed entry still validates", () => {
  const doc = new Pool({ username: "fixture", usernameLower: "fixture", clientSecret: "fixture-secret",
    usageHistory: [{ event: "cycle_closed", actor: "auto-recycler", note: "cycle closed — 1" }] });
  assert.equal(doc.validateSync(), undefined);
  doc.usageHistory[0].event = "not_an_event";
  assert.ok(doc.validateSync().errors["usageHistory.0.event"], "the enum still rejects unknown events");
});
