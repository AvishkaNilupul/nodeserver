const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { PROFILE: p } = require('../utils/g2gAion2Shape');
const source = fs.readFileSync(require.resolve('../utils/marketplaces'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const attrs = [
  { collection_id: 'lgc_37781_dropdown_13', dataset_id: 'lgc_37781_dropdown_13_64656' },
  { collection_id: '9d076cba', dataset_id: '577f3561' },
];
const method = '8d811418-7fe9-40d7-922e-d26ca2dee7f8';
const input = { brandId: p.brandId, title: 'AION 2 Twitch Drops (7 Items)',
  description: 'Seven verified Global rewards', priceUsd: 1, qty: 10 };

// Execute the complete production publisher and resolver, with every external
// boundary replaced. No marketplace module is loaded and no HTTP can be sent.
const validBack = {
  offer_id: 'G-test', seller_id: 'test-seller', service_id: p.serviceId, brand_id: p.brandId,
  region_id: p.regionId, relation_id: p.relationId, title: input.title, status: 'live',
  unit_price: 1, actual_qty: 10, available_qty: 10, offer_currency: 'USD',
  delivery_speed: 'manual', delivery_method_ids: [method], offer_attributes: attrs,
};
function httpError(status) {
  return Object.assign(Error('G2G create offer failed (HTTP ' + status + ')'), { __g2g: true, status });
}
function harness({ postError, postResult = { offer_id: 'G-test' }, back = validBack, readError } = {}) {
  const calls = [];
  const ctx = { require: id => {
    assert.equal(id, './g2gAion2Shape');
    return require('../utils/g2gAion2Shape');
  }, G2G_ITEMS_SERVICE: p.serviceId, G2G_MIN_PRICE: 1, G2G_STATUS: { LIVE: 'live' },
  g2gSellerId: () => 'test-seller',
  g2gRequest: async (verb, path, opts) => {
    calls.push(plain({ verb, path, ...opts }));
    if (verb === 'get' && path === '/offer/keyword_relation/search') return { results: [
      { service_id: p.serviceId, brand_id: p.brandId, region_id: 'Korea', relation_id: 'wrong' },
      { service_id: p.serviceId, brand_id: p.brandId, region_id: p.regionId, relation_id: p.relationId },
    ] };
    if (verb === 'post' && path === '/offer') {
      if (opts.onSend) opts.onSend();
      if (postError) throw postError;
      return postResult;
    }
    assert.equal(verb, 'put'); assert.equal(path, '/offer/G-test'); return {};
  },
  g2gCollections: async id => {
    assert.equal(id, p.relationId);
    return [
      { collectionId: attrs[0].collection_id, label: 'Server', required: true,
        values: [{ value: p.server, datasetId: attrs[0].dataset_id }] },
      { collectionId: attrs[1].collection_id, label: 'Item Type', required: true,
        values: [{ value: 'Others', datasetId: attrs[1].dataset_id }] },
    ];
  },
  g2gProductSettings: async () => ({ delivery: [{ id: method, label: 'Face to face trade' }] }),
  g2gAttributesFromOwnOffers: async () => { throw Error('AION must not learn another region'); },
  g2gGetOffer: async id => { calls.push({ verb: 'read', id }); if (readError) throw readError; return back; },
  g2gOfferUrl: id => 'https://www.g2g.com/offer/' + id,
  };
  vm.createContext(ctx);
  const start = source.indexOf('async function g2gResolveOfferShape(');
  const end = source.indexOf('// Create a Game Accounts offer', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), ctx);
  return { publish: ctx.g2gPublish, calls, context: ctx };
}

// The real request helper and real cooldown gate run inside the AION POST
// try/catch. Explicit approved fields bypass catalog reads, so this cannot
// pass merely by failing earlier in the resolver. Only HTTP and auth exchange
// boundaries are stubs; no request can leave this fixture.
function preSendHarness(mode = 'cooldown') {
  const h = harness(), ctx = h.context, httpCalls = [];
  let exchanges = 0, requests = 0;
  const keys = { userId: 'test-seller', accessToken: ['cooldown', 'dispatch'].includes(mode) ? 'fixture-access' : '',
    refreshToken: 'fixture-refresh', activeDeviceToken: 'fixture-device' };
  Object.assign(ctx, {
    crypto: require('node:crypto'), process: { env: { G2G_AUTH_MODE: 'seller' } },
    G2G_EXPIRED_SESSION_RETRY_MS: 600000,
    G2G_SLS: 'https://example.invalid', G2G_WEB: 'https://example.invalid', G2G_UA: 'fixture',
    requireKeys: () => { if (mode === 'keys') throw Error('G2G credentials unavailable'); return keys; },
    getKeys: () => keys, g2gTokenMsLeft: () => 0,
    withG2gSessionLock: async fn => fn({ assertOwned: async () => {} }),
    axios: async config => { httpCalls.push(config); throw Error('unexpected HTTP dispatch'); },
    g2gExchangeAccess: async (current, state) => {
      exchanges++;
      if (mode === 'renewal-timeout') throw Error('G2G refresh failed: timeout');
      throw ctx.g2gRejectSession(state, 'seller', { status: 401, data: { code: 4001 } });
    },
  });
  vm.runInContext('let g2gSessionState;\n' + source.slice(
    source.indexOf('function g2gSessionExpired('), source.indexOf('async function g2gSaveRotation(')), ctx);
  vm.runInContext(source.slice(source.indexOf('function g2gError('),
    source.indexOf('// Milliseconds until a JWT')), ctx);
  const begin = source.indexOf('async function g2gRequest(');
  vm.runInContext(source.slice(begin, source.indexOf('// The seller id', begin)), ctx);
  const request = ctx.g2gRequest;
  ctx.g2gRequest = (...args) => { requests++; return request(...args); };
  if (mode === 'cooldown') {
    try { ctx.g2gRejectSession(ctx.g2gCheckSession(keys), 'seller',
      { status: 401, data: { code: 4001 } }); } catch { /* seed a real local cooldown */ }
  }
  return { ...h, input: { ...input, relationId: p.relationId,
    offerAttributes: attrs, deliveryMethodIds: [method] }, httpCalls,
    requests: () => requests, exchanges: () => exchanges };
}

test('AION complete publish: one regional content POST, verified read-back, no PUT', async () => {
  const h = harness(); const result = await h.publish(input);
  assert.deepEqual(h.calls.map(c => c.verb), ['get', 'post', 'read']);
  const post = h.calls[1];
  const content = {
    seller_id: 'test-seller', service_id: p.serviceId, brand_id: p.brandId,
    offer_type: 'public', title: input.title, description: input.description,
    currency: 'USD', unit_price: 1, min_qty: 1, qty: 10, low_stock_alert_qty: 0,
    delivery_method_ids: [method], delivery_speed: 'manual',
    delivery_speed_details: [{ min: 1, max: 2147483647, delivery_time: 10 }],
    sales_territory_settings: { settings_type: 'global', countries: [] },
    status: 'live', offer_attributes: attrs,
  };
  assert.deepEqual(post, { verb: 'post', path: '/offer', body: {
    ...content, region_id: p.regionId,
    other_pricing: [], wholesale_details: [], other_wholesale_details: [],
  }, params: { v: 'v2' }, __retried: true, what: 'G2G create offer' });
  assert.equal(result.externalId, 'G-test');
});

test('every other mapped game retains the exact legacy POST and PUT parameters', async () => {
  const sandbox = { module: { exports: {} }, require: () => ({ G2G_ITEMS_SERVICE: p.serviceId }) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/g2gGames'), 'utf8'), sandbox);
  const games = Object.entries(sandbox.module.exports.GAME_BRANDS).filter(([, b]) => b.brandId !== p.brandId);
  assert.ok(games.length > 80);
  for (const [game, brand] of games) {
    const h = harness();
    await h.publish({ ...input, brandId: brand.brandId, relationId: 'existing-product',
      offerAttributes: attrs, deliveryMethodIds: [method] });
    assert.equal(JSON.stringify(h.calls[0]), JSON.stringify({ verb: 'post', path: '/offer',
      body: { seller_id: 'test-seller', service_id: p.serviceId, brand_id: brand.brandId },
      what: 'G2G create offer' }), game);
    assert.equal(h.calls[1].params, undefined, game);
    assert.equal(h.calls[1].body.relation_id, 'existing-product', game);
  }
});

test('wrong AION regional override fails before any write', async () => {
  const h = harness();
  await assert.rejects(h.publish({ ...input, relationId: 'Korea', offerAttributes: attrs,
    deliveryMethodIds: [method] }), /unverified create fields: relation_id/);
  assert.equal(h.calls.length, 0);
});

test('refused create cannot PUT or claim a successful copy', async () => {
  const h = harness({ postError: httpError(400) });
  await assert.rejects(h.publish(input), /HTTP 400/);
  assert.deepEqual(h.calls.map(c => c.verb), ['get', 'post']);
});

test('successful writes without offer read-back are not reported as a published copy', async () => {
  const h = harness({ back: null });
  await assert.rejects(h.publish(input), /G2G publish: AION 2 may be live/);
  assert.deepEqual(h.calls.map(c => c.verb), ['get', 'post', 'read']);
});

for (const [name, options] of [
  ['POST timeout', { postError: Error('timeout of 30000ms exceeded') }],
  ['POST 5xx', { postError: httpError(502) }],
  ['POST 200 without id', { postResult: {} }],
  ['POST in-band error mentioning a 4xx', { postError: Object.assign(Error('code 5003 (HTTP 400)'), { __g2g: true }) }],
  ['read-back 4xx after POST succeeded', { readError: httpError(404) }],
  ['read-back cooldown after POST succeeded', { readError: Object.assign(Error('local cooldown'),
    { __g2g: true, status: 440, g2gSession: { source: 'cooldown' } }) }],
  ['read-back mismatch', { back: { ...validBack, region_id: 'Korea' } }],
]) test(name + ' is may-be-live and never sends another POST or PUT', async () => {
  const h = harness(options);
  await assert.rejects(h.publish(input), error => {
    assert.match(error.message, /^G2G publish/);
    assert.doesNotMatch(error.message, /\(HTTP 4\d\d\)/);
    assert.match(error.message, /HOLD/);
    return true;
  });
  assert.equal(h.calls.filter(c => c.verb === 'post').length, 1);
  assert.equal(h.calls.filter(c => c.verb === 'put').length, 0);
});

for (const [name, change] of [
  ['Global Asia region', { region_id: 'Korea' }],
  ['offer identity', { offer_id: 'G-other' }],
  ['Global Asia relation', { relation_id: 'other' }],
  ['Siel Elyos server', { offer_attributes: [{ ...attrs[0], dataset_id: 'other' }, attrs[1]] }],
  ['Others item type', { offer_attributes: [attrs[0], { ...attrs[1], dataset_id: 'other' }] }],
  ['Face to face trade', { delivery_method_ids: ['other'] }],
  ['price', { unit_price: 1.49 }],
  ['quantity', { actual_qty: 11 }],
  ['missing quantity', { actual_qty: undefined }],
  ['live status', { status: 'delisted' }],
  ['currency', { offer_currency: 'EUR' }],
  ['missing offer', null],
]) test('AION read-back rejects incorrect ' + name, async () => {
  const h = harness({ back: change === null ? null : { ...validBack, ...change } });
  await assert.rejects(h.publish(input), /^Error: G2G publish: AION 2 may be live/);
});

test('checkout-reserved quantity does not change stored advertised quantity', async () => {
  const h = harness({ back: { ...validBack, available_qty: 9 } });
  assert.equal((await h.publish(input)).externalId, 'G-test');
});

for (const status of [400, 401, 422, 429]) test('plain POST ' + status + ' remains a clean refusal', async () => {
  const error = httpError(status), h = harness({ postError: error });
  await assert.rejects(h.publish(input), e => e === error);
  assert.equal(h.calls.filter(c => c.verb === 'post').length, 1);
  assert.equal(h.calls.filter(c => c.verb === 'read').length, 0);
});

for (const mode of ['cooldown', 'renewal-refusal', 'renewal-timeout', 'keys'])
  test('AION pre-send ' + mode + ' stays clean with zero HTTP dispatches', async () => {
    const h = preSendHarness(mode);
    await assert.rejects(h.publish(h.input), error => {
      assert.doesNotMatch(error.message, /^G2G publish|HOLD/);
      if (mode === 'cooldown' || mode === 'renewal-refusal') {
        assert.equal(error.status, 440);
        assert.equal(error.g2gSession.source, mode === 'cooldown' ? 'cooldown' : 'upstream');
      }
      return true;
    });
    assert.equal(h.requests(), 1, 'must reach the POST request helper inside the AION catch');
    assert.equal(h.httpCalls.length, 0);
    assert.equal(h.exchanges(), mode.startsWith('renewal-') ? 1 : 0);
  });

test('AION real request dispatch failure still HOLDs after the send boundary', async () => {
  const h = preSendHarness('dispatch');
  await assert.rejects(h.publish(h.input), /^Error: G2G publish: AION 2 may be live/);
  assert.equal(h.httpCalls.length, 1);
  assert.equal(h.exchanges(), 0);
});
