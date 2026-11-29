const crypto = require('crypto');
const {serverOf, cleanCountry} = require('./regions.cjs');

function identifier(value, name, max = 100) {
  if (typeof value !== 'string' || !new RegExp('^[a-z0-9_-]{6,' + max + '}$', 'i').test(value)) throw Error('Invalid ' + name);
  return value;
}
function target(input) {
  const server = serverOf(input.requestedServer);
  const country = cleanCountry(input.requestedCountry);
  if (server.country !== country) throw Error('Country does not match requested server');
  return {requestedServer: server.code, requestedCountry: country, autoSubmit: false};
}
function publicJob(row, includeLease = false) {
  if (!row) return null;
  const result = {
    id: String(row._id), requestKey: row.requestKey,
    requestedServer: row.requestedServer, requestedCountry: row.requestedCountry,
    autoSubmit: false, state: row.state, workerId: row.workerId || '', localId: row.localId || '',
    message: row.message || '', createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
  if (includeLease) result.leaseToken = row.leaseToken;
  return result;
}
async function enqueue({Job, input}) {
  const requestKey = identifier(input.requestKey, 'request key');
  const desired = target(input);
  let row = await Job.findOne({requestKey}).lean();
  // The unique partial slot index bounds active work across every producer,
  // including concurrent HTTP requests and the SSH command-line interface.
  for (let queueSlot = 0; !row && queueSlot < 20; queueSlot++) {
    try {
      await Job.updateOne({requestKey}, {$setOnInsert: {requestKey, ...desired, state: 'queued', queueSlot}}, {upsert: true});
    } catch (error) { if (error.code !== 11000) throw error; }
    row = await Job.findOne({requestKey}).lean();
  }
  if (!row) throw Error('Queue at most 20 accounts');
  if (row.requestedServer !== desired.requestedServer || row.requestedCountry !== desired.requestedCountry) throw Error('Request key target mismatch');
  return {success: true, job: publicJob(row)};
}
async function claim({Job, input, now = () => new Date(), token = () => crypto.randomBytes(32).toString('hex')}) {
  const workerId = identifier(input.workerId, 'worker');
  let row = await Job.findOne({workerId, state: {$in: ['running', 'waiting-for-user']}}).select('+leaseToken').lean();
  if (!row) {
    try {
      row = await Job.findOneAndUpdate({state: 'queued'}, {$set: {
        state: 'running', workerId, leaseToken: token(), claimedAt: now(), message: '',
      }}, {sort: {createdAt: 1, _id: 1}, returnDocument: 'after'}).select('+leaseToken').lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      row = await Job.findOne({workerId, state: {$in: ['running', 'waiting-for-user']}}).select('+leaseToken').lean();
    }
  }
  // A concurrent call from this worker can claim the only queued row between
  // our initial read and update. Return its lease, rather than a false idle.
  if (!row) row = await Job.findOne({workerId, state: {$in: ['running', 'waiting-for-user']}}).select('+leaseToken').lean();
  return {success: true, job: publicJob(row, true)};
}
function equalToken(given, expected) {
  if (!/^[a-f0-9]{64}$/.test(given || '') || typeof expected !== 'string' || expected.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
async function report({Job, Account, input, now = () => new Date()}) {
  if (!/^[a-f0-9]{24}$/.test(input.jobId || '')) throw Error('Invalid job');
  const workerId = identifier(input.workerId, 'worker');
  if (!['running', 'waiting-for-user', 'failed', 'completed'].includes(input.state)) throw Error('Invalid job state');
  const row = await Job.findById(input.jobId).select('+leaseToken').lean();
  if (!row || row.workerId !== workerId || !equalToken(input.leaseToken, row.leaseToken)) throw Error('Job lease mismatch');
  const localId = input.localId ? identifier(input.localId, 'identity', 64) : row.localId || '';
  if (row.localId && localId !== row.localId) throw Error('Job identity mismatch');
  if (['completed', 'failed'].includes(row.state)) {
    if (input.state !== row.state || localId !== row.localId) throw Error('Job is final');
    return {success: true, job: publicJob(row)};
  }
  if (input.state === 'completed') {
    if (!localId || !await Account.exists({localId, stage: {$in: ['stock', 'listing', 'listed', 'sold']}, signedUpAt: {$ne: null}, requestedServer: row.requestedServer, requestedCountry: row.requestedCountry})) {
      throw Error('Completed identity has not reached verified cloud import');
    }
  }
  // Only fixed, non-sensitive diagnostic codes cross into the job ledger.
  const messages = new Set(['', 'signup-running', 'captcha-required', 'agreement-required', 'resume-required', 'mail-delayed', 'worker-error', 'signup-complete']);
  const message = messages.has(input.message) ? input.message : (input.state === 'failed' ? 'worker-error' : 'resume-required');
  const saved = await Job.findOneAndUpdate({_id: row._id, workerId, leaseToken: row.leaseToken, state: row.state, localId: row.localId || ''}, {$set: {
    state: input.state, localId, message,
    finishedAt: ['completed', 'failed'].includes(input.state) ? now() : null,
  }}, {returnDocument: 'after'}).lean();
  if (!saved) throw Error('Job changed; inspect before retry');
  return {success: true, job: publicJob(saved)};
}
async function dispatch({Job, Account, input}) {
  if (input?.version !== 1) throw Error('Invalid job protocol');
  if (input.action === 'enqueue') return enqueue({Job, input});
  if (input.action === 'claim') return claim({Job, input});
  if (input.action === 'report') return report({Job, Account, input});
  if (input.action === 'list') return {success: true, jobs: (await Job.find({}).sort({createdAt: -1}).limit(100).lean()).map(row => publicJob(row))};
  throw Error('Invalid job action');
}
if (require.main === module) {
  const mongoose = require('mongoose');
  (async () => {
    try {
      require('dotenv').config({quiet: true});
      let text = '';
      for await (const chunk of process.stdin) { text += chunk; if (Buffer.byteLength(text) > 8192) throw Error('Payload too large'); }
      const input = JSON.parse(text);
      await mongoose.connect(process.env.MONGO_URI, {serverSelectionTimeoutMS: 10000});
      const Job = require('../../models/LeagueSignupJob');
      await Job.init();
      console.log(JSON.stringify(await dispatch({Job, Account: require('../../models/LeagueAccount'), input})));
    } catch {
      console.log(JSON.stringify({success: false, message: 'League job operation failed'}));
      process.exitCode = 1;
    } finally { await mongoose.disconnect(); }
  })();
}
module.exports = {identifier, target, publicJob, enqueue, claim, equalToken, report, dispatch};
