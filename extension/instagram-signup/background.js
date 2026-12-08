const BASE = 'http://127.0.0.1:4114';
const locks = new Set(), authAttempts = new Map();
const instagram = url => {try {return /^https:\/\/(www\.)?instagram\.com\//.test(new URL(url).href);} catch {return false;}};
async function api(path, body) {
  let {localToken} = await chrome.storage.session.get('localToken');
  async function connect() {
    const response = await fetch(BASE + '/', {signal: AbortSignal.timeout(10000)});
    const html = await response.text();
    const value = html.length < 65536 && html.match(/name="local-token" content="([A-Za-z0-9_-]{43})"/)?.[1];
    if (!response.ok || !value) throw Error('Instagram Studio is unavailable');
    localToken = value; await chrome.storage.session.set({localToken});
  }
  if (!localToken) await connect();
  const request = () => fetch(BASE + path, {method: body === undefined ? 'GET' : 'POST',
    headers: {'X-Local-Token': localToken, 'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000)});
  let response = await request();
  if (response.status === 403) {await connect(); response = await request();}
  let data; try {data = await response.json();} catch {}
  if (!response.ok || !data?.ok) throw Error(data?.error || 'Local operation failed. Keep this signup to resume.');
  return data;
}
async function clearProxy() {
  await chrome.proxy.settings.clear({scope: 'incognito_session_only'}).catch(() => {});
  authAttempts.clear();
}
async function finish(active) {
  if (locks.has('finish')) return;
  locks.add('finish');
  try {
    let storageState;
    if (active.session.saveCookies === true) {
      const stores = await chrome.cookies.getAllCookieStores();
      const store = stores.find(value => value.tabIds.includes(active.tabId));
      if (!store) throw Error('The signup cookie store is unavailable; the account window is retained.');
      const cookies = await chrome.cookies.getAll({storeId:store.id,domain:'instagram.com'});
      storageState = {cookies:cookies.filter(c => /(^|\.)instagram\.com$/.test(c.domain.replace(/^\./,''))).map(c => ({
        name:c.name,value:c.value,domain:c.domain,path:c.path,expires:c.expirationDate ?? -1,httpOnly:c.httpOnly,secure:c.secure,
        sameSite:({no_restriction:'None',strict:'Strict',lax:'Lax'})[c.sameSite] || 'Lax'})),origins:[]};
    }
    await api('/api/session/' + active.session.id + '/complete', {evidence: active.completionEvidence,storageState});
    await chrome.storage.session.remove(['active', 'pending']);
    await chrome.storage.session.set({lastError: ''});
    await chrome.windows.remove(active.windowId).catch(() => {});
    await clearProxy();
  } finally {locks.delete('finish');}
}
async function openSignup(type) {
  if (locks.has('start')) throw Error('A signup is already opening');
  locks.add('start'); let window;
  try {
    if (!await new Promise(resolve => chrome.extension.isAllowedIncognitoAccess(resolve))) throw Error('Enable Allow in Incognito for Instagram Studio first');
    if ((await chrome.windows.getAll()).some(value => value.incognito)) throw Error('Close the existing private window before starting or resuming');
    const control = await chrome.proxy.settings.get({incognito: true});
    if (['controlled_by_other_extensions', 'not_controllable'].includes(control.levelOfControl)) throw Error('Another extension controls the private proxy');
    const prior = await chrome.storage.session.get(['active', 'pending']);
    if (prior.active?.completionEvidence) {await finish(prior.active);}
    else await chrome.storage.session.remove(['active', 'pending']);
    const state = await api('/api/state');
    if (type === 'start' && state.active) throw Error('Resume or set aside the existing signup');
    if (type === 'resume' && !state.active) throw Error('There is no active signup to resume');
    if (!state.settings.passwordSaved || !state.settings.birthDate) throw Error('Save a password and birthday first');
    const country = type === 'resume' ? state.active.requestedCountry : state.settings.country;
    const prepared = await api('/api/proxy/prepare', {country});
    window = await chrome.windows.create({url: 'about:blank', incognito: true, focused: true, type: 'normal'});
    if (!window.tabs?.[0]) throw Error('Could not open the private proxy check');
    await chrome.proxy.settings.set({scope: 'incognito_session_only', value: {mode: 'fixed_servers', rules: {
      singleProxy: {scheme: prepared.proxy.scheme, host: prepared.proxy.host, port: prepared.proxy.port},
      bypassList: ['localhost', '127.0.0.1', '[::1]'],
    }}});
    await chrome.storage.session.set({pending: {...prepared, mode: type, tabId: window.tabs[0].id, windowId: window.id}, lastError: ''});
    await chrome.tabs.update(window.tabs[0].id, {url: 'https://ipwho.is/'});
    return {ok: true};
  } catch (error) {
    if (window) {await chrome.storage.session.remove('pending'); await chrome.windows.remove(window.id).catch(() => {}); await clearProxy();}
    throw error;
  } finally {locks.delete('start');}
}
async function observe(pending, location) {
  if (locks.has('probe')) return {ok: true}; locks.add('probe');
  try {
    const result = await api(pending.mode === 'resume' ? '/api/resume' : '/api/start', {ticket: pending.ticket, browserLocation: location});
    await chrome.storage.session.set({active: {session: result.session, proxy: pending.proxy,
      verificationSubmitted: result.session.events?.some(event => event.stage === 'confirming') === true,
      tabId: pending.tabId, windowId: pending.windowId}, lastError: ''});
    await chrome.storage.session.remove('pending');
    await chrome.tabs.update(pending.tabId, {url: 'https://www.instagram.com/accounts/emailsignup/'});
    return {ok: true};
  } catch (error) {
    await chrome.storage.session.set({lastError: error.message}); await chrome.storage.session.remove('pending');
    await chrome.windows.remove(pending.windowId).catch(() => {}); await clearProxy(); throw error;
  } finally {locks.delete('probe');}
}
async function handle(message, sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0) return {ok: false};
  const local = sender.url === BASE + '/' && sender.tab;
  if (local && message.type === 'connect') {
    if (!/^[A-Za-z0-9_-]{43}$/.test(message.token || '')) return {ok: false};
    await chrome.storage.session.set({localToken: message.token}); await api('/api/state');
    return {ok: true, version: chrome.runtime.getManifest().version};
  }
  if (local && message.type === 'status') {
    let {active, pending, lastError} = await chrome.storage.session.get(['active', 'pending', 'lastError']);
    if (active?.completionEvidence) {try {await finish(active); active = null;} catch {lastError = 'Account created; saving or mail finalization will retry';}}
    return {ok: true, busy: !!(active || pending || locks.size), lastError: lastError || '', version: chrome.runtime.getManifest().version};
  }
  if (local && ['start', 'resume'].includes(message.type)) return openSignup(message.type);
  const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
  if (message.type === 'proxy-observed' && pending && sender.tab?.id === pending.tabId && sender.url === 'https://ipwho.is/') return observe(pending, message.location);
  if (!active || sender.tab?.id !== active.tabId || !instagram(sender.url)) return {ok: false, error: 'Unassigned signup tab'};
  if (message.type === 'identity') {
    const {proxy, ...identity} = active.session;
    return {ok: true, identity, verificationSubmitted: active.verificationSubmitted === true};
  }
  if (message.type === 'stage') {
    if (message.stage === 'confirming') {active.verificationSubmitted = true; await chrome.storage.session.set({active});}
    return api('/api/session/' + active.session.id + '/stage', {stage: message.stage, browser: message.browser});
  }
  if (message.type === 'verification') return api('/api/session/' + active.session.id + '/verification', {});
  if (message.type === 'complete' && message.username === active.session.username && active.verificationSubmitted) {
    active.completionEvidence = {source: 'instagram-own-profile', username: message.username, emailVerified: true};
    await chrome.storage.session.set({active}); await finish(active); return {ok: true};
  }
  return {ok: false};
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  handle(message, sender).then(reply).catch(error => reply({ok: false, error: error.message})); return true;
});
chrome.action.onClicked.addListener(() => chrome.tabs.create({url: BASE + '/'}));
chrome.webRequest.onAuthRequired.addListener((details, respond) => {
  (async () => {
    const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
    const owner = active || pending, proxy = owner?.proxy;
    if (!proxy || !details.isProxy || details.tabId !== owner.tabId || details.challenger?.host !== proxy.host ||
        Number(details.challenger?.port) !== proxy.port) return respond({});
    const count = (authAttempts.get(details.requestId) || 0) + 1; authAttempts.set(details.requestId, count);
    if (count > 2) return respond({cancel: true});
    respond({authCredentials: {username: proxy.username, password: proxy.password}});
  })().catch(() => respond({cancel: true}));
}, {urls: ['<all_urls>']}, ['asyncBlocking']);
for (const event of [chrome.webRequest.onCompleted, chrome.webRequest.onErrorOccurred]) event.addListener(details => authAttempts.delete(details.requestId), {urls: ['<all_urls>']});
chrome.windows.onRemoved.addListener(async id => {
  const {active, pending} = await chrome.storage.session.get(['active', 'pending']);
  if (active?.windowId !== id && pending?.windowId !== id) return;
  if (active?.completionEvidence) {await finish(active).catch(() => {}); return;}
  if (active) await api('/api/session/' + active.session.id + '/stage', {stage: 'interrupted'}).catch(() => {});
  await chrome.storage.session.remove(['active', 'pending']); await clearProxy();
});
chrome.alarms.create('instagram-save-retry', {periodInMinutes: 1});
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== 'instagram-save-retry') return;
  const {active} = await chrome.storage.session.get('active');
  if (active?.completionEvidence) await finish(active).catch(() => {});
});
