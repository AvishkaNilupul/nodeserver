const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

test('background alarm claims queued work without an open control tab and passes its lease only after browser proxy proof', async () => {
  const state = {}, calls = [], updates = [];
  let receive, alarm, firstPoll = true, tokenReads = 0;
  const task = {taskId: 'durable-task', leaseToken: 'private-queue-lease', requestedCountry: 'FR', requestedServer: 'EUW1', autoSubmit: false};
  const response = (data, status = 200) => ({ok: status === 200, status, json: async () => data});
  const event = () => ({addListener() {}});
  const chrome = {
    storage: {session: {get: async () => state, set: async value => Object.assign(state, value),
      remove: async keys => {for (const key of [].concat(keys)) delete state[key];}}},
    runtime: {id: 'fixture-extension', getManifest: () => ({version: '0.2.0'}),
      onMessage: {addListener(fn) {receive = fn;}}, onStartup: event()},
    extension: {isAllowedIncognitoAccess(done) {done(true);}},
    alarms: {create(name, options) {assert.equal(name, 'league-queue'); assert.equal(options.periodInMinutes, 1);},
      onAlarm: {addListener(fn) {alarm = fn;}}},
    action: {onClicked: event()},
    tabs: {get: async () => null, update: async (...args) => updates.push(args), create: async () => {throw Error('No control tab needed');}},
    windows: {getAll: async () => [], create: async () => ({id: 3, tabs: [{id: 7}]}), remove: async () => {}, onRemoved: event()},
    proxy: {settings: {get: async () => ({levelOfControl: 'controllable_by_this_extension'}), set: async () => {}, clear: async () => {}}},
    webRequest: {onAuthRequired: event(), onCompleted: event(), onErrorOccurred: event()},
  };
  const fetch = async (url, options = {}) => {
    calls.push({url, options});
    if (url === 'http://127.0.0.1:4112/') {
      tokenReads++; return {ok: true, text: async () => '<meta name="local-token" content="' + 'a'.repeat(43) + '">'};
    }
    if (url.endsWith('/api/worker/poll')) {
      if (firstPoll) {firstPoll = false; return response({}, 403);}
      const body = JSON.parse(options.body);
      return response({ok: true, task: body.busy ? null : task});
    }
    if (url.endsWith('/api/state')) return response({ok: true, active: null});
    if (url.endsWith('/api/proxy/prepare')) return response({ok: true, ticket: 'proof-ticket', proxy: {scheme: 'http', host: 'proxy.test', port: 6060}});
    if (url.endsWith('/api/start')) return response({ok: true, session: {id: 'same-saved-identity', username: 'Fixture', autoSubmit: false}});
    throw Error('Unexpected request');
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/background.js'), 'utf8'), {
    chrome, fetch, URL, AbortSignal, queueMicrotask,
  });
  for (let i = 0; i < 10 && !state.pending; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(tokenReads, 2); assert.equal(state.pending.queueTaskId, task.taskId);
  assert.equal(state.pending.queueLease, task.leaseToken);
  assert.equal(calls.some(call => call.url.endsWith('/api/start')), false);
  await new Promise(resolve => receive({type: 'proxy-observed', location: {country: 'FR', ip: '203.0.113.1'}}, {
    id: chrome.runtime.id, frameId: 0, url: 'https://ipwho.is/', tab: {id: 7},
  }, result => {assert.equal(result.ok, true); resolve();}));
  const request = JSON.parse(calls.find(call => call.url.endsWith('/api/start')).options.body);
  assert.equal(request.queueTaskId, task.taskId); assert.equal(request.queueLease, task.leaseToken);
  assert.equal(request.autoSubmit, false); assert.equal(request.browserLocation.country, 'FR');
  alarm({name: 'league-queue'}); await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(calls.filter(call => call.url.endsWith('/api/worker/poll')).at(-1).options.body).busy, true);
  assert.equal(updates.at(-1)[0], 7); assert.match(updates.at(-1)[1].url, /^https:\/\/xsso\.leagueoflegends\.com\//);
});
