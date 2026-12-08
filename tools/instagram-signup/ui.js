const $ = id => document.getElementById(id);
let token = document.querySelector('meta[name="local-token"]').content;
let state, helper = false, busy = false, selected = null, revealed = false, loaded = false, refreshBusy = false, historySignature = null;
async function api(path, body) {
  const request = () => fetch(path, {method: body === undefined ? 'GET' : 'POST',
    headers: {'X-Local-Token': token, 'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
  let response = await request();
  if (response.status === 403) {
    const page = await fetch('/');
    const replacement = (await page.text()).match(/name="local-token" content="([A-Za-z0-9_-]{43})"/)?.[1];
    if (!page.ok || !replacement) throw Error('Reload this page to reconnect to the local service. Saved work is preserved.');
    token = replacement; response = await request();
  }
  const data = await response.json().catch(() => ({ok:false,error:'Local service unavailable. Keep this signup and reconnect.'}));
  if (!response.ok || !data.ok) throw Error(data.error || 'The local service could not finish this operation');
  return data;
}
const pending = new Map();
window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== location.origin || event.data?.channel !== 'instagram-local-response') return;
  const request = pending.get(event.data.id);
  if (request) {clearTimeout(request.timer); pending.delete(event.data.id); request.resolve(event.data.result);}
});
function extension(type) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {pending.delete(id); reject(Error('Browser helper not connected. Load Instagram Studio in the Steam Testing profile, enable private-window access, then reload this page.'));}, type === 'start' || type === 'resume' ? 75000 : 5000);
    pending.set(id, {resolve, timer});
    window.postMessage({channel: 'instagram-local-request', id, type, token}, location.origin);
  });
}
function notice(message, error = false) {$('notice').hidden = !message; $('notice').textContent = message; $('notice').classList.toggle('error', error);}
function tab(name) {
  for (const item of document.querySelectorAll('[data-tab]')) {const active = item.dataset.tab === name; item.classList.toggle('active', active); if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');}
  $('create').hidden = name !== 'create'; $('history').hidden = name !== 'history';
  $('title').textContent = name === 'history' ? 'Account History' : 'Create an account';
  $('subtitle').textContent = name === 'history' ? 'The details behind every account, kept together.' : 'One place for signup, verification and every account you create.';
}
for (const button of document.querySelectorAll('[data-tab]')) button.onclick = () => tab(button.dataset.tab);
const date = value => value ? new Date(value).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'}) : 'Not recorded';
const stages = {'reserved':'Inbox reserved','opening':'Opening Instagram','filling':'Filling saved details','ready':'Waiting for manual Submit','submitted':'Signup submitted','verification':'Waiting for Outlook code','confirming':'Confirming email','challenge':'Complete the visual check in the private window','phone-required':'Phone verification needs your input','needs-action':'Check the private window','checking-profile':'Verifying the signed-in profile','failed':'Needs attention','created':'Account created','interrupted':'Window closed — resume this signup','mail-unavailable':'Outlook access expired — email confirmation is blocked'};
function renderHistory() {
  const term = $('search').value.trim().toLowerCase();
  const rows = (state?.history || []).filter(s => [s.username, s.email, s.creationLocation?.ip, s.status].join(' ').toLowerCase().includes(term));
  const signature = JSON.stringify(rows);
  if (signature === historySignature) return;
  historySignature = signature;
  const container = $('historyTable'); container.replaceChildren();
  if (!rows.length) {const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = term ? 'No accounts match that search.' : 'Your first completed account will appear here.'; container.append(empty); return;}
  const table = document.createElement('table'), head = document.createElement('thead'), header = document.createElement('tr');
  for (const title of ['Account', 'Status', 'Signup connection', 'Created', '']) {const th = document.createElement('th'); th.textContent = title; header.append(th);} head.append(header); table.append(head);
  const body = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    const identity = document.createElement('td'), name = document.createElement('span'), email = document.createElement('span');
    name.className = 'account-name'; name.textContent = row.username; email.className = 'sub'; email.textContent = row.email; identity.append(name, email);
    const status = document.createElement('td'), badge = document.createElement('span'); badge.className = 'badge ' + (row.status === 'created' ? 'created' : 'pending'); badge.textContent = row.mailPending ? 'Created · mail pending' : row.status === 'created' ? 'Created' : row.status === 'parked' ? 'Set aside' : stages[row.stage] || row.status; status.append(badge);
    const connection = document.createElement('td'), ip = document.createElement('span'), place = document.createElement('span'); ip.textContent = row.creationLocation?.ip || 'Not recorded'; place.className = 'sub'; place.textContent = [row.creationLocation?.city, row.creationLocation?.country].filter(Boolean).join(', '); connection.append(ip, place);
    const created = document.createElement('td'); created.textContent = date(row.completedAt || row.createdAt);
    const action = document.createElement('td'), details = document.createElement('button'); details.className = 'text-button'; details.textContent = 'View details ↗'; details.onclick = () => showDetails(row); action.append(details);
    tr.append(identity, status, connection, created, action); body.append(tr);
  }
  table.append(body); container.append(table);
}
function showDetails(account) {
  selected = account; revealed = false;
  $('detailTitle').textContent = account.username;
  $('detailSummary').textContent = account.email + ' · ' + (account.status === 'created' ? 'Created ' + date(account.completedAt) : stages[account.stage] || account.status);
  $('detailJson').textContent = JSON.stringify({...account, password: '•••••••• (encrypted locally)'}, null, 2);
  $('reveal').textContent = 'Reveal password'; $('restore').hidden = account.status !== 'parked'; $('retryMail').hidden = !account.mailPending;
  $('recover').hidden = account.source !== 'instagram-puppeteer' || account.status === 'created' || !account.verificationSubmitted || account.id !== state.active?.id;
  if (!$('details').open) $('details').showModal();
}
$('closeDetails').onclick = () => {selected = null; $('detailJson').textContent = ''; $('details').close();};
$('details').addEventListener('close', () => {selected = null; $('detailJson').textContent = '';});
$('reveal').onclick = async () => {
  try {
    if (revealed) {showDetails(selected); return;}
    const result = await api('/api/accounts/' + selected.id + '/reveal', {});
    $('detailJson').textContent = JSON.stringify(result.account, null, 2); revealed = true; $('reveal').textContent = 'Hide password';
  } catch (error) {notice(error.message, true);}
};
$('export').onclick = async () => {
  try {
    const result = await api('/api/accounts/' + selected.id + '/reveal', {});
    const url = URL.createObjectURL(new Blob([JSON.stringify(result.account, null, 2)], {type:'application/json'}));
    const link = document.createElement('a'); link.href = url; link.download = selected.username + '.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {notice(error.message, true);}
};
$('restore').onclick = async () => {try {await api('/api/session/' + selected.id + '/restore', {}); $('details').close(); await refresh(); tab('create');} catch(error) {notice(error.message, true);}};
$('retryMail').onclick = async () => {try {await api('/api/session/' + selected.id + '/complete', {}); $('details').close(); await refresh(); notice('Cloud mail usage finalized.');} catch(error) {notice(error.message, true);}};
$('recover').onclick = async () => {try {await api('/api/session/' + selected.id + '/recover', {}); $('details').close(); await refresh(); notice('Saved completion verified. Account added to history.');} catch(error) {notice(error.message, true);}};
$('search').oninput = renderHistory;
async function refresh() {
  if (refreshBusy) return; refreshBusy = true;
  try {
    state = await api('/api/state');
    $('createdCount').textContent = state.history.filter(s => s.status === 'created').length;
    $('historyCount').textContent = state.history.length;
    $('mailCount').textContent = state.pool.authority === 'cloud' ? state.pool.eligible : 'Offline';
    $('mailState').textContent = state.pool.authority === 'cloud' ? 'Eligible for Instagram · cloud connected' : 'Check the cloud Outlook connection';
    if (!loaded) {
      for (const country of state.countries) {const option = document.createElement('option'); option.value = country.code; option.textContent = country.name + ' (' + country.code + ')'; $('country').append(option);}
      $('fullName').value = state.settings.fullName; $('prefix').value = state.settings.usernamePrefix; $('country').value = state.settings.country;
      $('birthday').value = state.settings.birthDate || ''; $('automatic').checked = state.settings.autoSubmit;
      const mode = state.settings.signerMode === 'puppeteer' ? 'puppeteer' : 'extension';
      if ($('signerExt')) $('signerExt').checked = mode === 'extension';
      if ($('signerPup')) $('signerPup').checked = mode === 'puppeteer';
      loaded = true;
    }
    $('password').placeholder = state.settings.passwordSaved ? 'Saved securely — leave blank to keep' : 'Enter account password';
    const active = state.active;
    $('activeState').replaceChildren();
    if (active) {
      const stage = document.createElement('div'); stage.className = 'activity-title'; stage.textContent = stages[active.stage] || active.stage;
      const identity = document.createElement('div'); identity.className = 'activity-email'; identity.textContent = active.username + ' · ' + active.email;
      const connection = document.createElement('p'); connection.className = 'hint'; connection.textContent = 'Browser exit: ' + active.creationLocation.ip + ' · ' + active.creationLocation.country;
      $('activeState').append(stage, identity, connection);
    } else $('activeState').textContent = 'No signup running. Your next account starts here.';
    const signerMode = (document.querySelector('input[name="signerMode"]:checked') || {}).value || state.settings.signerMode || 'extension';
    const needsHelper = signerMode === 'extension';
    $('park').hidden = !active; $('resume').hidden = !active; $('start').disabled = !!active || busy || (needsHelper && !helper); $('resume').disabled = busy || (needsHelper && !helper);
    renderHistory();
  } catch (error) {notice(error.message, true);} finally {refreshBusy = false;}
}
async function connect() {
  try {const result = await extension('connect'); helper = result?.ok === true; if (!helper) throw Error(result?.error || 'Helper did not connect');
    $('helperState').textContent = 'Connected'; $('helperDetail').textContent = 'Instagram Studio ' + result.version + ' · private browser';
  } catch {helper = false; $('helperState').textContent = 'Not connected'; $('helperDetail').textContent = 'Load the Instagram Studio extension';}
  await refresh();
}
async function save() {
  const signerMode = (document.querySelector('input[name="signerMode"]:checked') || {}).value || 'extension';
  await api('/api/settings', {password: $('password').value, birthDate: $('birthday').value, fullName: $('fullName').value,
    usernamePrefix: $('prefix').value, country: $('country').value, autoSubmit: $('automatic').checked, signerMode});
  $('password').value = ''; $('settingsSaved').textContent = 'Settings saved in your encrypted local vault.';
}
$('settingsForm').onsubmit = async event => {event.preventDefault(); try {await save(); await refresh(); notice('Settings saved.');} catch(error) {notice(error.message,true);}};
$('togglePassword').onclick = () => {const show = $('password').type === 'password'; $('password').type = show ? 'text' : 'password'; $('togglePassword').textContent = show ? 'Hide' : 'Show';};
$('testProxy').onclick = async () => {const button = $('testProxy'); button.disabled = true; notice('Testing the selected proxy…'); try {const result = await api('/api/proxy/prepare', {country: $('country').value}); notice('Verified ' + result.proxy.location.country + ' · ' + result.proxy.location.ip + ' · ' + result.proxy.location.city + '. No inbox reserved.');} catch(error) {notice(error.message,true);} finally {button.disabled=false;}};
async function run(type) {
  if (busy) return; busy = true; $('start').disabled = true; $('resume').disabled = true;
  try {
    if (type === 'start') await save();
    const mode = (document.querySelector('input[name="signerMode"]:checked') || {}).value || 'extension';
    if (mode === 'puppeteer' && type === 'start') {
      notice('Launching anti-detect Chromium. The signup window opens in its own profile; progress updates here.');
      const result = await api('/api/signer/start', {country: $('country').value});
      if (!result?.ok) throw Error(result?.error || 'Could not start anti-detect signer');
    } else {
      notice('Checking the private browser and proxy before reserving an inbox…');
      const result = await extension(type);
      if (!result?.ok) throw Error(result?.error || 'Could not start signup');
      notice('Signup opened in its private window. Progress and history update here.');
    }
  } catch(error) {notice(error.message,true);} finally {busy = false; await refresh();}
}
$('start').onclick = () => run('start'); $('resume').onclick = () => run('resume'); $('connect').onclick = connect;
$('park').onclick = async () => {try {await api('/api/session/' + state.active.id + '/park', {}); notice('Signup set aside. Its identity and inbox are preserved. Close its private window before starting another.'); await refresh();} catch(error) {notice(error.message,true);}};
refresh().then(connect);
setInterval(async () => {if (helper) {try {const result = await extension('status'); if (result.lastError) notice(result.lastError,true);} catch {helper = false; $('helperState').textContent = 'Disconnected';}} await refresh();}, 4000);
