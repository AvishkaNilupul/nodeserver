const $ = id => document.getElementById(id);
let token = document.querySelector('meta[name="local-token"]').content;
let state, helper = false, busy = false, selected = null, revealed = false, loaded = false, refreshBusy = false, historySignature = null;
let historyFilter = 'created';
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
  if (!response.ok || !data.ok) throw Object.assign(Error(data.error || 'The local service could not finish this operation'), {uncertain:data.uncertain, code:data.code});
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
  updateBatchPanelVisibility();
}
for (const button of document.querySelectorAll('[data-tab]')) button.onclick = () => tab(button.dataset.tab);
const date = value => value ? new Date(value).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'}) : 'Not recorded';
const stages = {'reserved':'Inbox reserved','opening':'Opening Instagram','filling':'Filling saved details','ready':'Waiting for manual Submit','submitted':'Signup submitted','verification':'Waiting for Outlook code','confirming':'Confirming email','challenge':'Complete the visual check in the private window','phone-required':'Phone verification needs your input','needs-action':'Check the private window','checking-profile':'Verifying the signed-in profile','failed':'Needs attention','created':'Account created','interrupted':'Window closed — resume this signup','mail-unavailable':'Outlook access expired — email confirmation is blocked'};
function renderHistory() {
  const term = $('search').value.trim().toLowerCase();
  const history = state?.history || [];
  const createdCount = history.filter(s => s.status === 'created').length;
  $('createdHistoryCount').textContent = createdCount;
  $('asideHistoryCount').textContent = history.length - createdCount;
  $('historyDescription').textContent = historyFilter === 'created' ? 'Successfully created accounts, with their saved details.' : 'Set-aside signups, unfinished attempts and accounts marked dead.';
  const rows = history.filter(s => (historyFilter === 'created' ? s.status === 'created' : s.status !== 'created') && [s.username, s.email, s.creationLocation?.ip, s.status].join(' ').toLowerCase().includes(term));
  const signature = JSON.stringify([historyFilter, term, rows]);
  if (signature === historySignature) return;
  historySignature = signature;
  const container = $('historyTable'); container.replaceChildren();
  if (!rows.length) {const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = term ? 'No accounts match that search in this group.' : historyFilter === 'created' ? 'Your first completed account will appear here.' : 'No set-aside or dead accounts.'; container.append(empty); return;}
  const table = document.createElement('table'), head = document.createElement('thead'), header = document.createElement('tr');
  for (const title of ['Account', 'Status', 'Signup connection', 'Created', '']) {const th = document.createElement('th'); th.textContent = title; header.append(th);} head.append(header); table.append(head);
  const body = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    const identity = document.createElement('td'), name = document.createElement('span'), email = document.createElement('span');
    name.className = 'account-name'; name.textContent = row.username; email.className = 'sub'; email.textContent = row.email; identity.append(name, email);
    const status = document.createElement('td'), badge = document.createElement('span'); badge.className = 'badge ' + (row.status === 'created' ? 'created' : 'pending'); badge.textContent = row.status === 'dead' ? 'Dead' : row.mailPending ? 'Created · mail pending' : row.status === 'created' ? 'Created' : row.status === 'parked' ? 'Set aside' : stages[row.stage] || row.status; status.append(badge);
    const connection = document.createElement('td'), ip = document.createElement('span'), place = document.createElement('span'); ip.textContent = row.creationLocation?.ip || 'Not recorded'; place.className = 'sub'; place.textContent = [row.creationLocation?.city, row.creationLocation?.country].filter(Boolean).join(', '); connection.append(ip, place);
    const created = document.createElement('td'); created.textContent = date(row.completedAt || row.createdAt);
    const action = document.createElement('td'), details = document.createElement('button'); details.className = 'text-button'; details.textContent = row.status === 'created' && row.apiSession?.backend === 'http' && row.apiSession.serviceConfigured !== false ? 'Manage account ↗' : 'View details ↗'; details.onclick = () => showDetails(row); action.append(details);
    tr.append(identity, status, connection, created, action); body.append(tr);
  }
  table.append(body); container.append(table);
}
function showDetails(account) {
  selected = account; revealed = false;
  $('detailTitle').textContent = account.username;
  $('detailSummary').textContent = account.email + ' · ' + (account.status === 'dead' ? 'Dead · ' + (account.deadReason || 'Retired locally') : account.status === 'created' ? 'Created ' + date(account.completedAt) : stages[account.stage] || account.status);
  const saved = account.apiSession;
  $('apiSessionSummary').textContent = saved ? (saved.serviceConfigured === false ? 'Login cookies saved · encrypted · ' + date(saved.savedAt) + ' · API service not configured yet.' : 'API session saved' + (saved.backend === 'http' ? ' · HTTP only · no browser' : '') + ' · encrypted cookies · ' + date(saved.savedAt) + ' · ' + saved.apiUrl) : account.cookieSave?.status === 'failed' ? account.cookieSave.error : 'No login cookies saved for this account.';
  $('apiConnect').hidden = !saved || saved.serviceConfigured === false;
  $('detailJson').textContent = JSON.stringify({...account, password: '•••••••• (encrypted locally)'}, null, 2);
  $('reveal').textContent = 'Reveal password'; $('restore').hidden = account.status !== 'parked'; $('retryMail').hidden = !account.mailPending;
  $('recover').hidden = account.source !== 'instagram-puppeteer' || account.status === 'created' || !account.verificationSubmitted || account.id !== state.active?.id;
  $('accountControls').hidden = account.status !== 'created' || saved?.backend !== 'http' || saved.serviceConfigured === false;
  $('manageTitle').textContent = 'Manage @' + account.username;
  resetAccountForm();
  if (!$('details').open) $('details').showModal();
}
$('apiConnect').onclick = async () => {
  if (actionBusy || !selected) return;
  const account = selected;
  setActionBusy(true);
  $('apiSessionSummary').textContent = 'Opening saved session and checking the signed-in account…';
  try {
    const result = await api('/api/accounts/' + account.id + '/api-connect', {});
    if (selected?.id === account.id) {
      selected.apiSession = result.session;
      $('apiSessionSummary').textContent = 'Verified @' + result.identity.username + ' · Direct HTTP · No proxy · Connection closed';
      $('actionBio').value = result.profile?.bio || '';
    }
  } catch (error) {if (selected?.id === account.id) $('apiSessionSummary').textContent = error.message;}
  finally {setActionBusy(false);}
};
$('closeDetails').onclick = () => {if (actionBusy) return; selected = null; $('detailJson').textContent = ''; $('details').close();};
$('details').addEventListener('cancel', event => {if (actionBusy) event.preventDefault();});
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
let actionBusy = false;
const pendingStorage = id => 'instagram-studio-operation-' + id;
function savedOperation(id) {try {return JSON.parse(sessionStorage.getItem(pendingStorage(id)) || 'null');} catch {return null;}}
function setActionBusy(value) {
  actionBusy = value;
  $('actionFields').disabled = value || !!(selected && savedOperation(selected.id));
  for (const id of ['closeDetails','apiConnect','checkActionResult']) $(id).disabled = value;
}
function resetAccountForm() {
  $('accountActionForm').reset(); $('imagePreview').hidden = true; $('imagePreview').removeAttribute('src');
  $('actionPostLink').hidden = true;
  const pending = savedOperation(selected.id);
  $('actionFeedback').textContent = pending ? 'An earlier operation needs checking before another change. Key: ' + pending.key : '';
  $('checkActionResult').hidden = !pending;
  updateActionFields(); setActionBusy(false);
}
function updateActionFields() {
  const action = $('accountAction').value;
  const follow = ['follow','unfollow'].includes(action);
  $('imageFields').hidden = !['upload','photo'].includes(action); $('captionFields').hidden = action !== 'upload'; $('bioFields').hidden = action !== 'bio';
  $('followFields').hidden = !follow; $('actionUsername').required = follow;
  $('submitAccountAction').textContent = {upload:'Publish image',photo:'Save profile picture',bio:'Save bio',follow:'Follow account',unfollow:'Unfollow account'}[action];
}
$('accountAction').onchange = updateActionFields;
$('actionImage').onchange = async () => {
  const file = $('actionImage').files[0]; $('imagePreview').hidden = true; $('imagePreview').removeAttribute('src');
  if (!file) return;
  if (!['image/jpeg','image/png'].includes(file.type) || file.size > 8 * 1024 * 1024) {
    $('actionImage').value = ''; $('actionFeedback').textContent = 'Choose a JPEG or PNG up to 8 MB.'; return;
  }
  const accountId = selected?.id, data = await fileData(file);
  if (selected?.id === accountId && $('actionImage').files[0] === file) {$('imagePreview').src = data; $('imagePreview').hidden = false;}
};
function fileData(file) {return new Promise((resolve,reject) => {const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(Error('Could not read the image')); reader.readAsDataURL(file);});}
function showOperation(account, operation) {
  const final = ['complete','failed'].includes(operation.state);
  if (final) sessionStorage.removeItem(pendingStorage(account.id));
  $('checkActionResult').hidden = final;
  if (operation.state === 'complete') {
    $('actionFeedback').textContent = operation.result?.verified === true ? 'Completed and verified for @' + account.username + '.' : 'Completed. Check your profile for the result.';
    if (['follow','unfollow'].includes(operation.name) && operation.result?.verified === true) {
      const result = operation.result;
      const outcome = result.requested ? 'Follow request pending' : result.following ? 'Following' : 'Not following';
      $('actionFeedback').textContent = outcome + ' @' + result.username + ' · Verified for @' + account.username + (result.changed === false ? ' · Already in this state.' : '.');
    }
    const url = operation.result?.url;
    if (typeof url === 'string' && /^https:\/\/www\.instagram\.com\/p\/[A-Za-z0-9_-]+\/$/.test(url)) {$('actionPostLink').href = url; $('actionPostLink').hidden = false;}
    $('actionImage').value = ''; $('imagePreview').hidden = true; $('imagePreview').removeAttribute('src');
  } else $('actionFeedback').textContent = operation.state === 'failed' ? 'Failed before confirmed submission: ' + (operation.error || 'Check the account connection.') : 'Result is ' + operation.state + '. No automatic retry was made. Check the operation and profile before another change.';
}
$('accountActionForm').onsubmit = async event => {
  event.preventDefault(); if (actionBusy || !selected || savedOperation(selected.id)) return;
  const account = selected, action = $('accountAction').value;
  const caption = $('actionCaption').value, bio = $('actionBio').value, file = $('actionImage').files[0];
  setActionBusy(true); $('actionPostLink').hidden = true;
  let recorded = false;
  try {
    const body = {action, key:crypto.randomUUID()};
    if (action === 'bio') body.bio = bio;
    else if (['follow','unfollow'].includes(action)) {
      body.username = $('actionUsername').value.trim().replace(/^@/, '');
      if (!/^[A-Za-z0-9._]{1,30}$/.test(body.username)) throw Error('Enter an Instagram username, up to 30 letters, numbers, dots or underscores.');
      if (body.username.toLowerCase() === account.username.toLowerCase()) throw Error('Choose a different account to follow.');
    }
    else {
      if (!file || !['image/jpeg','image/png'].includes(file.type) || file.size > 8 * 1024 * 1024) throw Error('Choose a JPEG or PNG up to 8 MB.');
      body.imageBase64 = (await fileData(file)).split(',')[1]; if (action === 'upload') body.caption = caption;
    }
    sessionStorage.setItem(pendingStorage(account.id), JSON.stringify({key:body.key, action})); recorded = true;
    $('actionFeedback').textContent = 'Verifying direct API session, then submitting for @' + account.username + '…';
    const result = await api('/api/accounts/' + account.id + '/actions', body);
    showOperation(account, result.operation);
  } catch (error) {
    if (recorded && error.uncertain === false) sessionStorage.removeItem(pendingStorage(account.id));
    $('actionFeedback').textContent = error.message;
    $('checkActionResult').hidden = !savedOperation(account.id);
  } finally {setActionBusy(false);}
};
$('checkActionResult').onclick = async () => {
  if (actionBusy || !selected) return;
  const account = selected, pending = savedOperation(account.id); if (!pending) return;
  setActionBusy(true);
  try {showOperation(account, (await api('/api/accounts/' + account.id + '/actions', {action:'status', key:pending.key})).operation);}
  catch (error) {$('actionFeedback').textContent = error.message;}
  finally {setActionBusy(false);}
};
for (const button of document.querySelectorAll('[data-history-filter]')) button.onclick = () => {
  historyFilter = button.dataset.historyFilter;
  for (const item of document.querySelectorAll('[data-history-filter]')) {
    const active = item.dataset.historyFilter === historyFilter;
    item.classList.toggle('active', active); item.setAttribute('aria-pressed', String(active));
  }
  renderHistory(); updateBatchPanelVisibility();
};
let batchId = null, batchPollTimer = null, batchBusy = false;
const batchStateLabel = {queued:'Queued', running:'Following…', complete:'Followed', failed:'Failed', uncertain:'Uncertain', skipped:'Skipped'};
function countAvailable() {
  const target = ($('batchTarget').value || '').trim().replace(/^@/, '').toLowerCase();
  return (state?.history || []).filter(row => row.status === 'created' && row.apiSession?.backend === 'http' && row.apiSession.serviceConfigured !== false && row.username.toLowerCase() !== target).length;
}
function updateBatchAvailableLabel() {
  if (!$('batchPanel') || $('batchPanel').hidden) return;
  const available = countAvailable();
  $('batchAvailableLabel').innerHTML = '<b>' + available + '</b>available idle';
  $('batchCount').max = String(Math.max(1, available || 1));
  const current = Number($('batchCount').value);
  if (available > 0 && current > available) $('batchCount').value = available;
  $('batchStart').disabled = batchBusy || available < 1;
}
function updateBatchPanelVisibility() {
  const panel = $('batchPanel'); if (!panel) return;
  panel.hidden = $('history').hidden || historyFilter !== 'created';
  if (!panel.hidden) updateBatchAvailableLabel();
}
function renderBatch(batch) {
  const progress = $('batchProgress');
  if (!batch) {progress.hidden = true; progress.replaceChildren(); return;}
  progress.hidden = false;
  const summary = document.createElement('div'); summary.className = 'batch-summary';
  const counts = batch.counts || {};
  const pieces = [
    ['Target', '@' + batch.target],
    ['Status', batch.status === 'running' ? 'Running' : batch.status === 'stopped' ? 'Stopped' : 'Done'],
    ['Done', (counts.complete || 0) + '/' + batch.items.length],
  ];
  if (counts.failed) pieces.push(['Failed', counts.failed]);
  if (counts.uncertain) pieces.push(['Uncertain', counts.uncertain]);
  if (counts.skipped) pieces.push(['Skipped', counts.skipped]);
  for (const [label, value] of pieces) {const span = document.createElement('span'); span.innerHTML = '<b>' + label + '</b>' + value; summary.append(span);}
  const list = document.createElement('div'); list.className = 'batch-list';
  for (const item of batch.items) {
    const row = document.createElement('div'); row.className = 'batch-row';
    const name = document.createElement('span'); name.className = 'batch-name'; name.textContent = '@' + item.username;
    const state = document.createElement('span'); state.className = 'batch-state ' + item.state; state.textContent = batchStateLabel[item.state] || item.state;
    const detail = document.createElement('span'); detail.className = 'batch-detail';
    if (item.state === 'complete' && item.outcome) {
      const outcome = item.outcome;
      detail.textContent = outcome.requested ? 'Follow request pending' : outcome.following ? (outcome.changed ? 'Now following' : 'Already following') : 'Not following';
    } else if (item.error) detail.textContent = item.error;
    else if (item.state === 'running') detail.textContent = 'Verifying direct API session…';
    else if (item.state === 'queued') detail.textContent = 'Waiting for a free worker';
    else detail.textContent = '';
    row.append(name, state, detail); list.append(row);
  }
  progress.replaceChildren(summary, list);
}
async function pollBatch() {
  if (!batchId) return;
  try {
    const result = await api('/api/batch/follow/' + batchId);
    renderBatch(result.batch);
    const done = result.batch.status !== 'running';
    $('batchStop').hidden = done;
    if (done) {
      clearTimeout(batchPollTimer); batchPollTimer = null; batchBusy = false;
      $('batchStart').disabled = false;
      $('batchFeedback').textContent = result.batch.status === 'stopped' ? 'Queue stopped. Accounts already running finished their step.' : 'Batch finished.';
      await refresh();
    } else batchPollTimer = setTimeout(pollBatch, 1500);
  } catch (error) {
    $('batchFeedback').textContent = error.message;
    batchPollTimer = setTimeout(pollBatch, 3000);
  }
}
if ($('batchForm')) {
  $('batchTarget').oninput = updateBatchAvailableLabel;
  $('batchForm').onsubmit = async event => {
    event.preventDefault(); if (batchBusy) return;
    const target = $('batchTarget').value.trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9._]{1,30}$/.test(target)) {$('batchFeedback').textContent = 'Enter an Instagram username, up to 30 letters, numbers, dots or underscores.'; return;}
    const count = Number($('batchCount').value);
    if (!Number.isInteger(count) || count < 1) {$('batchFeedback').textContent = 'Choose a count of 1 or more.'; return;}
    batchBusy = true; $('batchStart').disabled = true; $('batchFeedback').textContent = 'Picking idle accounts and opening their direct sessions…';
    try {
      const result = await api('/api/batch/follow', {username: target, count});
      batchId = result.batch.id; renderBatch(result.batch);
      $('batchStop').hidden = false;
      $('batchFeedback').textContent = 'Running ' + result.batch.items.length + ' account' + (result.batch.items.length === 1 ? '' : 's') + ' against @' + result.batch.target + ' (' + result.batch.available + ' were eligible).';
      if (batchPollTimer) clearTimeout(batchPollTimer);
      batchPollTimer = setTimeout(pollBatch, 1200);
    } catch (error) {
      batchBusy = false; $('batchStart').disabled = false;
      $('batchFeedback').textContent = error.message;
    }
  };
  $('batchStop').onclick = async () => {
    if (!batchId) return;
    $('batchStop').disabled = true;
    try {await api('/api/batch/follow/' + batchId + '/stop', {});}
    catch (error) {$('batchFeedback').textContent = error.message;}
    finally {$('batchStop').disabled = false;}
  };
}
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
      $('saveCookies').checked = state.settings.saveCookies !== false;
      const mode = ['puppeteer','http'].includes(state.settings.signerMode) ? state.settings.signerMode : 'extension';
      if ($('signerExt')) $('signerExt').checked = mode === 'extension';
      if ($('signerPup')) $('signerPup').checked = mode === 'puppeteer';
      if ($('signerHttp')) $('signerHttp').checked = mode === 'http';
      loaded = true;
    }
    $('password').placeholder = state.settings.passwordSaved ? 'Saved securely — leave blank to keep' : 'Enter account password';
    const active = state.active;
    $('activeState').replaceChildren();
    if (active) {
      const stage = document.createElement('div'); stage.className = 'activity-title'; stage.textContent = stages[active.stage] || active.stage;
      const identity = document.createElement('div'); identity.className = 'activity-email'; identity.textContent = active.username + ' · ' + active.email;
      const connection = document.createElement('p'); connection.className = 'hint'; connection.textContent = 'Connection: ' + active.creationLocation.ip + ' · ' + active.creationLocation.country;
      $('activeState').append(stage, identity, connection);
    } else $('activeState').textContent = 'No signup running. Your next account starts here.';
    const signerMode = (document.querySelector('input[name="signerMode"]:checked') || {}).value || state.settings.signerMode || 'extension';
    const needsHelper = signerMode === 'extension';
    $('park').hidden = !active; $('resume').hidden = !active || active.signupBackend === 'http'; $('start').disabled = !!active || busy || (needsHelper && !helper); $('resume').disabled = busy || (needsHelper && !helper);
    renderHistory(); updateBatchAvailableLabel();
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
    usernamePrefix: $('prefix').value, country: $('country').value, autoSubmit: $('automatic').checked, signerMode, saveCookies: $('saveCookies').checked});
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
    if (['puppeteer','http'].includes(mode) && type === 'start') {
      notice(mode === 'http' ? 'Starting requests-only signup. Progress updates here; no browser will open.' : 'Launching Chromium. Progress updates here.');
      const result = await api('/api/signer/start', {country: $('country').value});
      if (!result?.ok) throw Error(result?.error || 'Could not start signup');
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
