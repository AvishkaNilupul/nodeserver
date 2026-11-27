import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createHostServer, REMOTE_PREFIX } from '../server.mjs';

test('cast rehearsal and exact public engine work under both mounts; private libraries remain outside the allowlist', async t => {
  const clients = [{ id: 'primary', account: 'fixture_owner', token: 'p'.repeat(48) }];
  const remoteToken = 'r'.repeat(48), store = { client: () => clients[0] };
  const server = createHostServer({ store, clients, remoteToken });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (path, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method,
      headers: { Host: '127.0.0.1:8795', Authorization: 'Bearer ' + remoteToken } }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
    });
    req.on('error', reject); req.end();
  });
  const source = await readFile(new URL('../lib/cast-dialogue.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*(?:import\b|export\s+.*\bfrom\s+)/m);
  for (const prefix of ['', REMOTE_PREFIX]) {
    const messages = await request(prefix + '/messages');
    assert.ok(messages.body.includes('href="' + prefix + '/cast"'));
    const rehearsal = await request(prefix + '/cast');
    assert.equal(rehearsal.status, 200);
    assert.ok(rehearsal.body.includes('src="' + prefix + '/cast.js"'));
    assert.match(rehearsal.body, /Automated cast/);
    for (const asset of ['/cast.css', '/cast.js', '/cast-dialogue.js']) {
      const file = await request(prefix + asset);
      assert.equal(file.status, 200);
      assert.match(file.type, asset.endsWith('.css') ? /text\/css/ : /text\/javascript/);
      if (asset === '/cast-dialogue.js') assert.equal(file.body, source);
    }
    assert.equal((await request(prefix + '/lib/cast-twitch.mjs')).status, 404);
    assert.equal((await request(prefix + '/cast', 'POST')).status, 405);
  }
});
