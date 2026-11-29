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
let idleAutoSubmit = $('automatic').checked;
let showingActiveMode = false;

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
  const pending = (queue?.tasks || []).filter(task => !['completed', 'failed'].includes(task.state));
  const hasQueue = pending.length > 0;
  const ready = connected && !launching && !privateBusy && !current?.active && !hasQueue && current?.pool.exclusiveReady;
  $('start').disabled = !ready;
  $('queue').disabled = !ready;
  $('resume').disabled = !connected || launching || privateBusy || !current?.active;
  $('park').disabled = launching || privateBusy || !current?.active || hasQueue;
  const modeLocked = launching || hasQueue;
  const automatic = $('automatic');
  if (modeLocked && current?.active) {
    if (!showingActiveMode) idleAutoSubmit = automatic.checked;
    automatic.checked = current.active.autoSubmit === true;
    showingActiveMode = true;
  } else if (showingActiveMode) {
    automatic.checked = idleAutoSubmit;
    showingActiveMode = false;
  }
  for (const id of ['server', 'country', 'count', 'regions', 'automatic']) $(id).disabled = modeLocked;
  $('stop').disabled = !hasQueue || queue.paused;
  $('continueQueue').disabled = !queue?.paused || pending.some(task => ['running', 'waiting-for-user'].includes(task.state));
  $('retryUpload').disabled = !current?.cloudEnabled;
  const tasks = queue?.tasks || [];
  $('queueStatus').textContent = tasks.length
    ? `${tasks.filter(task => task.state === 'completed').length} saved · ${tasks.filter(task => task.state === 'queued').length} queued${queue.paused ? ' · paused' : ''}` +
      pending.filter(task => task.state !== 'queued').map(task => ` · ${task.requestedServer}: ${task.state}`).join('')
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
      account.requestedServer, account.mailPending ? 'Created · mail sync pending' : 'Check server record',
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
    restore.disabled = !!current.active || privateBusy || launching || !!queue?.tasks?.some(task => !['failed', 'completed'].includes(task.state));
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

function verificationMessage(check) {
  if (!check) return '';
  if (check.state === 'read-error') return 'Mail reader could not check this inbox. This signup and its inbox are preserved.';
  if (check.state === 'code-found') return 'Matching verification code found.';
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(check.startedAt)) / 60000));
  return minutes >= 5
    ? `Verification delayed · no matching code found after ${minutes} minutes. Polling continues for this reserved inbox.`
    : `No matching verification code found · waiting ${minutes}m.`;
}

async function load() {
  if (loading) return;
  loading = true;
  try {
    let status;
    if (connected) { status = await extension('status'); privateBusy = status.busy; }
    current = await api('/api/state');
    queue = current.queue;
    $('connection').textContent = current.pool.error || (current.pool.exclusiveReady
      ? `Cloud Outlook · ${current.pool.unused} unused · ${current.pool.riotUsed} reserved for Riot`
      : 'Cloud pool needs exclusive Riot reservations enabled.');
    $('active').textContent = current.active
      ? `Current signup · ${current.active.username} · ${current.active.requestedServer} · ${current.active.stage}` : '';
    const mailMessage = verificationMessage(current.active?.verificationCheck);
    if (status?.lastError) $('message').textContent = status.lastError;
    else if (mailMessage) $('message').textContent = mailMessage;
    else if (current.jobsError) $('message').textContent = current.jobsError;
    renderAccounts(); renderParked(); controls();
  } catch (error) {
    $('message').textContent = error.message;
  } finally { loading = false; }
}

async function connect() {
  try {
    const result = await extension('connect');
    if (result.version !== '0.2.0') throw Error('Reload the current League extension.');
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
  const remaining = selected.flatMap(server => Array.from({length: count}, () => ({requestedServer: server.code, requestedCountry: server.country})));
  if (remaining.length > (current.pool.unused || 0)) { $('message').textContent = 'Not enough unused inboxes for this queue.'; return; }
  if (remaining.length > 20) { $('message').textContent = 'Queue at most 20 accounts.'; return; }
  launching = true; controls();
  try {await api('/api/queue', {targets: remaining, autoSubmit: $('automatic').checked, requestKey: crypto.randomUUID()});}
  catch (error) {$('message').textContent = error.message;}
  finally {launching = false; await load();}
};
$('stop').onclick = async () => {try {await api('/api/queue/stop', {}); await load();} catch (error) {$('message').textContent = error.message;}};
$('continueQueue').onclick = async () => {try {await api('/api/queue/continue', {}); await load();} catch (error) {$('message').textContent = error.message;}};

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
