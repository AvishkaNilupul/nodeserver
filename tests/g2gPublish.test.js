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
function harness({ postError, back = { title: input.title } } = {}) {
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
      if (postError) throw postError;
      return { offer_id: 'G-test' };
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
  g2gGetOffer: async id => { calls.push({ verb: 'read', id }); return back; },
  g2gOfferUrl: id => 'https://www.g2g.com/offer/' + id,
  };
  vm.createContext(ctx);
  const start = source.indexOf('async function g2gResolveOfferShape(');
  const end = source.indexOf('// Create a Game Accounts offer', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(start, end), ctx);
  return { publish: ctx.g2gPublish, calls };
}

test('AION complete publish: regional content POST, matching PUT, then read-back', async () => {
  const h = harness(); const result = await h.publish(input);
  assert.deepEqual(h.calls.map(c => c.verb), ['get', 'post', 'put', 'read']);
  const post = h.calls[1], put = h.calls[2];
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
  }, params: { v: 'v2' }, what: 'G2G create offer' });
  assert.deepEqual(put, { verb: 'put', path: '/offer/G-test', body: {
    ...content, relation_id: p.relationId, actual_qty: 10,
  }, params: { v: 'v2' }, what: 'G2G publish offer' });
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
    deliveryMethodIds: [method] }), /verified Global Asia product/);
  assert.equal(h.calls.length, 0);
});

test('refused create cannot PUT or claim a successful copy', async () => {
  const h = harness({ postError: Error('HTTP 400: product is not found') });
  await assert.rejects(h.publish(input), /HTTP 400/);
  assert.deepEqual(h.calls.map(c => c.verb), ['get', 'post']);
});

test('successful writes without offer read-back are not reported as a published copy', async () => {
  const h = harness({ back: null });
  await assert.rejects(h.publish(input), /did not read back/);
  assert.deepEqual(h.calls.map(c => c.verb), ['get', 'post', 'put', 'read']);
});
