const test = require('node:test');
const assert = require('node:assert/strict');
const {target, publicJob, equalToken, report, enqueue, claim} = require('../tools/league-signup/cloud-jobs.cjs');

test('queue target must match configured country, and never auto-accepts signup', () => {
  assert.deepEqual(target({requestedServer: 'EUW1', requestedCountry: 'FR', autoSubmit: true}), {requestedServer: 'EUW1', requestedCountry: 'FR', autoSubmit: false});
  assert.throws(() => target({requestedServer: 'JP1', requestedCountry: 'FR'}));
  assert.throws(() => target({requestedServer: 'unknown', requestedCountry: 'FR'}));
});
test('admin job projection excludes private worker lease', () => {
  const row = {_id: '123', leaseToken: 'secret', state: 'queued'};
  assert.equal(publicJob(row).leaseToken, undefined);
  assert.equal(publicJob(row, true).leaseToken, 'secret');
  assert.equal(equalToken('0'.repeat(64), '0'.repeat(64)), true);
  assert.equal(equalToken('0'.repeat(63), '0'.repeat(64)), false);
  assert.equal(equalToken('0'.repeat(64), '1'.repeat(64)), false);
});
test('active worker index coexists with an older plain worker index', () => {
  const Model = require('../models/LeagueSignupJob');
  const index = Model.schema.indexes().find(([keys, options]) => keys.workerId === 1 && options.unique);
  assert.equal(index[1].name, 'active_worker_unique');
  assert.deepEqual(index[1].partialFilterExpression, {state: {$in: ['running', 'waiting-for-user']}});
});
function query(row) { return {select() { return this; }, async lean() { return row; }}; }
function fixture() {
  let row = {_id: 'a'.repeat(24), requestKey: 'request-1', requestedServer: 'EUW1', requestedCountry: 'FR', state: 'running', workerId: 'worker-1', leaseToken: 'a'.repeat(64), localId: ''};
  const calls = [];
  return {calls, get row() {return row;}, set row(next) {row = next;},
    Job: {
      findById() { return query(row); },
      findOne() {return query(row);},
      async updateOne(filter, update) { calls.push({filter, update}); },
      findOneAndUpdate(filter, update) {calls.push({filter, update}); row = {...row, ...update.$set}; return query(row);},
    }, Account: {async exists() {return false;}},
  };
}
test('claim returns same durable lease instead of allocating another identity', async () => {
  const f = fixture();
  const out = await claim({...f, input: {workerId: 'worker-1'}});
  assert.equal(out.job.leaseToken, f.row.leaseToken);
  assert.equal(f.calls.length, 0);
});
test('concurrent winning claim is returned after a losing empty update', async () => {
  const f = fixture();
  let reads = 0;
  f.Job.findOne = () => query(++reads === 1 ? null : f.row);
  f.Job.findOneAndUpdate = () => query(null);
  const result = await claim({...f, input: {workerId: 'worker-1'}});
  assert.equal(result.job.id, f.row._id);
  assert.equal(result.job.leaseToken, f.row.leaseToken);
  assert.equal(reads, 2);
});
test('same request key cannot be reused for a different region', async () => {
  const f = fixture();
  await assert.rejects(enqueue({...f, input: {requestKey: 'request-1', requestedServer: 'JP1', requestedCountry: 'JP'}}), /mismatch/);
});
test('all producers honor the bounded queue slot index', async () => {
  const f = fixture();
  let attempted = 0;
  f.Job.findOne = () => query(null);
  f.Job.updateOne = async (filter, update) => { assert.equal(update.$setOnInsert.queueSlot, attempted++); throw Object.assign(Error('slot occupied'), {code: 11000}); };
  await assert.rejects(enqueue({...f, input: {requestKey: 'request-full', requestedServer: 'EUW1', requestedCountry: 'FR'}}), /at most 20/);
  assert.equal(attempted, 20);
});
test('foreign lease and identity changes never modify a job', async () => {
  const f = fixture();
  const input = {jobId: f.row._id, workerId: f.row.workerId, leaseToken: 'b'.repeat(64), state: 'running'};
  await assert.rejects(report({...f, input}), /lease mismatch/);
  f.row = {...f.row, localId: 'identity-1'};
  input.leaseToken = f.row.leaseToken; input.localId = 'identity-2';
  await assert.rejects(report({...f, input}), /identity mismatch/);
  assert.equal(f.calls.length, 0);
});
test('completion requires same identity and target to exist in completed cloud stock', async () => {
  const f = fixture();
  const input = {jobId: f.row._id, workerId: f.row.workerId, leaseToken: f.row.leaseToken, localId: 'identity-1', state: 'completed'};
  await assert.rejects(report({...f, input}), /cloud import/);
  assert.equal(f.calls.length, 0);
  f.Account.exists = async filter => {assert.deepEqual(filter, {localId: 'identity-1', stage: {$in: ['stock', 'listing', 'listed', 'sold']}, signedUpAt: {$ne: null}, requestedServer: 'EUW1', requestedCountry: 'FR'}); return true;};
  const out = await report({...f, input});
  assert.equal(out.job.state, 'completed');
  await assert.rejects(report({...f, input: {...input, state: 'running'}}), /final/);
});
test('remote diagnostics store only fixed codes; secrets cannot enter logs', async () => {
  const f = fixture();
  const input = {jobId: f.row._id, workerId: f.row.workerId, leaseToken: f.row.leaseToken, state: 'waiting-for-user', message: 'password=do-not-store'};
  const out = await report({...f, input});
  assert.equal(out.job.message, 'resume-required');
  assert.equal(JSON.stringify(f.calls).includes('do-not-store'), false);
});
