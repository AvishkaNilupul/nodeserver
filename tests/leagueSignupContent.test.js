const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

test('reader RPC failure is reported safely and polling later recovers the same identity', async () => {
  let tick, now = 10000, reads = 0;
  const messages = [], warnings = [], observedCodes = [];
  const identity = {username: 'fixture', autoSubmit: true};
  const context = {
    window: {addEventListener() {}},
    document: {body: {}},
    Date: {now: () => now},
    setInterval: callback => {tick = callback;},
    console: {warn: (...values) => warnings.push(values)},
    LeagueSignupFlow: {
      createCaptchaReadiness: () => ({ready: () => true}),
      create: () => ({
        step: (currentIdentity, code) => {
          assert.equal(currentIdentity, identity);
          observedCodes.push(code);
          return {stage: 'verification'};
        },
      }),
    },
    chrome: {runtime: {sendMessage: async message => {
      messages.push(message);
      if (message.type === 'identity') return {ok: true, identity};
      if (message.type === 'stage') return {ok: true};
      assert.equal(message.type, 'verification');
      reads++;
      return reads === 1
        ? {ok: false, error: 'private-reader-response-fixture'}
        : {ok: true, code: '123456'};
    }}},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/content.js'), 'utf8'), context);
  await tick();
  assert.equal(reads, 1);
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify(warnings).includes('private-reader-response-fixture'));
  assert.ok(!JSON.stringify(warnings).includes('123456'));
  now = 17000;
  await tick();
  assert.equal(reads, 1);
  now = 18001;
  await tick();
  assert.equal(reads, 2);
  now = 18002;
  await tick();
  assert.equal(observedCodes.at(-1), '123456');
  assert.equal(messages.filter(message => message.type === 'identity').length, 1);
  assert.equal(messages.some(message => ['start', 'resume', 'cancel', 'pause'].includes(message.type)), false);
});
