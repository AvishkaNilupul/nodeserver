const BASE = 'http://127.0.0.1:4112';
const SIGNUP_URL = 'https://xsso.leagueoflegends.com/login?uri=https%3A%2F%2Fsignup.leagueoflegends.com%2Fen-us%2Fsignup%2Fredownload&prompt=signup';
const inflight = new Set();
const authAttempts = new Map();

async function api(path, body) {
  const {localToken} = await chrome.storage.session.get('localToken');
  if (!localToken) throw Error('Open the local generator and connect the extension');
  const response = await fetch(BASE + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'X-Local-Token': localToken, 'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  let result;
  try {result = await response.json();} catch {}
  if (!response.ok || !result?.ok) throw Error(result?.error || 'Local generator rejected the request. Reopen its page or resume the signup.');
  return result;
}

async function clearProxy() {
  try {await chrome.proxy.settings.clear({scope: 'incognito_session_only'});} catch {}
  authAttempts.clear();
}

async function finish(active) {
  if (inflight.has('finish')) return;
  inflight.add('finish');
  try {
    await api('/api/session/' + active.session.id + '/complete', {evidence: active.completionEvidence});
    await chrome.storage.session.remove('active');
    await chrome.storage.session.set({lastError: ''});
    await chrome.windows.remove(active.windowId).catch(() => {});
    await clearProxy();
  } finally {
    inflight.delete('finish');
  }
}

async function prerequisites() {
  const privateAllowed = await new Promise(resolve => chrome.extension.isAllowedIncognitoAccess(resolve));
  if (!privateAllowed) throw Error('Enable Allow in Incognito for League Signup before starting. No inbox was reserved.');
  if ((await chrome.windows.getAll()).some(window => window.incognito)) throw Error('Close existing Incognito windows before starting. No inbox was reserved.');
  const control = await chrome.proxy.settings.get({incognito: true});
  if (['controlled_by_other_extensions', 'not_controllable'].includes(control.levelOfControl)) throw Error('Another extension or policy controls the private proxy. No inbox was reserved.');
}

async function openSignup(message) {
  if (inflight.has('start')) throw Error('A signup is already opening');
  inflight.add('start');
  let window;
  try {
    await prerequisites();
    const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
    const prior = active || pending;
    if (prior) {
      const tab = await chrome.tabs.get(prior.tabId).catch(() => null);
      if (tab) throw Error('Close the previous League signup window before resuming');
    }
    const state = await api('/api/state');
    if (message.type === 'start' && state.active) throw Error('Resume the existing signup');
    const country = message.type === 'resume' ? state.active?.requestedCountry : message.country;
    const requestedServer = message.type === 'resume' ? state.active?.requestedServer : message.requestedServer;
    const autoSubmit = message.autoSubmit === true;
    if (!/^[A-Z]{2}$/.test(country || '')) throw Error('Choose a country first');
    const prepared = await api('/api/proxy/prepare', {country});
    window = await chrome.windows.create({url: 'about:blank', focused: true, type: 'normal', incognito: true});
    if (!window.tabs?.[0]) throw Error('Could not open the private proxy check');
    await chrome.proxy.settings.set({scope: 'incognito_session_only', value: {
      mode: 'fixed_servers',
      rules: {singleProxy: {scheme: prepared.proxy.scheme, host: prepared.proxy.host, port: prepared.proxy.port},
        bypassList: ['localhost', '127.0.0.1', '[::1]']},
    }});
    await chrome.storage.session.set({pending: {
      ...prepared, country, requestedServer, autoSubmit, mode: message.type,
      tabId: window.tabs[0].id, windowId: window.id,
    }, lastError: ''});
    await chrome.storage.session.remove('active');
    await chrome.tabs.update(window.tabs[0].id, {url: 'https://ipwho.is/'});
    return {ok: true};
  } catch (error) {
    if (window) {
      await chrome.windows.remove(window.id).catch(() => {});
      await chrome.storage.session.remove('pending');
      await clearProxy();
    }
    throw error;
  } finally {
    inflight.delete('start');
  }
}

async function observeProxy(pending, location) {
  if (inflight.has('probe')) return {ok: true};
  inflight.add('probe');
  try {
    const result = await api(pending.mode === 'resume' ? '/api/resume' : '/api/start', {
      ticket: pending.ticket, browserLocation: location,
      requestedServer: pending.requestedServer, autoSubmit: pending.autoSubmit,
    });
    await chrome.storage.session.set({active: {
      session: result.session, proxy: pending.proxy, tabId: pending.tabId, windowId: pending.windowId,
    }, lastError: ''});
    await chrome.storage.session.remove('pending');
    await chrome.tabs.update(pending.tabId, {url: SIGNUP_URL});
    return {ok: true};
  } catch (error) {
    await chrome.storage.session.set({lastError: error.message});
    await chrome.storage.session.remove('pending');
    await chrome.windows.remove(pending.windowId).catch(() => {});
    await clearProxy();
    throw error;
  } finally {
    inflight.delete('probe');
  }
}

async function recordReceipt(active, receipt) {
  if (!receipt || !['signup', 'verification'].includes(receipt.requestType)) return {ok: false};
  if (receipt.type === 'error') {
    const code = /^[a-z0-9_-]{1,100}$/i.test(receipt.errorCode || '') ? receipt.errorCode : 'request rejected';
    await chrome.storage.session.set({lastError: 'Riot signup: ' + code + '. Keep this identity to resume.'});
    return {ok: true};
  }
  if (receipt.requestType === 'signup') {
    if (receipt.username !== active.session.username) return {ok: false};
    if (['success', 'verification'].includes(receipt.type)) {
      active.signupObserved = true;
      await chrome.storage.session.set({active});
    }
  }
  if (receipt.type === 'success' && active.signupObserved) {
    active.completionEvidence = {source: 'riot-signup-response', type: 'success', username: active.session.username};
    await chrome.storage.session.set({active});
    await finish(active);
  }
  return {ok: true};
}

async function handle(message, sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0) throw Error('Untrusted sender');
  const fromLocal = sender.url === BASE + '/' && sender.tab;
  if (fromLocal && message.type === 'connect') {
    if (!/^[A-Za-z0-9_-]{43}$/.test(message.token || '')) throw Error('Invalid local connection');
    await chrome.storage.session.set({localToken: message.token});
    await api('/api/state');
    return {ok: true, version: chrome.runtime.getManifest().version};
  }
  if (fromLocal && message.type === 'status') {
    let {active, pending, lastError} = await chrome.storage.session.get(['active', 'pending', 'lastError']);
    if (active?.completionEvidence) {
      try {await finish(active); active = null; lastError = '';}
      catch {lastError = 'Account created; saving is pending. Keep the creator page open.';}
    }
    return {ok: true, busy: !!(active || pending || inflight.size), lastError: lastError || ''};
  }
  if (fromLocal && ['start', 'resume'].includes(message.type)) return openSignup(message);
  const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
  if (message.type === 'proxy-observed' && pending && sender.tab?.id === pending.tabId && sender.url === 'https://ipwho.is/') return observeProxy(pending, message.location);
  if (!active || sender.tab?.id !== active.tabId || new URL(sender.url).origin !== 'https://authenticate.riotgames.com') return {ok: false, error: 'This tab is not assigned to a signup'};
  if (message.type === 'identity') {
    const {proxy, ...identity} = active.session;
    return {ok: true, identity};
  }
  if (message.type === 'stage') {
    if (message.stage === 'failed') await chrome.storage.session.set({lastError: 'Riot stopped this signup. Check its window and resume the same identity.'});
    await api('/api/session/' + active.session.id + '/stage', {stage: message.stage});
    return {ok: true};
  }
  if (message.type === 'verification') return api('/api/session/' + active.session.id + '/verification', {});
  if (message.type === 'riot-result') return recordReceipt(active, message.receipt);
  return {ok: false};
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  handle(message, sender).then(reply).catch(error => reply({ok: false, error: error.message}));
  return true;
});
chrome.action.onClicked.addListener(() => chrome.tabs.create({url: BASE + '/'}));
chrome.webRequest.onAuthRequired.addListener((details, respond) => {
  (async () => {
    const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
    const owner = active || pending, proxy = owner?.proxy;
    const tabs = [owner?.tabId, active?.verificationTabId].filter(Number.isInteger);
    if (!proxy || !details.isProxy || details.challenger?.host !== proxy.host || Number(details.challenger?.port) !== proxy.port || !tabs.includes(details.tabId)) return respond({});
    const count = (authAttempts.get(details.requestId) || 0) + 1;
    authAttempts.set(details.requestId, count);
    if (count > 2) return respond({cancel: true});
    respond({authCredentials: {username: proxy.username, password: proxy.password}});
  })().catch(() => respond({cancel: true}));
}, {urls: ['<all_urls>']}, ['asyncBlocking']);
for (const event of [chrome.webRequest.onCompleted, chrome.webRequest.onErrorOccurred]) event.addListener(details => authAttempts.delete(details.requestId), {urls: ['<all_urls>']});
chrome.windows.onRemoved.addListener(async id => {
  const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
  if (active?.windowId === id || pending?.windowId === id) {
    await chrome.storage.session.remove(['active', 'pending']);
    await clearProxy();
  }
});
