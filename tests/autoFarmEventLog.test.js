const test = require("node:test");
const assert = require("node:assert/strict");

const AutoFarmEvent = require("../models/AutoFarmEvent");
const { recordAutoFarmEvent } = require("../utils/autoFarmEventLog");

test("auto-farm audit events include safe defaults", async () => {
  const original = AutoFarmEvent.create;
  let created;
  AutoFarmEvent.create = async (row) => {
    created = row;
  };
  try {
    await recordAutoFarmEvent({
      type: "catalog_sync",
      count: 12,
      actor: "auto-farm",
      reason: "3 games",
    });
  } finally {
    AutoFarmEvent.create = original;
  }
  assert.equal(created.type, "catalog_sync");
  assert.equal(created.count, 12);
  assert.equal(created.actor, "auto-farm");
  assert.equal(created.reason, "3 games");
  assert.ok(created.at instanceof Date);
});

test("auto-farm audit failures never propagate", async () => {
  const original = AutoFarmEvent.create;
  const originalError = console.error;
  AutoFarmEvent.create = async () => {
    throw new Error("database unavailable");
  };
  console.error = () => {};
  try {
    await assert.doesNotReject(() =>
      recordAutoFarmEvent({ type: "catalog_sync" }),
    );
  } finally {
    AutoFarmEvent.create = original;
    console.error = originalError;
  }
});
