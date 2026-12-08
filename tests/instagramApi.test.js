const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createApp} = require('../tools/instagram-api/server.cjs');
const {Browser, postUrl, profilePostUrls, waitForNewProfilePost} = require('../tools/instagram-api/browser.cjs');
const {installTrace, stageFor} = require('../tools/instagram-api/diagnostics.cjs');
const {selectAccount, prepareProfile} = require('../tools/instagram-api/account-test.cjs');
const {LocalVault} = require('../tools/epic-signup/local-vault.cjs');
const {validateProfilePatch} = require('../tools/instagram-api/profile.cjs');

async function fixture(t, driver = {}, journal) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-api-test-'));
  if (journal) fs.writeFileSync(path.join(dataDir, 'operations.json'), JSON.stringify(journal));
  const browser = {state: 'closed', identity: null, diagnostic: async () => ({}), ...driver};
  const {app} = createApp({dataDir, port: 4115, account: {id: 'first-account', username: 'test.first', password: 'never-return-this'}, browser, token: 'fixture-token'});
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  t.after(async () => {await new Promise(r => server.close(r)); fs.rmSync(dataDir, {recursive: true, force: true});});
  return async (endpoint, body, headers = {}, method = 'POST') => {
    const res = await new Promise((resolve, reject) => {
      const req = require('http').request({hostname: '127.0.0.1', port: server.address().port, path: endpoint, method,
        headers: {host: '127.0.0.1:4115', authorization: 'Bearer fixture-token', 'content-type': 'application/json', ...(method==='GET'?{}:{'content-length':Buffer.byteLength(JSON.stringify(body||{}))}), ...headers}}, response => {
          let raw = ''; response.setEncoding('utf8'); response.on('data', chunk => {raw += chunk;});
          response.on('end', () => resolve({status: response.statusCode, raw}));
        });
      req.on('error', reject); req.end(method === 'GET' ? undefined : JSON.stringify(body || {}));
    });
    let value; try {value = JSON.parse(res.raw);} catch {value = res.raw;}
    return {...res, body: value};
  };
}
test('API rejects unauthenticated, cross-site, and rebinding requests; account never exposes secrets', async t => {
  const call = await fixture(t);
  assert.equal((await call('/v1/account', null, {authorization: ''}, 'GET')).status, 403);
  assert.equal((await call('/v1/account', null, {origin: 'https://other.test'}, 'GET')).status, 403);
  assert.equal((await call('/v1/account', null, {host: 'other.test:4115'}, 'GET')).status, 403);
  const account = await call('/v1/account', null, {}, 'GET');
  assert.equal(account.status, 200); assert.ok(!account.raw.includes('never-return-this'));
});
test('exact retry returns saved result, changed input conflicts, invalid targets never reach browser', async t => {
  let count = 0;
  const call = await fixture(t, {follow: async target => {count++; return {username: target, following: true};}});
  const headers = {'idempotency-key': 'follow-test-01'};
  assert.equal((await call('/v1/follow', {username: 'instagram'}, headers)).status, 200);
  assert.equal((await call('/v1/follow', {username: 'instagram'}, headers)).status, 200);
  assert.equal(count, 1);
  assert.equal((await call('/v1/follow', {username: 'different'}, headers)).status, 409);
  assert.equal((await call('/v1/follow', {username: '../evil'}, {'idempotency-key': 'follow-test-02'})).status, 400);
  assert.equal((await call('/v1/like', {url: 'https://www.instagram.com.attacker.test/p/abc/'}, headers)).status, 400);
  assert.equal((await call('/v1/upload', {imageBase64: Buffer.from('not an image').toString('base64')}, headers)).status, 400);
  assert.equal(count, 1);
});
test('post-submission failure remains uncertain and cannot automatically send a duplicate comment', async t => {
  let count = 0;
  const call = await fixture(t, {comment: async (_url, _text, submitted) => {count++; submitted(); throw Error('secret browser failure');}});
  const headers = {'idempotency-key': 'comment-test-01'};
  const body = {url: 'https://www.instagram.com/p/abc/', text: 'Local API test'};
  const failed = await call('/v1/comment', body, headers);
  assert.equal(failed.status, 502); assert.ok(!failed.raw.includes('secret browser failure'));
  const retry = await call('/v1/comment', body, headers);
  assert.equal(retry.status, 409); assert.equal(retry.body.state, 'uncertain'); assert.equal(count, 1);
});
test('restart turns unfinished operations into uncertainty without invoking browser', async t => {
  const call = await fixture(t, {}, {'pending-test-01': {key: 'pending-test-01', state: 'started'}});
  const result = await call('/v1/operations/pending-test-01', null, {}, 'GET');
  assert.equal(result.body.state, 'uncertain');
});
test('concurrent browser operations are rejected while first operation runs', async t => {
  let resolve, started; const begin = new Promise(r => {started = r;});
  const call = await fixture(t, {login: () => {started(); return new Promise(r => {resolve = r;});}, verify: async () => ({})});
  const pending = call('/v1/login'); await begin;
  assert.equal((await call('/v1/verify')).status, 409);
  resolve({username: 'test.first'}); assert.equal((await pending).status, 200);
});
test('post validation rejects credentials, ports, wrong paths and non-HTTPS targets', () => {
  for (const u of ['http://www.instagram.com/p/x/', 'https://evil@www.instagram.com/p/x/', 'https://www.instagram.com:444/p/x/',
    'https://www.instagram.com/accounts/login/', 'https://localhost/p/x/']) assert.throws(() => postUrl(u));
  assert.equal(postUrl('https://www.instagram.com/p/Ab_c-1/?ignored=1'), 'https://www.instagram.com/p/Ab_c-1/');
  assert.equal(postUrl('https://www.instagram.com/test.second/p/Ab_c-1/'), 'https://www.instagram.com/p/Ab_c-1/');
});
test('new profile permalink shape is normalized, deduplicated, and excludes unrelated links', async () => {
  const page = {locator: () => ({evaluateAll: async () => ['/test.second/p/NewCode/', '/p/NewCode/', '/p/OldCode/', '/accounts/login/', 'https://evil.test/p/X/']})};
  assert.deepEqual(await profilePostUrls(page), ['https://www.instagram.com/p/NewCode/', 'https://www.instagram.com/p/OldCode/']);
});
test('upload confirmation waits for the asynchronous profile grid and never submits a second photo', async () => {
  let reads = 0, waits = 0;
  const page = {locator: () => ({evaluateAll: async () => ++reads < 3 ? [] : ['/test.second/p/Old/', '/test.second/p/New/']}),
    waitForTimeout: async () => {waits++;}};
  assert.equal(await waitForNewProfilePost(page, ['https://www.instagram.com/p/Old/']), 'https://www.instagram.com/p/New/');
  assert.equal(reads, 3); assert.equal(waits, 2);
  await assert.rejects(waitForNewProfilePost(page, ['https://www.instagram.com/p/Old/', 'https://www.instagram.com/p/New/'], {attempts: 1}), e => e.code === 'RESULT_UNCERTAIN');
});
test('blank Meta reCAPTCHA redirect blocks actions before a profile navigation', async () => {
  const browser = new Browser({account: {username: 'test.first'}, dataDir: '/unused'});
  browser.page = {url: () => 'https://www.instagram.com/auth_platform/recaptcha/?private=1',
    locator: () => ({innerText: async () => ''}), goto: () => assert.fail('Must not navigate away from an unresolved checkpoint')};
  await assert.rejects(browser.verify(), error => error.code === 'NEEDS_ACTION');
  assert.equal(browser.state, 'needs-action'); assert.equal(browser.identity, null);
});
test('a public matching-username profile is not signed-in identity evidence', async () => {
  const browser = new Browser({account: {username: 'test.first'}, dataDir: '/unused'});
  const edit = {or() {return this;}, first() {return this;}, waitFor: async () => {throw Error('No edit control');}, isVisible: async () => false};
  browser.page = {url: () => 'https://www.instagram.com/test.first/', locator: () => ({innerText: async () => 'test.first\nLog in\nSign up'}), getByRole: () => edit};
  await assert.rejects(browser.profileProof(), error => error.code === 'IDENTITY_UNVERIFIED');
  assert.equal(browser.identity, null);
});
test('an expired verified proxy window prevents another login before navigation', async () => {
  const browser = new Browser({account: {username: 'test.first'}, dataDir: '/unused', now: () => Date.UTC(2026,11,8,10)});
  browser.context = {};
  browser.connectionExpiresAt = '2026-12-08T09:59:59Z';
  browser.page = {goto: () => assert.fail('Must not navigate after the verified proxy window expired')};
  await assert.rejects(browser.login(), error => error.code === 'CONNECTION_EXPIRED');
  assert.equal(browser.state, 'connection-expired'); assert.equal(browser.identity, null);
});
test('browser trace records verification failures and nested-frame state without retaining tokens', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-trace-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const page = new (require('events').EventEmitter)();
  page.evaluate = async () => ({webdriver: false, cookieEnabled: true});
  page.frames = () => [{url: () => 'https://www.google.com/recaptcha/enterprise/bframe?token=never-save-this',
    evaluate: async () => ({checkboxChecked: false, tokenPresent: false, retryMessage: true, expiredMessage: false})}];
  const trace = installTrace(page, dir); t.after(() => trace.stop());
  page.emit('response', {url: () => 'https://www.google.com/recaptcha/enterprise/userverify?k=never-save-this', status: () => 200});
  page.emit('requestfailed', {url: () => 'https://www.fbsbx.com/captcha/recaptcha/iframe/?secret=never-save-this', failure: () => ({errorText: 'net::ERR_PROXY_CONNECTION_FAILED'})});
  const report = await trace.snapshot({cookies: async () => [{name: '_GRECAPTCHA', domain: 'www.google.com', value: 'never-save-this'},
    {name: 'sessionid', domain: '.instagram.com', value: 'never-save-this'}]});
  assert.equal(report.hasRecaptchaCookie, true); assert.equal(report.hasInstagramSession, true);
  assert.equal(report.frames[0].retryMessage, true);
  assert.equal(report.events[0].stage, 'google-verify');
  assert.equal(report.events[1].error, 'net::ERR_PROXY_CONNECTION_FAILED');
  const saved = fs.readFileSync(path.join(dir, 'browser-health.json'), 'utf8');
  assert.ok(!saved.includes('never-save-this')); assert.equal(fs.statSync(path.join(dir, 'browser-health.json')).mode & 0o777, 0o600);
  assert.equal(stageFor('https://www.google.com.evil.test/recaptcha/enterprise/userverify'), null);
});
test('account tests select only the named completed identity with a consistent recorded country', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-selection-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const vault = new LocalVault(dir);
  vault.data.accounts = [{id: 'selected-account', username: 'test.second', status: 'created', password: 'fixture-password',
    requestedCountry: 'SG', creationLocation: {country: 'SG'}}, {id: 'incomplete', username: 'test.pending', status: 'reserved', password: 'fixture'}];
  vault.save();
  assert.equal(selectAccount('test.second', dir).country, 'SG');
  assert.throws(() => selectAccount('test.pending', dir)); assert.throws(() => selectAccount('missing', dir));
  vault.data.accounts[0].creationLocation.country = 'US'; vault.save();
  assert.throws(() => selectAccount('test.second', dir), /inconsistent/);
});
test('profile copy isolates test changes and excludes original locks and diagnostic captures', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-profile-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const maker = path.join(dir, 'maker'), data = path.join(dir, 'test'), source = path.join(maker, 'profiles', 'account-two');
  fs.mkdirSync(path.join(source, 'Default'), {recursive: true}); fs.mkdirSync(data);
  fs.writeFileSync(path.join(source, 'Default', 'Cookies'), 'fixture-session');
  fs.writeFileSync(path.join(source, 'SingletonLock'), 'fixture-lock');
  fs.mkdirSync(path.join(source, 'diagnostic')); fs.writeFileSync(path.join(source, 'diagnostic', 'old.json'), '{}');
  prepareProfile(maker, data, {id: 'account-two'});
  const copy = path.join(data, 'browser');
  assert.equal(fs.readFileSync(path.join(copy, 'Default', 'Cookies'), 'utf8'), 'fixture-session');
  assert.equal(fs.existsSync(path.join(copy, 'SingletonLock')), false); assert.equal(fs.existsSync(path.join(copy, 'diagnostic')), false);
  fs.writeFileSync(path.join(copy, 'Default', 'Cookies'), 'updated-test-session');
  prepareProfile(maker, data, {id: 'account-two'});
  assert.equal(fs.readFileSync(path.join(source, 'Default', 'Cookies'), 'utf8'), 'fixture-session');
  assert.equal(fs.readFileSync(path.join(copy, 'Default', 'Cookies'), 'utf8'), 'updated-test-session');
});
test('profile requests read and update only bio, preserve clearing and line breaks, and deduplicate saves', async t => {
  let bio = 'Previous bio', saves = 0;
  const call = await fixture(t, {profile: async () => ({username: 'test.first', bio}), updateProfile: async (patch, submitted) => {
    submitted(); saves++; bio = patch.bio; return {bio, verified: true};
  }});
  assert.equal((await call('/v1/profile', null, {}, 'GET')).body.result.bio, 'Previous bio');
  const headers = {'idempotency-key': 'bio-update-001'};
  const changed = await call('/v1/profile', {bio: 'First line\r\nSecond line'}, headers, 'PATCH');
  assert.equal(changed.body.result.bio, 'First line\nSecond line');
  assert.equal((await call('/v1/profile', {bio: 'First line\nSecond line'}, headers, 'PATCH')).status, 200);
  assert.equal(saves, 1);
  assert.equal((await call('/v1/profile', {bio: ''}, {'idempotency-key': 'bio-restore-001'}, 'PATCH')).status, 200);
  assert.equal(bio, '');
  for (const input of [{bio: 'x'.repeat(151)}, {bio: 'x', gender: 'changed'}, {bio: null}, {bio: '\u0000'}, {}])
    assert.equal((await call('/v1/profile', input, {'idempotency-key': 'invalid-bio-001'}, 'PATCH')).status, 400);
  assert.equal(saves, 2);
  assert.deepEqual(validateProfilePatch({bio: 'a\rb'}), {bio: 'a\nb'});
});
test('bio write is verified against a reloaded editor; unsaved textarea content cannot count as success', async () => {
  const browser = new Browser({account: {username: 'test.first'}, dataDir: '/unused'});
  let typed = '', reloaded = false, submitted = false, clicks = 0;
  const field = {first() {return this;}, waitFor: async () => {}, count: async () => 1,
    fill: async value => {typed = value;}, inputValue: async () => reloaded ? 'Previous bio' : typed};
  const submit = {waitFor: async () => {}, click: async () => {assert.equal(submitted, true); clicks++;}};
  browser.profile = async () => ({bio: 'Previous bio'}); browser.check = async () => {};
  browser.page = {locator: () => field, getByRole: () => submit,
    getByText: () => ({first() {return this;}, waitFor: async () => {}}), reload: async () => {reloaded = true;}};
  await assert.rejects(browser.updateProfile({bio: 'New bio'}, () => {submitted = true;}), error => error.code === 'RESULT_UNCERTAIN');
  assert.equal(clicks, 1); assert.equal(reloaded, true);
});

test('session backups encrypt cookies, bind identity, redact metadata and reject unverified saves', async t => {
  const {saveSession, readSession, metadata} = require('../tools/instagram-api/session.cjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-session-'));
  t.after(() => fs.rmSync(dataDir, {recursive: true, force: true}));
  const account = {id: 'saved-account', username: 'test.first', requestedCountry: 'SG'};
  const driver = {dataDir, account, state: 'ready', identity: 'test.first', apiPort: 4116,
    context: {storageState: async () => ({cookies: [{name: 'sessionid', value: 'private-cookie-secret', domain: '.instagram.com', expires: -1}], origins: []})}};
  const saved = await saveSession(driver);
  assert.equal(saved.encrypted, true); assert.equal(saved.cookieCount, 1);
  assert.equal(readSession(dataDir, account).storageState.cookies[0].value, 'private-cookie-secret');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'saved-session/accounts.vault'), 'utf8').includes('private-cookie-secret'));
  assert.ok(!JSON.stringify(metadata(readSession(dataDir, account))).includes('private-cookie-secret'));
  assert.equal(fs.statSync(path.join(dataDir, 'saved-session/accounts.vault')).mode & 0o777, 0o600);
  assert.throws(() => readSession(dataDir, {...account, username: 'other.account'}), /mismatch/);
  driver.identity = null;
  await assert.rejects(saveSession(driver), /Verify/);
  driver.identity = account.username;
  driver.context.storageState = async () => ({cookies: [], origins: []});
  await assert.rejects(saveSession(driver), /No active/);
});

test('local session-save failures never trigger a password-login fallback', async () => {
  const browser = new Browser({account:{username:'test.first'},dataDir:'/unused'});
  let navigations=0;
  browser.open=async()=>{};browser.dismiss=async()=>{};
  browser.page={goto:async()=>{navigations++;}};
  browser.profileProof=async()=>{throw Error('Session storage unavailable');};
  await assert.rejects(browser.login(),/Session storage unavailable/);
  assert.equal(navigations,1);
});

test('username likes validate exclusive targets, normalize @, replay results and preserve resolved uncertain target', async t => {
  let calls = 0;
  const call = await fixture(t, {likeLatest: async (target, submitted) => {
    calls++;
    submitted({username:target,url:'https://www.instagram.com/p/chosen/'});
    if (target === 'broken') throw Error('lost result');
    return {liked:true,username:target,url:'https://www.instagram.com/p/chosen/'};
  }});
  const headers = {'idempotency-key':'username-like-001'};
  const one = await call('/v1/like',{username:'@test.person'},headers);
  assert.equal(one.status,200); assert.equal(one.body.result.username,'test.person');
  assert.equal((await call('/v1/like',{username:'test.person'},headers)).status,200);
  assert.equal(calls,1);
  assert.equal((await call('/v1/like',{username:'other'},headers)).status,409);
  for (const b of [{},{username:'bad/path'},{username:'x',url:'https://www.instagram.com/p/x/'},{username:null}])
    assert.equal((await call('/v1/like',b,{'idempotency-key':'invalid-like-001'})).status,400);
  const uncertain = {'idempotency-key':'username-like-broken'};
  await call('/v1/like',{username:'broken'},uncertain);
  const retry = await call('/v1/like',{username:'broken'},uncertain);
  assert.equal(retry.status,409);assert.equal(retry.body.state,'uncertain');
  assert.equal(retry.body.target.url,'https://www.instagram.com/p/chosen/');assert.equal(calls,2);
});

function latestPhotoBrowser(posts) {
  const browser = new Browser({account:{username:'test.first'},dataDir:'/unused'});
  let current='',liked=0;
  const chain = {waitFor:async()=>{}, first(){return this;},count:async()=>1,
    getByRole(){return this;},locator(){return this;},
    evaluateAll:async()=>posts.map(p=>'/target/p/'+p.code+'/'),
    getAttribute:async()=>posts.find(p=>current.includes('/p/'+p.code+'/'))?.date};
  browser.ready=async()=>{};browser.check=async()=>{};
  browser.page={goto:async url=>{current=url;},url:()=>current,getByRole:()=>chain,locator:()=>chain};
  browser.like=async(url,enabled,submitted)=>{liked++;submitted();return {url,liked:enabled,changed:true};};
  return {browser,count:()=>liked};
}
test('username likes compare publication dates instead of choosing an older pinned first tile', async () => {
  const {browser,count}=latestPhotoBrowser([{code:'pinned',date:'2020-01-01T00:00:00Z'},{code:'newest',date:'2026-12-08T00:00:00Z'}]);
  let target;
  const result=await browser.likeLatest('target',value=>{target=value;});
  assert.equal(result.url,'https://www.instagram.com/p/newest/');assert.equal(result.inspected,2);
  assert.equal(count(),1);assert.deepEqual(target,{username:'target',url:result.url});
});
test('unavailable posts or unverifiable dates stop username likes before any submission', async () => {
  for(const posts of [[],[{code:'unknown',date:'not-a-date'}]]) {
    const {browser,count}=latestPhotoBrowser(posts);
    await assert.rejects(browser.likeLatest('target'), e=>['NO_ACCESSIBLE_POSTS','POST_DATE_UNVERIFIED'].includes(e.code));
    assert.equal(count(),0);
  }
});

test('post likes ignore preceding comment hearts and require persistence after reload', {skip:!fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')}, async () => {
  const {chromium}=require('../tools/instagram-signup/node_modules/rebrowser-playwright');
  const engine=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  try {
    for(const commentLiked of [false,true]) {
      const page=await engine.newPage();let postLiked=false,commentClicks=0,serverConfirmed=false;
      const html=()=>`<main><div role="button" id="comment-heart" onclick="window.commentClicks++"><svg aria-label="${commentLiked?'Unlike':'Like'}" width="16" height="16"><rect width="16" height="16"/></svg></div><div id="post-actions"><div role="button" onclick="window.postLiked=true;this.querySelector('svg').setAttribute('aria-label','Unlike')"><svg aria-label="${postLiked?'Unlike':'Like'}" width="24" height="24"><rect width="24" height="24"/></svg></div><svg aria-label="Comment" width="24" height="24"><rect width="24" height="24"/></svg><svg aria-label="Share" width="24" height="24"><rect width="24" height="24"/></svg></div></main><script>window.postLiked=${postLiked};window.commentClicks=0</script>`;
      await page.setContent(html());
      page.goto=async()=>{};
      page.waitForResponse=async()=>{await page.waitForFunction(()=>window.postLiked);return {ok:()=>true,json:async()=>{serverConfirmed=true;return {status:'ok'};}};};
      page.reload=async()=>{assert.equal(serverConfirmed,true);postLiked=await page.evaluate(()=>window.postLiked);commentClicks+=await page.evaluate(()=>window.commentClicks);await page.setContent(html());};
      const driver=new Browser({account:{username:'fixture'},dataDir:'/unused'});
      driver.page=page;driver.ready=async()=>{};driver.check=async()=>{};
      const result=await driver.like('https://www.instagram.com/p/fixture/');
      assert.equal(result.changed,true);assert.equal(result.verified,true);
      assert.equal(postLiked,true);assert.equal(commentClicks,0);
      const second=await driver.like('https://www.instagram.com/p/fixture/');assert.equal(second.changed,false);
      // A heart that only changes locally must never be reported as persisted.
      page.reload=async()=>{postLiked=false;await page.setContent(html());};
      await assert.rejects(driver.like('https://www.instagram.com/p/fixture/'));
      await page.close();
    }
  }finally{await engine.close();}
});

test('profile-photo requests validate images, normalize square uploads, deduplicate and remove without retaining media', async t => {
  const sharp=require('sharp');let uploads=0,removals=0;
  const call=await fixture(t,{updatePhoto:async(file,submitted)=>{
    const info=await sharp(file).metadata();assert.equal(info.width,512);assert.equal(info.height,512);
    assert.equal(fs.statSync(file).mode&0o777,0o600);submitted();uploads++;return {verified:true};
  },removePhoto:async(submitted)=>{submitted();removals++;return {removed:true,verified:true};}});
  const imageBase64=(await sharp({create:{width:700,height:400,channels:3,background:'#194a60'}}).png().toBuffer()).toString('base64');
  const headers={'idempotency-key':'photo-test-001'};
  assert.equal((await call('/v1/profile-photo',{imageBase64},headers)).status,200);
  assert.equal((await call('/v1/profile-photo',{imageBase64},headers)).status,200);assert.equal(uploads,1);
  assert.equal((await call('/v1/profile-photo',{}, {'idempotency-key':'photo-remove-001'},'DELETE')).status,200);assert.equal(removals,1);
  assert.equal((await call('/v1/profile-photo',{imageBase64:'bad'}, {'idempotency-key':'photo-invalid-001'})).status,400);
});
test('profile-photo verification compares actual image content rather than CDN URL changes', async () => {
  const {imageDifference}=require('../tools/instagram-api/image.cjs'),sharp=require('sharp');
  const a=await sharp({create:{width:512,height:512,channels:3,background:'#194a60'}}).png().toBuffer();
  const b=await sharp(a).resize(150,150).jpeg({quality:70}).toBuffer();
  const c=await sharp({create:{width:512,height:512,channels:3,background:'#e8ad62'}}).jpeg().toBuffer();
  assert.ok(await imageDifference(a,b)<8);assert.ok(await imageDifference(a,c)>16);
});

test('display-name API trims input, rejects extra fields and deduplicates saved name changes', async t => {
  let name='Original Name',changes=0;
  const call=await fixture(t,{name:async()=>({name}),updateName:async(input,submitted)=>{submitted();changes++;name=input.name;return {name,verified:true};}});
  assert.equal((await call('/v1/name',undefined,{},'GET')).body.result.name,'Original Name');
  const key={'idempotency-key':'name-update-001'};
  assert.equal((await call('/v1/name',{name:'  New Name  '},key,'PATCH')).status,200);
  assert.equal((await call('/v1/name',{name:'New Name'},key,'PATCH')).status,200);assert.equal(changes,1);
  for(const body of [{name:''},{name:'a'.repeat(65)},{name:'A\nB'},{name:'X',username:'other'}])
    assert.equal((await call('/v1/name',body,{'idempotency-key':'invalid-name-001'},'PATCH')).status,400);
});

test('photo upload waits for native save response before reloading and comparing persisted pixels', async t => {
  const sharp=require('sharp'),{updatePhoto}=require('../tools/instagram-api/photo.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'instagram-photo-order-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bytes=await sharp({create:{width:512,height:512,channels:3,background:'#194a60'}}).jpeg().toBuffer(),file=path.join(dir,'photo.jpg');fs.writeFileSync(file,bytes);
  let submitted=false,saved=false,reloaded=false;
  const image={first(){return this;},waitFor:async()=>{},count:async()=>1,getAttribute:async name=>name==='alt'?(reloaded?'Change profile photo':'Add a profile photo'):(reloaded?'https://example.test/new.jpg':'https://example.test/default.jpg')};
  const main={locator:()=>image};
  const driver={profile:async()=>{},check:async()=>{},context:{request:{get:async()=>({ok:()=>true,body:async()=>bytes})}},page:{
    getByRole:role=>role==='main'?main:{click:async()=>{}},
    waitForEvent:async()=>({setFiles:async()=>{assert.equal(submitted,true);}}),
    waitForResponse:async()=>({ok:()=>true,json:async()=>{saved=true;return {data:{xig_web_set_profile_picture:{status:'ok'}}};}}),
    reload:async()=>{assert.equal(saved,true);reloaded=true;},waitForTimeout:async()=>{},
  }};
  const result=await updatePhoto(driver,file,()=>{submitted=true;});
  assert.equal(result.changed,true);assert.equal(result.verified,true);assert.equal(reloaded,true);
});

test('profile-photo removal waits for native default-image state before reloading and is a no-op when already absent', async () => {
  const {removePhoto}=require('../tools/instagram-api/photo.cjs');let submitted=0,saved=false,reloaded=false;
  const image={first(){return this;},waitFor:async()=>{},count:async()=>1,getAttribute:async key=>key==='alt'?(reloaded?'Add a profile photo':'Change profile photo'):'https://example.test/photo.jpg'};
  const page={getByRole:role=>role==='main'?{locator:selector=>selector.includes('[alt=')?{waitFor:async()=>{saved=true;}}:image}:{waitFor:async()=>{},click:async()=>{}},waitForTimeout:async()=>{},reload:async()=>{assert.equal(saved,true);reloaded=true;}};
  const driver={profile:async()=>{},check:async()=>{},page};
  assert.deepEqual(await removePhoto(driver,()=>{submitted++;}),{changed:true,removed:true,verified:true});
  assert.deepEqual(await removePhoto(driver,()=>{submitted++;}),{changed:false,removed:true,verified:true});assert.equal(submitted,1);
});
test('capabilities separate implemented actions from live verification and explicitly identify mobile-only website editing', async t => {
  const call=await fixture(t);const result=await call('/v1/capabilities',null,{},'GET');
  assert.equal(result.status,200);assert.equal(result.body.result.features.profilePhoto.implemented,true);
  assert.equal(result.body.result.features.profilePhoto.liveTest,null);
  assert.equal(result.body.result.features.website.implemented,false);
  assert.match(result.body.result.features.displayName.limit,/14 days/);
  assert.equal((await call('/v1/capabilities',null,{authorization:''},'GET')).status,403);
});

test('social mutation waits match writes only and reject native failure replies', async () => {
  const {matchesMutation,waitForMutation}=require('../tools/instagram-api/mutation.cjs');
  const request=(name,method='POST')=>({method:()=>method,url:()=> 'https://www.instagram.com/api/graphql',postData:()=>new URLSearchParams({fb_api_req_friendly_name:name}).toString()});
  assert.equal(matchesMutation(request('usePolarisLikeMediaXIGLikeMutation'),'like'),true);
  assert.equal(matchesMutation(request('usePolarisLikeMediaXIGUnlikeMutation'),'unlike'),true);
  assert.equal(matchesMutation(request('usePolarisLikeMediaXIGUnlikeMutation'),'like'),false);
  assert.equal(matchesMutation(request('PolarisProfileQuery'),'follow'),false);
  assert.equal(matchesMutation(request('usePolarisLikeMediaXIGLikeMutation','GET'),'like'),false);
  await assert.rejects(waitForMutation({waitForResponse:async()=>({ok:()=>true,json:async()=>({errors:[{message:'Rejected'}]})})},'like'),/did not confirm/);
});

test('proxy preparation failure reports an actionable state without opening a browser or exposing credentials', async () => {
  const browser=new Browser({account:{username:'fixture',requestedCountry:'SG'},dataDir:'/unused',prepare:async()=>{throw Error('private proxy credential');}});
  await assert.rejects(browser.open(),e=>e.code==='PROXY_UNAVAILABLE'&&e.status===503&&!e.message.includes('private proxy credential'));
  assert.equal(browser.state,'connection-unavailable');assert.equal(browser.context,null);
});

test('account-local proxy credentials stay encrypted and country targeting still goes through verified preparation', async t => {
  const {savedProxy,prepareAccountProxy}=require('../tools/instagram-api/proxy.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'instagram-proxy-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(savedProxy(dir),null);
  const vault=new LocalVault(path.join(dir,'proxy-settings'));vault.data.proxy={scheme:'http',host:'rp.scrapegw.com',port:6060,username:'fixture-user',password:'private-proxy-secret'};vault.save();
  assert.ok(!fs.readFileSync(path.join(dir,'proxy-settings/accounts.vault'),'utf8').includes('private-proxy-secret'));
  const result=await prepareAccountProxy('SG',dir,async(country,options)=>{assert.equal(country,'SG');assert.equal((await options.read()).password,'private-proxy-secret');return {location:{country:'SG'},expiresAt:'fixture'};});
  assert.equal(result.configurationSource,'account-local-encrypted');
  fs.unlinkSync(path.join(dir,'proxy-settings/vault.key'));assert.throws(()=>savedProxy(dir),/key is missing/);
});

test('unfollow waits for a late-loading profile header before deciding the account state', {skip:!fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')}, async()=>{
  const {chromium}=require('../tools/instagram-signup/node_modules/rebrowser-playwright');const engine=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  try{const page=await engine.newPage();let submitted=0,confirmed=false;
    await page.setContent('<main id="header"></main>');
    await page.evaluate(()=>{window.following=true;setTimeout(()=>{const header=document.querySelector('main'),following=document.createElement('button');following.textContent='Following';following.onclick=()=>{const unfollow=document.createElement('button');unfollow.textContent='Unfollow';unfollow.onclick=()=>{window.following=false;header.innerHTML='<button>Follow</button>';};header.append(unfollow);};header.append(following);},200);});
    page.goto=async()=>{};page.waitForResponse=async()=>{await page.waitForFunction(()=>window.following===false);return {ok:()=>true,json:async()=>{confirmed=true;return {status:'ok'};}};};
    page.reload=async()=>{assert.equal(confirmed,true);await page.setContent('<main><button>Follow</button></main>');};
    const driver=new Browser({account:{username:'fixture'},dataDir:'/unused'});driver.page=page;driver.ready=async()=>{};driver.check=async()=>{};
    const result=await driver.follow('target',false,()=>{submitted++;});assert.equal(result.following,false);assert.equal(result.changed,true);assert.equal(submitted,1);assert.equal(result.verified,true);
  }finally{await engine.close();}
});
