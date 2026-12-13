const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');
const {execFile} = require('node:child_process');
const valid = id => /^[a-f0-9]{24}$/.test(id || '');
const fingerprint = ip => crypto.createHash('sha256').update(ip).digest('hex');

function lookupExit() {
  return new Promise((resolve, reject) => execFile('curl', ['-fsS', '--max-time', '8',
    '--proxy', 'http://127.0.0.1:8124', 'https://ipwho.is/?epicRoute=' + crypto.randomUUID()],
  {timeout: 10000, maxBuffer: 16384}, (error, stdout) => {
    try {
      const d = JSON.parse(stdout);
      if (error || !d.success || !net.isIP(d.ip) || !/^[A-Z]{2}$/.test(d.country_code || '')) throw Error();
      resolve({ip: d.ip, country: d.country_code});
    } catch { reject(Error('Could not verify the assigned Japanese proxy exit')); }
  }));
}

function createRouteController({config, file, setConfig, lookup = lookupExit, now = Date.now}) {
  let state = {version: 1, routes: {}, blockedExits: {}}, busy = false, storageFailed = false;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.version !== 1 || !state.routes || !state.blockedExits) throw Error('Invalid route state');
  } catch (e) { if (e.code !== 'ENOENT') throw Error('Phone proxy route state needs recovery'); }
  const base = config.username.replace(/-country-[a-z]{2}(?=-|$)/ig, '')
    .replace(/-(?:state|city)-[^-]+/ig, '').replace(/-(?:sessid|session)-[a-z0-9]+/ig, '').replace(/-lifetime-\d+/ig, '');
  function save() {
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify(state) + '\n', {mode: 0o600});
      fs.renameSync(file + '.tmp', file);
    } catch { storageFailed = true; throw Error('Could not persist phone proxy route state'); }
  }
  function cooling(id, exitHash) {
    const block = state.blockedExits[exitHash];
    return block?.until > now() ? {ok: false, status: 'rate_limited', proxyRoute: id,
      proxyExitHash: exitHash, fromRouteCache: true,
      retryAfterSeconds: Math.ceil((block.until - now()) / 1000)} : null;
  }
  async function select(id) {
    if (!valid(id) || storageFailed || busy) throw Error('Phone proxy route selection is unavailable');
    const known = state.routes[id];
    const waiting = known && cooling(id, known.exitHash);
    if (waiting) return waiting;
    busy = true;
    try {
      // Only an account that has never received a verified route may try
      // alternatives for a provider country mismatch. Pin the first JP route.
      // A blocked exit returns immediately; it never triggers this fallback.
      const variants = known ? [known.variant || 0] : [0, 1, 2];
      for (const variant of variants) {
        const session = id + (variant ? '0' + variant : '');
        await setConfig({...config, username: base + '-country-jp-session-' + session + '-lifetime-120'});
        const location = await lookup();
        if (!net.isIP(location.ip)) throw Error('Invalid proxy exit');
        const exitHash = fingerprint(location.ip);
        const waitingExit = cooling(id, exitHash);
        if (waitingExit) {
          state.routes[id] = {exitHash, variant, lastUsedAt: now()}; save();
          return waitingExit;
        }
        if (location.country !== 'JP') continue;
        state.routes[id] = {exitHash, variant, lastUsedAt: now()}; save();
        return {ok: true, proxyRoute: id, proxyExitHash: exitHash};
      }
      throw Error('Proxy exit country mismatch');
    } finally { busy = false; }
  }
  function report(id, result) {
    if (!valid(id) || !state.routes[id] || storageFailed) throw Error('Unknown proxy route result');
    if (result.status === 'rate_limited') {
      const hash = state.routes[id].exitHash, old = state.blockedExits[hash] || {};
      const n = Number(result.retryAfterSeconds);
      const seconds = Number.isFinite(n) && n > 0 ? Math.max(60, n)
        : old.until && now() - old.until < 43200000 ? Math.min(86400, (old.seconds || 21600) * 2) : 21600;
      state.blockedExits[hash] = {until: Math.max(old.until || 0, now() + seconds * 1000), seconds}; save();
    }
    return {ok: true};
  }
  return {select, report};
}

function startControl({socketPath, controller}) {
  if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '', tooLarge = false;
    req.on('data', d => { body += d; if (body.length > 2048) { tooLarge = true; req.destroy(); } });
    req.on('end', async () => {
      if (tooLarge) return;
      try {
        const b = JSON.parse(body);
        const result = req.url === '/select' ? await controller.select(b.id)
          : req.url === '/result' ? controller.report(b.id, b) : null;
        if (!result) { res.writeHead(404).end(); return; }
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result));
      } catch { res.writeHead(503).end(JSON.stringify({ok: false, error: 'Proxy route controller unavailable'})); }
    });
  });
  server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
  return server;
}

function createRouteClient(socketPath = path.join(__dirname, 'proxy-control.sock')) {
  function request(endpoint, data) {
    return new Promise((resolve, reject) => {
      const req = http.request({socketPath, method: 'POST', path: endpoint,
        headers: {'Content-Type': 'application/json'}, timeout: 35000}, res => {
        let body = '';
        res.on('data', d => { body += d; if (body.length > 16384) res.destroy(); });
        res.on('error', reject);
        res.on('end', () => { try { if (res.statusCode !== 200) throw Error(); resolve(JSON.parse(body)); }
          catch { reject(Error('Phone proxy route controller unavailable')); } });
      });
      req.on('timeout', () => req.destroy(Error('Phone proxy route selection timed out')));
      req.on('error', reject); req.end(JSON.stringify(data));
    });
  }
  return {select: id => request('/select', {id}), report: (id, result) => request('/result', {...result, id})};
}
module.exports = {createRouteController, startControl, createRouteClient, fingerprint, valid};
