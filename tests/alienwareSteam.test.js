'use strict';
process.env.CRED_SECRET = 'alienware-steam-test-fixture-only';
const test = require('node:test'), assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createService } = require('../utils/alienwareSteam');
const box = require('../utils/secretBox');
const Binding = require('../models/AlienwareSteamBinding'), Account = require('../models/SteamAccount');
const Boost = require('../models/SteamBoost'), Listing = require('../models/SteamListing');
const G2g = require('../models/SteamG2gUnit'), Sale = require('../models/SteamSale'), Mail = require('../models/BuyerMailSession');
let db, clock, service, account, row;
const worker = { account: 'OwnerOne', gen: 1, workerId: 'worker-one' };
test.before(async () => { db = await MongoMemoryServer.create(); await mongoose.connect(db.getUri()); await Binding.init(); });
test.after(async () => { await mongoose.disconnect(); await db.stop(); });
test.beforeEach(async () => {
  for (const M of [Binding, Account, Boost, Listing, G2g, Sale, Mail]) await M.deleteMany({});
  clock = Date.parse('2026-12-23T10:00:00Z'); service = createService({ now: () => clock });
  account = await Account.create({ localId: 'fixture-local-id', accountName: 'fixture-steam', stage: 'problem',
    password: box.encrypt('test-password'), email: box.encrypt('fixture@example.test'), notes: 'Personal hold fixture-hold' });
  row = await Binding.create({ account: 'OwnerOne', steamAccountId: account._id, steamID: '76561198000000000',
    holdTag: 'fixture-hold', refreshToken: box.encrypt('fixture-token-that-is-not-real'), enabled: true });
});
const submit = (over={}) => service.submit({ account: 'OwnerOne', steamID: '76561198000000000',
  kind: 'play', apps: [730], minutes: 61, key: 'weekly:fixture:730', ...over });
async function claim() { const state = await submit(); return service.claim({ ...worker, commandId: state.command.id }); }
test('a command is idempotent and competing submissions cannot replace it', async () => {
  const [a, b] = await Promise.allSettled([submit(), submit({ key: 'another-command' })]);
  assert.equal([a,b].filter(x => x.status === 'fulfilled').length, 1);
  const current = await service.phoneStatus('OwnerOne');
  assert.equal((await submit({ key: current.command.key })).command.id, current.command.id);
  assert(!JSON.stringify(current).includes('fixture-token')); assert(!JSON.stringify(current).includes('holdTag'));
});
test('credential leases are exclusive and stale reports and custody changes revoke access', async () => {
  const lease = await claim(), commandId = lease.command.id;
  assert.equal(lease.login.refreshToken, 'fixture-token-that-is-not-real'); assert.equal(lease.login.password, '');
  await assert.rejects(service.claim({ ...worker, workerId: 'worker-two', commandId }), /another worker/);
  await assert.rejects(service.report({ ...worker, gen: 2, commandId, phase: 'playing' }), /Stale/);
  await Account.updateOne({ _id: account._id }, { $set: { stage: 'sold' } });
  assert.equal((await service.assignments()).accounts.length, 0);
  await assert.rejects(service.report({ ...worker, commandId, phase: 'playing' }), /hold/);
  await assert.rejects(service.token({ ...worker, commandId, refreshToken: 'another-fake-login-token' }), /hold/);
});
test('expired interrupted sessions are not automatically replayed', async () => {
  const lease = await claim(), commandId = lease.command.id;
  await service.report({ ...worker, commandId, phase: 'playing' }); clock += 5 * 60000;
  await assert.rejects(service.claim({ ...worker, workerId: 'new-worker', commandId }), /Interrupted/);
  assert.equal((await service.phoneStatus('OwnerOne')).lastError, 'worker_interrupted');
});
test('completed commands remain idempotent and inventory/results cannot carry secrets', async () => {
  const lease = await claim(), commandId = lease.command.id;
  const game = { appId: 730, name: 'Fixture', minutes: 100, licensed: true, token: 'must-not-escape' };
  await service.report({ ...worker, commandId, phase: 'completed', inventory: [game],
    result: { before: [game], after: [{...game, minutes:161}], password:'must-not-escape' } });
  const same = await submit(); assert.equal(same.phase, 'completed');
  assert(!JSON.stringify(same).includes('must-not-escape'));
  const next = await submit({ key: 'next', kind: 'inventory', apps: [] });
  assert.equal(next.recent[0].phase, 'completed'); assert.notEqual(next.command.id, commandId);
  await assert.rejects(service.report({ ...worker, commandId, phase: 'playing' }), /Stale/);
});
for (const conflict of ['boost', 'listing', 'g2g', 'sale', 'mail']) {
  test('refuses the personal account when it has a conflicting '+conflict, async () => {
    const id = account._id;
    if (conflict === 'boost') await Boost.create({ steamAccountId:id, state:'boosting' });
    if (conflict === 'listing') await Listing.create({ accounts:[{steamAccountId:id,state:'listed'}] });
    if (conflict === 'g2g') await G2g.create({steamAccountId:id,offerId:'fixture',state:'sold'});
    if (conflict === 'sale') await Sale.create({orderId:'fixture',accounts:[{steamAccountId:id}]});
    if (conflict === 'mail') await Mail.create({kind:'steam',steamAccountId:id,inboxAddress:'fixture@example.test',
      passwordHash:'fixture',expiresAt:new Date(clock+60000)});
    await assert.rejects(submit(), /another owner|reservation/);
  });
}
test('refuses wrong identities, invalid game sets and unbounded sessions', async () => {
  await assert.rejects(submit({steamID:'76561198000000001'}),/identity/);
  await assert.rejects(submit({minutes:0}),/duration/);
  await assert.rejects(submit({minutes:122}),/duration/);
  await assert.rejects(submit({apps:[730,730]}),/selection/);
  await assert.rejects(submit({kind:'purchase'}),/command/);
});

test('expired worker leases become failed assignments without replay',async()=>{
 await claim();clock+=5*60000;
 assert.deepEqual((await service.assignments()).accounts,[]);
 const status=await service.phoneStatus('OwnerOne');assert.equal(status.phase,'failed');
 assert.equal(status.lastError,'worker_interrupted');
});

test('initial connecting heartbeat accepts an empty result before Steam login',async()=>{
 const lease=await claim();
 const response=await service.report({...worker,commandId:lease.command.id,phase:'connecting',result:{}});
 assert.equal(response.phase,'connecting');
});
