const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {create} = require('../extension/league-signup/flow.js');

function element(extra = {}) {
  return {tagName: 'INPUT', nodeType: 1, value: '', checked: false, disabled: false,
    getClientRects() {return [{}];},
    getAttribute() {return null;}, dispatchEvent() {}, focus() {}, scrollIntoView() {}, ...extra};
}

function fixture() {
  let time = 0, clicks = 0;
  const fields = {}, button = element({dataset: {testid: 'btn-signup-submit'}, click() {clicks++;}});
  let error = null;
  const document = {
    querySelector() {return null;},
    querySelectorAll(selector) {
      if (selector.startsWith('input#newsletter')) return [];
      if (selector.includes('[role="alert"]')) return error ? [error] : [];
      if (selector.includes('[data-testid="btn-signup-submit"]')) return [button];
      return fields[selector] || [];
    },
  };
  return {fields, document, button, now: () => time, advance: amount => {time += amount;},
    clicks: () => clicks, setError: text => {error = text ? {textContent: text} : null;}};
}

test('manual mode fills fields without accepting terms or clicking submission', () => {
  const f = fixture(), agreement = element({click() {this.checked = true;}});
  f.fields['input[name="email_address"]'] = [element()];
  f.fields['input#tos-checkbox, input[name="tou_agree"]'] = [agreement];
  const flow = create({document: f.document, visible: () => true});
  flow.step({email: 'fixture@outlook.com'});
  f.advance(5000);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.fields['input[name="email_address"]'][0].value, 'fixture@outlook.com');
  assert.equal(agreement.checked, false);
  assert.equal(f.clicks(), 0);
});

test('automatic progression submits a ready step once and preserves that guard after returning to it', () => {
  const f = fixture(), email = element(), username = element();
  f.fields['input[name="email_address"]'] = [email];
  const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
  flow.step({email: 'fixture@outlook.com', username: 'fixture'});
  f.advance(1300);
  flow.step({email: 'fixture@outlook.com', username: 'fixture'});
  flow.step({email: 'fixture@outlook.com', username: 'fixture'});
  assert.equal(f.clicks(), 1);
  delete f.fields['input[name="email_address"]'];
  f.fields['input[name="username"]'] = [username];
  flow.step({username: 'fixture'});
  f.advance(1300);
  flow.step({username: 'fixture'});
  assert.equal(f.clicks(), 2);
  delete f.fields['input[name="username"]'];
  f.fields['input[name="email_address"]'] = [email];
  f.advance(20000);
  assert.equal(flow.step({email: 'fixture@outlook.com'}).stage, 'needs-action');
  assert.equal(f.clicks(), 2);
});

test('queued automatic work leaves the agreement and final terms submission for a direct action', () => {
  const f = fixture(), agreement = element({click() {this.checked = true;}});
  f.fields['input#tos-checkbox, input[name="tou_agree"]'] = [agreement];
  f.fields['[data-testid="btn-accept-tos"], input#tos-checkbox, input[name="tou_agree"]'] = [agreement];
  const flow = create({document: f.document, autoSubmit: true, manualAgreements: true, now: f.now, visible: () => true});
  assert.equal(flow.step({}).stage, 'terms'); f.advance(10000);
  assert.equal(flow.step({}).stage, 'terms');
  assert.equal(agreement.checked, false); assert.equal(f.clicks(), 0);
});

test('current Riot birthdate inputs fill and submit without a parent test ID', () => {
  for (const identifyBy of ['name', 'testid']) {
    const f = fixture();
    const fields = ['month', 'year', 'day'].map(part => element(identifyBy === 'name'
      ? {name: 'birth_date_' + part}
      : {dataset: {testid: 'riot-signup-birthdate-' + part}}));
    const query = f.document.querySelectorAll;
    f.document.querySelectorAll = selector => selector.includes('input[name="birth_date_day"]') ? fields : query(selector);
    const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
    const identity = {birthDate: '1995-04-17'};
    assert.equal(flow.step(identity).stage, 'birthdate');
    assert.deepEqual(fields.map(field => field.value), ['04', '1995', '17']);
    f.advance(1300);
    flow.step(identity);
    flow.step(identity);
    assert.equal(f.clicks(), 1);
  }
});

test('incomplete or duplicate birthdate fields never submit automatically', () => {
  for (const parts of [['month', 'day'], ['month', 'day', 'month']]) {
    const f = fixture();
    const fields = parts.map(part => element({name: 'birth_date_' + part}));
    const query = f.document.querySelectorAll;
    f.document.querySelectorAll = selector => selector.includes('input[name="birth_date_day"]') ? fields : query(selector);
    const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
    assert.equal(flow.step({birthDate: '1995-04-17'}).stage, 'birthdate');
    f.advance(5000);
    flow.step({birthDate: '1995-04-17'});
    assert.equal(f.clicks(), 0);
  }
});

test('legacy birthdate container retains placeholder mapping', () => {
  const f = fixture();
  const fields = ['DD', 'MM', 'YYYY'].map(placeholder => element({placeholder}));
  f.fields['[data-testid="riot-signup-birthdate"], [data-testid="input-birthday"]'] = [
    element({tagName: 'DIV', querySelectorAll: () => fields}),
  ];
  const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
  assert.equal(flow.step({birthDate: '1995-04-17'}).stage, 'birthdate');
  assert.deepEqual(fields.map(field => field.value), ['17', '04', '1995']);
  f.advance(1300);
  flow.step({birthDate: '1995-04-17'});
  assert.equal(f.clicks(), 1);
});

function styledAgreement({hiddenAncestor = false, unassociated = false, disabled = false, hiddenInput = false} = {}) {
  const f = fixture();
  let accepted = 0;
  const ancestor = element({tagName: 'DIV', hidden: hiddenAncestor});
  const wrapper = element({tagName: 'DIV', parentElement: ancestor});
  const checkbox = element({id: 'tos-checkbox', type: 'checkbox', disabled, hidden: hiddenInput,
    style: {opacity: '0'}, parentElement: wrapper});
  const label = element({tagName: 'LABEL', control: unassociated ? element() : checkbox, parentElement: wrapper,
    click() {accepted++; checkbox.checked = true;}});
  f.document.defaultView = {getComputedStyle: target => ({display: 'block', visibility: 'visible', opacity: '1', ...target.style})};
  f.fields['input#tos-checkbox, input[name="tou_agree"]'] = [checkbox];
  f.fields['input#tos-checkbox'] = [checkbox];
  f.fields['label[for="tos-checkbox"]'] = [label];
  f.fields['[data-testid="btn-accept-tos"], input#tos-checkbox, input[name="tou_agree"]'] = [f.button, checkbox];
  Object.defineProperty(f.button, 'disabled', {get: () => !checkbox.checked});
  return {...f, checkbox, accepted: () => accepted};
}

test('Riot styled agreement uses its visible associated label once before submitting', () => {
  const f = styledAgreement();
  const flow = create({document: f.document, autoSubmit: true, now: f.now});
  assert.equal(flow.step({}).stage, 'terms');
  assert.equal(f.checkbox.checked, true);
  assert.equal(f.accepted(), 1);
  f.advance(1300);
  flow.step({});
  flow.step({});
  assert.equal(f.accepted(), 1);
  assert.equal(f.clicks(), 1);
});

test('a visible native agreement is clicked directly', () => {
  const f = styledAgreement();
  let nativeClicks = 0;
  f.checkbox.style.opacity = '1';
  f.checkbox.click = () => {nativeClicks++; f.checkbox.checked = true;};
  const flow = create({document: f.document, autoSubmit: true, now: f.now});
  flow.step({});
  f.advance(1300);
  flow.step({});
  assert.equal(nativeClicks, 1);
  assert.equal(f.accepted(), 0);
  assert.equal(f.clicks(), 1);
});

test('styled agreement rejects hidden ancestors, unrelated labels and disabled or hidden inputs', () => {
  for (const options of [{hiddenAncestor: true}, {unassociated: true}, {disabled: true}, {hiddenInput: true}]) {
    const f = styledAgreement(options);
    const flow = create({document: f.document, autoSubmit: true, now: f.now});
    flow.step({});
    f.advance(5000);
    flow.step({});
    assert.equal(f.checkbox.checked, false);
    assert.equal(f.accepted(), 0);
    assert.equal(f.clicks(), 0);
  }
});

function passwordFixture({permanentlyDisabled = false} = {}) {
  const f = fixture();
  let scorerLoaded = false, confirmationClears = 0;
  const account = {password: '', confirm_password: '', errors: []}, passwordEdits = [];
  function input(field) {
    return element({dispatchEvent(event) {
      if (event.type !== 'input' || account[field] === this.value) return;
      if (field === 'confirm_password' && account[field] && !this.value) confirmationClears++;
      account[field] = this.value;
      if (field === 'password') passwordEdits.push(this.value);
      // Riot's account setter caches these errors only when a value changes.
      // The visual scorer can load later without invalidating cached TooWeak.
      account.errors = [];
      if (account.password !== account.confirm_password) account.errors.push('MustMatch');
      if (!scorerLoaded) account.errors.push('TooWeak');
    }});
  }
  const password = input('password'), confirm = input('confirm_password');
  f.fields['input[name="password"]'] = [password];
  f.fields['input[name="password-confirm"]'] = [confirm];
  Object.defineProperty(f.button, 'disabled', {get: () => permanentlyDisabled ||
    !account.password || !account.confirm_password || account.errors.length > 0});
  return {...f, password, confirm, account, passwordEdits, loadScorer: () => {scorerLoaded = true;},
    confirmationClears: () => confirmationClears};
}

test('password confirmation waits a tick and recovers Riot cached validation after the scorer loads', () => {
  const f = passwordFixture(), identity = {password: 'SyntheticFixture-578!'};
  const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
  assert.equal(flow.step(identity).stage, 'password');
  assert.equal(f.password.value, identity.password);
  assert.equal(f.confirm.value, '');
  f.advance(1000);
  flow.step(identity);
  assert.equal(f.confirm.value, identity.password);
  assert.deepEqual(f.account.errors, ['TooWeak']);
  f.loadScorer();
  f.advance(7999);
  flow.step(identity);
  assert.equal(f.confirmationClears(), 0);
  assert.equal(f.clicks(), 0);
  f.advance(1);
  flow.step(identity);
  assert.equal(f.confirm.value, '');
  assert.equal(f.confirmationClears(), 1);
  assert.equal(f.clicks(), 0);
  f.advance(1000);
  flow.step(identity);
  assert.equal(f.confirm.value, identity.password);
  assert.deepEqual(f.account.errors, []);
  assert.equal(f.clicks(), 0);
  f.advance(1300);
  flow.step(identity);
  flow.step(identity);
  assert.equal(f.clicks(), 1);
  assert.equal(f.confirmationClears(), 1);
  assert.deepEqual(f.passwordEdits, [identity.password]);
});

test('password recovery runs at most once and never submits a disabled native button', () => {
  const f = passwordFixture({permanentlyDisabled: true}), identity = {password: 'SyntheticFixture-578!'};
  const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
  flow.step(identity);
  f.advance(1000);
  flow.step(identity);
  f.advance(8000);
  flow.step(identity);
  assert.equal(f.confirm.value, '');
  f.advance(1000);
  flow.step(identity);
  for (let tick = 0; tick < 3; tick++) {
    f.advance(10000);
    flow.step(identity);
  }
  assert.equal(f.confirm.value, identity.password);
  assert.equal(f.confirmationClears(), 1);
  assert.equal(f.clicks(), 0);
  assert.deepEqual(f.passwordEdits, [identity.password]);
});

test('manual password fill never resets confirmation or submits', () => {
  const f = passwordFixture(), identity = {password: 'SyntheticFixture-578!'};
  const flow = create({document: f.document, now: f.now, visible: () => true});
  flow.step(identity);
  f.advance(1000);
  flow.step(identity);
  f.loadScorer();
  f.advance(30000);
  flow.step(identity);
  assert.equal(f.confirm.value, identity.password);
  assert.equal(f.confirmationClears(), 0);
  assert.equal(f.clicks(), 0);
  assert.deepEqual(f.passwordEdits, [identity.password]);
});

test('rejected OTP remains pollable and each different fresh code can submit once', () => {
  const f = fixture(), fields = Array.from({length: 6}, () => element());
  f.fields['[data-testid="otp-input"], [data-testid="verification-input"], input[autocomplete="one-time-code"]'] = [element({tagName: 'DIV', querySelectorAll: () => fields})];
  const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
  assert.equal(flow.step({}).stage, 'verification');
  flow.step({}, '123456');
  f.advance(1300);
  flow.step({}, '123456');
  f.setError('Invalid code');
  const rejected = flow.step({}, '123456');
  assert.equal(rejected.stage, 'failed');
  assert.equal(rejected.pollVerification, true);
  assert.equal(f.clicks(), 1);
  flow.pause();
  flow.step({}, '654321');
  assert.equal(fields.map(field => field.value).join(''), '654321');
  f.advance(1300);
  flow.step({}, '654321');
  flow.step({}, '654321');
  assert.equal(f.clicks(), 2);
});

test('a visible visual challenge leaves form submission for the challenge window', () => {
  const f = fixture();
  f.fields['input[name="email_address"]'] = [element()];
  f.fields['iframe[title="Main content of the hCaptcha challenge"], iframe[src*="frame=challenge"], iframe[src*="arkoselabs.com"]'] = [element()];
  const flow = create({document: f.document, autoSubmit: true, now: f.now, visible: () => true});
  assert.equal(flow.step({email: 'fixture@outlook.com'}).stage, 'challenge');
  f.advance(5000);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 0);
});

function worker() {
  let listener, auth, completions = 0;
  const state = {localToken: 'token', active: {session: {id: 'one', username: 'fixture', password: 'secret',
    requestedServer: 'EUW1', autoSubmit: true, proxy: {password: 'proxy-secret'}}, tabId: 7, windowId: 3}};
  const chrome = {
    runtime: {id: 'ext', onMessage: {addListener: callback => {listener = callback;}}},
    action: {onClicked: {addListener() {}}},
    windows: {remove: async () => {}, onRemoved: {addListener() {}}},
    proxy: {settings: {clear: async () => {}}},
    storage: {session: {
      get: async () => structuredClone(state),
      set: async value => Object.assign(state, value),
      remove: async keys => {for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key];},
    }},
    webRequest: {onAuthRequired: {addListener: callback => {auth = callback;}},
      onCompleted: {addListener() {}}, onErrorOccurred: {addListener() {}}},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/background.js'), 'utf8'), {
    chrome, Set, Map, URL, AbortSignal,
    fetch: async url => {
      if (url.endsWith('/complete')) completions++;
      return {ok: true, json: async () => ({ok: true})};
    },
  });
  const sender = {id: 'ext', frameId: 0, tab: {id: 7}, url: 'https://authenticate.riotgames.com/'};
  return {state, sender, completed: () => completions,
    auth: details => new Promise(resolve => auth(details, resolve)),
    call: (message, from = sender) => new Promise(resolve => listener(message, from, resolve))};
}

test('only the assigned top-level Riot tab receives identity or records a matching completed signup', async () => {
  const w = worker();
  for (const sender of [{...w.sender, tab: {id: 8}}, {...w.sender, frameId: 1},
    {...w.sender, id: 'other'}, {...w.sender, url: 'https://attacker.test/'}]) {
    assert.equal((await w.call({type: 'identity'}, sender)).ok, false);
  }
  const identity = (await w.call({type: 'identity'})).identity;
  assert.equal(identity.requestedServer, 'EUW1');
  assert.equal(identity.autoSubmit, true);
  assert.equal(identity.proxy, undefined);
  await w.call({type: 'riot-result', receipt: {requestType: 'verification', type: 'success'}});
  await w.call({type: 'riot-result', receipt: {requestType: 'signup', type: 'success', username: 'different'}});
  assert.equal(w.completed(), 0);
  await w.call({type: 'riot-result', receipt: {requestType: 'signup', type: 'verification', username: 'fixture'}});
  await w.call({type: 'riot-result', receipt: {requestType: 'verification', type: 'success'}});
  assert.equal(w.completed(), 1);
});

test('proxy authentication is limited to the assigned proxy, tab and two attempts', async () => {
  const w = worker();
  w.state.active.proxy = {host: 'rp.scrapegw.com', port: 6060, username: 'fixture', password: 'proxy-secret'};
  const challenge = {requestId: 'one', tabId: 7, isProxy: true, challenger: {host: 'rp.scrapegw.com', port: 6060}};
  for (const details of [{...challenge, isProxy: false}, {...challenge, tabId: 8},
    {...challenge, challenger: {host: 'other.test', port: 6060}}]) {
    assert.equal((await w.auth(details)).authCredentials, undefined);
  }
  assert.equal((await w.auth(challenge)).authCredentials.password, 'proxy-secret');
  assert.equal((await w.auth(challenge)).authCredentials.password, 'proxy-secret');
  assert.equal((await w.auth(challenge)).cancel, true);
});

test('observer forwards minimized matching signup receipts and ignores generic login', async () => {
  const receipts = [];
  class XHR {open() {} send() {}}
  class CustomEvent {constructor(name, value) {this.name = name; Object.assign(this, value);}}
  const window = {
    fetch: async () => ({clone: () => ({json: async () => ({type: 'success', token: 'secret-token'})})}),
    dispatchEvent: event => {assert.equal(event.name, 'league-riot-result'); receipts.push(JSON.parse(event.detail));},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/observe.js'), 'utf8'), {
    window, location: {href: 'https://authenticate.riotgames.com/', origin: 'https://authenticate.riotgames.com'},
    XMLHttpRequest: XHR, URL, CustomEvent, Request,
  });
  await window.fetch('/api/v1/login', {body: JSON.stringify({type: 'auth', username: 'fixture'})});
  assert.equal(receipts.length, 0);
  await window.fetch('/api/v1/login', {body: JSON.stringify({type: 'signup', username: 'fixture', password: 'secret-password'})});
  assert.deepEqual(receipts, [{requestType: 'signup', username: 'fixture', type: 'success', errorCode: null}]);
  assert.ok(!JSON.stringify(receipts).includes('secret-'));
});

test('browser exit proof forwards server and automatic mode into the normal creation route', async () => {
  let listener, request, openedUrl;
  const state = {localToken: 'token', pending: {mode: 'start', ticket: 'proof', tabId: 9, windowId: 4,
    requestedServer: 'JP1', autoSubmit: true, country: 'JP', proxy: {host: 'rp.scrapegw.com'}}};
  const chrome = {
    runtime: {id: 'ext', onMessage: {addListener: callback => {listener = callback;}}},
    action: {onClicked: {addListener() {}}},
    tabs: {update: async (_id, options) => {openedUrl = options.url;}},
    windows: {remove: async () => {}, onRemoved: {addListener() {}}},
    proxy: {settings: {clear: async () => {}}},
    storage: {session: {get: async () => structuredClone(state), set: async value => Object.assign(state, value),
      remove: async key => {delete state[key];}}},
    webRequest: {onAuthRequired: {addListener() {}}, onCompleted: {addListener() {}}, onErrorOccurred: {addListener() {}}},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/background.js'), 'utf8'), {
    chrome, Set, Map, URL, AbortSignal,
    fetch: async (url, options) => {
      request = {url, body: JSON.parse(options.body)};
      return {ok: true, json: async () => ({ok: true, session: {id: 'created-session', requestedServer: 'JP1', autoSubmit: true}})};
    },
  });
  const location = {country: 'JP', ip: '203.0.113.3'};
  const result = await new Promise(resolve => listener({type: 'proxy-observed', location},
    {id: 'ext', frameId: 0, tab: {id: 9}, url: 'https://ipwho.is/'}, resolve));
  assert.equal(result.ok, true);
  assert.equal(request.url, 'http://127.0.0.1:4112/api/start');
  assert.deepEqual(request.body, {ticket: 'proof', browserLocation: location, requestedServer: 'JP1', autoSubmit: true});
  assert.equal(state.active.session.requestedServer, 'JP1');
  assert.equal(state.pending, undefined);
  assert.equal(new URL(openedUrl).hostname, 'xsso.leagueoflegends.com');
});

test('normal resume uses the current UI automatic choice when public state omits that field', async () => {
  for (const selectedAutoSubmit of [true, false]) {
    let listener, resumeBody;
    const session = {id: 'existing', requestedCountry: 'JP', requestedServer: 'JP1'};
    const state = {localToken: 'token'};
    const chrome = {
      runtime: {id: 'ext', onMessage: {addListener: callback => {listener = callback;}}},
      action: {onClicked: {addListener() {}}},
      extension: {isAllowedIncognitoAccess: callback => callback(true)},
      tabs: {update: async () => {}},
      windows: {getAll: async () => [], create: async () => ({id: 4, tabs: [{id: 9}]}),
        remove: async () => {}, onRemoved: {addListener() {}}},
      proxy: {settings: {get: async () => ({levelOfControl: 'controllable_by_this_extension'}),
        set: async () => {}, clear: async () => {}}},
      storage: {session: {get: async () => structuredClone(state), set: async value => Object.assign(state, value),
        remove: async keys => {for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key];}}},
      webRequest: {onAuthRequired: {addListener() {}}, onCompleted: {addListener() {}}, onErrorOccurred: {addListener() {}}},
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/background.js'), 'utf8'), {
      chrome, Set, Map, URL, AbortSignal,
      fetch: async (url, options) => {
        let data;
        if (url.endsWith('/api/state')) data = {ok: true, active: session};
        else if (url.endsWith('/api/proxy/prepare')) data = {ok: true, ticket: 'proof', proxy: {scheme: 'http', host: 'proxy.test', port: 6060}};
        else if (url.endsWith('/api/resume')) {
          resumeBody = JSON.parse(options.body);
          data = {ok: true, session: {...session, autoSubmit: resumeBody.autoSubmit}};
        } else throw Error('Unexpected route');
        return {ok: true, json: async () => data};
      },
    });
    const call = (message, sender) => new Promise(resolve => listener(message, sender, resolve));
    const localSender = {id: 'ext', frameId: 0, tab: {id: 2}, url: 'http://127.0.0.1:4112/'};
    assert.equal((await call({type: 'resume', autoSubmit: selectedAutoSubmit, country: 'US', requestedServer: 'NA1'}, localSender)).ok, true);
    assert.equal(state.pending.autoSubmit, selectedAutoSubmit);
    assert.equal(state.pending.country, 'JP');
    assert.equal(state.pending.requestedServer, 'JP1');
    const proxySender = {id: 'ext', frameId: 0, tab: {id: 9}, url: 'https://ipwho.is/'};
    assert.equal((await call({type: 'proxy-observed', location: {country: 'JP', ip: '203.0.113.3'}}, proxySender)).ok, true);
    assert.equal(resumeBody.autoSubmit, selectedAutoSubmit);
    assert.equal(state.active.session.autoSubmit, selectedAutoSubmit);
  }
});

test('queue status remains busy until completed-window cleanup finishes', async () => {
  let listener, releaseWindow;
  const cleanup = new Promise(resolve => {releaseWindow = resolve;});
  const state = {localToken: 'token', active: {session: {id: 'one', username: 'fixture'}, tabId: 7, windowId: 3}};
  const chrome = {
    runtime: {id: 'ext', onMessage: {addListener: callback => {listener = callback;}}},
    action: {onClicked: {addListener() {}}},
    windows: {remove: async () => cleanup, onRemoved: {addListener() {}}},
    proxy: {settings: {clear: async () => {}}},
    storage: {session: {get: async () => structuredClone(state), set: async value => Object.assign(state, value),
      remove: async keys => {for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key];}}},
    webRequest: {onAuthRequired: {addListener() {}}, onCompleted: {addListener() {}}, onErrorOccurred: {addListener() {}}},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/background.js'), 'utf8'), {
    chrome, Set, Map, URL, AbortSignal, fetch: async () => ({ok: true, json: async () => ({ok: true})}),
  });
  const call = (message, sender) => new Promise(resolve => listener(message, sender, resolve));
  const riotSender = {id: 'ext', frameId: 0, tab: {id: 7}, url: 'https://authenticate.riotgames.com/'};
  const completion = call({type: 'riot-result', receipt: {requestType: 'signup', type: 'success', username: 'fixture'}}, riotSender);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.active, undefined);
  const localSender = {id: 'ext', frameId: 0, tab: {id: 2}, url: 'http://127.0.0.1:4112/'};
  assert.equal((await call({type: 'status'}, localSender)).busy, true);
  releaseWindow();
  await completion;
  assert.equal((await call({type: 'status'}, localSender)).busy, false);
});

test('current Riot cookie banner rejects optional cookies before any form submission in either mode', () => {
  for (const autoSubmit of [true, false]) {
    const f = fixture();
    let rejected = 0, accepted = 0, bannerVisible = true;
    const reject = element({textContent: 'Reject All', click() {rejected++; bannerVisible = false;}});
    const accept = element({textContent: 'Accept All', click() {accepted++;}});
    const hiddenReject = element({textContent: 'Reject All', hidden: true, click() {throw Error('Hidden button clicked');}});
    f.fields['button'] = [hiddenReject, accept, reject];
    f.fields['input[name="email_address"]'] = [element()];
    const visible = target => !target.hidden && (target !== reject || bannerVisible);
    const flow = create({document: f.document, autoSubmit, now: f.now, visible});
    assert.equal(flow.step({email: 'fixture@outlook.com'}).stage, 'challenge');
    assert.equal(rejected, 1);
    assert.equal(accepted, 0);
    assert.equal(f.clicks(), 0);
    flow.step({email: 'fixture@outlook.com'});
    f.advance(1300);
    flow.step({email: 'fixture@outlook.com'});
    assert.equal(rejected, 1);
    assert.equal(f.clicks(), autoSubmit ? 1 : 0);
  }
});

test('email submission waits for the asynchronous hCaptcha iframe load and then clicks once', () => {
  const {createCaptchaReadiness} = require('../extension/league-signup/flow.js');
  const f = fixture();
  let onLoad;
  const frame = {tagName: 'IFRAME', src: 'https://newassets.hcaptcha.com/captcha/v1/widget.html#frame=checkbox&id=widget'};
  f.document.location = {href: 'https://authenticate.riotgames.com/'};
  f.document.addEventListener = (type, callback, capture) => {
    assert.equal(type, 'load'); assert.equal(capture, true); onLoad = callback;
  };
  f.document.getElementById = () => ({textContent: JSON.stringify({captcha: {enabled: true}})});
  f.fields['input[name="email_address"]'] = [element()];
  const readiness = createCaptchaReadiness(f.document);
  const flow = create({document: f.document, autoSubmit: true, captchaReady: readiness.ready, now: f.now, visible: () => true});
  flow.step({email: 'fixture@outlook.com'});
  f.advance(10000);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 0);
  f.fields.iframe = [frame];
  flow.step({email: 'fixture@outlook.com'});
  f.advance(10000);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 0);
  onLoad({target: {tagName: 'IFRAME', src: 'https://attacker.test/#frame=checkbox'}});
  assert.equal(readiness.ready(), false);
  onLoad({target: frame});
  assert.equal(readiness.ready(), true);
  flow.step({email: 'fixture@outlook.com'});
  f.advance(1300);
  flow.step({email: 'fixture@outlook.com'});
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 1);
});

test('captcha-disabled Riot configuration progresses without waiting for an iframe', () => {
  const {createCaptchaReadiness} = require('../extension/league-signup/flow.js');
  const f = fixture();
  f.document.addEventListener = () => {};
  f.document.getElementById = () => ({textContent: JSON.stringify({captcha: {enabled: false}})});
  f.fields['input[name="email_address"]'] = [element()];
  const readiness = createCaptchaReadiness(f.document);
  const flow = create({document: f.document, autoSubmit: true, captchaReady: readiness.ready, now: f.now, visible: () => true});
  flow.step({email: 'fixture@outlook.com'});
  f.advance(1300);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 1);
});

test('actual signup prompt without a site key permits automatic email despite global captcha enabled', async () => {
  const events = [];
  let prompt = {type: 'signup', signup: {required_fields: ['email_address']}};
  class XHR {open() {} send() {}}
  class CustomEvent {constructor(name, value) {this.type = name; Object.assign(this, value);}}
  const window = {
    fetch: async () => ({clone: () => ({json: async () => prompt})}),
    dispatchEvent: event => events.push(event),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension/league-signup/observe.js'), 'utf8'), {
    window, location: {href: 'https://authenticate.riotgames.com/', origin: 'https://authenticate.riotgames.com'},
    XMLHttpRequest: XHR, URL, CustomEvent, Request,
  });
  await window.fetch('/api/v1/login', {method: 'GET'});
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'league-riot-prompt');
  assert.deepEqual(JSON.parse(events[0].detail), {captchaRequired: false});
  const {createCaptchaReadiness} = require('../extension/league-signup/flow.js');
  const f = fixture();
  f.document.addEventListener = () => {};
  f.document.getElementById = () => ({textContent: JSON.stringify({captcha: {enabled: true}})});
  f.fields['input[name="email_address"]'] = [element()];
  const readiness = createCaptchaReadiness(f.document);
  assert.equal(readiness.ready(), false);
  readiness.observePrompt(JSON.parse(events[0].detail));
  const flow = create({document: f.document, autoSubmit: true, captchaReady: readiness.ready, now: f.now, visible: () => true});
  flow.step({email: 'fixture@outlook.com'});
  f.advance(1300);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 1);
  prompt = {...prompt, captcha: {hcaptcha: {key: 'site-key', data: 'challenge-data'}}};
  await window.fetch('/api/v1/login', {method: 'GET'});
  assert.deepEqual(JSON.parse(events[1].detail), {captchaRequired: true});
  assert.ok(!events[1].detail.includes('site-key'));
  assert.ok(!events[1].detail.includes('challenge-data'));
  readiness.observePrompt(JSON.parse(events[1].detail));
  assert.equal(readiness.ready(), false);
});

test('Riot invisible hCaptcha checkbox is gated until its trusted iframe load completes', () => {
  const {createCaptchaReadiness} = require('../extension/league-signup/flow.js');
  const f = fixture();
  let onLoad;
  const frame = {tagName: 'IFRAME', src: 'https://newassets.hcaptcha.com/captcha/v1/widget.html#frame=checkbox-invisible&id=riot&size=invisible'};
  f.document.location = {href: 'https://authenticate.riotgames.com/'};
  f.document.addEventListener = (_type, callback) => {onLoad = callback;};
  f.document.getElementById = () => ({textContent: JSON.stringify({captcha: {enabled: true}})});
  f.fields.iframe = [frame];
  f.fields['input[name="email_address"]'] = [element()];
  const readiness = createCaptchaReadiness(f.document);
  readiness.observePrompt({captchaRequired: true});
  const flow = create({document: f.document, autoSubmit: true, captchaReady: readiness.ready, now: f.now, visible: () => true});
  flow.step({email: 'fixture@outlook.com'});
  f.advance(5000);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 0);
  onLoad({target: {tagName: 'IFRAME', src: 'https://attacker.test/#frame=checkbox-invisible&id=riot'}});
  assert.equal(readiness.ready(), false);
  onLoad({target: frame});
  assert.equal(readiness.ready(), true);
  flow.step({email: 'fixture@outlook.com'});
  f.advance(1300);
  flow.step({email: 'fixture@outlook.com'});
  assert.equal(f.clicks(), 1);
});
