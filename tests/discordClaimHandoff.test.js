const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const page = fs.readFileSync(require.resolve('../public/discord-farm.html'), 'utf8');
const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
function harness({ claimed = false, fail = false, codeErrors = [], deferred = null } = {}) {
  class Element {
    constructor() { this.children = []; this.style = {}; this.textContent = ''; this.classList = { add() {}, remove() {} }; }
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.append(node); }
    replaceChildren(...nodes) { this.children = nodes; this.textContent = ''; }
    addEventListener() {}
  }
  const elements = new Map();
  const get = (id) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const requests = [];
  const context = vm.createContext({ document: { getElementById: get, createElement: () => new Element() },
    fetch: async (path) => {
      requests.push(path);
      if (path.endsWith('/sync/a')) {
        if (deferred) await deferred;
        if (fail) return { ok: false, status: 503, json: async () => ({ error: 'Temporary outage' }) };
        return { ok: true, json: async () => ({ stored: [], errors: codeErrors }) };
      }
      const data = path.endsWith('/accounts') ? { accounts: [{ _id: 'a', username: 'Test', state: 'alive', totals: {}, questLog: claimed ? [{ questId: 'q', claimedAt: '2026-12-18T00:00:00Z' }] : [] }] }
        : path.endsWith('/queue') ? { queue: [], errors: [] } : { codes: [] };
      return { ok: true, json: async () => data };
    }, setTimeout: () => 0 });
  vm.runInContext(script, context);
  const run = (source) => vm.runInContext(source, context);
  const open = () => run('openClaim({accountId:"a", questId:"q", accountLabel:"Test", questName:"Example", reward:"Decoration", rewardType:2})');
  const logs = () => get('modal-log').children.map((e) => e.textContent).join('\n');
  return { get, requests, run, open, logs };
}
test('pending browser claim never reports success or submits a captcha', async () => {
  const h = harness(); h.open(); await h.run('checkBrowserClaim()');
  assert.match(h.logs(), /has not confirmed/);
  assert.doesNotMatch(h.logs(), /confirmed this reward/);
  assert.equal(h.get('claim-sync').disabled, false);
  assert.ok(h.requests.every((p) => !/captcha|\/claim\//.test(p)));
  assert.doesNotMatch(page, /js\.hcaptcha\.com|captcha-mount/);
});
test('claimed account rewards are confirmed without promising code stock', async () => {
  const h = harness({ claimed: true }); h.open(); await h.run('checkBrowserClaim()');
  assert.match(h.logs(), /confirmed this reward/);
  assert.match(h.logs(), /does not add a redemption code/);
});
test('sync failures stay retryable and partial code errors stay visible', async () => {
  const h = harness({ fail: true }); h.open(); await h.run('checkBrowserClaim()');
  assert.match(h.logs(), /Temporary outage/); assert.equal(h.get('claim-sync').disabled, false);
  const partial = harness({ claimed: true, codeErrors: [{ questId: 'q', error: 'code collection failed' }] });
  partial.open(); partial.run('current.rewardType = 1'); await partial.run('checkBrowserClaim()');
  assert.match(partial.logs(), /code collection failed/); assert.doesNotMatch(partial.logs(), /Check the code vault/);
});
test('a late response cannot update a different claim dialog', async () => {
  let release; const deferred = new Promise((r) => { release = r; });
  const h = harness({ claimed: true, deferred }); h.open(); const pending = h.run('checkBrowserClaim()');
  h.run('openClaim({accountId:"b", questId:"other", accountLabel:"Other",questName:"Other"})');
  release(); await pending;
  assert.equal(h.logs(), ''); assert.equal(h.get('claim-sync').disabled, false);
});
