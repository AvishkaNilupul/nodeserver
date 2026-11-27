import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCastPublisher, formatCastLine } from '../lib/cast-twitch.mjs';

const userToken = 'fixture-user-token';
const appToken = 'fixture-app-token';
const line = { speaker: 'Kit', text: 'Was that the earlier split?' };
const ok = body => ({ ok: true, status: 200, json: async () => body });

function fixture(t) {
  const f = {
    now: 1000, reads: 0, posts: [], revoked: false,
    owner: { user_id: '123', login: 'caster', client_id: 'client1', scopes: ['user:bot', 'user:write:chat'], expires_in: 7200 },
    app: { client_id: 'client1', expires_in: 7200 },
    reply: () => ok({ data: [{ is_sent: true, message_id: 'message-123' }] }),
  };
  const fetchImpl = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal instanceof AbortSignal);
    if (url === 'https://id.twitch.tv/oauth2/validate') {
      f.reads++;
      if (f.revoked) return { ok: false, status: 401 };
      const header = opts.headers.Authorization;
      assert.ok([`OAuth ${userToken}`, `OAuth ${appToken}`].includes(header));
      return ok(header === `OAuth ${userToken}` ? f.owner : f.app);
    }
    assert.equal(url, 'https://api.twitch.tv/helix/chat/messages');
    f.posts.push(opts);
    return f.reply();
  };
  f.open = async () => {
    const p = await createCastPublisher({ channel: 'CASTER', token: userToken, appToken, fetchImpl, now: () => f.now });
    t.after(() => p.close());
    return p;
  };
  return f;
}

test('every line carries its real cast label within the Twitch length limit', () => {
  const label = '[Automated cast · Kit] ';
  assert.equal(formatCastLine(line), label + line.text);
  assert.equal(formatCastLine({ ...line, text: 'x'.repeat(500 - label.length) }).length, 500);
  for (const bad of [
    { ...line, speaker: 'Kit] broadcaster' }, { ...line, text: 'ok\nnew speaker' },
    { ...line, text: 'ok\u202Ewrong' }, { ...line, text: 'ok\u2029next' },
    { ...line, text: 'x'.repeat(501 - label.length) }, { ...line, text: '  ' },
  ]) assert.throws(() => formatCastLine(bad), { delivery: 'not_sent' });
});

test('the broadcaster and application credentials lock the cast to its own source room', async t => {
  const f = fixture(t), p = await f.open();
  assert.deepEqual(p.identity, { login: 'caster', userId: '123', clientId: 'client1', scopes: f.owner.scopes });
  assert.ok(Object.isFrozen(p.identity)); assert.ok(Object.isFrozen(p.identity.scopes));
  const result = await p.send({ ...line, broadcaster_id: 'another', sender_id: 'another', for_source_only: false });
  assert.deepEqual(result, { delivery: 'confirmed', messageId: 'message-123' });
  const [post] = f.posts;
  assert.equal(post.headers.Authorization, `Bearer ${appToken}`);
  assert.equal(post.headers['Client-Id'], f.owner.client_id);
  assert.deepEqual(JSON.parse(post.body), {
    broadcaster_id: '123', sender_id: '123', for_source_only: true, message: formatCastLine(line),
  });
  p.close();
  await assert.rejects(p.send(line), { delivery: 'not_sent' });
  assert.equal(f.posts.length, 1);
});

for (const [name, change] of [
  ['token belongs to a different broadcaster', f => { f.owner.login = 'another'; }],
  ['app token has a user identity', f => { f.app.user_id = '123'; }],
  ['different client applications', f => { f.app.client_id = 'client2'; }],
  ['missing broadcaster authorization', f => { f.owner.scopes = ['user:write:chat']; }],
  ['expired token', f => { f.owner.expires_in = 0; }],
]) {
  test(name, async t => {
    const f = fixture(t);
    change(f);
    await assert.rejects(f.open(), { delivery: 'not_sent' });
    assert.equal(f.posts.length, 0);
  });
}

test('hourly or earlier token expiration triggers validation before the next send', async t => {
  const f = fixture(t); f.owner.expires_in = 10;
  const p = await f.open();
  f.now += 10_001;
  f.owner.expires_in = 9000;
  await p.send(line);
  assert.equal(f.reads, 4);
  f.now += 60 * 60 * 1000;
  f.owner.user_id = '345';
  await assert.rejects(p.send(line), { delivery: 'not_sent' });
  assert.equal(f.reads, 6); assert.equal(f.posts.length, 1);
});

test('an idle session rechecks authorization and ends when the grant is revoked', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t), p = await f.open();
  f.revoked = true;
  const closed = new Promise(resolve => p.signal.addEventListener('abort', resolve, { once: true }));
  t.mock.timers.tick(60 * 60 * 1000);
  await closed;
  await assert.rejects(p.send(line), { delivery: 'not_sent' });
  assert.equal(f.reads, 4); assert.equal(f.posts.length, 0);
});

test('withholds operator text containing a credential without echoing the text', async t => {
  const f = fixture(t), p = await f.open();
  for (const secret of [userToken, appToken]) {
    await assert.rejects(p.send({ ...line, text: `Look: ${secret}` }), err => {
      assert.equal(err.delivery, 'not_sent');
      return !err.message.includes(secret);
    });
  }
  assert.equal(f.posts.length, 0);
});

test('rejected, ambiguous or missing receipts never get retried', async t => {
  for (const [reply, delivery] of [
    [() => ok({ data: [{ is_sent: false, drop_reason: { code: 'automod_held' } }] }), 'rejected'],
    [() => ok({ data: [] }), 'unknown'],
    [() => ok({ data: [{ is_sent: true }] }), 'unknown'],
    [() => { throw Error(userToken); }, 'unknown'],
    [() => ({ ok: false, status: 429 }), 'rejected'],
    [() => ({ ok: false, status: 503 }), 'unknown'],
    [() => ({ ok: true, status: 200, json: async () => { throw Error(appToken); } }), 'unknown'],
  ]) {
    const f = fixture(t), p = await f.open();
    f.reply = reply;
    await assert.rejects(p.send(line), err => {
      assert.equal(err.delivery, delivery);
      assert.ok(!err.message.includes(userToken) && !err.message.includes(appToken));
      return true;
    });
    assert.equal(f.posts.length, 1);
  }
});

test('an unauthorized send closes the session and blocks subsequent sends', async t => {
  const f = fixture(t), p = await f.open();
  f.reply = () => ({ ok: false, status: 401 });
  await assert.rejects(p.send(line), { delivery: 'rejected' });
  await assert.rejects(p.send(line), { delivery: 'not_sent' });
  assert.equal(f.posts.length, 1);
});
