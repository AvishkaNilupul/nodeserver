const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {LocalVault} = require('../epic-signup/local-vault.cjs');
const {Browser, ActionError, postUrl, username} = require('./browser.cjs');
const {validateProfilePatch} = require('./profile.cjs');
const {validateImage,normalizeImage} = require('./image.cjs');
const DEFAULT_DIR = path.join(os.homedir(), 'Library/Application Support/InstagramApiTest');
const MAKER_DIR = path.join(os.homedir(), 'Library/Application Support/InstagramAccountGenerator');

function firstAccount(directory = MAKER_DIR) {
  // Refuse missing source rather than letting LocalVault create or repair it.
  for (const file of ['accounts.vault', 'vault.key']) if (!fs.existsSync(path.join(directory, file))) throw Error('Maker vault is missing');
  const data = new LocalVault(directory).data;
  const accounts = data.accounts.filter(a => a.status === 'created').sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (!accounts[0]?.password) throw Error('First completed account has no saved credentials');
  return accounts[0];
}
function atomic(file, data) {
  const tmp = file + '.tmp'; const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function createApp({dataDir = DEFAULT_DIR, port = 4115, account = firstAccount(), browser, browserOptions = {}, token, backend} = {}) {
  fs.mkdirSync(dataDir, {recursive: true, mode: 0o700}); fs.chmodSync(dataDir, 0o700);
  const tokenFile = path.join(dataDir, 'api-token');
  if (!token) {
    if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('base64url'), {flag: 'wx', mode: 0o600});
    token = fs.readFileSync(tokenFile, 'utf8').trim(); fs.chmodSync(tokenFile, 0o600);
  }
  const backendFile=path.join(dataDir,'backend.json');
  backend ||= fs.existsSync(backendFile)?JSON.parse(fs.readFileSync(backendFile,'utf8')).backend:'browser';
  if(!['browser','http'].includes(backend))throw Error('Invalid account API backend');
  const Driver=backend==='http'?require('./http.cjs').HttpDriver:Browser;
  const driver = browser || new Driver({...browserOptions, account, dataDir, apiPort: port});
  const journalFile = path.join(dataDir, 'operations.json');
  const journal = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile, 'utf8')) : {};
  for (const op of Object.values(journal)) if (['started', 'submitted'].includes(op.state)) {
    op.state = 'uncertain'; op.error = 'Service stopped during this operation; inspect Instagram before any new attempt';
  }
  atomic(journalFile, journal);
  let busy = false;
  const app = express(); app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.get('host')) ||
        req.get('origin') || req.get('sec-fetch-site') === 'cross-site') return res.sendStatus(403);
    res.set({'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    if (req.path === '/health' && req.method === 'GET') return next();
    const supplied = req.get('authorization') || '';
    const expected = 'Bearer ' + token;
    if (Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return res.sendStatus(403);
    next();
  });
  app.use(express.json({limit: '12mb'}));
  app.get('/health', (_req, res) => res.json({ok: true, service: 'instagram-api-test'}));
  app.get('/v1/capabilities', (_req,res) => res.json({ok:true,result:require('./capabilities.cjs').capabilities(dataDir,account,driver.backend||'browser')}));
  app.get('/v1/account', (_req, res) => res.json({id: account.id, username: account.username, createdAt: account.createdAt,
    state: driver.state, verifiedIdentity: driver.identity, backend:driver.backend||'browser', busy}));
  app.get('/v1/operations/:key', (req, res) => {
    const entry = Object.hasOwn(journal, req.params.key) ? journal[req.params.key] : null;
    if (!entry) return res.sendStatus(404);
    res.json(entry);
  });
  function route(name, validate, run, mutation = true, method = 'post') {
    app[method]('/v1/' + name, async (req, res, next) => {
      let key, entry;
      try {
        const input = validate(req.body || {});
        if (mutation) {
          key = req.get('idempotency-key');
          if (!/^[A-Za-z0-9_-]{8,100}$/.test(key || '')) throw new ActionError('INVALID_KEY', 'Use an Idempotency-Key of 8–100 letters, digits, underscores or hyphens', 400);
          const hash = crypto.createHash('sha256').update(JSON.stringify({name, input, account: account.id})).digest('hex');
          if (Object.hasOwn(journal, key)) {
            entry = journal[key];
            if (entry.hash !== hash) throw new ActionError('KEY_CONFLICT', 'This key belongs to different input', 409);
            return res.status(entry.state === 'complete' ? 200 : 409).json(entry);
          }
          if (Object.keys(journal).length >= 5000) throw new ActionError('JOURNAL_FULL', 'Archive the operation journal before continuing', 409);
          entry = {key, name, hash, account: account.id, state: 'started', startedAt: new Date().toISOString()};
        }
        if (busy) throw new ActionError('BUSY', 'Another account operation is running', 409);
        busy = true;
        try {
          if (entry) { journal[key] = entry; atomic(journalFile, journal); }
          const submitted = target => {
            if (target) entry.target = {username: username(target.username), url: postUrl(target.url)};
            entry.state = 'submitted'; atomic(journalFile, journal);
          };
          const result = await run(input, submitted);
          if (entry) { Object.assign(entry, {state: 'complete', result, finishedAt: new Date().toISOString()}); atomic(journalFile, journal); }
          res.json(entry || {ok: true, result});
        } catch (error) {
          if (entry) {
            entry.state = entry.state === 'submitted' ? 'uncertain' : 'failed';
            entry.error = error instanceof ActionError ? error.message : 'Account operation failed; inspect the local diagnostics';
            entry.code = error.code || 'ACCOUNT_ERROR'; atomic(journalFile, journal);
          }
          await driver.diagnostic().catch(() => {});
          throw error;
        } finally { busy = false; }
      } catch (error) {next(error);}
    });
  }
  route('save-session', () => ({}), () => require('./session.cjs').saveSession(driver, port), false);
  route('login', b => {
    if(Object.keys(b).some(k=>k!=='network')||(b.network!==undefined&&!['proxy','direct'].includes(b.network)))throw new ActionError('INVALID_NETWORK','Use network: proxy or direct',400);
    if(b.network==='direct'&&driver.backend!=='http')throw new ActionError('DIRECT_UNSUPPORTED','Direct connections require the HTTP backend',400);
    return b;
  }, b => driver.login(b), false);
  route('verify', () => ({}), () => driver.verify(), false);
  route('close', () => ({}), async () => {await driver.close(); return {closed: true};}, false);
  route('diagnostic', () => ({}), () => driver.diagnostic(), false);
  route('profile', () => ({}), () => driver.profile(), false, 'get');
  route('authenticator-enable',b=>{if(Object.keys(b).length)throw new ActionError('INVALID_INPUT','Authenticator setup takes no client secrets',400);return {};},(_b,submitted)=>{if(driver.backend!=='http')throw new ActionError('HTTP_REQUIRED','Authenticator setup requires HTTP mode',400);return new (require('./two-factor.cjs').TwoFactorManager)(driver).enable(submitted);});
  route('profile', b => {try {return validateProfilePatch(b);} catch (error) {throw new ActionError('INVALID_PROFILE', error.message, 400);}},
    (b, submitted) => driver.updateProfile(b, submitted), true, 'patch');
  route('name', () => ({}), () => driver.name(), false, 'get');
  route('name', b => {try{return require('./name.cjs').validateName(b);}catch(error){throw new ActionError('INVALID_NAME',error.message,400);}}, (b,submitted)=>driver.updateName(b,submitted),true,'patch');
  route('like', b => {
    if ((b.url !== undefined) === (b.username !== undefined)) throw new ActionError('INVALID_TARGET', 'Supply either url or username', 400);
    if (b.username !== undefined) return {username: username(typeof b.username === 'string' ? b.username.replace(/^@/, '') : b.username)};
    return {url: postUrl(b.url)};
  }, (b, submitted) => b.username ? driver.likeLatest(b.username, submitted) : driver.like(b.url, true, submitted));
  route('unlike', b => ({url: postUrl(b.url)}), (b, submitted) => driver.like(b.url, false, submitted));
  for (const [name, enabled] of [['follow', true], ['unfollow', false]])
    route(name, b => ({username: username(b.username)}), (b, submitted) => driver.follow(b.username, enabled, submitted));
  app.get('/v1/follows',(_req,res)=>res.json({ok:true,entries:new (require('./follow-history.cjs').FollowHistory)(dataDir,account).list()}));
  route('follows/check',b=>({username:username(b.username)}),b=>driver.followStatus?driver.followStatus(b.username):Promise.reject(new ActionError('HTTP_REQUIRED','Live follow-history checks require HTTP mode',400)),false);
  route('comment', b => {
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 2200) throw new ActionError('INVALID_COMMENT', 'Comment must contain 1–2200 characters', 400);
    return {url: postUrl(b.url), text: b.text};
  }, (b, submitted) => driver.comment(b.url, b.text, submitted));
  const imageInput = b => {try {return {imageBase64:validateImage(b.imageBase64)};} catch(error) {throw new ActionError('INVALID_IMAGE',error.message,400);}};
  route('profile-photo', imageInput, async (b,submitted) => {
    const file=path.join(dataDir,'profile-photo.jpg');
    fs.writeFileSync(file,await normalizeImage(b.imageBase64,true),{mode:0o600});
    try {return await driver.updatePhoto(file,submitted);} finally {fs.unlinkSync(file);}
  });
  route('profile-photo-if-missing',imageInput,async(b,submitted)=>{
    if(driver.backend!=='http')throw new ActionError('HTTP_REQUIRED','Missing-picture updates require HTTP mode',400);
    const file=path.join(dataDir,'profile-photo-if-missing.jpg');fs.writeFileSync(file,await normalizeImage(b.imageBase64,true),{mode:0o600});
    try{return await driver.updatePhoto(file,submitted,{onlyIfMissing:true})}finally{fs.unlinkSync(file)}
  });
  route('profile-photo', () => ({}), (_b,submitted) => driver.removePhoto(submitted), true, 'delete');
  route('upload', b => {
    imageInput(b);
    if (b.caption !== undefined && (typeof b.caption !== 'string' || b.caption.length > 2200)) throw new ActionError('INVALID_CAPTION', 'Caption must be at most 2200 characters', 400);
    return {imageBase64: b.imageBase64, caption: b.caption || ''};
  }, async (b, submitted) => {
    const normalized = await normalizeImage(b.imageBase64);
    const file = path.join(dataDir, 'upload.jpg'); fs.writeFileSync(file, normalized, {mode: 0o600});
    try {return await driver.upload(file, b.caption, submitted);} finally {fs.unlinkSync(file);}
  });
  app.use((err, _req, res, _next) => {
    res.status(err instanceof ActionError ? err.status : err.type === 'entity.too.large' ? 413 : err.type === 'entity.parse.failed' ? 400 : 502)
      .json({ok: false, code: err instanceof ActionError ? err.code : 'REQUEST_FAILED',
        error: err instanceof ActionError ? err.message : 'Request failed; inspect the local diagnostics'});
  });
  return {app, driver, dataDir};
}
if (require.main === module) {
  const {app, driver, dataDir} = createApp();
  const server = app.listen(4115, '127.0.0.1', () => console.log('Instagram API test: http://127.0.0.1:4115; token file: ' + path.join(dataDir, 'api-token')));
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, async () => {server.close(); await driver.close(); process.exit(0);});
}
module.exports = {createApp, firstAccount};
