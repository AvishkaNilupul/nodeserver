const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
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

test('verification diagnostics distinguish empty reads, reader errors and code discovery without creating stock', async t => {
  let result = null;
  let reservations = 0;
  const privateError = 'fixture-reader-token mailbox headers and raw provider response';
  const app = await runtime(t, {mail: {
    reserve: async () => {reservations++; return 'fixture@outlook.com';},
    verify: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  }});
  const session = await app.start();
  const route = '/api/session/' + session.id + '/verification';
  await app.request('/api/session/' + session.id + '/stage', {stage: 'verification'});
  assert.equal((await app.request(route, {}, {'X-Local-Token': 'wrong'})).status, 403);
  const empty = await app.request(route, {});
  assert.deepEqual(empty.json(), {ok: true, code: null});
  const firstCheck = structuredClone(app.vault.data.sessions[0].verificationCheck);
  assert.equal(firstCheck.state, 'waiting');
  assert.ok(Number.isFinite(Date.parse(firstCheck.startedAt)));
  assert.ok(Date.parse(firstCheck.lastCheckedAt) >= Date.parse(firstCheck.startedAt));

  result = Error(privateError);
  const failed = await app.request(route, {});
  assert.equal(failed.status, 503);
  assert.match(failed.json().error, /^Mail reader could not check this inbox/);
  assert.ok(!failed.text.includes(privateError));
  const failureCheck = app.vault.data.sessions[0].verificationCheck;
  assert.equal(failureCheck.state, 'read-error');
  assert.equal(failureCheck.startedAt, firstCheck.startedAt);
  assert.equal(JSON.stringify(failureCheck).includes(privateError), false);
  assert.equal(new LocalVault(app.directory).data.sessions[0].verificationCheck.state, 'read-error');

  result = '123456';
  const found = await app.request(route, {});
  assert.deepEqual(found.json(), {ok: true, code: '123456'});
  const saved = app.vault.data.sessions[0];
  assert.equal(saved.verificationCheck.state, 'code-found');
  assert.equal(saved.verificationCheck.startedAt, firstCheck.startedAt);
  assert.equal(saved.status, 'reserved');
  assert.equal(saved.stage, 'verification');
  assert.equal(saved.gameServer, null);
  assert.equal(app.vault.data.accounts.length, 0);
  assert.equal(reservations, 1);
  assert.ok(!JSON.stringify(saved.verificationCheck).includes('123456'));

  // Public diagnostics copy only the allowed fields from the private session.
  saved.verificationCheck.rawError = privateError;
  const state = await app.request('/api/state');
  assert.deepEqual(state.json().active.verificationCheck, {
    state: 'code-found', startedAt: firstCheck.startedAt, lastCheckedAt: saved.verificationCheck.lastCheckedAt,
  });
  for (const secret of [privateError, session.password, '123456']) assert.ok(!state.text.includes(secret));
  const resumed = await app.request('/api/resume', await app.ticket());
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json().session.verificationCheck, null);
  result = null;
  await app.request(route, {});
  assert.ok(Date.parse(saved.verificationCheck.startedAt) >= Date.parse(saved.lastResumedAt));
  assert.equal(reservations, 1);
});

test('a read from an earlier signup attempt cannot restore diagnostics or return an old code after resume', async t => {
  const entered = deferred();
  const release = deferred();
  const app = await runtime(t, {mail: {verify: async () => {
    entered.resolve();
    await release.promise;
    return '123456';
  }}});
  const session = await app.start();
  app.vault.data.sessions[0].createdAt = '2026-11-01T00:00:00Z';
  const reading = app.request('/api/session/' + session.id + '/verification', {});
  await entered.promise;
  const resumed = await app.request('/api/resume', await app.ticket());
  assert.equal(resumed.status, 200);
  release.resolve();
  const response = await reading;
  assert.equal(response.status, 409);
  assert.equal(response.json().code, undefined);
  assert.equal(app.vault.data.sessions[0].verificationCheck, null);
  assert.equal(app.vault.data.accounts.length, 0);
});

test('the queue page renders durable service work and preserves worker-error priority without scheduling locally', async () => {
  const elements = new Map(), posted = [];
  function element(id) {
    if (!elements.has(id)) elements.set(id, {value: '', checked: false, disabled: false, textContent: '', selectedOptions: [],
      replaceChildren() {}, append() {}, querySelector() {return null;}});
    return elements.get(id);
  }
  const document = {querySelector: () => ({content: 'fixture-local-token'}), getElementById: element, addEventListener() {}};
  const context = {document, window: {addEventListener() {}, removeEventListener() {}, postMessage: value => posted.push(value)},
    fetch: () => new Promise(() => {}), Date, setInterval() {}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../tools/league-signup/ui.js'), 'utf8') + `
    globalThis.queueTest = {load, status(value) {connected = true; extension = async () => value;},
      state() {return {queue, active: current.active, message: $('message').textContent};}};
  `, context);
  const active = {id: 'retained-signup', stage: 'verification', verificationCheck: {state: 'read-error', startedAt: new Date().toISOString()}};
  const queue = {paused: false, tasks: [{id: 'saved-task', state: 'waiting-for-user', requestedServer: 'EUW1'}]};
  const requests = [];
  context.fetch = async route => {requests.push(route); return {status: 200, ok: true, json: async () => ({ok: true,
    active, queue, accounts: [], parked: [], pool: {exclusiveReady: true, unused: 10, riotUsed: 1}})};};
  const ui = context.queueTest;
  ui.status({busy: false, lastError: 'Worker needs attention'}); await ui.load();
  assert.equal(ui.state().queue, queue); assert.equal(ui.state().active, active);
  assert.equal(ui.state().message, 'Worker needs attention');
  ui.status({busy: true, lastError: ''}); await ui.load();
  assert.match(ui.state().message, /Mail reader could not check/);
  assert.equal(ui.state().queue.tasks[0].state, 'waiting-for-user');
  assert.deepEqual(requests, ['/api/state', '/api/state']); assert.equal(posted.length, 0);
});

test('durable queue HTTP claims bind the original identity and never allocate on a duplicate worker poll', async t => {
  let reservations = 0;
  const app = await runtime(t, {mail: {reserve: async () => {reservations++; return 'fixture@outlook.com';}}});
  const body = {requestKey: 'fixture-queue-123', autoSubmit: false, targets: [
    {requestedServer: 'EUW1', requestedCountry: 'FR'}, {requestedServer: 'JP1', requestedCountry: 'JP'},
  ]};
  assert.equal((await app.request('/api/queue', body, {'X-Local-Token': 'wrong'})).status, 403);
  assert.equal((await app.request('/api/queue', body)).status, 200);
  assert.equal((await app.request('/api/queue', body)).json().queue.tasks.length, 2);
  const claim = (await app.request('/api/worker/poll', {busy: false, lastError: false})).json().task;
  assert.ok(claim); assert.equal(reservations, 0);
  assert.equal((await app.request('/api/worker/poll', {busy: false, lastError: false})).json().task, null);
  assert.equal((await app.request('/api/start', {...await app.ticket(), requestedServer: 'EUW1'})).status, 409);
  const created = await app.request('/api/start', {...await app.ticket(), requestedServer: claim.requestedServer,
    autoSubmit: claim.autoSubmit, queueTaskId: claim.taskId, queueLease: claim.leaseToken});
  assert.equal(created.status, 200); const session = created.json().session;
  assert.equal(session.manualAgreements, true); assert.equal(reservations, 1);
  const publicSession = (await app.request('/api/state')).json().active;
  assert.equal(publicSession.autoSubmit, false);
  assert.equal(publicSession.manualAgreements, true);
  assert.equal((await app.request('/api/worker/poll', {busy: false, lastError: false})).json().task, null);
  assert.equal(app.queue.bySession(session.id).state, 'waiting-for-user');
  assert.equal((await app.request('/api/session/' + session.id + '/complete', {evidence: {source: 'riot-signup-response', type: 'success', username: 'wrong'}})).status, 400);
  assert.equal(app.queue.bySession(session.id).state, 'waiting-for-user');
  assert.equal((await app.request('/api/session/' + session.id + '/complete', {evidence: {source: 'riot-signup-response', type: 'success', username: session.username}})).status, 200);
  assert.equal(app.queue.bySession(session.id).state, 'completed');
  const next = (await app.request('/api/worker/poll', {busy: false, lastError: false})).json().task;
  assert.equal(next.requestedServer, 'JP1'); assert.equal(reservations, 1);
});

test('locked queue mode reflects its active identity and restores either idle preference without claiming server setup', async () => {
  const elements = new Map();
  const node = () => ({value: '', checked: false, disabled: false, textContent: '', children: [], selectedOptions: [],
    append(...items) {this.children.push(...items);}, replaceChildren() {this.children = [];}, querySelector() {return null;}});
  const element = id => {if (!elements.has(id)) elements.set(id, node()); return elements.get(id);};
  element('automatic').checked = true;
  const document = {querySelector: () => ({content: 'fixture-local-token'}), getElementById: element,
    createElement: node, addEventListener() {}};
  const context = {document, window: {addEventListener() {}, removeEventListener() {}, postMessage() {}},
    fetch: () => new Promise(() => {}), Date, setInterval() {}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../tools/league-signup/ui.js'), 'utf8') + `
    globalThis.modeTest = {load, status(value) {connected = true; extension = async () => value;}};
  `, context);
  const saved = {id: 'saved-identity', username: 'Fixture', email: 'fixture@outlook.com', requestedCountry: 'FR',
    proxyCountry: 'FR', requestedServer: 'EUW1', cloud: {state: 'uploaded', syncedStatus: 'created'}};
  let state = {ok: true, active: {id: 'manual-cloud-identity', autoSubmit: false},
    queue: {paused: false, tasks: [{state: 'waiting-for-user', requestedServer: 'NA1'}]},
    accounts: [saved], parked: [], pool: {exclusiveReady: true}, cloudEnabled: true};
  context.fetch = async () => ({status: 200, ok: true, json: async () => state});
  const ui = context.modeTest;
  ui.status({busy: true}); await ui.load(); await ui.load();
  assert.equal(element('automatic').checked, false); assert.equal(element('automatic').disabled, true);
  const texts = root => [root.textContent, ...root.children.flatMap(texts)];
  assert.ok(texts(element('accounts')).includes('Check server record'));
  assert.equal(texts(element('accounts')).includes('Needs League setup'), false);
  state = {...state, active: null, queue: {paused: false, tasks: []}};
  ui.status({busy: false}); await ui.load();
  assert.equal(element('automatic').checked, true); assert.equal(element('automatic').disabled, false);
  // A manual idle preference must also survive an automatic queue's display.
  element('automatic').checked = false;
  state = {...state, active: {id: 'automatic-queued-identity', autoSubmit: true},
    queue: {paused: false, tasks: [{state: 'running', requestedServer: 'EUW1'}]}};
  ui.status({busy: true}); await ui.load(); await ui.load();
  assert.equal(element('automatic').checked, true); assert.equal(element('automatic').disabled, true);
  state = {...state, active: null, queue: {paused: false, tasks: []}};
  ui.status({busy: false}); await ui.load();
  assert.equal(element('automatic').checked, false); assert.equal(element('automatic').disabled, false);
});
