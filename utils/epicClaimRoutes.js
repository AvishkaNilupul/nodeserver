const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {createBackoff} = require('./epicClaimBackoff');

function createRoutePool({directory, namespace = 'epic-account-v1', enabled = false, now = Date.now}) {
  const cache = new Map();
  function forAccount(accountKey) {
    if (!enabled) return null;
    if (!/^[a-f0-9]{32}$/i.test(accountKey || '')) throw Error('Invalid Epic route account');
    const id = crypto.createHash('sha256').update(namespace + ':' + accountKey.toLowerCase()).digest('hex').slice(0, 24);
    if (!cache.has(id)) {
      fs.mkdirSync(directory, {recursive: true, mode: 0o700});
      cache.set(id, createBackoff({file: path.join(directory, id + '.json'), now}));
    }
    return {id, backoff: cache.get(id)};
  }
  return {enabled, forAccount};
}
module.exports = {createRoutePool, ...createRoutePool({
  directory: path.join(__dirname, '../_epic_claim_routes'),
  namespace: process.env.EPIC_CLAIM_ROUTE_NAMESPACE || 'epic-account-v1',
  enabled: process.env.EPIC_CLAIM_ACCOUNT_ROUTES === '1',
})};
