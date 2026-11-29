const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {EventEmitter} = require('events');
const {LocalVault} = require('../tools/epic-signup/local-vault.cjs');
const {DurableQueue} = require('../tools/league-signup/queue.cjs');
const {CloudJobs, createJobsRpc} = require('../tools/league-signup/cloud-jobs-client.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'league-queue-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  let time = Date.parse('2026-11-29T20:00:00Z');
  const vault = new LocalVault(directory), queue = new DurableQueue(vault, {now: () => time});
  return {directory, vault, queue, now: () => time, advance(ms) {time += ms;}};
}
const targets = [{requestedServer: 'EUW1', requestedCountry: 'FR'}, {requestedServer: 'JP1', requestedCountry: 'JP'}];

test('queue persistence keeps one claim and waits for an interrupted identity after restart', t => {
  const f = fixture(t); f.queue.enqueue({targets, autoSubmit: true, requestKey: 'restart-fixture'});
  const workerId = f.vault.data.workerId;
  const claim = f.queue.poll({busy: false});
  assert.equal(f.queue.poll({busy: false}), null);
  const session = {id: 'original-identity', username: 'Fixture', status: 'reserved', stage: 'verification', ...targets[0]};
  f.queue.bind(claim.taskId, claim.leaseToken, session); f.vault.data.sessions.push(session); f.vault.save();
  const restarted = new DurableQueue(new LocalVault(f.directory), {now: f.now});
  assert.equal(restarted.vault.data.workerId, workerId);
  assert.equal(restarted.poll({busy: false}), null);
  assert.equal(restarted.current().state, 'waiting-for-user');
  assert.equal(restarted.current().sessionId, session.id);
  assert.equal(restarted.tasks[1].state, 'queued');
  assert.equal(fs.readFileSync(path.join(f.directory, 'accounts.vault'), 'utf8').includes(claim.leaseToken), false);
  assert.equal(JSON.stringify(restarted.publicState()).includes(claim.leaseToken), false);
});

test('queue never repeats an abandoned launch and a stopped queue survives restart', t => {
  const f = fixture(t); f.queue.enqueue({targets, requestKey: 'abandoned-fixture'});
  assert.ok(f.queue.poll({busy: false})); f.advance(61000);
  assert.equal(f.queue.poll({busy: false}), null);
  assert.equal(f.queue.tasks[0].state, 'failed'); assert.equal(f.queue.vault.data.queuePaused, true);
  const restarted = new DurableQueue(new LocalVault(f.directory), {now: f.now});
  assert.equal(restarted.poll({busy: false}), null);
  restarted.continue(); assert.equal(restarted.poll({busy: false}).requestedServer, 'JP1');
});

test('challenge and mail failures block later tasks and completion requires the same durable saved identity', t => {
  const f = fixture(t); f.queue.enqueue({targets, autoSubmit: true, requestKey: 'completion-fixture'});
  const claim = f.queue.poll({busy: false});
  const session = {id: 'same-identity', username: 'Fixture', status: 'reserved', stage: 'challenge', ...targets[0]};
  f.queue.bind(claim.taskId, claim.leaseToken, session); f.vault.data.sessions.push(session);
  assert.equal(f.queue.poll({busy: true}), null); assert.equal(f.queue.current().state, 'waiting-for-user');
  session.stage = 'verification'; session.verificationCheck = {state: 'read-error'};
  assert.equal(f.queue.poll({busy: true}), null);
  session.status = 'created'; session.completedAt = new Date(f.now()).toISOString();
  f.queue.complete(session); assert.equal(f.queue.current().state, 'waiting-for-user');
  f.vault.data.accounts.push({...session, username: 'Different'});
  f.queue.complete(session); assert.equal(f.queue.current().state, 'waiting-for-user');
  f.vault.data.accounts[0].username = session.username; session.mailPending = true;
  f.queue.complete(session); assert.equal(f.queue.current().state, 'waiting-for-user');
  session.mailPending = false; f.queue.complete(session);
  assert.equal(f.queue.tasks[0].state, 'completed');
  assert.equal(f.queue.poll({busy: false}).requestedServer, 'JP1');
});

test('cloud job protocol retains waiting work and never automatically starts an existing identity', async t => {
  const f = fixture(t), calls = [];
  const job = {id: '0123456789abcdef01234567', ...targets[0], autoSubmit: false,
    state: 'waiting-for-user', localId: 'preserved-identity', leaseToken: 'a'.repeat(64)};
  const cloud = new CloudJobs({queue: f.queue, rpc: async input => {
    assert.equal(input.version, 1); calls.push(input);
    return input.action === 'claim' ? {success: true, job} : {success: true, job: {id: job.id, state: input.state}};
  }});
  await cloud.runDue(); assert.equal(f.queue.current().state, 'waiting-for-user');
  assert.equal(f.queue.current().sessionId, job.localId);
  // A missing local identity must not be replaced by allocating another one.
  assert.equal(f.queue.poll({busy: false}), null);
  assert.equal(f.queue.current().state, 'waiting-for-user');
  await cloud.runDue();
  assert.equal(calls.filter(call => call.action === 'claim').length, 1);
  assert.equal(calls.at(-1).message, 'resume-required');
  assert.equal(JSON.stringify(f.queue.publicState()).includes(job.leaseToken), false);
});

test('cloud report acknowledgement cannot swallow a newer local state revision', async t => {
  const f = fixture(t), remote = {id: '0123456789abcdef01234567', leaseToken: 'a'.repeat(64)};
  const [task] = f.queue.enqueue({targets: [targets[0]], requestKey: 'cloud:revision-fixture', remote});
  f.queue.mark(task, 'running');
  let resolve, entered;
  const waiting = new Promise(done => {entered = done;});
  const cloud = new CloudJobs({queue: f.queue, rpc: async input => {entered(); return new Promise(done => {resolve = () => done({success: true, job: {id: remote.id, state: input.state}});});}});
  const pending = cloud.runDue(); await waiting;
  const previous = task.revision; f.queue.mark(task, 'waiting-for-user', 'Direct action needed'); resolve(); await pending;
  assert.equal(task.reportedRevision, previous); assert.notEqual(task.reportedRevision, task.revision);
});

test('SSH jobs transport always adds protocol version and keeps the lease on stdin', async () => {
  let args, payload;
  const rpc = createJobsRpc({host: 'fixture@example.test', remoteRoot: '/srv/fixture', spawnProcess: (_command, values) => {
    args = values; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdin = new EventEmitter(); child.stdin.end = text => {payload = JSON.parse(text); queueMicrotask(() => {
      child.stdout.emit('data', JSON.stringify({success: true, job: null})); child.emit('close', 0);
    });}; return child;
  }});
  await rpc({action: 'report', leaseToken: 'private-fixture'});
  assert.equal(payload.version, 1); assert.equal(payload.leaseToken, 'private-fixture');
  assert.equal(args.join(' ').includes('private-fixture'), false);
});
