const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const script = fs.readFileSync(require.resolve("../public/tiktok/farm.js"), "utf8");
const start = script.indexOf("  function scanCoverage(");
const end = script.indexOf("  function nextCheck(", start);
const { scanCoverage, workerState } = vm.runInNewContext(script.slice(start, end) +
  "\n({scanCoverage, workerState})", { activeRun: () => null });

test("campaign gaps remain visible alongside successful checks", () => {
  const campaigns = Array.from({ length: 9 }, () => ({ status: "no-live-room" }));
  campaigns.push({ game: "Marvel Rivals", status: "incomplete" }, { game: "Arena Breakout", status: "incomplete" });
  const catalog = { partial: true, campaigns };
  const worker = { online: true, catalog, automation: {} };
  assert.equal(workerState(worker)[0], "9/11 checked");
  assert.equal(workerState(worker)[1], "warning");
  assert.match(scanCoverage(catalog).detail, /Marvel Rivals, Arena Breakout/);
  assert.equal(workerState({ ...worker, scanning: true })[0], "Checking events");
  assert.equal(workerState({ ...worker, online: false })[1], "bad");
});

test("saved, failed and truncated feeds never count as complete coverage", () => {
  for (const catalog of [null, { stale: true }, { error: "scan-failed" }]) assert.equal(scanCoverage(catalog), null);
  assert.equal(scanCoverage({ partial: true, campaigns: [] }).summary, "Partial check");
  assert.equal(scanCoverage({ partial: false, campaigns: [] }).partial, false);
  assert.equal(workerState({ online: true, catalog: { error: "session-required" } })[0], "Sign-in needed");
});
