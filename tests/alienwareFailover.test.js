const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createFailover } = require("../utils/alienwareFailover");

const MIN = 60 * 1000;

// A device as guard.py behaves: lease on a clock, fence, jobs that stop alone.
function device(world, name, { files = 0 } = {}) {
  const d = { name, up: true, guard: true, lease: null, fence: 0, files, status: "daily_rewards_recorded", error: null, freeMb: 9000, lose: false };
  d.valid = () => !!(d.up && d.lease && d.lease.until > world.now && d.lease.epoch >= d.fence);
  d.running = () => d.valid() && d.guard;
  d.reboot = () => (d.lease = null);
  d.json = () => ({ ok: true, guard: d.guard, lease: d.valid() ? { epoch: d.lease.epoch } : null, lowestEpoch: d.fence, stopped: !d.running(), stamp: String(d.files), freeMb: d.freeMb, accounts: [{ account: "a", status: d.status, error: d.error }] });
  d.call = (command, args, input) => {
    if (!d.up) return { ok: false, json: null, error: "unreachable" };
    const arg = (key) => Number(args[args.indexOf(key) + 1]);
    let out;
    if (command === "grant") {
      if (arg("--epoch") < d.fence) out = { ok: false, json: { ok: false, error: "old_epoch" }, error: "old_epoch" };
      else {
        d.lease = { epoch: arg("--epoch"), until: world.now + arg("--ttl") * 1000 };
        out = { ok: true, json: d.json() };
      }
    } else if (command === "revoke") {
      d.fence = Math.max(d.fence, arg("--epoch") + 1);
      d.lease = null;
      out = { ok: true, json: d.json() };
    } else if (command === "export") out = { ok: true, data: Buffer.from(String(d.files)) };
    else if (command === "import") {
      if (d.valid()) out = { ok: false, json: { ok: false, error: "holds_lease" } };
      else {
        d.files = Number(input.toString());
        out = { ok: true, json: d.json() };
      }
    } else out = { ok: true, json: { ...d.json(), battery: d.battery || null } };
    // It did the work, but the answer got lost.
    return d.lose ? { ok: false, json: null, error: "no_answer_in_time" } : out;
  };
  return d;
}

function setup({ saved = null, mainFiles = 1, start = 1e12 } = {}) {
  const world = { now: start };
  const devices = { main: device(world, "pi", { files: mainFiles }), backup: device(world, "phone") };
  const sent = [];
  let stored = saved;
  const make = () =>
    createFailover({
      names: { main: "the Pi", backup: "the phone" },
      now: () => world.now,
      saved: stored && JSON.parse(JSON.stringify(stored)),
      save: (s) => (stored = JSON.parse(JSON.stringify(s))),
      send: async (text) => (sent.push(text), true),
      call: async (role, command, args, { input } = {}) => devices[role].call(command, args, input),
    });
  const t = { world, devices, sent, get stored() { return stored; }, failover: make(), restart(lost) { if (lost) stored = null; t.failover = make(); } };
  t.both = () => devices.main.running() && devices.backup.running();
  t.run = async (minutes, mode) => {
    for (let i = 0; i < minutes; i++) {
      world.now += MIN;
      if (devices.main.running()) devices.main.files += 1;
      if (devices.backup.running()) devices.backup.files += 1;
      await t.failover.step(mode);
      assert.equal(t.both(), false, "both devices run together");
    }
  };
  return t;
}
const settled = async () => {
  const t = setup();
  await t.run(30);
  assert.equal(t.devices.main.running(), true);
  t.sent.length = 0;
  return t;
};

test("a first start waits until no unknown lease can be alive, then runs the main device", async () => {
  const t = setup();
  t.devices.backup.lease = { epoch: 7, until: t.world.now + 15 * MIN };
  t.devices.backup.fence = 7;
  await t.run(3);
  assert.equal(t.devices.backup.running(), false);
  assert.equal(t.devices.main.running(), true);
});

test("a short restart of the main device does not move anything", async () => {
  const t = await settled();
  t.devices.main.up = false;
  await t.run(3);
  t.devices.main.up = true;
  t.devices.main.reboot();
  await t.run(2);
  assert.equal(t.devices.main.running(), true);
  assert.deepEqual(t.sent, []);
});

test("the fail-safe takes over with the last copy, and gives it back", async () => {
  const t = await settled();
  t.devices.main.up = false;
  await t.run(15);
  assert.equal(t.devices.backup.running(), false, "not before the old lease has surely ended");
  await t.run(15);
  assert.equal(t.devices.backup.running(), true);
  assert.match(t.sent.join(), /now runs on the phone[\s\S]*stopped answering/);
  const earned = t.devices.backup.files;
  assert.ok(earned > 1);
  t.devices.main.up = true;
  t.devices.main.reboot();
  await t.run(25);
  assert.equal(t.devices.backup.running(), true, "the main device must be steady first");
  await t.run(10);
  assert.equal(t.devices.main.running(), true);
  assert.ok(t.devices.main.files > earned, "the newest state came along");
  assert.match(t.sent.at(-1), /now runs on the Pi/);
});

test("a cut-off device that still works stops before the other one starts", async () => {
  const t = await settled();
  const main = t.devices.main;
  const call = main.call;
  main.call = () => ({ ok: false, json: null, error: "unreachable" }); // alive, but the server cannot reach it
  await t.run(12);
  assert.equal(main.running(), true);
  await t.run(20); // run() checks every minute that they never overlap
  assert.equal(main.running(), false);
  assert.equal(t.devices.backup.running(), true);
  main.call = call;
  await t.run(40);
  assert.equal(main.running(), true);
});

test("answers that get lost still count as a lease", async () => {
  const t = await settled();
  t.devices.main.lose = true; // every grant arrives, no answer comes back
  await t.run(60);
  assert.equal(t.devices.backup.running(), true);
});

test("without a ready fail-safe the main device keeps being tried", async () => {
  const t = await settled();
  t.devices.main.up = false;
  t.devices.backup.up = false;
  await t.run(90);
  assert.equal(t.sent.filter((x) => /both down/.test(x)).length, 1);
  t.devices.main.up = true;
  t.devices.main.reboot();
  await t.run(2);
  assert.equal(t.devices.main.running(), true);
});

test("a fail-safe that never got a copy is not started", async () => {
  const t = setup();
  t.devices.backup.up = false;
  await t.run(10);
  t.devices.main.up = false;
  t.devices.backup.up = true;
  await t.run(60);
  assert.equal(t.devices.backup.running(), false);
  assert.match(t.sent.join(), /no copy of the accounts/);
});

test("Alienware refusing the main device's line moves too, an expired sign-in does not", async () => {
  const t = await settled();
  Object.assign(t.devices.main, { status: "failed", error: "session_expired_or_challenge" });
  await t.run(300);
  assert.equal(t.devices.main.running(), true);
  t.devices.main.error = "network_blocked";
  await t.run(120);
  assert.equal(t.devices.main.running(), true);
  await t.run(20);
  assert.equal(t.devices.backup.running(), true);
  await t.run(300);
  assert.equal(t.devices.backup.running(), true, "stays for six hours");
});

test("it does not go back in the middle of a visit", async () => {
  const t = await settled();
  t.devices.main.up = false;
  await t.run(30);
  t.devices.backup.status = "running";
  t.devices.main.up = true;
  await t.run(60);
  assert.equal(t.devices.backup.running(), true);
  t.devices.backup.status = "daily_rewards_recorded";
  await t.run(2);
  assert.equal(t.devices.main.running(), true);
});

test("the owner can choose a device or switch it off", async () => {
  const t = await settled();
  await t.run(3, "backup");
  assert.equal(t.devices.backup.running(), true);
  await t.run(60, "backup");
  assert.equal(t.devices.backup.running(), true, "stays while chosen");
  await t.run(2, "off");
  assert.equal(t.devices.backup.running() || t.devices.main.running(), false);
  await t.run(3, "main");
  assert.equal(t.devices.main.running(), true);
});

test("a planned move whose copy fails keeps the jobs where they are and does not retry at once", async () => {
  const t = await settled();
  const call = t.devices.backup.call;
  let stops = 0;
  t.devices.backup.call = (c, a, i) => (c === "import" ? { ok: false, json: { ok: false, error: "damaged_copy" } } : call(c, a, i));
  const mainCall = t.devices.main.call;
  t.devices.main.call = (c, a, i) => ((stops += c === "revoke" ? 1 : 0), mainCall(c, a, i));
  await t.run(20, "backup");
  assert.equal(t.devices.main.running(), true);
  assert.equal(stops, 1);
});

test("an undelivered message is sent later", async () => {
  const t = await settled();
  let online = false;
  const f = createFailover({ names: { main: "the Pi", backup: "the phone" }, now: () => t.world.now, saved: t.stored, save() {}, send: async (x) => online && (t.sent.push(x), true), call: async (r, c, a, o = {}) => t.devices[r].call(c, a, o.input) });
  await f.step("off");
  assert.deepEqual(t.sent, []);
  online = true;
  await f.step("off");
  assert.equal(t.sent.length, 1);
});

test("the waiting phone's low battery is told once, then every six hours, and when it is charged", async () => {
  const t = await settled();
  const phone = t.devices.backup;
  phone.battery = { percent: 31, plugged: false };
  await t.run(5);
  assert.deepEqual(t.sent, []);
  phone.battery = { percent: 30, plugged: false };
  await t.run(300);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0], /The phone is at 30% and not charging/);
  phone.battery = { percent: 16, plugged: false };
  await t.run(70);
  assert.equal(t.sent.length, 2);
  assert.match(t.sent[1], /at 16%/);
  for (let i = 0; i < 20; i++) { // a loose cable
    phone.battery = { percent: 17, plugged: i % 2 === 0 };
    await t.run(1);
  }
  assert.equal(t.sent.length, 2);
  phone.battery = { percent: 40, plugged: true };
  await t.run(5);
  assert.equal(t.sent.length, 3);
  assert.match(t.sent[2], /charged again \(40%\)/);
});

test("the battery is the active phone's own business, and says nothing false after a move", async () => {
  const t = await settled();
  t.devices.backup.battery = { percent: 20, plugged: false };
  await t.run(2);
  assert.equal(t.sent.length, 1);
  await t.run(3, "backup");
  assert.equal(t.devices.backup.running(), true);
  await t.run(500, "backup");
  assert.equal(t.sent.filter((x) => /charg/.test(x)).length, 1);
});

test("a battery that cannot be read for an hour is told, a short failure or no battery is not", async () => {
  const t = await settled();
  const phone = t.devices.backup;
  phone.battery = { error: "unreadable" };
  await t.run(50);
  phone.battery = { percent: 80, plugged: false };
  await t.run(1);
  phone.battery = { error: "unreadable" };
  await t.run(50);
  phone.battery = null;
  await t.run(100);
  assert.deepEqual(t.sent, []);
  phone.battery = { error: "unreadable" };
  await t.run(65);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0], /cannot read the battery of the phone/);
  phone.battery = { percent: 80, plugged: false };
  await t.run(2);
  assert.match(t.sent[1], /can read the battery of the phone again/);
});

test("random outages, reboots, lost answers and server restarts never run both", async () => {
  let seed = 20261223;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  let onBackup = 0;
  let idle = 0;
  for (let round = 0; round < 60; round++) {
    const t = setup();
    for (let i = 0; i < 400; i++) {
      for (const d of Object.values(t.devices)) {
        if (random() < 0.02) { d.up = !d.up; if (random() < 0.5) d.reboot(); }
        if (random() < 0.02) d.lose = !d.lose;
        if (random() < 0.01) d.guard = !d.guard;
        if (random() < 0.05) d.status = d.status === "running" ? "daily_rewards_recorded" : "running";
      }
      if (random() < 0.01) t.restart(random() < 0.3);
      await t.run(1, random() < 0.02 ? "off" : "auto");
      onBackup += t.devices.backup.running();
      idle += !t.devices.backup.running() && !t.devices.main.running();
    }
  }
  assert.ok(onBackup > 1000, `the fail-safe was used (${onBackup})`);
  assert.ok(idle < 60 * 400 * 0.75);
});
