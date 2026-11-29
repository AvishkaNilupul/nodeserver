const token = document.querySelector('meta[name="local-token"]').content;
const $ = id => document.getElementById(id);
let connected = false;
let current;
let servers = [];
let queue = null;
let loading = false;
let launching = false;
let privateBusy = true;
let secretTimer;

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'X-Local-Token': token, 'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 403) throw Error('The creator restarted. Reload this page.');
  const data = await response.json();
  if (!response.ok || !data.ok) throw Error(data.error || 'Local request failed');
  return data;
}

function extension(type, options = {}) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      window.removeEventListener('message', receive);
      reject(Error('League extension did not respond. Check its permissions and reload this page.'));
    }, ['start', 'resume', 'status'].includes(type) ? 35000 : 6000);
    function receive(event) {
      if (event.source !== window || event.origin !== location.origin ||
          event.data?.channel !== 'league-local-response' || event.data.id !== id) return;
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      if (event.data.result?.ok) resolve(event.data.result);
      else reject(Error(event.data.result?.error || 'Extension request failed'));
    }
    window.addEventListener('message', receive);
    window.postMessage({
      channel: 'league-local-request', id, type,
      token: type === 'connect' ? token : undefined, ...options,
    }, location.origin);
  });
}

function controls() {
  const ready = connected && !launching && !privateBusy && !current?.active && !queue && current?.pool.exclusiveReady;
  $('start').disabled = !ready;
  $('queue').disabled = !ready;
  $('resume').disabled = !connected || launching || privateBusy || !current?.active || !!queue;
  $('park').disabled = launching || privateBusy || !current?.active || !!queue;
  for (const id of ['server', 'country', 'count', 'regions', 'automatic']) $(id).disabled = launching || !!queue;
  $('stop').disabled = !queue;
  $('retryUpload').disabled = !current?.cloudEnabled;
  $('queueStatus').textContent = queue
    ? `${queue.done} saved · ${queue.remaining.length} waiting${queue.current ? ' · current ' + queue.current.server : ''}`
    : 'No queue running.';
}

function clearSecrets() {
  document.querySelectorAll('[data-secret]').forEach(element => element.remove());
  clearTimeout(secretTimer);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) clearSecrets(); });

function renderAccounts() {
  const root = $('accounts');
  if (root.querySelector('[data-secret]')) return;
  root.replaceChildren();
  if (!current.accounts.length) { root.textContent = 'No saved accounts yet.'; return; }
  const table = document.createElement('table');
  const header = document.createElement('tr');
  for (const title of ['Username', 'Email', 'Signup / proxy', 'Intended server', 'Game setup', 'Server upload', '']) {
    const cell = document.createElement('th'); cell.textContent = title; header.append(cell);
  }
  table.append(header);
  for (const account of current.accounts) {
    const row = document.createElement('tr');
    const uploaded = account.cloud?.state === 'uploaded' && account.cloud.syncedStatus === 'created';
    for (const value of [
      account.username, account.email, `${account.requestedCountry} / ${account.proxyCountry}`,
      account.requestedServer, account.mailPending ? 'Created · mail sync pending' : 'Needs League setup',
      uploaded ? 'On server' : account.cloud?.lastError || (current.cloudEnabled ? 'Uploading' : 'Not configured'),
    ]) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    const actions = document.createElement('td');
    const reveal = document.createElement('button'); reveal.textContent = 'Reveal';
    reveal.onclick = async () => {
      try {
        clearSecrets();
        const data = await api('/api/accounts/' + account.id + '/reveal', {});
        const pre = document.createElement('pre'); pre.dataset.secret = 'true';
        pre.textContent = `${data.username}\n${data.password}\n${data.email}\nBirth date ${data.birthDate}`;
        actions.append(pre); secretTimer = setTimeout(clearSecrets, 60000);
      } catch (error) { $('message').textContent = error.message; }
    };
    actions.append(reveal);
    if (account.mailPending) {
      const retry = document.createElement('button'); retry.textContent = 'Retry mail sync';
      retry.onclick = async () => {
        try { await api('/api/accounts/' + account.id + '/retry-mail', {}); await load(); }
        catch (error) { $('message').textContent = error.message; }
      };
      actions.append(retry);
    }
    row.append(actions); table.append(row);
  }
  root.append(table);
}

function renderParked() {
  const root = $('parked'); root.replaceChildren();
  for (const session of current.parked) {
    const line = document.createElement('p');
    line.textContent = `Set aside · ${session.requestedServer} · ${session.email} `;
    const restore = document.createElement('button'); restore.textContent = 'Restore signup';
    restore.disabled = !!current.active || privateBusy || launching || !!queue;
    restore.onclick = async () => {
      try { await api('/api/session/' + session.id + '/restore', {}); await load(); }
      catch (error) { $('message').textContent = error.message; }
    };
    line.append(restore); root.append(line);
  }
}

async function launch(type, target = {server: $('server').value, country: $('country').value}) {
  launching = true; controls();
  try {
    await extension(type, {country: target.country, requestedServer: target.server, autoSubmit: $('automatic').checked});
    $('message').textContent = 'Checking the private browser proxy, then opening League signup.';
    privateBusy = true;
  } finally { launching = false; controls(); }
}

function stop(message) {
  queue = null; controls();
  if (message) $('message').textContent = message;
}

function verificationMessage(check) {
  if (!check) return '';
  if (check.state === 'read-error') return 'Mail reader could not check this inbox. This signup and its inbox are preserved.';
  if (check.state === 'code-found') return 'Matching verification code found.';
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(check.startedAt)) / 60000));
  return minutes >= 5
    ? `Verification delayed · no matching code found after ${minutes} minutes. Polling continues for this reserved inbox.`
    : `No matching verification code found · waiting ${minutes}m.`;
}

async function advance(status) {
  if (!queue || launching) return;
  if (status?.lastError) { stop(status.lastError); return; }
  const check = current.active?.verificationCheck;
  if (check?.state === 'read-error' || (check?.state === 'waiting' && Date.now() - Date.parse(check.startedAt) >= 5 * 60000)) {
    stop(verificationMessage(check));
    return;
  }
  if (queue.current) {
    if (current.active && !status?.busy) { stop('Signup window closed. Resume the existing identity.'); return; }
    if (status?.busy || current.active) return;
    if (current.accounts.length <= queue.accountCount) { stop('Signup interrupted. Resume the existing identity.'); return; }
    if (current.accounts.some(account => account.mailPending)) { stop('Account saved. Finish mail sync before continuing.'); return; }
    queue.done++; queue.current = null;
  }
  if (!queue.remaining.length) { const done = queue.done; stop(`Regional queue finished · ${done} saved.`); return; }
  if (!current.pool.exclusiveReady) { stop('Cloud Riot inbox reservations are unavailable.'); return; }
  queue.current = queue.remaining.shift();
  queue.accountCount = current.accounts.length;
  try { await launch('start', queue.current); }
  catch (error) { stop(error.message); }
}

async function load() {
  if (loading) return;
  loading = true;
  try {
    let status;
    if (connected) { status = await extension('status'); privateBusy = status.busy; }
    current = await api('/api/state');
    $('connection').textContent = current.pool.error || (current.pool.exclusiveReady
      ? `Cloud Outlook · ${current.pool.unused} unused · ${current.pool.riotUsed} reserved for Riot`
      : 'Cloud pool needs exclusive Riot reservations enabled.');
    $('active').textContent = current.active
      ? `Current signup · ${current.active.username} · ${current.active.requestedServer} · ${current.active.stage}` : '';
    const mailMessage = verificationMessage(current.active?.verificationCheck);
    if (status?.lastError) $('message').textContent = status.lastError;
    else if (mailMessage) $('message').textContent = mailMessage;
    renderAccounts(); renderParked(); controls(); await advance(status);
  } catch (error) {
    $('message').textContent = error.message;
    if (queue) stop(error.message);
  } finally { loading = false; }
}

async function connect() {
  try {
    const result = await extension('connect');
    if (result.version !== '0.1.0') throw Error('Reload the current League extension.');
    connected = true; $('extension').textContent = 'League extension connected · ' + result.version;
    await load();
  } catch (error) { connected = false; $('extension').textContent = error.message; controls(); }
}

$('connect').onclick = connect;
$('server').onchange = () => { $('country').value = servers.find(server => server.code === $('server').value).country; };
for (const type of ['start', 'resume']) {
  $(type).onclick = async () => {
    try { await launch(type); }
    catch (error) { $('message').textContent = error.message; }
    await load();
  };
}
$('park').onclick = async () => {
  try { await api('/api/session/' + current.active.id + '/park', {}); await load(); }
  catch (error) { $('message').textContent = error.message; }
};
$('test').onclick = async () => {
  $('test').disabled = true;
  try {
    const data = await api('/api/proxy/prepare', {country: $('country').value});
    $('proxyResult').textContent = `Proxy verified ${data.proxy.location.country} · ${data.proxy.location.city || 'country matched'}`;
  } catch (error) { $('proxyResult').textContent = error.message; }
  finally { $('test').disabled = false; }
};
$('retryUpload').onclick = async () => {
  try { await api('/api/cloud/retry', {}); await load(); }
  catch (error) { $('message').textContent = error.message; }
};
$('queue').onclick = async () => {
  const count = Number($('count').value);
  const selected = [...$('regions').selectedOptions].map(option => servers.find(server => server.code === option.value));
  if (!Number.isInteger(count) || count < 1 || count > 10 || !selected.length) {
    $('message').textContent = 'Choose servers and 1 to 10 accounts per server.'; return;
  }
  const remaining = selected.flatMap(server => Array.from({length: count}, () => ({server: server.code, country: server.country})));
  if (remaining.length > (current.pool.unused || 0)) { $('message').textContent = 'Not enough unused inboxes for this queue.'; return; }
  queue = {remaining, done: 0, current: null, accountCount: current.accounts.length};
  controls(); await load();
};
$('stop').onclick = () => { if (queue) { queue.remaining = []; controls(); } };

(async () => {
  try {
    const data = await api('/api/regions'); servers = data.servers;
    for (const id of ['server', 'regions']) {
      for (const server of servers) {
        const option = document.createElement('option'); option.value = server.code;
        option.textContent = `${server.name} (${server.code})`;
        option.selected = id === 'server' && server.code === 'EUW1'; $(id).append(option);
      }
    }
    for (const country of data.countries) {
      const option = document.createElement('option'); option.value = country.code;
      option.textContent = `${country.name} (${country.code})`; $('country').append(option);
    }
    $('server').onchange(); await load(); await connect();
  } catch (error) { $('message').textContent = error.message; }
})();
setInterval(load, 6000);
