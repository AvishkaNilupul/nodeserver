const fs = require('fs');
const path = require('path');
const os = require('os');
const {LocalVault} = require('../epic-signup/local-vault.cjs');
const ROOT = path.join(os.homedir(), 'Library/Application Support/InstagramApiTest/accounts');
function sessionVault(dataDir) {
  const dir = path.join(dataDir, 'saved-session');
  if (!fs.existsSync(path.join(dir, 'accounts.vault'))) return null;
  if (!fs.existsSync(path.join(dir, 'vault.key'))) throw Error('Saved session key is missing');
  return new LocalVault(dir);
}
function readSession(dataDir, account) {
  const record = sessionVault(dataDir)?.data.accounts[0];
  if (!record) return null;
  if (record.id !== account.id || record.username !== account.username) throw Error('Saved session identity mismatch');
  return record;
}
function metadata(record) {
  if (!record) return null;
  const serviceConfigured = Number.isInteger(record.port) && record.port >= 1024 && record.port <= 65535 && record.port !== 4114;
  return {saved: true, username: record.username, savedAt: record.savedAt, verifiedAt: record.verifiedAt,
    cookieCount: record.storageState.cookies.length, country: record.country,
    apiUrl: serviceConfigured ? 'http://127.0.0.1:' + record.port : null, serviceConfigured,
    encrypted: true, backend:record.backend||'browser',browserRequired:record.backend!=='http'};
}
async function saveSession(driver, port = driver.apiPort, {allowUnconfigured = false} = {}) {
  if (!driver.context || driver.state !== 'ready' || driver.identity !== driver.account.username)
    throw Error('Verify the signed-in account before saving its session');
  if (!(allowUnconfigured && port === null) && (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 4114)) throw Error('Invalid API port');
  const storageState = await driver.context.storageState();
  if (!storageState.cookies.some(c => c.name === 'sessionid' && c.value && /(^|\.)instagram\.com$/.test(c.domain.replace(/^\./, '')) && (c.expires <= 0 || c.expires * 1000 > Date.now())))
    throw Error('No active Instagram session cookie to save');
  const vault = new LocalVault(path.join(driver.dataDir, 'saved-session'));
  const record = {id: driver.account.id, username: driver.account.username,
    country: driver.account.requestedCountry || driver.account.creationLocation?.country,
    port, backend:driver.backend||'browser', savedAt: new Date().toISOString(), verifiedAt: driver.verifiedAt || null, storageState};
  vault.data.accounts = [record]; vault.save();
  return metadata(record);
}
async function saveSignupSession(account, storageState, root = ROOT) {
  if (account.status !== 'created' || account.completionEvidence?.username !== account.username)
    throw Error('Matching completed account evidence is required');
  if (!Array.isArray(storageState?.cookies) || storageState.cookies.length > 1000)
    throw Error('Browser cookie snapshot is unavailable');
  const cookies = storageState.cookies.filter(c => typeof c?.domain === 'string' && /(^|\.)instagram\.com$/.test(c.domain.replace(/^\./, '')));
  const origins = (Array.isArray(storageState.origins) ? storageState.origins : []).filter(value => {
    try {const url = new URL(value.origin); return url.protocol === 'https:' && /(^|\.)instagram\.com$/.test(url.hostname);} catch {return false;}
  });
  const dataDir = accountDirectory(account, root);
  const previous = readSession(dataDir, account);
  const saved = await saveSession({account, dataDir, backend:'http', state:'ready', identity:account.username,
    verifiedAt:account.completionEvidence.observedAt, context:{storageState:async()=>({cookies,origins})}}, previous?.port ?? null, {allowUnconfigured:true});
  const backendFile = path.join(dataDir, 'backend.json');
  if (!fs.existsSync(backendFile)) fs.writeFileSync(backendFile, JSON.stringify({backend:'http'}) + '\n', {mode:0o600});
  return saved;
}
function accountDirectory(account, root = ROOT) {
  if (!/^[A-Za-z0-9-]+$/.test(account.id)) throw Error('Invalid account ID');
  return path.join(root, account.id);
}
function accountSession(account, root = ROOT) {
  return metadata(readSession(accountDirectory(account, root), account));
}
async function connectAccount(account, root = ROOT) {
  const directory = accountDirectory(account, root), record = readSession(directory, account);
  if (!record) throw Error('No API session saved for this account');
  if (!metadata(record).serviceConfigured) throw Error('Cookies are saved; this account has no configured API service yet');
  const token = fs.readFileSync(path.join(directory, 'api-token'), 'utf8').trim();
  const base = metadata(record).apiUrl;
  const headers = {authorization: 'Bearer ' + token, 'content-type': 'application/json'};
  const response = await fetch(base + '/v1/account', {headers, signal: AbortSignal.timeout(5000)});
  const current = await response.json();
  if (!response.ok || current.id !== account.id || current.username !== account.username) throw Error('API account mismatch');
  // An expired connection must close first; the persistent profile and backup survive.
  if (current.state === 'connection-expired') {
    const closed = await fetch(base + '/v1/close', {method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(15000)});
    if (!closed.ok) throw Error('Could not close the expired API connection');
  }
  const login = () => fetch(base + '/v1/login', {method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(120000)});
  let result = await login(), data = await result.json();
  if (!result.ok && data.code === 'CONNECTION_EXPIRED') {
    const closed = await fetch(base + '/v1/close', {method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(15000)});
    if (!closed.ok) throw Error('Could not close the expired API connection');
    result = await login(); data = await result.json();
  }
  if (!result.ok) throw Error(data.error || 'Could not open saved session');
  return {session: accountSession(account, root), identity: data.result};
}
module.exports = {saveSession, saveSignupSession, readSession, metadata, accountSession, connectAccount, accountDirectory};
