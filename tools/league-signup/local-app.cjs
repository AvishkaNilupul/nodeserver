const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {LocalVault} = require('../epic-signup/local-vault.cjs');
const {createMail} = require('./mail.cjs');
const {CloudSync, createUploader, loadCloudTarget} = require('./cloud-sync.cjs');
const {SERVERS, countries, serverOf, cleanCountry} = require('./regions.cjs');
const {prepareProxy, browserLocation} = require('../steam-signup/regions.cjs');
const {DurableQueue} = require('./queue.cjs');
const {CloudJobs, createJobsRpc} = require('./cloud-jobs-client.cjs');

const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'LeagueAccountGenerator');
const STAGES = new Set(['email', 'birthdate', 'username', 'password', 'terms', 'verification', 'submitted', 'challenge', 'needs-action', 'failed']);

function publicAccount(session) {
  return {
    id: session.id,
    email: session.email,
    username: session.username,
    requestedCountry: session.requestedCountry,
    proxyCountry: session.creationLocation.country,
    requestedServer: session.requestedServer,
    autoSubmit: session.autoSubmit === true,
    manualAgreements: session.manualAgreements === true,
    gameServer: null,
    gameInitialized: false,
    status: session.status,
    createdAt: session.createdAt,
    completedAt: session.completedAt || null,
    mailPending: !!session.mailPending,
    stage: session.stage || 'reserved',
    verificationCheck: session.verificationCheck ? {
      state: session.verificationCheck.state,
      startedAt: session.verificationCheck.startedAt,
      lastCheckedAt: session.verificationCheck.lastCheckedAt,
    } : null,
    cloud: session.cloud ? {
      state: session.cloud.state,
      syncedStatus: session.cloud.syncedStatus,
      lastError: session.cloud.lastError || '',
    } : null,
  };
}

function createApp({dataDir = DEFAULT_DIR, port = 4112, mail = createMail(), prepare = prepareProxy, cloudUploader = null, jobsRpc = null} = {}) {
  const app = express();
  const vault = new LocalVault(dataDir);
  const tickets = new Map();
  const finishing = new Set();
  const token = crypto.randomBytes(32).toString('base64url');
  const cloudSync = cloudUploader ? new CloudSync({vault, upload: cloudUploader}) : null;
  const queue = new DurableQueue(vault);
  const cloudJobs = jobsRpc ? new CloudJobs({queue, rpc: jobsRpc}) : null;
  let starting = false;
  let preparing = false;
  const active = () => vault.data.sessions.find(session => !['created', 'cancelled', 'parked'].includes(session.status));

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(req.get('host'))) return res.sendStatus(403);
    const origin = req.get('origin');
    const extension = /^chrome-extension:\/\/[a-p]{32}$/.test(origin || '');
    if (origin && !extension && !['http://127.0.0.1:' + port, 'http://localhost:' + port].includes(origin)) return res.sendStatus(403);
    if (req.get('sec-fetch-site') === 'cross-site' && !extension) return res.sendStatus(403);
    res.set({
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.json({limit: '8kb'}));
  const auth = (req, res, next) => {
    const value = req.get('X-Local-Token');
    if (typeof value !== 'string' || Buffer.byteLength(value) !== Buffer.byteLength(token) ||
        !crypto.timingSafeEqual(Buffer.from(value), Buffer.from(token))) return res.sendStatus(403);
    next();
  };

  function consume(body) {
    const proxy = tickets.get(body.ticket);
    if (!proxy) throw Error('Test the regional proxy again');
    const location = browserLocation(body.browserLocation, proxy);
    cleanCountry(location.country);
    tickets.delete(body.ticket);
    return {proxy, location};
  }

  app.get('/health', (_req, res) => res.json({ok: true, service: 'league-signup'}));
  app.get('/', (_req, res) => res.type('html').send(
    fs.readFileSync(path.join(__dirname, 'local.html'), 'utf8').replace('__TOKEN__', token),
  ));
  for (const filename of ['ui.js', 'style.css']) {
    app.get('/' + filename, (_req, res) => res.sendFile(path.join(__dirname, filename)));
  }
  app.get('/api/regions', auth, (_req, res) => res.json({ok: true, servers: SERVERS, countries}));
  app.get('/api/state', auth, async (_req, res, next) => {
    try {
      let pool;
      try {
        pool = await mail.status();
      } catch {
        pool = {error: 'Cloud Outlook is unavailable', exclusiveReady: false};
      }
      res.json({
        ok: true,
        pool,
        active: active() ? publicAccount(active()) : null,
        parked: vault.data.sessions.filter(session => session.status === 'parked').map(publicAccount),
        accounts: vault.data.accounts.map(publicAccount),
        cloudEnabled: !!cloudSync,
        queue: queue.publicState(),
        jobsEnabled: !!cloudJobs,
        jobsError: cloudJobs?.error || '',
      });
    } catch (error) { next(error); }
  });
  app.post('/api/queue', auth, async (req, res, next) => {
    try {
      if (queue.tasks.some(task => task.requestKey === req.body.requestKey)) {
        return res.json({ok: true, queue: queue.publicState()});
      }
      const pool = await mail.status();
      if (!pool.exclusiveReady || !Array.isArray(req.body.targets) || req.body.targets.length > pool.unused) {
        return res.status(409).json({ok: false, error: 'Not enough unused exclusive cloud inboxes for this queue'});
      }
      queue.enqueue({targets: req.body.targets, autoSubmit: req.body.autoSubmit, requestKey: req.body.requestKey});
      res.json({ok: true, queue: queue.publicState()});
    } catch (error) {next(error);}
  });
  app.post('/api/queue/stop', auth, (_req, res) => {queue.pause(); res.json({ok: true, queue: queue.publicState()});});
  app.post('/api/queue/continue', auth, (_req, res, next) => {
    try {queue.continue(); res.json({ok: true, queue: queue.publicState()});} catch (error) {next(error);}
  });
  app.post('/api/worker/poll', auth, (req, res) => {
    if (typeof req.body.busy !== 'boolean' || typeof req.body.lastError !== 'boolean') return res.sendStatus(400);
    res.json({ok: true, task: queue.poll(req.body)});
  });
  app.post('/api/worker/failure', auth, (req, res, next) => {
    try {queue.failed(req.body.taskId, req.body.leaseToken); res.json({ok: true});} catch (error) {next(error);}
  });
  app.post('/api/proxy/prepare', auth, async (req, res, next) => {
    if (preparing) return res.status(409).json({ok: false, error: 'A proxy check is already running'});
    preparing = true;
    try {
      const country = cleanCountry(req.body.country);
      const proxy = await prepare(country);
      if (proxy.location?.country !== country) throw Error('The proxy exit did not match the requested country');
      for (const [id, value] of tickets) {
        if (Date.parse(value.expiresAt) <= Date.now()) tickets.delete(id);
      }
      if (tickets.size >= 8) tickets.delete(tickets.keys().next().value);
      const ticket = crypto.randomUUID();
      tickets.set(ticket, proxy);
      res.json({ok: true, ticket, proxy});
    } catch (error) { next(error); }
    finally { preparing = false; }
  });
  app.post('/api/start', auth, async (req, res, next) => {
    if (starting || active()) return res.status(409).json({ok: false, error: 'Resume or set aside the existing signup first'});
    starting = true;
    try {
      const server = serverOf(req.body.requestedServer);
      const task = req.body.queueTaskId ? queue.task(req.body.queueTaskId, req.body.queueLease) : null;
      if (queue.current() && !task) return res.status(409).json({ok: false, error: 'Finish or stop the saved queue before starting another identity'});
      if (req.body.autoSubmit !== undefined && typeof req.body.autoSubmit !== 'boolean') {
        return res.status(400).json({ok: false, error: 'Invalid signup mode'});
      }
      const {proxy, location} = consume(req.body);
      const identity = {
        id: crypto.randomUUID(),
        username: 'l' + crypto.randomBytes(9).toString('hex'),
        password: crypto.randomBytes(15).toString('base64url') + '!7aA',
        birthDate: `${1990 + crypto.randomInt(0, 12)}-${String(crypto.randomInt(1, 13)).padStart(2, '0')}-${String(crypto.randomInt(1, 29)).padStart(2, '0')}`,
        requestedCountry: location.country,
        requestedServer: server.code,
        country: null,
        gameServer: null,
        gameInitialized: false,
        creationLocation: location,
        proxy,
        autoSubmit: req.body.autoSubmit === true,
        manualAgreements: !!task,
        status: 'reserved',
        stage: 'reserved',
        createdAt: new Date().toISOString(),
      };
      if (task) {
        if (task.autoSubmit !== identity.autoSubmit) throw Error('Queue mode does not match');
        queue.bind(task.id, req.body.queueLease, identity);
      }
      identity.email = await mail.reserve();
      vault.data.sessions.push(identity);
      vault.save();
      res.json({ok: true, session: identity});
    } catch (error) {
      if (req.body.queueTaskId) {try {queue.failed(req.body.queueTaskId, req.body.queueLease);} catch {}}
      next(error);
    }
    finally { starting = false; }
  });
  app.post('/api/resume', auth, (req, res, next) => {
    const session = active();
    if (!session) return res.status(404).json({ok: false, error: 'No interrupted signup'});
    try {
      const {proxy, location} = consume(req.body);
      if (location.country !== session.requestedCountry) throw Error('Resume must use the original signup country');
      session.proxy = proxy;
      session.lastResumeLocation = location;
      session.lastResumedAt = new Date().toISOString();
      // A resumed signup asks for a fresh code using this new mail cutoff.
      session.verificationCheck = null;
      session.autoSubmit = queue.bySession(session.id)?.remote ? false : req.body.autoSubmit === true;
      queue.resume(session);
      vault.save();
      res.json({ok: true, session});
    } catch (error) { next(error); }
  });
  app.post('/api/session/:id/park', auth, (req, res) => {
    const session = active();
    if (!session || session.id !== req.params.id || starting || finishing.has(session.id)) return res.sendStatus(409);
    session.status = 'parked';
    vault.save();
    res.json({ok: true});
  });
  app.post('/api/session/:id/restore', auth, (req, res) => {
    const session = vault.data.sessions.find(value => value.id === req.params.id && value.status === 'parked');
    if (!session || active() || starting) return res.sendStatus(409);
    session.status = 'reserved';
    vault.save();
    res.json({ok: true});
  });
  app.post('/api/session/:id/stage', auth, (req, res) => {
    const session = active();
    if (!session || session.id !== req.params.id) return res.sendStatus(404);
    if (!STAGES.has(req.body.stage)) return res.sendStatus(400);
    session.stage = req.body.stage;
    queue.stage(session);
    vault.save();
    res.json({ok: true});
  });
  app.post('/api/session/:id/verification', auth, async (req, res) => {
    const session = active();
    if (!session || session.id !== req.params.id) return res.sendStatus(404);
    const attempt = session.lastResumedAt || session.createdAt;
    if (!session.verificationCheck) {
      session.verificationCheck = {state: 'waiting', startedAt: new Date().toISOString(), lastCheckedAt: null};
    }
    const startedAt = session.verificationCheck.startedAt;
    let code = null;
    let state;
    try {
      const value = await mail.verify(session);
      code = typeof value === 'string' && /^\d{6}$/.test(value) ? value : null;
      state = code ? 'code-found' : 'waiting';
    } catch {
      state = 'read-error';
    }
    if ((session.lastResumedAt || session.createdAt) !== attempt) {
      return res.status(409).json({ok: false, error: 'Signup resumed. Check its current verification request.'});
    }
    session.verificationCheck = {state, startedAt, lastCheckedAt: new Date().toISOString()};
    if (state === 'read-error' || (state === 'waiting' && Date.now() - Date.parse(startedAt) >= 300000)) {
      const task = queue.bySession(session.id);
      if (task) queue.mark(task, 'waiting-for-user', 'Mail needs attention. This reserved identity keeps polling.');
    }
    vault.save();
    if (state === 'read-error') {
      return res.status(503).json({ok: false, error: 'Mail reader could not check this inbox. This signup and its inbox are preserved.'});
    }
    res.json({ok: true, code});
  });

  async function finalize(session) {
    if (!session.mailPending) return;
    await mail.complete(session);
    session.mailPending = false;
    vault.data.accounts.find(account => account.id === session.id).mailPending = false;
    queue.complete(session);
    vault.save();
  }

  app.post('/api/session/:id/complete', auth, async (req, res, next) => {
    const session = vault.data.sessions.find(value => value.id === req.params.id);
    if (!session) return res.sendStatus(404);
    if (finishing.has(session.id)) return res.sendStatus(409);
    finishing.add(session.id);
    try {
      if (session.status !== 'created') {
        const evidence = req.body.evidence;
        if (session !== active() || evidence?.source !== 'riot-signup-response' ||
            evidence.type !== 'success' || evidence.username !== session.username) return res.sendStatus(400);
        session.status = 'created';
        session.stage = 'created';
        session.completedAt = new Date().toISOString();
        session.mailPending = true;
        const {proxy, ...account} = session;
        vault.data.accounts.push({...account, source: 'extension', product: 'league-riot-account', level: null});
        vault.save();
      }
      await finalize(session);
      res.json({ok: true});
    } catch (error) { next(error); }
    finally { finishing.delete(session.id); }
  });
  app.post('/api/accounts/:id/retry-mail', auth, async (req, res, next) => {
    const session = vault.data.sessions.find(value => value.id === req.params.id && value.status === 'created');
    if (!session) return res.sendStatus(404);
    if (finishing.has(session.id)) return res.sendStatus(409);
    finishing.add(session.id);
    try { await finalize(session); res.json({ok: true}); }
    catch (error) { next(error); }
    finally { finishing.delete(session.id); }
  });
  app.post('/api/cloud/retry', auth, async (_req, res, next) => {
    try {
      if (!cloudSync) return res.status(409).json({ok: false, error: 'Server upload is not configured'});
      for (const session of vault.data.sessions) {
        if (session.cloud) session.cloud.nextAttemptAt = 0;
      }
      await cloudSync.runDue();
      res.json({ok: true});
    } catch (error) { next(error); }
  });
  app.post('/api/accounts/:id/reveal', auth, (req, res) => {
    const account = vault.data.accounts.find(value => value.id === req.params.id);
    if (!account) return res.sendStatus(404);
    res.json({ok: true, username: account.username, email: account.email, password: account.password, birthDate: account.birthDate});
  });
  app.use((error, _req, res, _next) => res.status(503).json({
    ok: false,
    error: /^(Choose a supported|Test the regional|Browser proxy|Resume must|The proxy exit|Cloud Outlook needs)/.test(error.message)
      ? error.message : 'Signup operation failed. Resume the same signup; its inbox stays reserved.',
  }));
  return {app, vault, token, cloudSync, queue, cloudJobs};
}

if (require.main === module) {
  const target = loadCloudTarget(DEFAULT_DIR);
  const {app, cloudSync, cloudJobs} = createApp({cloudUploader: target ? createUploader(target) : null,
    jobsRpc: target ? createJobsRpc(target) : null});
  app.listen(4112, '127.0.0.1', () => {
    cloudSync?.start();
    cloudJobs?.start();
    console.log('League creator available at http://127.0.0.1:4112');
  });
}

module.exports = {createApp, DEFAULT_DIR};
