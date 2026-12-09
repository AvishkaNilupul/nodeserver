const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {LocalVault} = require('../epic-signup/local-vault.cjs');
const {prepareProxy, browserLocation, countries, cleanCountry} = require('../steam-signup/regions.cjs');
const {createMail} = require('./mail.cjs');
const {savedCompletion} = require('./completion.cjs');
const {synthesizeIdentity} = require('./identityPool.cjs');

const PORT = 4114;
const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'InstagramAccountGenerator');
const STAGES = new Set(['reserved', 'opening', 'filling', 'ready', 'submitted', 'verification', 'confirming', 'debug-capture',
  'challenge', 'phone-required', 'needs-action', 'checking-profile', 'failed', 'created', 'interrupted', 'mail-unavailable']);
function validSettings(value, previous = {}) {
  // Identity (fullName, birthDate, password, username) is now synthesized per
  // session in identityPool.cjs. These settings only hold what the user still
  // controls: signup country, autoSubmit, signerMode, saveCookies.
  const mode = ['puppeteer','http'].includes(value.signerMode) ? value.signerMode : 'extension';
  return {country: cleanCountry(value.country || previous.country || 'US'),
    autoSubmit: value.autoSubmit === undefined ? previous.autoSubmit !== false : value.autoSubmit !== false,
    signerMode: mode,
    saveCookies: value.saveCookies === undefined ? previous.saveCookies !== false : value.saveCookies !== false};
}
function publicSession(session) {
  const {password, proxy, ...value} = session;
  return {...value, passwordSaved: !!password};
}
function event(session, stage) {
  session.stage = stage; session.updatedAt = new Date().toISOString();
  session.events ||= [];
  if (session.events.at(-1)?.stage !== stage) session.events.push({stage, at: session.updatedAt});
}
const BATCH_FOLLOW_CONCURRENCY = 3;
const BATCH_FOLLOW_MAX = 100;
const BATCH_FOLLOW_HISTORY = 24;
function cleanTargetUsername(value) {
  const normalised = String(value || '').trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(normalised)) throw Object.assign(Error('Enter an Instagram username, up to 30 letters, numbers, dots or underscores.'), {input: true});
  return normalised;
}
function publicBatchItem(item) {
  const {accountId, username, state, error, startedAt, finishedAt, operation} = item;
  const result = operation?.result || null;
  const outcome = result && operation?.state === 'complete' && result.verified === true
    ? {verified: true, following: !!result.following, requested: !!result.requested, changed: result.changed !== false}
    : null;
  return {accountId, username, state, error, startedAt, finishedAt, operationState: operation?.state || null, outcome};
}
function publicBatch(batch) {
  const items = batch.items.map(publicBatchItem);
  const counts = items.reduce((acc, item) => {acc[item.state] = (acc[item.state] || 0) + 1; return acc;}, {});
  return {id: batch.id, target: batch.target, createdAt: batch.createdAt, finishedAt: batch.finishedAt || null,
    status: batch.status, items, counts, requested: batch.requested, available: batch.available};
}
function createApp({dataDir = DEFAULT_DIR, port = PORT, mail = createMail(), prepare = prepareProxy,
  prepareDirect = () => require('../instagram-api/proxy.cjs').prepareDirectConnection(), signer, apiSessionRoot} = {}) {
  const vault = new LocalVault(dataDir), app = express(), tickets = new Map();
  const token = crypto.randomBytes(32).toString('base64url');
  let starting = false, preparing = false, statusCache = null, statusAt = 0, signupStartError = null;
  const finishing = new Set();
  const batches = new Map();
  const busyAccounts = new Set();
  vault.data.settings ||= {country: 'US', autoSubmit: true, signerMode: 'extension', saveCookies: true};
  // Older vaults carried per-settings identity fields; identityPool.cjs now
  // owns that per-session, so prune anything stale on load.
  for (const dead of ['password', 'birthDate', 'fullName', 'usernamePrefix']) delete vault.data.settings[dead];
  if (!vault.data.settings.signerMode) vault.data.settings.signerMode = 'extension';
  if (typeof vault.data.settings.saveCookies !== 'boolean') vault.data.settings.saveCookies = true;
  const puppeteerRuns = new Map();
  const origins = new Set(['http://127.0.0.1:' + port, 'http://localhost:' + port]);
  const active = () => vault.data.sessions.find(session => !['created', 'parked', 'dead', 'suspended'].includes(session.status));
  const find = id => vault.data.sessions.find(s => s.id === id) || vault.data.accounts.find(s => s.id === id);
  async function saveCompletionCookies(session, storageState) {
    if (session.saveCookies === false) session.cookieSave = {status:'disabled'};
    else {
      try {
        const saved = await require('../instagram-api/session.cjs').saveSignupSession(session, storageState, apiSessionRoot);
        session.cookieSave = {status:'saved',savedAt:saved.savedAt,cookieCount:saved.cookieCount,encrypted:true};
      } catch {
        session.cookieSave = {status:'failed',error:'Login cookies could not be saved. The account and browser profile are retained.'};
      }
    }
    const account = vault.data.accounts.find(value => value.id === session.id);
    if (account) account.cookieSave = structuredClone(session.cookieSave);
    vault.save();
    return {cookiesSaved:session.cookieSave.status === 'saved' || session.cookieSave.status === 'disabled'};
  }
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(req.get('host'))) return res.sendStatus(403);
    const origin = req.get('origin');
    if (origin && !origins.has(origin) && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return res.sendStatus(403);
    if (req.get('sec-fetch-site') === 'cross-site' && !origin?.startsWith('chrome-extension://')) return res.sendStatus(403);
    res.set({'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"});
    next();
  });
  app.use(express.json({limit: '12mb'}));
  const auth = (req, res, next) => {
    const supplied = req.get('X-Local-Token');
    if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(token) ||
        !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) return res.sendStatus(403);
    next();
  };
  app.get('/health', (_req, res) => res.json({ok: true, service: 'instagram-signup'}));
  app.get('/authenticator',(_q,r)=>r.type('html').send(fs.readFileSync(path.join(__dirname,'authenticator.html'),'utf8').replace('__TOKEN__',token)));
  app.get('/', (_req, res) => res.type('html').send(fs.readFileSync(path.join(__dirname, 'local.html'), 'utf8').replace('__TOKEN__', token)));
  for (const file of ['ui.js', 'style.css', 'signup-progress.js', 'authenticator-ui.js']) app.get('/' + file, (_req, res) => res.sendFile(path.join(__dirname, file)));
  app.get('/api/state', auth, async (_req, res) => {
    if (Date.now() - statusAt > 15000) {
      try {statusCache = await mail.status();} catch {statusCache = {authority: 'unavailable', error: 'Cloud Outlook is unavailable'};}
      statusAt = Date.now();
    }
    const settings = vault.data.settings;
    const history = new Map(vault.data.accounts.map(s => [s.id, s]));
    for (const session of vault.data.sessions) history.set(session.id, session);
    res.json({ok: true, pool: statusCache, settings, countries,
      active: active() ? publicSession(active()) : null, history: [...history.values()].map(s => ({...publicSession(s), apiSession: require('../instagram-api/session.cjs').accountSession(s, apiSessionRoot)})).reverse()});
  });
  app.get('/api/signup-status', auth, (_req,res) => {
    const brief=s=>s?Object.fromEntries(['id','username','status','stage','source','signupBackend','createdAt','updatedAt','completedAt','cookieSave','lastSignerError'].map(k=>[k,s[k]])):null;
    const latest=[...vault.data.sessions].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))[0];
    res.json({ok:true,starting,startError:signupStartError,active:brief(active()),latest:brief(latest),running:[...puppeteerRuns.keys()]});
  });
  app.post('/api/settings', auth, (req, res, next) => {
    try {vault.data.settings = validSettings(req.body, vault.data.settings); vault.save(); res.json({ok: true});}
    catch (error) {error.input = true; next(error);}
  });
  app.post('/api/proxy/prepare', auth, async (req, res, next) => {
    if (preparing) return res.status(409).json({ok: false, error: 'A proxy check is already running'});
    preparing = true;
    try {
      const country = cleanCountry(req.body.country || vault.data.settings.country);
      const proxy = await prepare(country);
      for (const [id, p] of tickets) if (Date.parse(p.expiresAt) <= Date.now()) tickets.delete(id);
      if (tickets.size >= 8) tickets.delete(tickets.keys().next().value);
      const ticket = crypto.randomUUID(); tickets.set(ticket, proxy);
      res.json({ok: true, ticket, proxy});
    } catch (error) {next(error);} finally {preparing = false;}
  });
  function consume(body, expectedCountry) {
    const proxy = tickets.get(body.ticket);
    if (!proxy) throw Error('Test the proxy again');
    const location = browserLocation(body.browserLocation, proxy);
    if (expectedCountry && location.country !== expectedCountry) throw Error('The proxy exit does not match the saved country');
    tickets.delete(body.ticket);
    return {proxy, location};
  }
  app.post('/api/start', auth, async (req, res, next) => {
    if (starting || active()) return res.status(409).json({ok: false, error: 'Resume or set aside the existing signup first'});
    starting = true;
    try {
      const settings = validSettings(vault.data.settings);
      const {proxy, location} = consume(req.body, settings.country);
      const identity = synthesizeIdentity({country: settings.country});
      const session = {id: crypto.randomUUID(), email: null, username: identity.username,
        password: identity.password, birthDate: identity.birthDate, fullName: identity.fullName, autoSubmit: settings.autoSubmit,
        requestedCountry: settings.country, proxy, creationLocation: location, proxyHistory: [{...location, kind: 'start'}],
        status: 'allocating', stage: 'reserved', createdAt: new Date().toISOString(), events: [], emailVerified: false,
        completionEvidence: null, mailPending: false, saveCookies:settings.saveCookies, source: 'instagram-extension',
        identitySource: 'synthesized-per-session', traceSignup: req.body.traceSignup === true};
      // Save the identity before returning it to a browser. Interrupted work keeps this same inbox.
      vault.data.sessions.push(session); event(session, 'reserved'); vault.save();
      try {
        const picked = await mail.reserve();
        session.email = typeof picked === 'string' ? picked : picked.email;
        session.mailboxChecks = typeof picked === 'string' ? [] : picked.rejected;
        session.status = 'reserved';
      }
      catch (error) {
        if (error.reservedEmail) session.email = error.reservedEmail;
        if (error.mailboxChecks) session.mailboxChecks = error.mailboxChecks;
        session.allocationUncertain = true; event(session, 'needs-action'); vault.save(); throw error;
      }
      vault.save(); statusAt = 0;
      res.json({ok: true, session});
    } catch (error) {next(error);} finally {starting = false;}
  });
  app.post('/api/resume', auth, async (req, res, next) => {
    if (starting) return res.sendStatus(409);
    starting = true;
    try {
      const session = active();
      if (!session) return res.status(409).json({ok: false, error: 'No signup to resume'});
      if (!session.email || session.allocationUncertain) return res.status(409).json({ok: false, error: 'Cloud inbox reservation needs reconciliation before resuming. Do not allocate another inbox.'});
      const {proxy, location} = consume(req.body, session.requestedCountry);
      session.proxy = proxy; session.creationLocation = location; session.proxyHistory.push({...location, kind: 'resume'});
      session.lastResumedAt = new Date().toISOString(); event(session, 'opening'); vault.save();
      res.json({ok: true, session});
    } catch (error) {next(error);} finally {starting = false;}
  });
  app.post('/api/signer/start', auth, async (req, res, next) => {
    if (starting || active()) return res.status(409).json({ok: false, error: 'Resume or set aside the existing signup first'});
    starting = true; signupStartError = null;
    try {
      const settings = validSettings(vault.data.settings);
      if (!['puppeteer','http'].includes(settings.signerMode)) throw Object.assign(Error('Choose the browser or requests-only signup mode first'), {input: true});
      if (req.body.signupBackend !== undefined && !['http','browser'].includes(req.body.signupBackend)) throw Object.assign(Error('Choose a valid signup mode'),{input:true});
      const httpMode = req.body.signupBackend ? req.body.signupBackend === 'http' : settings.signerMode === 'http';
      if (httpMode && !settings.autoSubmit) throw Object.assign(Error('Enable automatic signup to use requests-only mode'),{input:true});
      if (req.body.network !== undefined && !['direct','proxy'].includes(req.body.network)) throw Object.assign(Error('Choose direct or proxy networking'),{input:true});
      const networkMode = req.body.network === 'direct' ? 'direct' : 'proxy';
      const configuredCountry = cleanCountry(req.body.country || settings.country);
      const connection = networkMode === 'direct' ? await prepareDirect() : await prepare(configuredCountry);
      if (networkMode === 'direct' && (!require('net').isIP(connection.location?.ip) || !/^[A-Z]{2}$/.test(connection.location?.country))) throw Error('Direct connection could not be verified');
      const country = networkMode === 'direct' ? connection.location.country : configuredCountry;
      const proxy = networkMode === 'direct' ? null : connection;
      const location = networkMode === 'direct'
        ? {...connection.location,kind:'direct',source:'direct-local-network',verifiedAt:new Date().toISOString()}
        : {ip: proxy.host, country, city: '', region: '', kind: 'proxy', source: 'cloud-proxy-exit', verifiedAt: new Date().toISOString()};
      const identity = synthesizeIdentity({country});
      const session = {id: crypto.randomUUID(), email: null, username: identity.username,
        password: identity.password, birthDate: identity.birthDate, fullName: identity.fullName, autoSubmit: settings.autoSubmit,
        requestedCountry: networkMode === 'direct' ? country : settings.country, configuredCountry, networkMode, proxy, creationLocation: location, proxyHistory: [{...location, kind: 'start'}],
        status: 'allocating', stage: 'reserved', createdAt: new Date().toISOString(), events: [], emailVerified: false,
        completionEvidence: null, mailPending: false, saveCookies:settings.saveCookies, resendCodeOnce:req.body.resendCodeOnce === true, source: httpMode ? 'instagram-http' : 'instagram-puppeteer',
        identitySource: 'synthesized-per-session', traceSignup: req.body.traceSignup === true};
      vault.data.sessions.push(session); event(session, 'reserved'); vault.save();
      try {
        const picked = await mail.reserve();
        session.email = typeof picked === 'string' ? picked : picked.email;
        session.mailboxChecks = typeof picked === 'string' ? [] : picked.rejected;
        session.status = 'reserved';
      } catch (error) {
        if (error.reservedEmail) session.email = error.reservedEmail;
        if (error.mailboxChecks) session.mailboxChecks = error.mailboxChecks;
        session.allocationUncertain = true; event(session, 'needs-action'); vault.save(); throw error;
      }
      vault.save(); statusAt = 0;
      const runSigner = signer || (httpMode ? require('./http-signer.cjs') : require('./puppeteer-signer.cjs')).runSigner;
      session.signupBackend = httpMode ? 'http' : 'browser';
      vault.save();
      const pollCode = async (identity, {timeout = 120_000} = {}) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          try {const r = await mail.verify(identity); const code = typeof r === 'string' ? r : r?.code; if (code) return code;}
          catch (error) {if (error.code === 'EXPIRED_MAIL_GRANT') throw error;}
          await new Promise(r => setTimeout(r, 3000));
        }
        return null;
      };
      puppeteerRuns.set(session.id, {startedAt: Date.now()});
      (async () => {
        try {
          const outcome = await runSigner({identity: session, proxy, country, dataDir,
            mail: {pollCode},
            callbacks: {
              onStage: async (name, extra = {}) => {
                if (!STAGES.has(name)) return;
                if (extra.username) session.username = extra.username;
                if (extra.fullName) session.fullName = extra.fullName;
                if (extra.fingerprintSeed) session.fingerprintSeed = extra.fingerprintSeed;
                if (extra.signerTimezone || extra.timezone) session.signerTimezone = extra.signerTimezone || extra.timezone;
                if (extra.signerChromeVersion || extra.chromeVersion) session.signerChromeVersion = extra.signerChromeVersion || extra.chromeVersion;
                if (extra.directConnectionVerified === true) {session.directConnectionVerified = true;session.browserCountry = extra.browserCountry;}
                if (extra.phase) session.signerPhase = extra.phase;
                if (extra.httpSignup) session.httpSignup = extra.httpSignup;
                if (extra.resendEvidence) session.resendEvidence = {attempted:extra.resendEvidence.attempted === true,
                  entryClicked:extra.resendEvidence.entryClicked === true,confirmationClicked:extra.resendEvidence.confirmationClicked === true,
                  reason:['clicked','page-changed','control-unavailable','pending'].includes(extra.resendEvidence.reason) ? extra.resendEvidence.reason : 'pending',
                  observedAt:new Date().toISOString()};
                if (extra.diagnosticUrl) session.diagnosticUrl = String(extra.diagnosticUrl).slice(0, 400);
                if (extra.diagnosticBody) session.diagnosticBody = String(extra.diagnosticBody).slice(0, 1200);
                if (extra.diagnosticScreenshot) session.diagnosticScreenshot = String(extra.diagnosticScreenshot).slice(0, 400);
                if (extra.error) session.lastSignerError = String(extra.error).slice(0, 600);
                if (name === 'confirming') session.verificationSubmitted = true;
                event(session, name);
                if (name === 'created') {
                  session.status = 'created'; session.emailVerified = true; session.completedAt = new Date().toISOString();
                  session.completionEvidence = {source: extra.source || 'instagram-own-profile', username: session.username, observedAt: session.completedAt};
                  session.mailPending = true;
                  delete session.proxy;
                  if (!vault.data.accounts.some(x => x.id === session.id)) vault.data.accounts.push(structuredClone(session));
                }
                vault.save();
                if (name === 'created') return saveCompletionCookies(session, extra.storageState);
              },
            },
          });
          if (outcome?.finalStage === 'created' && session.mailPending) {
            try {await mail.complete(session); session.mailPending = false; const account = vault.data.accounts.find(v => v.id === session.id); if (account) account.mailPending = false; vault.save(); statusAt = 0;}
            catch {}
          }
        } catch (error) {
          session.lastSignerError = String(error.message || error).slice(0, 400);
          if (!['created', 'challenge', 'phone-required'].includes(session.stage)) event(session, 'failed');
          vault.save();
        } finally {puppeteerRuns.delete(session.id);}
      })().catch(() => {});
      res.json({ok: true, session});
    } catch (error) {signupStartError={at:new Date().toISOString(),message:error.input?error.message:'Signup could not start. Check the mail and proxy connection.'};next(error);} finally {starting = false;}
  });
  app.post('/api/signer/cancel', auth, (req, res) => {
    const session = active();
    if (!session || !['instagram-puppeteer','instagram-http'].includes(session.source)) return res.sendStatus(409);
    puppeteerRuns.delete(session.id);
    session.status = 'parked'; event(session, 'interrupted'); vault.save();
    res.json({ok: true});
  });
  app.get('/api/signer/running', auth, (_req, res) => res.json({ok: true, running: [...puppeteerRuns.keys()]}));
  app.post('/api/session/:id/park', auth, (req, res) => {
    const session = active();
    if (starting || !session || session.id !== req.params.id || finishing.has(session.id)) return res.sendStatus(409);
    session.status = 'parked'; event(session, 'interrupted'); vault.save(); res.json({ok: true});
  });
  app.post('/api/session/:id/restore', auth, (req, res) => {
    const session = find(req.params.id);
    if (starting || active() || session?.status !== 'parked') return res.sendStatus(409);
    session.status = 'reserved'; vault.save(); res.json({ok: true});
  });
  app.post('/api/session/:id/stage', auth, (req, res) => {
    const session = active();
    if (!session || session.id !== req.params.id || !STAGES.has(req.body.stage) || req.body.stage === 'created') return res.sendStatus(409);
    event(session, req.body.stage);
    // Persist useful browser metadata; do not accept arbitrary page text or credentials into event logs.
    if (req.body.browser) {
      const value = req.body.browser;
      session.browser = {userAgent: String(value.userAgent || '').slice(0, 400), language: String(value.language || '').slice(0, 30),
        timezone: String(value.timezone || '').slice(0, 100), viewport: String(value.viewport || '').slice(0, 40),
        extensionVersion: String(value.extensionVersion || '').slice(0, 30)};
    }
    vault.save(); res.json({ok: true});
  });
  app.post('/api/session/:id/verification', auth, async (req, res, next) => {
    const session = active();
    if (!session || session.id !== req.params.id) return res.sendStatus(409);
    try {const result = await mail.verify(session); res.json({ok: true, ...(result || {})});}
    catch (error) {
      if (error.code === 'EXPIRED_MAIL_GRANT') {
        session.mailIssue = {code: 'expired-mail-grant', observedAt: new Date().toISOString()};
        event(session, 'mail-unavailable'); vault.save();
      }
      next(error);
    }
  });
  async function finalize(session) {
    await mail.complete(session); session.mailPending = false;
    const account = vault.data.accounts.find(value => value.id === session.id);
    if (account) account.mailPending = false;
    vault.save(); statusAt = 0;
  }
  app.post('/api/session/:id/recover', auth, async (req, res, next) => {
    const session = find(req.params.id);
    if (!session || session.source !== 'instagram-puppeteer' || starting || finishing.has(session.id) || puppeteerRuns.has(session.id)) return res.sendStatus(409);
    if (session.status !== 'created' && session !== active()) return res.sendStatus(409);
    finishing.add(session.id);
    try {
      if (session.status !== 'created') {
        const {signerIdentity} = require('./puppeteer-signer.cjs');
        const identity = signerIdentity(session);
        const evidence = savedCompletion(dataDir, session, identity);
        if (!evidence) return res.status(409).json({ok: false, error: 'No matching saved completion evidence. Keep this signup for inspection.'});
        if (session.username !== identity.username) session.requestedUsername = session.username;
        Object.assign(session, identity, {status: 'created', emailVerified: true, completedAt: evidence.observedAt,
          completionEvidence: evidence, mailPending: true});
        event(session, 'created');
        delete session.proxy;
        if (!vault.data.accounts.some(value => value.id === session.id)) vault.data.accounts.push(structuredClone(session));
        vault.save();
      }
      if (session.mailPending) await finalize(session);
      res.json({ok: true});
    } catch (error) {next(error);} finally {finishing.delete(session.id);}
  });
  app.post('/api/session/:id/complete', auth, async (req, res, next) => {
    const session = find(req.params.id);
    if (!session || finishing.has(session.id)) return res.sendStatus(409);
    finishing.add(session.id);
    try {
      if (session.status !== 'created') {
        if (session !== active() || req.body.evidence?.source !== 'instagram-own-profile' ||
            req.body.evidence.username !== session.username || req.body.evidence.emailVerified !== true) return res.sendStatus(400);
        session.status = 'created'; session.emailVerified = true; session.completedAt = new Date().toISOString();
        session.completionEvidence = {source: 'instagram-own-profile', username: session.username, observedAt: session.completedAt};
        session.mailPending = true; event(session, 'created');
        delete session.proxy;
        if (!vault.data.accounts.some(value => value.id === session.id)) vault.data.accounts.push(structuredClone(session));
        vault.save();
      }
      if (session.saveCookies === true && session.cookieSave?.status !== 'saved') await saveCompletionCookies(session, req.body.storageState);
      if (session.mailPending) await finalize(session);
      if (session.cookieSave?.status === 'failed') return res.status(409).json({ok:false,error:session.cookieSave.error});
      res.json({ok: true});
    } catch (error) {next(error);} finally {finishing.delete(session.id);}
  });
  app.post('/api/accounts/:id/api-connect', auth, async (req, res) => {
    const account = find(req.params.id);
    if (!account || account.status !== 'created') return res.sendStatus(404);
    try {res.json({ok: true, ...await require('./account-actions.cjs').runAccountAction(account, {action:'check'}, apiSessionRoot)});}
    catch (error) {res.status(409).json({ok: false, code:error.code, error: 'Direct API session could not be verified. No proxy or browser fallback was used.'});}
  });
  app.post('/api/accounts/:id/actions', auth, async (req, res) => {
    const account = find(req.params.id);
    if (!account || account.status !== 'created') return res.sendStatus(404);
    try {res.json({ok:true, ...await require('./account-actions.cjs').runAccountAction(account, req.body, apiSessionRoot)});}
    catch (error) {res.status(error.input ? 400 : 409).json({ok:false, code:error.code, uncertain:!!error.uncertain,
      error:error.input ? error.message : 'Direct API action could not finish. Check the operation result before trying again; no proxy or browser fallback was used.'});}
  });
  app.get('/api/accounts/:id/follows',auth,(req,res,next)=>{
    try{const account=find(req.params.id);if(!account||account.status!=='created')return res.sendStatus(404);const directory=require('../instagram-api/session.cjs').accountDirectory(account,apiSessionRoot);const entries=new (require('../instagram-api/follow-history.cjs').FollowHistory)(directory,account).list();res.json({ok:true,entries});}catch(error){next(error)}
  });
  app.post('/api/accounts/:id/reveal', auth, (req, res) => {
    const session = find(req.params.id);
    if (!session) return res.sendStatus(404);
    const {proxy, ...details} = session;
    res.json({ok: true, account: details});
  });
  function eligibleFollowers(target) {
    const {accountSession} = require('../instagram-api/session.cjs');
    const lower = target.toLowerCase();
    return vault.data.accounts.filter(account => {
      if (account.status !== 'created') return false;
      if (account.username.toLowerCase() === lower) return false;
      if (busyAccounts.has(account.id)) return false;
      const session = accountSession(account, apiSessionRoot);
      return session && session.backend === 'http';
    });
  }
  app.get('/api/batch/follow/eligible', auth, (req, res) => {
    let target;
    try {target = cleanTargetUsername(req.query.username || '');}
    catch {return res.json({ok: true, count: 0, invalid: true});}
    res.json({ok: true, count: eligibleFollowers(target).length});
  });
  app.post('/api/batch/follow', auth, (req, res, next) => {
    try {
      const target = cleanTargetUsername(req.body?.username);
      const requested = Number(req.body?.count);
      if (!Number.isInteger(requested) || requested < 1 || requested > BATCH_FOLLOW_MAX)
        throw Object.assign(Error('Choose a count between 1 and ' + BATCH_FOLLOW_MAX + '.'), {input: true});
      const pool = eligibleFollowers(target);
      if (!pool.length) return res.status(409).json({ok: false, error: 'No idle created accounts with a direct API session are available right now.'});
      const picked = pool.slice(0, requested);
      for (const account of picked) busyAccounts.add(account.id);
      const batch = {
        id: crypto.randomUUID(), target, createdAt: new Date().toISOString(), finishedAt: null,
        status: 'running', cancelRequested: false, requested, available: pool.length,
        items: picked.map(account => ({accountId: account.id, username: account.username, state: 'queued'})),
      };
      batches.set(batch.id, batch);
      while (batches.size > BATCH_FOLLOW_HISTORY) batches.delete(batches.keys().next().value);
      const {runAccountAction} = require('./account-actions.cjs');
      const concurrency = Math.min(BATCH_FOLLOW_CONCURRENCY, batch.items.length);
      let cursor = 0;
      const worker = async () => {
        while (true) {
          const index = cursor++;
          if (index >= batch.items.length) return;
          const item = batch.items[index];
          if (batch.cancelRequested) {item.state = 'skipped'; item.error = 'Batch stopped before this account ran'; busyAccounts.delete(item.accountId); continue;}
          item.state = 'running'; item.startedAt = new Date().toISOString();
          const account = find(item.accountId);
          if (!account) {item.state = 'failed'; item.error = 'Account record disappeared'; item.finishedAt = new Date().toISOString(); busyAccounts.delete(item.accountId); continue;}
          const key = crypto.randomBytes(16).toString('hex');
          item.operationKey = key;
          try {
            const result = await runAccountAction(account, {action: 'follow', key, username: target}, apiSessionRoot);
            item.operation = result.operation;
            const state = result.operation?.state;
            item.state = state === 'complete' ? 'complete' : state === 'failed' ? 'failed' : 'uncertain';
            if (state !== 'complete') item.error = result.operation?.error || 'Follow did not confirm';
          } catch (error) {
            item.state = error.uncertain ? 'uncertain' : 'failed';
            item.error = error.input ? error.message
              : error.code === 'BUSY' ? 'Account was already busy with another action'
              : error.code === 'API_UNAVAILABLE' ? 'Account API could not be reached'
              : 'Follow could not finish; check the account before retrying';
          } finally {
            item.finishedAt = new Date().toISOString();
            busyAccounts.delete(item.accountId);
          }
        }
      };
      Promise.all(Array.from({length: concurrency}, worker))
        .catch(() => {})
        .finally(() => {
          batch.status = batch.cancelRequested ? 'stopped' : 'done';
          batch.finishedAt = new Date().toISOString();
          for (const item of batch.items) busyAccounts.delete(item.accountId);
        });
      res.json({ok: true, batch: publicBatch(batch)});
    } catch (error) {next(error);}
  });
  app.get('/api/batch/follow/:id', auth, (req, res) => {
    const batch = batches.get(req.params.id);
    if (!batch) return res.sendStatus(404);
    res.json({ok: true, batch: publicBatch(batch)});
  });
  app.post('/api/batch/follow/:id/stop', auth, (req, res) => {
    const batch = batches.get(req.params.id);
    if (!batch) return res.sendStatus(404);
    batch.cancelRequested = true;
    res.json({ok: true, batch: publicBatch(batch)});
  });
  const authenticator=require('./authenticator-routes.cjs').registerAuthenticator({app,auth,vault,dataDir,apiSessionRoot});
  const publicProfiles=require('./public-profile.cjs').registerPublicProfiles({app,auth,vault,dataDir});
  app.use((error, _req, res, _next) => res.status(error.input ? 400 : 503).json({ok: false,
    error: error.input ? error.message : 'Operation could not finish. Check cloud mail/proxy connectivity; keep the same signup to resume.'}));
  return {app, vault, token, authenticator, publicProfiles};
}
if (require.main === module) createApp().app.listen(PORT, '127.0.0.1', () => console.log('Instagram Studio: http://127.0.0.1:' + PORT));
module.exports = {createApp, DEFAULT_DIR, PORT, validSettings, publicSession, cleanTargetUsername, BATCH_FOLLOW_MAX, BATCH_FOLLOW_CONCURRENCY};
