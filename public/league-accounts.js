(() => {
  const element = id => document.getElementById(id);
  const stageNames = {
    signup_pending: 'Signup pending', stock: 'Stock', listing: 'Publishing',
    listed: 'On Eldorado', sold: 'Sold', problem: 'Needs attention',
  };
  let state;
  let editing = null;
  let secretTimer;

  function text(tag, value, className = '') {
    const node = document.createElement(tag);
    node.textContent = value;
    node.className = className;
    return node;
  }

  function date(value) {
    return value ? new Date(value).toLocaleString() : 'Unverified';
  }

  function serverName(code) {
    return state.servers.find(server => server.code === code)?.name || code || 'Unverified';
  }

  async function api(url, body, method = 'POST') {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : method,
      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401) {
      location.href = '/admin-login.html?next=' + encodeURIComponent(location.pathname);
      throw Error('Sign in required');
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw Error('The server could not return account data');
    }
    if (!response.ok || !data.success) throw Error(data.message || 'Request failed');
    return data;
  }

  function clearSecrets() {
    document.querySelectorAll('.secret').forEach(node => node.remove());
    clearTimeout(secretTimer);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearSecrets();
  });

  function renderMarket() {
    const root = element('market');
    root.replaceChildren();
    const permission = state.permission;
    let message = 'Check Eldorado category access before preparing a sale.';
    if (permission.canSell === false) message = 'Eldorado approval is required for this seller.';
    if (permission.canSell === true) message = 'League account category access is enabled.';
    root.append(text('p', message, permission.canSell === true ? 'good' : 'warning'));
    if (permission.checkedAt) root.append(text('p', 'Last checked ' + date(permission.checkedAt), 'muted'));
    if (permission.error) root.append(text('p', permission.error, 'warning'));
  }

  async function reveal(account, row) {
    try {
      clearSecrets();
      const data = await api('/api/league/accounts/' + account._id + '/credentials');
      const lines = [
        account.stage === 'signup_pending' ? 'Reserved identity · signup unfinished' : 'Saved Riot account',
        'Login: ' + data.accountName,
        'Password: ' + data.password,
        'Email: ' + data.email,
        'Birth date: ' + data.birthDate,
      ];
      row.append(text('pre', lines.join('\n'), 'secret'));
      secretTimer = setTimeout(clearSecrets, 60000);
    } catch (error) {
      element('message').textContent = error.message;
    }
  }

  function renderAccounts() {
    const root = element('accounts');
    if (root.querySelector('.secret')) return;
    root.replaceChildren();
    const query = element('search').value.trim().toLowerCase();
    const stage = element('stage').value;
    const rows = state.accounts.filter(account => {
      const values = [account.accountName, account.riotId, account.country, account.gameServer,
        account.requestedCountry, account.requestedServer, serverName(account.gameServer), serverName(account.requestedServer)];
      return (!stage || account.stage === stage) && values.some(value => String(value || '').toLowerCase().includes(query));
    });
    if (!rows.length) {
      root.append(text('p', state.accounts.length ? 'No accounts match this filter.' : 'Created accounts will appear here after upload.', 'empty'));
      return;
    }
    const list = text('div', '', 'account-list');
    for (const account of rows) {
      const row = text('article', '', 'account');
      const identity = text('div', '');
      identity.append(
        text('strong', account.accountName),
        text('small', account.riotId || 'Riot ID unverified'),
        text('small', account.signedUpAt ? 'Created ' + date(account.signedUpAt) : 'Signup unfinished'),
      );
      const region = text('div', '');
      region.append(
        text('span', account.gameServer ? serverName(account.gameServer) : 'Requested ' + serverName(account.requestedServer), 'pill'),
        text('small', account.regionCheckedAt ? 'Server checked ' + date(account.regionCheckedAt) : 'League server unverified'),
        text('small', 'Signup target ' + (account.requestedCountry || 'unknown') + ' · proxy ' + (account.proxyCountry || 'unknown')),
      );
      const game = text('div', '');
      game.append(
        text('span', account.gameInitialized ? 'League setup checked' : 'Needs League setup'),
        text('small', account.level == null ? 'Level unverified' : 'Level ' + account.level),
        text('small', (account.skinCount ?? '?') + ' skins · ' + (account.championCount ?? '?') + ' champions'),
      );
      const status = text('div', '');
      status.append(
        text('span', stageNames[account.stage] || account.stage, 'pill'),
        text('small', account.blockers.join(' · ') || 'Account checks complete', account.blockers.length ? 'warning' : 'good'),
      );
      if (account.listingUrl) {
        try {
          const url = new URL(account.listingUrl);
          if (url.protocol === 'https:' && ['www.eldorado.gg', 'eldorado.gg'].includes(url.hostname)) {
            const link = text('a', 'View listing');
            link.href = url.href;
            link.target = '_blank';
            link.rel = 'noopener';
            status.append(link);
          }
        } catch {}
      }
      const actions = text('div', '', 'actions');
      const details = text('button', 'Details');
      const revealButton = text('button', 'Reveal');
      details.onclick = () => openDetails(account);
      revealButton.onclick = () => reveal(account, row);
      actions.append(details, revealButton);
      row.append(identity, region, game, status, actions);
      list.append(row);
    }
    root.append(list);
  }

  function render() {
    const summary = element('summary');
    summary.replaceChildren();
    for (const [name, value] of [
      ['Completed', state.summary.completed], ['Signup pending', state.summary.pending],
      ['Verified servers', state.summary.regions], ['Checks complete', state.summary.ready],
      ['Listed', state.summary.listed], ['Sold', state.summary.sold],
    ]) {
      const box = text('div', '', 'stat');
      box.append(text('strong', value), text('span', name));
      summary.append(box);
    }
    const select = element('gameServer');
    const previous = select.value;
    select.replaceChildren(new Option('Unverified', ''));
    for (const server of state.servers) select.append(new Option(server.name + ' (' + server.code + ')', server.code));
    select.value = previous;
    renderAccounts();
    renderMarket();
  }

  function openDetails(account) {
    clearSecrets();
    editing = account;
    const form = element('edit');
    form.reset();
    element('detailsTitle').textContent = account.accountName;
    element('detailStatus').textContent = stageNames[account.stage] + ' · ' + account.blockers.join(' · ');
    element('editMessage').textContent = '';
    for (const key of ['riotId', 'rank', 'level', 'skinCount', 'championCount', 'notes', 'gameEvidence']) {
      form.elements[key].value = account[key] ?? '';
    }
    form.elements.country.value = account.country || '';
    form.elements.gameServer.value = account.gameServer || '';
    form.elements.evidence.value = account.regionEvidence || '';
    form.elements.gameInitialized.checked = !!account.gameInitialized;
    form.elements.emailVerified.checked = !!account.emailVerified;
    form.elements.loginVerified.checked = !!account.loginVerifiedAt;
    const locked = ['listing', 'listed', 'sold'].includes(account.stage);
    element('checks').disabled = locked || account.stage === 'signup_pending';
    element('save').disabled = locked;
    element('details').showModal();
  }

  element('edit').onsubmit = async event => {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    const body = {};
    for (const key of ['riotId', 'rank', 'notes']) body[key] = fields[key].value;
    for (const key of ['level', 'skinCount', 'championCount']) {
      body[key] = fields[key].value === '' ? null : Number(fields[key].value);
    }
    if (editing.stage !== 'signup_pending') {
      body.emailVerified = fields.emailVerified.checked;
      body.loginVerified = fields.loginVerified.checked;
      body.gameInitialized = fields.gameInitialized.checked;
      body.gameEvidence = fields.gameEvidence.value.trim();
      if (fields.regionChecked.checked) {
        body.regionCheck = {
          country: fields.country.value.trim().toUpperCase(),
          gameServer: fields.gameServer.value,
          evidence: fields.evidence.value.trim(),
        };
      }
    }
    try {
      element('save').disabled = true;
      await api('/api/league/accounts/' + editing._id, body, 'PATCH');
      element('details').close();
      await load();
    } catch (error) {
      element('editMessage').textContent = error.message;
    } finally {
      element('save').disabled = false;
    }
  };
  element('close').onclick = () => element('details').close();

  async function load() {
    try {
      state = await api('/api/league/accounts');
      render();
      element('message').textContent = '';
    } catch (error) {
      element('message').textContent = error.message;
    }
  }
  element('refresh').onclick = () => {clearSecrets(); load();};
  element('search').oninput = renderAccounts;
  element('stage').onchange = renderAccounts;
  element('permission').onclick = async () => {
    element('permission').disabled = true;
    try {
      const data = await api('/api/league/eldorado/check', {});
      state.permission = data.permission;
      renderMarket();
    } catch (error) {
      element('message').textContent = error.message;
    } finally {
      element('permission').disabled = false;
    }
  };
  load();
})();
