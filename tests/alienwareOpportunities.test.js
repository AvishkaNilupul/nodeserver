const test = require('node:test');
const assert = require('node:assert/strict');
process.env.CRED_SECRET = 'opportunity-fixture-only';
const core = require('../utils/alienwareDashboard');
function payload() {
  const stamp = new Date().toISOString();
  return { version: 1, account: 'Owner', phoneReportedAt: stamp, keys: [], snapshot: { account: 'Owner',
    opportunities: { status: 'checked', checkedAt: stamp, token: 'private-session', items: [{
      id: 'steam:cs2', kind: 'steam', path: '/steam/quests/choose-own-1', title: 'Choose Your Own Game',
      status: 'requires_playtime', note: 'Requires game ownership and playtime', rewardArp: 15, cookie: 'private-cookie' }] } } };
}
test('opportunities survive ingestion without auth fields', () => {
  const input = core.validatePayload(payload(), ['Owner']);
  assert.equal(input.snapshot.opportunities.items[0].rewardArp, 15);
  assert.equal(JSON.stringify(input).includes('private-'), false);
  const view = core.publicAccount(core.mergeAccount(null, input));
  assert.equal(view.snapshot.opportunities.items[0].status, 'requires_playtime');
  assert.equal(view.keys.length, 0);
});
test('new opportunity snapshots preserve shop holds and assigned keys', () => {
  const first = core.mergeAccount(null, core.validatePayload(payload(), ['Owner']));
  first.withheldHashes = ['held-fixture-hash'];
  first.keys = [{ giveawayId: '123', title: 'Retained assignment', codeHash: 'existing', codeEncrypted: 'existing-ciphertext', unusedConfirmedAt: new Date() }];
  const next = core.mergeAccount(first, core.validatePayload(payload(), ['Owner']));
  assert.equal(Object.hasOwn(next, 'withheldHashes'), false);
  assert.deepEqual({ ...first, ...next }.withheldHashes, first.withheldHashes);
  assert.deepEqual(next.keys, first.keys);
});
test('opportunities reject external, credential and spending links', () => {
  for (const path of ['https://evil.test/quests/1', '//evil.test', 'javascript:alert(1)', '/marketplace/buy/1',
    '/account/oauth/disconnect/twitch', '/quests/1?token=private', '/ucf/show/1/../../logout']) {
    const body = payload(); body.snapshot.opportunities.items[0].path = path;
    assert.throws(() => core.validatePayload(body, ['Owner']), undefined, path);
  }
});
test('invalid opportunity sizes, duplicates and earning states are rejected', () => {
  for (const change of [
    b => { b.snapshot.opportunities.items.push(b.snapshot.opportunities.items[0]); },
    b => { b.snapshot.opportunities.items[0].status = 'reward_earned'; },
    b => { b.snapshot.opportunities.items[0].rewardArp = -1; },
    b => { b.snapshot.opportunities.items[0].rewardArp = 1000000; },
    b => { b.snapshot.opportunities.checkedAt = 'bad-date'; },
    b => { b.snapshot.opportunities.items = new Array(41).fill(b.snapshot.opportunities.items[0]); },
  ]) { const body = payload(); change(body); assert.throws(() => core.validatePayload(body, ['Owner'])); }
});
