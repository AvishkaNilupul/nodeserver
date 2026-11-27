import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { listenForCastQuestions } from '../lib/cast-audience.mjs';

const identity = { userId: '18', login: 'fixture_host', clientId: 'fixture-client' };
const type = 'channel.chat.message';
const time = Date.UTC(2026, 10, 27, 17);
const condition = { broadcaster_user_id: '18', user_id: '18' };
const notify = (id, text, extra = {}) => ({
  metadata: { message_type: 'notification', subscription_type: type, message_timestamp: new Date(time).toISOString() },
  payload: { subscription: { type, version: '1', condition },
    event: { message_id: id, broadcaster_user_id: '18', chatter_user_id: '20', message: { text }, ...extra } }
});
const welcome = id => ({ metadata: { message_type: 'session_welcome' }, payload: { session: { id, keepalive_timeout_seconds: 20 } } });
const migrate = url => ({ metadata: { message_type: 'session_reconnect' }, payload: { session: { reconnect_url: url } } });

function setup(t, options = {}) {
  const sockets = [], requests = [], questions = [], statuses = [], timers = new Map(), retries = [];
  const aborter = new AbortController();
  class Socket extends EventTarget {
    constructor(url) { super(); this.url = url; this.closed = false; sockets.push(this); }
    emit(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
    close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  }
  const listener = listenForCastQuestions({ identity, token: 'unused-secret', signal: aborter.signal,
    onQuestion: q => questions.push(q), onStatus: s => statuses.push(s), WebSocketImpl: Socket, now: () => time,
    setTimer(fn, ms) { const key = Symbol(); timers.set(key, { fn, ms }); return key; }, clearTimer(key) { timers.delete(key); },
    async fetchImpl(url, opts) { requests.push({ url, opts }); return { ok: true, status: 202, json: async () => ({ data: [{ status: 'enabled' }] }) }; },
    async retryDelay(ms) { retries.push(ms); }, ...options });
  t.after(() => aborter.abort());
  return { sockets, requests, questions, statuses, timers, retries, aborter, listener };
}

test('one fixed, read-only subscription owned by broadcaster; listener stops on abort', async t => {
  const f = setup(t);
  f.sockets[0].emit(welcome('first'));
  await tick();
  const { url, opts } = f.requests[0];
  assert.equal(url, 'https://api.twitch.tv/helix/eventsub/subscriptions');
  assert.equal(opts.redirect, 'error');
  assert.deepEqual(JSON.parse(opts.body), { type, version: '1', condition, transport: { method: 'websocket', session_id: 'first' } });
  assert.equal(f.sockets[0].url, 'wss://eventsub.wss.twitch.tv/ws');
  assert.deepEqual(f.statuses, ['Audience listening.']);
  f.aborter.abort(); await f.listener;
  assert.ok(f.sockets[0].closed);
  assert.equal(f.timers.size, 0);
});

test('only own-channel, fresh addressed human questions reach the callback', async t => {
  const f = setup(t), socket = f.sockets[0];
  socket.emit(welcome('first'));
  const native = { parent_message_id: 'replyto', parent_user_id: '18', parent_message_body: '[Automated cast · Ada] Good call.' };
  socket.emit(notify('a','!CaSt which one?'));
  socket.emit(notify('b','@fixture_host, the earlier one?', { reply: native }));
  socket.emit(notify('b','@fixture_host, the earlier one?', { reply: native }));
  socket.emit(notify('c','random'));
  socket.emit(notify('d','!caster not addressed'));
  socket.emit(notify('e','!cast'));
  socket.emit(notify('f','!cast me', { chatter_user_id: '18' }));
  socket.emit(notify('g','!cast away', { broadcaster_user_id: '7' }));
  socket.emit(notify('h','!cast shared', { source_broadcaster_user_id: '7' }));
  socket.emit(notify('i','spurious', { reply: { ...native, parent_user_id: '20' } }));
  socket.emit(notify('j','spurious', { reply: { ...native, parent_message_body: 'another broadcaster message' } }));
  socket.emit(notify('k','!cast hi\nthere'));
  const wrong = notify('l','!cast invalid condition'); wrong.payload.subscription.condition = { ...condition, user_id:'9' }; socket.emit(wrong);
  const stale = notify('m','!cast old'); stale.metadata.message_timestamp = '2020-01-01T00:00:00Z'; socket.emit(stale);
  await tick();
  assert.deepEqual(f.questions, ['which one?', 'the earlier one?']);
  assert.ok(!f.statuses.join('').includes('which one?'));
  f.aborter.abort(); await f.listener;
});

test('migration continues listening on old link until new welcome and reuses subscription and message IDs', async t => {
  const f = setup(t), original = f.sockets[0];
  original.emit(welcome('first')); await tick();
  const nextUrl = 'wss://eventsub.wss.twitch.tv?session=opaque';
  original.emit(migrate(nextUrl));
  assert.equal(f.sockets[1].url, nextUrl);
  assert.equal(original.closed, false);
  original.emit(notify('1', '!cast before'));
  f.sockets[1].emit(welcome('next'));
  assert.ok(original.closed);
  original.emit(notify('old', '!cast from closed socket'));
  f.sockets[1].emit(notify('1', '!cast before'));
  f.sockets[1].emit(notify('2', '!cast after'));
  await tick();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.questions, ['before', 'after']);
  f.aborter.abort(); await f.listener;
});

test('delivers a private numeric identity for separate viewer follow-ups', async t => {
  const received = [];
  const f = setup(t, { onQuestion: (text, audienceId) => received.push([text, audienceId]) });
  const socket = f.sockets[0];
  socket.emit(welcome('first'));
  socket.emit(notify('first-question', '!cast which one?', { chatter_user_id: '5237421' }));
  socket.emit(notify('second-question', '!cast the earlier one?', { chatter_user_id: '9283749' }));
  for (const chatter_user_id of ['unknown', 123, null, '4'.repeat(33)]) {
    socket.emit(notify('invalid-' + chatter_user_id, '!cast which one?', { chatter_user_id }));
  }
  await tick();
  assert.deepEqual(received, [['which one?', '5237421'], ['the earlier one?', '9283749']]);
  assert.doesNotMatch(f.statuses.join(' '), /5237421|9283749/);
  f.aborter.abort();
  await f.listener;
});

test('keepalive expiry opens fresh socket, subscribes again and filters prior IDs', async t => {
  const f = setup(t), original = f.sockets[0];
  original.emit(welcome('first')); original.emit(notify('1','!cast earlier'));
  await tick();
  assert.equal([...f.timers.values()][0].ms, 21_000);
  [...f.timers.values()][0].fn();
  await tick();
  assert.ok(original.closed);
  assert.deepEqual(f.retries, [1000]);
  f.sockets[1].emit(welcome('second'));
  f.sockets[1].emit(notify('1','!cast earlier')); f.sockets[1].emit(notify('2','!cast later'));
  await tick();
  assert.equal(f.requests.length,2);
  assert.deepEqual(f.questions,['earlier','later']);
  f.aborter.abort(); await f.listener;
});

test('authorization failure and revocation surface sanitized errors, without retry', async t => {
  for (const revoked of [false, true]) {
    const f = setup(t, revoked ? {} : { async fetchImpl() { return { ok: false, status:403 }; } });
    const failure = assert.rejects(f.listener, revoked ? /revoked/ : /HTTP 403.+user:read:chat/);
    f.sockets[0].emit(welcome('first')); await tick();
    if (revoked) f.sockets[0].emit({ metadata: { message_type: 'revocation' }, payload: { subscription: { type } } });
    await failure;
    assert.equal(f.retries.length, 0); assert.ok(f.sockets[0].closed);
  }
});

test('foreign reconnect destination is never opened; abort during pending subscribe retires pending result', async t => {
  const f=setup(t);
  f.sockets[0].emit(welcome('first')); await tick();
  f.sockets[0].emit(migrate('wss://example.com/ws'));
  await tick();
  assert.equal(f.sockets.length,2); assert.equal(f.sockets[1].url,'wss://eventsub.wss.twitch.tv/ws');
  f.aborter.abort(); await f.listener;
  let resolve;
  const pending=setup(t,{fetchImpl:()=>new Promise(r=>{resolve=r;})});
  pending.sockets[0].emit(welcome('another')); pending.aborter.abort();
  resolve({ok:true,status:202,json:async()=>({data:[{status:'enabled'}]})}); await pending.listener; await tick();
  assert.deepEqual(pending.statuses,[]);
});
