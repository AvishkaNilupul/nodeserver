const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const {EventEmitter} = require('events');
const {createApp} = require('../tools/league-signup/local-app.cjs');
const {createMail} = require('../tools/league-signup/mail.cjs');
const {CloudSync, createUploader, payload} = require('../tools/league-signup/cloud-sync.cjs');
const {LocalVault} = require('../tools/epic-signup/local-vault.cjs');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

function proxy(country) {
  return {
    host: 'proxy.example.test', port: 6060, scheme: 'http',
    username: 'fixture-proxy-user', password: 'fixture-proxy-secret',
    location: {country, ip: '203.0.113.5'},
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  };
}

async function runtime(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'league-signup-test-'));
  const mail = {
    status: async () => ({exclusiveReady: true, unused: 10}),
    reserve: async () => 'fixture@outlook.com',
    verify: async () => '123456',
    complete: async () => {},
    ...overrides.mail,
  };
  const instance = createApp({
    dataDir: directory, prepare: async country => proxy(country), ...overrides, mail,
  });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => {
    server.close();
    fs.rmSync(directory, {recursive: true, force: true});
  });
  function request(route, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const request = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: route,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          host: '127.0.0.1:4112', 'X-Local-Token': instance.token,
          'Content-Type': 'application/json', ...headers,
        },
      }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({
          status: response.statusCode, text, json: () => JSON.parse(text),
        }));
      });
      request.on('error', reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function ticket(country = 'FR') {
    const prepared = await request('/api/proxy/prepare', {country});
    assert.equal(prepared.status, 200);
    return {ticket: prepared.json().ticket, browserLocation: {country, ip: '203.0.113.5'}};
  }
  async function start() {
    const result = await request('/api/start', {...await ticket(), requestedServer: 'EUW1', autoSubmit: true});
    assert.equal(result.status, 200);
    return result.json().session;
  }
  return {...instance, directory, request, ticket, start};
}

test('League reservations require authenticated same-origin requests, a valid target and browser proxy proof', async t => {
  let reservations = 0;
  const app = await runtime(t, {mail: {reserve: async () => { reservations++; return 'fixture@outlook.com'; }}});
  assert.equal((await app.request('/api/state', undefined, {'X-Local-Token': 'wrong'})).status, 403);
  assert.equal((await app.request('/api/state', undefined, {host: 'attacker.test'})).status, 403);
  assert.equal((await app.request('/api/start', {}, {origin: 'https://attacker.test'})).status, 403);
  assert.equal((await app.request('/api/start', {}, {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await app.request('/api/start', {requestedServer: 'KR'})).status, 503);
  assert.equal((await app.request('/api/start', {requestedServer: 'EUW1'})).status, 503);
  const badProof = await app.ticket();
  badProof.browserLocation.ip = '203.0.113.6';
  assert.equal((await app.request('/api/start', {...badProof, requestedServer: 'EUW1'})).status, 503);
  assert.equal((await app.request('/api/start', {...await app.ticket(), requestedServer: 'EUW1', autoSubmit: 'yes'})).status, 400);
  assert.equal(reservations, 0);
});

test('concurrent starts allocate one exclusive inbox and resume/park retain the assigned identity', async t => {
  let reservations = 0;
  const gate = deferred();
  const entered = deferred();
  const app = await runtime(t, {mail: {reserve: async () => {
    reservations++;
    entered.resolve();
    await gate.promise;
    return 'fixture@outlook.com';
  }}});
  const firstTicket = await app.ticket();
  const secondTicket = await app.ticket();
  const opening = app.request('/api/start', {...firstTicket, requestedServer: 'EUW1'});
  await entered.promise;
  assert.equal((await app.request('/api/start', {...secondTicket, requestedServer: 'EUW1'})).status, 409);
  gate.resolve();
  const session = (await opening).json().session;
  assert.equal(reservations, 1);
  assert.equal(session.requestedServer, 'EUW1');
  assert.equal(session.gameServer, null);
  assert.equal(session.gameInitialized, false);
  assert.equal((await app.request('/api/resume', await app.ticket('US'))).status, 503);
  const resumed = (await app.request('/api/resume', {...await app.ticket(), autoSubmit: false})).json().session;
  for (const key of ['id', 'username', 'password', 'email', 'birthDate', 'requestedServer', 'requestedCountry']) {
    assert.equal(resumed[key], session[key]);
  }
  assert.equal(resumed.autoSubmit, false);
  assert.equal((await app.request('/api/session/' + session.id + '/park', {})).status, 200);
  const parked = (await app.request('/api/state')).json();
  assert.equal(parked.active, null);
  assert.equal(parked.parked[0].id, session.id);
  assert.equal((await app.request('/api/session/' + session.id + '/complete', {
    evidence: {source: 'riot-signup-response', type: 'success', username: session.username},
  })).status, 400);
  assert.equal((await app.request('/api/session/' + session.id + '/restore', {})).status, 200);
  const restored = (await app.request('/api/resume', await app.ticket())).json().session;
  assert.equal(restored.id, session.id);
  assert.equal(restored.password, session.password);
  assert.equal(reservations, 1);
});

test('only exact signup evidence completes an account, with durable save and idempotent mail recovery', async t => {
  let finalizations = 0;
  const app = await runtime(t, {mail: {complete: async () => {
    finalizations++;
    if (finalizations === 1) throw Error('mail service unavailable');
  }}});
  const session = await app.start();
  const completeRoute = '/api/session/' + session.id + '/complete';
  for (const evidence of [
    {source: 'riot-signup-response', type: 'success', username: 'wrong'},
    {source: 'page-redirect', type: 'success', username: session.username},
    {source: 'riot-signup-response', type: 'verification', username: session.username},
  ]) {
    assert.equal((await app.request(completeRoute, {evidence})).status, 400);
    assert.equal(app.vault.data.accounts.length, 0);
  }
  const evidence = {source: 'riot-signup-response', type: 'success', username: session.username};
  assert.equal((await app.request(completeRoute, {evidence})).status, 503);
  assert.equal(app.vault.data.accounts.length, 1);
  assert.equal(app.vault.data.accounts[0].mailPending, true);
  const recovered = new LocalVault(app.directory).data.accounts[0];
  assert.equal(recovered.password, session.password);
  assert.equal(recovered.gameServer, null);
  assert.equal(recovered.gameInitialized, false);
  assert.equal(recovered.level, null);
  assert.equal(recovered.proxy, undefined);
  assert.equal((await app.request('/api/accounts/' + session.id + '/retry-mail', {})).status, 200);
  assert.equal((await app.request(completeRoute, {evidence})).status, 200);
  assert.equal(app.vault.data.accounts.length, 1);
  assert.equal(app.vault.data.accounts[0].mailPending, false);
  assert.equal(finalizations, 2);
  const state = await app.request('/api/state');
  for (const secret of [session.password, session.birthDate, 'fixture-proxy-secret', 'fixture-proxy-user', '203.0.113.5']) {
    assert.ok(!state.text.includes(secret), 'state leaked private data');
  }
  assert.ok(!fs.readFileSync(path.join(app.directory, 'accounts.vault'), 'utf8').includes(session.password));
});

test('simultaneous completion cannot double-finalize the mailbox or duplicate the saved account', async t => {
  const gate = deferred();
  const entered = deferred();
  let finalizations = 0;
  const app = await runtime(t, {mail: {complete: async () => {
    finalizations++;
    entered.resolve();
    await gate.promise;
  }}});
  const session = await app.start();
  const route = '/api/session/' + session.id + '/complete';
  const body = {evidence: {source: 'riot-signup-response', type: 'success', username: session.username}};
  const finishing = app.request(route, body);
  await entered.promise;
  assert.equal((await app.request(route, body)).status, 409);
  assert.equal((await app.request('/api/accounts/' + session.id + '/retry-mail', {})).status, 409);
  gate.resolve();
  assert.equal((await finishing).status, 200);
  assert.equal(finalizations, 1);
  assert.equal(app.vault.data.accounts.length, 1);
});

test('League cloud mail keeps Riot exclusivity and finalizes the selected target without claiming a game server', async t => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  let capabilities = {authority: 'local', exclusivePurposes: ['riot']};
  let picks = 0;
  let release;
  app.get('/api/pool/capabilities', (_request, response) => response.json(capabilities));
  app.post('/api/pool/pick', (request, response) => {
    picks++;
    assert.equal(request.body.for, 'riot');
    response.json({ok: true, email: 'fixture@outlook.com'});
  });
  app.post('/api/pool/release', (request, response) => {
    release = request.body;
    response.json({ok: true});
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const mail = createMail('http://127.0.0.1:' + server.address().port);
  await assert.rejects(mail.reserve(), /exclusive Riot/);
  capabilities = {authority: 'cloud', exclusivePurposes: ['steam', 'epic']};
  await assert.rejects(mail.reserve(), /exclusive Riot/);
  assert.equal(picks, 0);
  capabilities.exclusivePurposes.push('riot');
  assert.equal(await mail.reserve(), 'fixture@outlook.com');
  assert.equal(picks, 1);
  await mail.complete({email: 'fixture@outlook.com', username: 'fixture-user', requestedCountry: 'FR', requestedServer: 'EUW1'});
  assert.equal(release.for, 'riot');
  assert.equal(release.extra.exclusive, true);
  assert.equal(release.extra.requestedServer, 'EUW1');
  assert.equal(release.extra.gameServer, undefined);
});

test('cloud retry promotes the same identity after a reserved upload finishes during creation', async () => {
  const entered = deferred();
  const gate = deferred();
  const session = {id: 'local-one', status: 'reserved'};
  const uploads = [];
  const vault = {data: {sessions: [session], accounts: []}, save() {}};
  const sync = new CloudSync({vault, upload: async value => {
    uploads.push({id: value.id, status: value.status});
    if (uploads.length === 1) { entered.resolve(); await gate.promise; }
    return {cloudId: 'cloud-one'};
  }});
  const initialUpload = sync.runDue();
  await entered.promise;
  session.status = 'created';
  vault.data.accounts.push({id: session.id});
  await sync.runDue();
  gate.resolve();
  await initialUpload;
  assert.equal(session.cloud.syncedStatus, 'reserved');
  await sync.runDue();
  await sync.runDue();
  assert.deepEqual(uploads, [{id: 'local-one', status: 'reserved'}, {id: 'local-one', status: 'created'}]);
  assert.equal(session.cloud.syncedStatus, 'created');
  assert.equal(vault.data.accounts[0].cloud.syncedStatus, 'created');
});

test('League uploader uses stdin for private import data and rejects an acknowledgement for a different identity', async () => {
  const session = {
    id: 'local-one', username: 'fixture-user', password: 'fixture-password', email: 'fixture@outlook.com',
    birthDate: '1995-01-01', status: 'created', requestedCountry: 'FR', requestedServer: 'EUW1',
    creationLocation: {country: 'FR', ip: '203.0.113.5'}, proxy: {password: 'proxy-secret'},
  };
  let invocation;
  let acknowledgement = {success: true, localId: session.id, cloudId: 'cloud-one'};
  const uploader = createUploader({host: 'fixture.example.test', remoteRoot: '/srv/fixture', keyFile: '/tmp/fixture-key',
    spawnProcess: (command, args, options) => {
      invocation = {command, args, options};
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = data => {
        invocation.body = JSON.parse(data);
        setImmediate(() => { child.stdout.emit('data', JSON.stringify(acknowledgement)); child.emit('close', 0); });
      };
      return child;
    }});
  assert.equal((await uploader(session)).cloudId, 'cloud-one');
  assert.equal(invocation.command, 'ssh');
  assert.ok(invocation.args.at(-1).endsWith('node tools/league-signup/cloud-import.cjs'));
  assert.ok(!invocation.args.join(' ').includes(session.password));
  assert.deepEqual(invocation.body, payload(session));
  assert.equal(invocation.body.account.localId, session.id);
  assert.equal(invocation.body.account.requestedServer, 'EUW1');
  assert.equal(invocation.body.account.proxy, undefined);
  assert.equal(invocation.body.account.gameServer, undefined);
  assert.ok(!JSON.stringify(invocation.body).includes('203.0.113.5'));
  acknowledgement = {...acknowledgement, localId: 'other-local-id'};
  await assert.rejects(uploader(session), /Site upload unavailable/);
});
