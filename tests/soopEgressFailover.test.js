// The SOOP egress switcher: when it moves, when it must not, and what the farm sees.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { adoptRoles, createPolicy, createForwarder, createEpochReader, readState, writeState } = require("../utils/soop/egressFailover");
const { check } = require("../utils/soop/egressCheck");
const { createAlerts } = require("../utils/soop/egressAlerts");
const { createGeoResolver } = require("../utils/soop/geo");

const OK_JP = { ok: true, cc: "JP" };
const OK_LK = { ok: true, cc: "LK" };
const DEAD = { ok: false, error: "timeout" };
const SEC = 1000;
const MIN = 60 * SEC;

function rig(saved) {
  let t = 1_000_000_000;
  const now = () => t;
  const p = createPolicy({ saved, now });
  // One check every 20 s, as the service does; returns the switches made.
  const run = (main, backup, checks) => {
    const moves = [];
    for (let i = 0; i < checks; i++) {
      t += 20 * SEC;
      p.record("main", main);
      p.record("backup", backup);
      const m = p.decide();
      if (m) moves.push({ ...m, check: i + 1 });
    }
    return moves;
  };
  return { p, run, now, skip: (ms) => (t += ms) };
}

test("policy: a dead main moves to the backup well inside five minutes", () => {
  const { p, run } = rig();
  run(OK_JP, OK_LK, 5);
  const moves = run(DEAD, OK_LK, 15);
  assert.equal(moves.length, 1);
  assert.deepEqual([moves[0].from, moves[0].to, moves[0].why], ["main", "backup", "down"]);
  assert.ok(moves[0].check * 20 <= 120, `took ${moves[0].check * 20}s`);
  assert.equal(p.active, "backup");
  assert.equal(p.snapshot().epoch, 2);
});

test("policy: short blips never switch", () => {
  const { p, run } = rig();
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(run(DEAD, OK_LK, 3), []);
    assert.deepEqual(run(OK_JP, OK_LK, 1), []);
  }
  assert.equal(p.active, "main");
});

test("policy: failures bunched together still need the minimum time down", () => {
  const { p } = rig();
  for (let i = 0; i < 10; i++) {
    p.record("main", DEAD); // the clock does not move
    p.record("backup", OK_LK);
    assert.equal(p.decide(), null);
  }
});

test("policy: never moves to a backup that is down, never checked, or checked long ago", () => {
  const down = rig();
  assert.deepEqual(down.run(DEAD, DEAD, 60), []);
  assert.equal(down.p.active, "main");
  // The backup comes back first: go there at once.
  assert.equal(down.run(DEAD, OK_LK, 1).length, 1);

  const { p, skip } = rig();
  p.record("backup", OK_LK);
  for (let i = 0; i < 12; i++) {
    skip(20 * SEC);
    p.record("main", DEAD);
    const m = p.decide();
    if (i * 20 > 130) assert.equal(m, null, "a two-minute-old answer is not proof");
    if (m) return assert.ok((i + 1) * 20 <= 120);
  }
});

test("policy: goes back only after the main was good for 15 minutes without two misses in a row", () => {
  const { p, run } = rig();
  run(DEAD, OK_LK, 10);
  assert.equal(p.active, "backup");
  assert.deepEqual(run(OK_JP, OK_LK, 44), []);
  run(DEAD, OK_LK, 2); // two in a row start the count again
  assert.deepEqual(run(OK_JP, OK_LK, 45), []);
  const back = run(OK_JP, OK_LK, 2);
  assert.equal(back.length, 1);
  assert.deepEqual([back[0].to, back[0].why], ["main", "recovered"]);
});

// Rehearsal 2026-12-23: one timed-out check in 15 minutes kept the farm on the backup.
test("policy: a single missed check does not restart the 15 minutes, nor allow a return while it fails", () => {
  const { p, run } = rig();
  run(DEAD, OK_LK, 10);
  assert.deepEqual(run(OK_JP, OK_LK, 30), []);
  assert.deepEqual(run(DEAD, OK_LK, 1), []);
  assert.deepEqual(run(OK_JP, OK_LK, 14), []);
  assert.deepEqual(run(DEAD, OK_LK, 1), [], "due now, but the last check failed");
  assert.equal(run(OK_JP, OK_LK, 1).length, 1);
  assert.equal(p.active, "main");
});

test("policy: an unstable main has to prove itself for longer each time, up to a cap", () => {
  const { p, run, skip } = rig();
  const holds = [];
  for (let i = 0; i < 6; i++) {
    assert.equal(run(DEAD, OK_LK, 10).length, 1);
    holds.push(p.holdMs() / MIN);
    let checks = 0;
    while (p.active === "backup") (run(OK_JP, OK_LK, 1), (checks += 1));
    // From the fifth on, the first failures leave the six-hour window mid-hold.
    if (i < 4) assert.ok(Math.abs(checks / 3 - holds[i]) <= 1, `held ${checks / 3} min, wanted ${holds[i]}`);
  }
  assert.deepEqual(holds.slice(0, 4), [15, 30, 60, 120]);
  assert.equal(p.snapshot().epoch, 13, "every move counts once");
  assert.ok(holds.every((h) => h <= 120));
  skip(7 * 60 * MIN);
  assert.equal(p.holdMs() / MIN, 15, "old failures are forgotten");
});

test("policy: a backup that dies hands back at once, without the 15 minutes", () => {
  const { p, run } = rig();
  run(DEAD, OK_LK, 10);
  const moves = run(OK_JP, DEAD, 8);
  assert.equal(moves.length, 1);
  assert.deepEqual([moves[0].to, moves[0].why], ["main", "down"]);
  assert.equal(p.active, "main");
});

test("policy: a restart keeps the side, the epoch and the history", () => {
  const a = rig();
  a.run(DEAD, OK_LK, 10);
  const saved = JSON.parse(JSON.stringify(a.p.snapshot()));
  const b = createPolicy({ saved, now: a.now });
  assert.equal(b.active, "backup");
  assert.equal(b.snapshot().epoch, 2);
  assert.equal(b.snapshot().leftMain.length, 1);
  for (const junk of [null, {}, { active: "x", epoch: "9", leftMain: 3 }, { epoch: -1 }]) {
    const p = createPolicy({ saved: junk });
    assert.deepEqual([p.active, p.snapshot().epoch], ["main", 1]);
  }
});

// ---- three egresses: Pi, then the M1, then the phone ----------------------

const THREE = ["main", "backup", "backup2"];
const THREE_NAMES = { main: "Pi", backup: "M1", backup2: "phone" };

function rig3(saved) {
  let t = 1_000_000_000;
  const now = () => t;
  const p = createPolicy({ saved, now, roles: THREE });
  const run = (main, backup, backup2, checks, each) => {
    const moves = [];
    for (let i = 0; i < checks; i++) {
      t += 10 * SEC; // as the service does
      p.record("main", main);
      p.record("backup", backup);
      p.record("backup2", backup2);
      const m = p.decide();
      if (m) moves.push({ ...m, check: i + 1 });
      if (each) each(m);
    }
    return moves;
  };
  return { p, run, now };
}
const path3 = (moves) => moves.map((m) => `${m.from}>${m.to}:${m.why}`);

test("three: a dead main goes to the first backup, never past it to the second", () => {
  const { p, run } = rig3();
  assert.deepEqual(run(OK_LK, OK_JP, OK_JP, 100), []);
  const moves = run(DEAD, OK_JP, OK_JP, 60);
  assert.deepEqual(path3(moves), ["main>backup:down"]);
  assert.ok(moves[0].check * 10 <= 60, `took ${moves[0].check * 10}s`);
  assert.equal(p.active, "backup");
});

test("three: the second backup takes over when the main and the first are both down", () => {
  const first = rig3(); // the first backup was already dead
  first.run(OK_LK, DEAD, OK_JP, 20);
  assert.equal(first.p.active, "main", "a dead spare moves nothing");
  assert.deepEqual(path3(first.run(DEAD, DEAD, OK_JP, 20)), ["main>backup2:down"]);

  const later = rig3(); // the first backup dies while it carries the farm
  later.run(DEAD, OK_JP, OK_JP, 20);
  assert.deepEqual(path3(later.run(DEAD, DEAD, OK_JP, 20)), ["backup>backup2:down"]);
  assert.equal(later.p.snapshot().epoch, 3, "every move is a new epoch");
});

test("three: all down stays put, and the first one to return is used at once", () => {
  const { p, run } = rig3();
  assert.deepEqual(run(DEAD, DEAD, DEAD, 100), []);
  assert.equal(p.active, "main");
  assert.deepEqual(path3(run(DEAD, DEAD, OK_JP, 1)), ["main>backup2:down"]);
});

test("three: from the second backup it climbs back in order, each after its 15 minutes", () => {
  const { p, run } = rig3();
  run(DEAD, DEAD, OK_JP, 20);
  assert.equal(p.active, "backup2");
  assert.deepEqual(run(DEAD, OK_JP, OK_JP, 90), []);
  assert.deepEqual(path3(run(DEAD, OK_JP, OK_JP, 2)), ["backup2>backup:recovered"]);
  assert.deepEqual(run(OK_LK, OK_JP, OK_JP, 90), []);
  assert.deepEqual(path3(run(OK_LK, OK_JP, OK_JP, 2)), ["backup>main:recovered"]);

  const both = rig3(); // both return together: straight to the main, one switch
  both.run(DEAD, DEAD, OK_JP, 20);
  assert.deepEqual(path3(both.run(OK_LK, OK_JP, OK_JP, 100)), ["backup2>main:recovered"]);
});

test("three: an unstable first backup also has to prove itself for longer", () => {
  const { p, run } = rig3();
  run(DEAD, OK_JP, OK_JP, 20);
  run(DEAD, DEAD, OK_JP, 20);
  assert.equal(p.holdMs("backup") / MIN, 15);
  run(DEAD, OK_JP, OK_JP, 95);
  assert.equal(p.active, "backup");
  run(DEAD, DEAD, OK_JP, 20);
  assert.equal(p.holdMs("backup") / MIN, 30);
  assert.equal(p.holdMs("main") / MIN, 15, "each egress is judged on its own failures");
  const again = createPolicy({ saved: JSON.parse(JSON.stringify(p.snapshot())), roles: THREE, now: () => p.snapshot().since });
  assert.deepEqual([again.active, again.holdMs("backup") / MIN], ["backup2", 30], "a restart remembers");
});

test("three: adding the M1 above the phone keeps the farm where it is", () => {
  const old = { main: "Pi", backup: "phone" };
  const onPi = adoptRoles({ active: "main", epoch: 6, leftMain: [5], names: old }, THREE_NAMES);
  assert.deepEqual([onPi.active, onPi.epoch], ["main", 6]);
  // Had the phone been live, it stays live, now as the second backup.
  const onPhone = adoptRoles({ active: "backup", epoch: 7, leftMain: [5], names: old }, THREE_NAMES);
  assert.deepEqual([onPhone.active, onPhone.epoch], ["backup2", 7]);
  // Taking the live one out again is a real switch.
  const gone = adoptRoles({ active: "backup", epoch: 7, names: THREE_NAMES }, old);
  assert.deepEqual([gone.active, gone.epoch], ["main", 8]);
  const back = adoptRoles({ active: "backup2", epoch: 9, names: THREE_NAMES }, old);
  assert.deepEqual([back.active, back.epoch], ["backup", 9]);
  const same = { active: "backup2", epoch: 9, leftBackup: [1], names: THREE_NAMES };
  assert.equal(adoptRoles(same, { ...THREE_NAMES }), same);
});

test("three: the messages name the right device at every step", async () => {
  const { p, run, now } = rig3();
  const sent = [];
  const alerts = createAlerts({ names: THREE_NAMES, now, send: async (t) => (sent.push(t), true) });
  const tell = (m) => alerts.pass(p.snapshot(), m);
  const step = async (a, b, c, checks) => {
    const jobs = [];
    // each pass is planned at its own moment, as in the service
    for (let i = 0; i < checks; i++) (run(a, b, c, 1, (m) => jobs.push(tell(m))), await jobs.at(-1));
  };
  await step(DEAD, OK_JP, OK_JP, 20);
  assert.match(sent[0], /switched to the backup \(M1\)[^]*The Pi stopped working \(timeout\)[^]*through the M1/);
  await step(DEAD, DEAD, OK_JP, 20);
  assert.match(sent[1], /switched to the second backup \(phone\)[^]*The M1 stopped working[^]*once the Pi/);
  await step(DEAD, OK_JP, OK_JP, 95);
  assert.match(sent[2], /moved from the phone to the M1/);
  await step(OK_LK, OK_JP, OK_JP, 95);
  assert.match(sent[3], /back on the Pi[^]*The M1 is on standby/);
  assert.equal(sent.length, 4);
  await step(OK_LK, DEAD, OK_JP, 185);
  assert.match(sent[4], /the backup \(M1\) has been down for 30 min[^]*fine on the Pi, and the phone can still take over/);
  await step(OK_LK, OK_JP, OK_JP, 1);
  assert.match(sent[5], /the backup \(M1\) is ready again/);
  await step(DEAD, DEAD, DEAD, 20);
  assert.match(sent[6], /ALL 3 are down[^]*Pi: timeout\nM1: timeout\nphone: timeout/);
  assert.equal(sent.length, 7);
});

// ---- the pipe -------------------------------------------------------------

async function echoServer(tag) {
  const socks = new Set();
  const server = net.createServer((s) => {
    socks.add(s);
    s.on("error", () => {});
    s.write(tag);
    s.pipe(s);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => (socks.forEach((s) => s.destroy()), new Promise((r) => server.close(r))) };
}
const open = (port) => {
  const s = net.connect(port, "127.0.0.1");
  s.on("error", () => {});
  return s;
};
const firstData = (s) => new Promise((r) => s.once("data", (d) => r(d.toString())));
const closed = (s) => new Promise((r) => (s.destroyed ? r() : s.once("close", r)));

test("forwarder: a switch cuts what is open, and new connections use the other egress", async () => {
  const a = await echoServer("A");
  const b = await echoServer("B");
  let live = a.port;
  const f = createForwarder({ portOf: () => live });
  const port = await f.listen(0);
  const s1 = open(port);
  assert.equal(await firstData(s1), "A");
  assert.equal(f.open(), 1);
  live = b.port;
  const gone = closed(s1);
  assert.equal(f.cutAll(), 1);
  await gone;
  const s2 = open(port);
  assert.equal(await firstData(s2), "B");
  s2.destroy();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(f.open(), 0, "closed connections are forgotten");
  await f.close();
  await a.close();
  await b.close();
});

test("forwarder: a dead egress refuses, it never goes anywhere else", async () => {
  const gone = await echoServer("x");
  await gone.close();
  const f = createForwarder({ portOf: () => gone.port });
  const port = await f.listen(0);
  const s = open(port);
  let got = 0;
  s.on("data", (d) => (got += d.length));
  await closed(s);
  assert.equal(got, 0);
  await f.close();
});

test("forwarder: a large answer to a slow reader arrives whole when the far side hangs up", async () => {
  const size = 8 * 1024 * 1024;
  const server = net.createServer((s) => {
    s.on("error", () => {});
    s.end(Buffer.alloc(size, 7));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const f = createForwarder({ portOf: () => server.address().port });
  const s = open(await f.listen(0));
  let got = 0;
  s.on("data", (d) => {
    got += d.length;
    s.pause();
    setTimeout(() => s.resume(), 1);
  });
  await closed(s);
  assert.equal(got, size);
  await f.close();
  await new Promise((r) => server.close(r));
});

test("check: a frozen tunnel is called dead at the deadline, not 30 s later", async () => {
  const held = [];
  const frozen = net.createServer((s) => (held.push(s), s.on("error", () => {})));
  await new Promise((r) => frozen.listen(0, "127.0.0.1", r));
  const t = Date.now();
  const r = await check({ port: frozen.address().port, countries: ["JP"] }, { timeoutMs: 150 });
  assert.deepEqual([r.ok, r.error], [false, "timeout"]);
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
  held.forEach((s) => s.destroy());
  await new Promise((r) => frozen.close(r));
  const gone = await check({ port: frozen.address()?.port || 1, countries: [] }, { timeoutMs: 150 });
  assert.equal(gone.ok, false);
});

// ---- what the farm sees ---------------------------------------------------

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "soop-switch-")), "state.json");

test("epoch reader: follows the file, keeps the last answer over a hiccup, off without a file", () => {
  let t = 0;
  const file = tmpFile();
  const epoch = createEpochReader({ file, now: () => t });
  assert.equal(epoch(), null);
  writeState(file, { epoch: 4 });
  t += 1000;
  assert.equal(epoch(), 4);
  fs.writeFileSync(file, "{ broken");
  t += 1000;
  assert.equal(epoch(), 4);
  fs.unlinkSync(file);
  t += 1000;
  assert.equal(epoch(), 4);
  writeState(file, { epoch: 5 });
  t += 1000;
  assert.equal(epoch(), 5);
  assert.equal(readState(file).epoch, 5);
  assert.equal(createEpochReader({ file: "" })(), null);
});

test("geo: a switch makes the farm ask SOOP for the country again, long before the 30 minutes", async () => {
  let e = 1;
  let cc = "JP";
  let lookups = 0;
  const geo = createGeoResolver({ env: {}, epoch: () => e });
  const ask = async () => ((lookups += 1), cc);
  assert.equal((await geo.get(ask)).cc, "JP");
  assert.equal((await geo.get(ask)).cc, "JP");
  assert.equal(lookups, 1);
  cc = "LK";
  e = 2;
  assert.deepEqual(await geo.get(ask), { cc: "LK", joinCc: "144", geoRc: "13" });
  assert.equal(lookups, 2);
  await geo.get(ask);
  assert.equal(lookups, 2, "and then remembers it as before");
});

test("geo: an answer that was on its way during a switch is not remembered", async () => {
  let e = 1;
  const geo = createGeoResolver({ env: {}, epoch: () => e });
  let release;
  const slow = geo.get(() => new Promise((r) => (release = r)));
  await new Promise((r) => setImmediate(r));
  e = 2;
  release("JP");
  await slow;
  assert.equal((await geo.get(async () => "LK")).cc, "LK");
});

// ---- messages -------------------------------------------------------------

test("alerts: one message per change, retried until delivered", async () => {
  const { p, run, now } = rig();
  const sent = [];
  let up = false;
  const alerts = createAlerts({ names: { main: "phone", backup: "Pi" }, now, send: async (t) => (up ? (sent.push(t), true) : false) });
  run(OK_JP, OK_LK, 3);
  const [moved] = run(DEAD, OK_LK, 10);
  await alerts.pass(p.snapshot(), moved);
  assert.equal(sent.length, 0);
  assert.equal(alerts.snapshot().queue.length, 1, "kept while Telegram is unreachable");
  up = true;
  await alerts.pass(p.snapshot());
  await alerts.pass(p.snapshot());
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^SOOP connection: switched to the backup \(Pi\)/);
  const [back] = run(OK_JP, OK_LK, 50);
  await alerts.pass(p.snapshot(), back);
  assert.match(sent[1], /^SOOP connection: back on the phone/);
  assert.equal(sent.length, 2);
});

test("alerts: both down is reported once an hour and closed when one returns", async () => {
  const { p, run, now } = rig();
  const sent = [];
  const alerts = createAlerts({ names: { main: "phone", backup: "Pi" }, now, send: async (t) => (sent.push(t), true) });
  for (let i = 0; i < 8; i++) (run(DEAD, DEAD, 1), await alerts.pass(p.snapshot()));
  assert.equal(sent.length, 0, "not before three minutes");
  for (let i = 0; i < 100; i++) (run(DEAD, DEAD, 1), await alerts.pass(p.snapshot()));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /BOTH are down/);
  for (let i = 0; i < 90; i++) (run(DEAD, DEAD, 1), await alerts.pass(p.snapshot()));
  assert.equal(sent.length, 2, "a reminder after an hour");
  run(OK_JP, DEAD, 1);
  await alerts.pass(p.snapshot());
  assert.match(sent[2], /working again through the phone/);
});

test("alerts: a backup that is only restarting stays quiet, a lasting outage does not", async () => {
  const { p, run, now } = rig();
  const sent = [];
  const alerts = createAlerts({ names: { main: "phone", backup: "Pi" }, now, send: async (t) => (sent.push(t), true) });
  for (let i = 0; i < 80; i++) (run(OK_JP, DEAD, 1), await alerts.pass(p.snapshot()));
  assert.equal(sent.length, 0);
  for (let i = 0; i < 20; i++) (run(OK_JP, DEAD, 1), await alerts.pass(p.snapshot()));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /the backup \(Pi\) has been down/);
  run(OK_JP, OK_LK, 1);
  await alerts.pass(p.snapshot());
  assert.match(sent[1], /ready again/);
});

test("alerts of the overflow switcher: silent for a blip and for its spares, one message for a lasting outage", async () => {
  let t = 0;
  const sent = [];
  const alerts = createAlerts({ names: { main: "MacBook", backup: "phone", backup2: "Pi" }, overflow: true, now: () => t, send: async (x) => (sent.push(x), true) });
  const ok = { ok: true, failingSince: null };
  let downAt = 0;
  const dead = () => ({ ok: false, failingSince: downAt, error: "timeout" });
  const snap = (active, main = ok, backup = ok, backup2 = ok) => ({ active, health: { main, backup, backup2 } });

  await alerts.pass(snap("backup", dead()), { from: "main", to: "backup", why: "down" });
  await alerts.pass(snap("main"), { from: "backup", to: "main", why: "recovered" });
  t += 60 * MIN;
  await alerts.pass(snap("main", ok, dead(), dead()));
  assert.deepEqual(sent, [], "the first switcher reports the devices");

  downAt = t;
  t += 29 * MIN;
  await alerts.pass(snap("backup", dead()));
  assert.equal(sent.length, 0);
  t += 2 * MIN;
  for (let i = 0; i < 5; i++) await alerts.pass(snap("backup", dead()));
  assert.deepEqual(sent, ["SOOP connection: the MacBook has not been able to carry the extra accounts for 31 min (timeout).\nThey farm through the phone until it is back."]);
  t += 25 * 60 * MIN;
  await alerts.pass(snap("backup", dead(), dead(), dead()));
  assert.match(sent[1], /They farm with all the others until it is back\.$/);

  await alerts.pass(snap("backup"));
  assert.equal(sent.length, 2, "works again, but the accounts are not back on it yet");
  await alerts.pass(snap("main"), { from: "backup", to: "main", why: "recovered" });
  await alerts.pass(snap("main"));
  assert.deepEqual(sent.slice(2), ["SOOP connection: the MacBook carries the extra accounts again."]);
});
