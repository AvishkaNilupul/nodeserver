import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url));

// Loaded in a subprocess so SIGTERM goes through the actual CLI signal handlers.
function installFixture() {
  const audience = process.env.CAST_FIXTURE === 'audience';
  let socket, clock = Date.now(), posts = 0;
  Date.now = () => (clock += 5100); // Wake past the pacing interval between confirmed turns.
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.emit('session_welcome', { session: { id: 'fixture' } }));
    }
    emit(kind, payload) {
      const metadata = { message_type: kind, subscription_type: 'channel.chat.message',
        message_timestamp: new Date(Date.now()).toISOString() };
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ metadata, payload }) }));
    }
    close() {}
  };
  globalThis.fetch = async (url, opts) => {
    if (url === 'https://id.twitch.tv/oauth2/validate') {
      const auth = { client_id: 'fixture-app', expires_in: 7200 };
      if (opts.headers.Authorization === 'OAuth fixture-user') Object.assign(auth, {
        login: 'caster', user_id: '1', scopes: ['user:read:chat', 'user:bot', 'user:write:chat'],
      });
      return Response.json(auth);
    }
    if (url === 'https://api.twitch.tv/helix/eventsub/subscriptions') return Response.json({ data: [{ status: 'enabled' }] });
    if (url !== 'https://api.twitch.tv/helix/chat/messages') throw Error('Unexpected fixture endpoint');
    posts++;
    process.stderr.write('fixture POST\n');
    if (audience && posts <= 2) {
      if (posts === 2) setImmediate(() => socket.emit('notification', {
        subscription: { type: 'channel.chat.message', version: '1', condition: { broadcaster_user_id: '1', user_id: '1' } },
        event: { broadcaster_user_id: '1', chatter_user_id: '2', message_id: 'q1', message: { text: '!cast who is ahead?' } },
      }));
      return Response.json({ data: [{ is_sent: true, message_id: 'confirmed-' + posts }] });
    }
    // The request arrived; its receipt is lost during shutdown.
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => setImmediate(() => reject(Error('fixture detail'))), { once: true });
      process.kill(process.pid, 'SIGTERM');
    });
  };
}

for (const mode of ['operator', 'audience']) {
  test(`SIGTERM reports an in-flight ${mode} line as unknown without resending`, () => {
    const preload = 'data:text/javascript;base64,' + Buffer.from('(' + installFixture.toString() + ')()').toString('base64');
    const args = ['--import', preload, cli, '--live', 'caster'];
    if (mode === 'audience') args.push('--audience');
    const child = spawnSync(process.execPath, args, {
      env: { CAST_FIXTURE: mode, TWITCH_CAST_USER_TOKEN: 'fixture-user', TWITCH_CAST_APP_TOKEN: 'fixture-app-token' },
      input: '{"type":"score","home":"Home","away":"Away","homeScore":2,"awayScore":1}\n',
      encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /delivery is unknown/i);
    assert.doesNotMatch(child.stderr, /fixture detail/);
    assert.equal(child.stderr.match(/fixture POST/g)?.length, mode === 'audience' ? 3 : 1);
    assert.equal(child.stdout.match(/\[Automated cast · /g)?.length || 0, mode === 'audience' ? 2 : 0);
  });
}
