const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), crypto = require('crypto');
const {createApp} = require('../tools/instagram-signup/local-app.cjs');
const {saveSession} = require('../tools/instagram-api/session.cjs');
const {LocalVault} = require('../tools/epic-signup/local-vault.cjs');

const SETTINGS = {password: 'test-only-password', birthDate: '2001-04-05', fullName: 'Batch Studio',
  usernamePrefix: 'batch.studio', country: 'US', autoSubmit: true, signerMode: 'extension'};

function fakeDriver(account, dataDir, port) {
  return {account, dataDir, apiPort: port, state: 'ready', identity: account.username, backend: 'http',
    verifiedAt: new Date().toISOString(),
    context: {storageState: async () => ({cookies: [{name: 'sessionid', domain: '.instagram.com', value: 'c-' + account.id, expires: Math.floor(Date.now() / 1000) + 3600}], origins: []})}};
}

async function seed(directory, accounts, apiSessionRoot) {
  const vault = new LocalVault(directory);
  vault.data.settings = SETTINGS;
  vault.data.accounts = accounts.map(({saveSession: _s, ...rest}) => ({...rest, email: rest.username + '@test', createdAt: new Date().toISOString()}));
  vault.save();
  let port = 5200;
  for (const account of accounts) {
    if (!account.saveSession) continue;
    const dir = path.join(apiSessionRoot, account.id);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'api-token'), 'token-' + account.id);
    await saveSession(fakeDriver(account, dir, port++));
  }
}

async function harness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-batch-'));
  const apiSessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-batch-sessions-'));
  t.after(() => {fs.rmSync(directory, {recursive: true, force: true}); fs.rmSync(apiSessionRoot, {recursive: true, force: true});});
  return {directory, apiSessionRoot};
}

function server(t, directory, apiSessionRoot) {
  const result = createApp({dataDir: directory, port: 4114,
    prepare: async () => ({host: 'rp.test', port: 6060, scheme: 'http', username: 'u', password: 'p',
      location: {ip: '203.0.113.1', country: 'US', city: 'Nowhere'}, expiresAt: new Date(Date.now() + 600000).toISOString()}),
    mail: {status: async () => ({authority: 'cloud', eligible: 0}), reserve: async () => 'none@test', verify: async () => null, complete: async () => {}},
    apiSessionRoot});
  const listener = result.app.listen(0, '127.0.0.1');
  return {result, listener, ready: new Promise(resolve => listener.once('listening', resolve))};
}

function request(port, token, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: route, method: body === undefined ? 'GET' : 'POST',
      headers: {Host: '127.0.0.1:4114', 'X-Local-Token': token, 'Content-Type': 'application/json'}}, res => {
      let text = ''; res.on('data', c => text += c); res.on('end', () => {let data; try {data = JSON.parse(text);} catch {} resolve({status: res.statusCode, data});});
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('Batch eligibility filters out non-created, browser-session, and self-target accounts', async t => {
  const {directory, apiSessionRoot} = await harness(t);
  const accounts = [
    {id: 'a1b2c3d4', username: 'fixture.one', status: 'created', saveSession: true},
    {id: 'a1b2c3d5', username: 'fixture.two', status: 'created', saveSession: true},
    {id: 'a1b2c3d6', username: 'fixture.three', status: 'parked', saveSession: true},
    {id: 'a1b2c3d7', username: 'fixture.four', status: 'created', saveSession: false},
    {id: 'a1b2c3d8', username: 'targetuser', status: 'created', saveSession: true},
  ];
  await seed(directory, accounts, apiSessionRoot);
  const {result, listener, ready} = server(t, directory, apiSessionRoot); await ready;
  t.after(() => listener.close());
  const port = listener.address().port;
  const all = await request(port, result.token, '/api/batch/follow/eligible?username=newperson');
  assert.equal(all.status, 200); assert.equal(all.data.count, 3); // fixture.one, fixture.two, targetuser
  const self = await request(port, result.token, '/api/batch/follow/eligible?username=targetuser');
  assert.equal(self.data.count, 2); // targetuser row is excluded from following itself
  const bad = await request(port, result.token, '/api/batch/follow/eligible?username=!!bad!!');
  assert.equal(bad.data.count, 0); assert.equal(bad.data.invalid, true);
});

test('Batch route rejects invalid username and count before touching accounts', async t => {
  const {directory, apiSessionRoot} = await harness(t);
  await seed(directory, [{id: 'a1b2c3d4', username: 'fixture.one', status: 'created', saveSession: true}], apiSessionRoot);
  const {result, listener, ready} = server(t, directory, apiSessionRoot); await ready;
  t.after(() => listener.close());
  const port = listener.address().port;
  for (const body of [{username: '!!', count: 2}, {username: 'ok', count: 0}, {username: 'ok', count: 'five'}, {username: 'ok', count: 500}]) {
    const response = await request(port, result.token, '/api/batch/follow', body);
    assert.equal(response.status, 400);
    assert.equal(response.data.ok, false);
  }
});

test('Batch route returns 409 when no eligible accounts exist', async t => {
  const {directory, apiSessionRoot} = await harness(t);
  await seed(directory, [{id: 'a1b2c3d4', username: 'solo', status: 'created', saveSession: false}], apiSessionRoot);
  const {result, listener, ready} = server(t, directory, apiSessionRoot); await ready;
  t.after(() => listener.close());
  const port = listener.address().port;
  const response = await request(port, result.token, '/api/batch/follow', {username: 'someone', count: 3});
  assert.equal(response.status, 409);
});

test('Batch route creates a running batch capped at the requested count and exposes progress', async t => {
  const {directory, apiSessionRoot} = await harness(t);
  await seed(directory, [
    {id: 'b1c2d3e4', username: 'followerone', status: 'created', saveSession: true},
    {id: 'b1c2d3e5', username: 'followertwo', status: 'created', saveSession: true},
    {id: 'b1c2d3e6', username: 'followerthree', status: 'created', saveSession: true},
  ], apiSessionRoot);
  const {result, listener, ready} = server(t, directory, apiSessionRoot); await ready;
  t.after(() => listener.close());
  const port = listener.address().port;
  // Force the worker loop to fail fast per account (no live fetch target). We only assert queue shape here.
  const response = await request(port, result.token, '/api/batch/follow', {username: 'ThePerson', count: 2});
  assert.equal(response.status, 200);
  assert.equal(response.data.batch.target, 'ThePerson');
  assert.equal(response.data.batch.items.length, 2);
  assert.equal(response.data.batch.available, 3);
  assert.equal(response.data.batch.requested, 2);
  const stop = await request(port, result.token, '/api/batch/follow/' + response.data.batch.id + '/stop', {});
  assert.equal(stop.status, 200);
  // Wait for the batch to flip to a terminal state.
  for (let i = 0; i < 40; i++) {
    const poll = await request(port, result.token, '/api/batch/follow/' + response.data.batch.id);
    if (poll.data.batch.status !== 'running') {
      assert.ok(['stopped', 'done'].includes(poll.data.batch.status));
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('Batch did not reach a terminal state in time');
});

test('Batch eligibility includes saved cookie-only HTTP accounts while excluding suspended and browser accounts',async t=>{
  const {directory,apiSessionRoot}=await harness(t);
  const accounts=[
    {id:'cookie-only',username:'cookie.only',status:'created',saveSession:true},
    {id:'permanent',username:'permanent',status:'created',saveSession:true},
    {id:'suspended',username:'suspended',status:'suspended',saveSession:true},
    {id:'browser-only',username:'browser.only',status:'created',saveSession:true},
    {id:'no-session',username:'no.session',status:'created',saveSession:false},
  ];
  await seed(directory,accounts,apiSessionRoot);
  for(const [id,patch] of [['cookie-only',{port:null}],['browser-only',{backend:'browser'}]]){
    const v=new LocalVault(path.join(apiSessionRoot,id,'saved-session'));Object.assign(v.data.accounts[0],patch);v.save();
  }
  const {result,listener,ready}=server(t,directory,apiSessionRoot);await ready;t.after(()=>listener.close());
  const port=listener.address().port;
  assert.equal((await request(port,result.token,'/api/batch/follow/eligible?username=someone')).data.count,2);
  assert.equal((await request(port,result.token,'/api/batch/follow/eligible?username=cookie.only')).data.count,1);
});
