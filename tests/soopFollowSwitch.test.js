// The farm's own part of a move to the other egress.
const test = require("node:test");
const assert = require("node:assert/strict");
const farm = require("../utils/soopFarm");

test("a switch wakes the accounts that went to sleep, once", async () => {
  const real = { epoch: farm.egressEpoch, watch: farm._watch, add: farm.activity.add };
  let epoch = 3;
  const watched = [];
  farm.egressEpoch = () => epoch;
  farm._watch = async (force) => watched.push(force);
  farm.activity.add = () => {};
  try {
    farm.seenEpoch = 3;
    farm.sleep.set("a", { coolUntil: 9e15 });
    await farm._followSwitch();
    assert.equal(watched.length, 0, "nothing happened");
    epoch = 4;
    await farm._followSwitch();
    await farm._followSwitch();
    assert.deepEqual(watched, [true]);
    assert.equal(farm.sleep.get("a").coolUntil, 0);
    farm.seenEpoch = null; // the state file has just appeared: not a switch
    await farm._followSwitch();
    assert.equal(watched.length, 1);
  } finally {
    Object.assign(farm, { egressEpoch: real.epoch, _watch: real.watch });
    farm.activity.add = real.add;
    farm.sleep.clear();
  }
});

test("a list read that failed on the old egress does not hold up the new one", async () => {
  const real = { epoch: farm.egressEpoch, store: farm.store };
  let epoch = 1;
  let scans = 0;
  farm.egressEpoch = () => epoch;
  farm.store = { list: async () => { scans += 1; throw new Error("down"); } };
  try {
    await assert.rejects(farm.listCampaigns());
    await assert.rejects(farm.listCampaigns());
    assert.equal(scans, 1, "the cool-down holds on the same egress");
    epoch = 2;
    await assert.rejects(farm.listCampaigns());
    assert.equal(scans, 2);
  } finally {
    Object.assign(farm, { egressEpoch: real.epoch, store: real.store, scanFailure: null });
  }
});
