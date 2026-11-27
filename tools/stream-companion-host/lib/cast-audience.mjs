// Channel-owned incoming questions. The only HTTP mutation creates the read subscription.
import { setTimeout as delay } from 'node:timers/promises';

const socketUrl = 'wss://eventsub.wss.twitch.tv/ws';
const subscriptionUrl = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const eventType = 'channel.chat.message';
const freshnessMs = 120_000;

function twitchReconnectUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^wss:\/\/eventsub\.wss\.twitch\.tv(?:\/ws\/?|\/)?(?:\?[^\s#]*)?$/u.test(raw)) {
    throw new Error('Unexpected Twitch reconnect address.');
  }
  return raw;
}

function questionFrom(payload, owner, login) {
  const { subscription, event } = payload || {};
  if (subscription?.type !== eventType || subscription.version !== '1'
      || subscription.condition?.broadcaster_user_id !== owner || subscription.condition.user_id !== owner
      || event?.broadcaster_user_id !== owner || (event.source_broadcaster_user_id && event.source_broadcaster_user_id !== owner)
      || typeof event.chatter_user_id !== 'string' || !/^\d{1,32}$/.test(event.chatter_user_id) || event.chatter_user_id === owner
      || typeof event.message_id !== 'string' || !event.message_id || event.message_id.length > 160
      || typeof event.message?.text !== 'string') return null;

  let body = event.message.text.trim();
  const reply = event.reply;
  const addressed = reply?.parent_user_id === owner && !!reply.parent_message_id
    && typeof reply.parent_message_body === 'string' && /^\[Automated cast · [^\]\r\n]{1,32}\] /u.test(reply.parent_message_body);
  if (addressed) body = body.replace(new RegExp('^@' + login + '(?:[, :]\\s*|$)', 'i'), '').trim();
  if (/^!cast(?:\s|$)/i.test(body)) body = body.slice(5).trim();
  else if (!addressed) return null;
  if (!body || body.length > 300 || /[\p{Cc}\p{Cf}]/u.test(body)) return null;
  return { id: event.message_id, text: body, audienceId: event.chatter_user_id };
}

class SubscriptionError extends Error {}

async function subscribe(fetchImpl, identity, token, sessionId, signal) {
  const result = await fetchImpl(subscriptionUrl, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Client-Id': identity.clientId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: eventType, version: '1',
      condition: { broadcaster_user_id: identity.userId, user_id: identity.userId },
      transport: { method: 'websocket', session_id: sessionId } }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)])
  });
  if (result.status === 429 || result.status >= 500) throw new Error('Twitch subscription temporarily unavailable.');
  if (!result.ok) throw new SubscriptionError('Twitch refused audience access (HTTP ' + result.status
    + '). Check the broadcaster token and user:read:chat scope.');
  if ((await result.json()).data?.[0]?.status !== 'enabled') throw new SubscriptionError('Twitch did not enable the audience subscription.');
}

function runConnection({ identity, token, fetchImpl, WebSocketImpl, signal, notify, accept, setTimer, clearTimer }) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const request = new AbortController();
    let done = false;

    function dispose(link) {
      sockets.delete(link);
      clearTimer(link.timer);
      try { link.socket.close(); } catch { /* The connection may already have closed. */ }
    }
    function finish(error) {
      if (done) return;
      done = true;
      request.abort();
      signal?.removeEventListener('abort', abort);
      for (const link of sockets) dispose(link);
      if (error) reject(error);
      else resolve();
    }
    const abort = () => finish();
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });

    function connect(url, previous) {
      const socket = new WebSocketImpl(url);
      const link = { socket, timer: null, welcome: false, moving: false };
      sockets.add(link);
      let timeout = 12_000;
      function arm() {
        clearTimer(link.timer);
        link.timer = setTimer(() => interrupted(), timeout);
      }
      function interrupted() {
        if (!sockets.has(link)) return;
        if (link.moving && sockets.size > 1) dispose(link);
        else finish(new Error('Audience connection interrupted.'));
      }
      socket.addEventListener('close', interrupted);
      socket.addEventListener('error', interrupted);
      socket.addEventListener('message', ({ data }) => {
        if (!sockets.has(link)) return;
        try {
          const { metadata, payload } = JSON.parse(data);
          const kind = metadata?.message_type;
          const session = payload?.session;
          if (kind === 'session_welcome' && !link.welcome && typeof session?.id === 'string' && session.id) {
            link.welcome = true;
            const seconds = session.keepalive_timeout_seconds;
            if (Number.isInteger(seconds) && seconds >= 10 && seconds <= 600) timeout = seconds * 1000 + 1000;
            if (previous) {
              dispose(previous);
              notify('Audience listening.');
            } else {
              subscribe(fetchImpl, identity, token, session.id, request.signal).then(() => {
                if (!done) notify('Audience listening.');
              }).catch(error => finish(error));
            }
          } else if (link.welcome && kind === 'session_reconnect' && !link.moving) {
            const next = twitchReconnectUrl(session?.reconnect_url);
            link.moving = true;
            connect(next, link);
          } else if (link.welcome && kind === 'notification' && metadata.subscription_type === eventType) {
            accept(metadata, payload);
          } else if (link.welcome && kind === 'revocation' && payload?.subscription?.type === eventType) {
            finish(new SubscriptionError('Twitch revoked the channel audience subscription.'));
          }
          if (sockets.has(link)) arm();
        } catch { interrupted(); }
      });
      arm();
    }
    try { connect(socketUrl); } catch { finish(new Error('Audience connection interrupted.')); }
  });
}

/** Resolves on cancellation; rejects when the channel needs new authorization. */
export async function listenForCastQuestions({ identity, token, onQuestion, onStatus = () => {}, signal,
  fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout, retryDelay = delay }) {
  if (typeof identity?.clientId !== 'string' || !identity.clientId || !/^\d+$/.test(identity.userId || '')
      || !/^[a-z0-9_]{1,25}$/i.test(identity.login || '') || !token || typeof onQuestion !== 'function') {
    throw new Error('Audience input requires a verified broadcaster identity.');
  }
  const seen = new Map();
  function accept(metadata, payload) {
    const timestamp = Date.parse(metadata.message_timestamp), time = now();
    if (!Number.isFinite(timestamp) || time - timestamp > freshnessMs || timestamp > time + 5_000) return;
    const question = questionFrom(payload, identity.userId, identity.login);
    if (!question) return;
    for (const [id, at] of seen) {
      if (time - at <= freshnessMs + 5_000) break;
      seen.delete(id);
    }
    if (seen.has(question.id)) return;
    seen.set(question.id, time);
    if (seen.size > 4096) seen.delete(seen.keys().next().value);
    Promise.resolve().then(() => {
      if (!signal?.aborted) return onQuestion(question.text, question.audienceId);
    }).catch(() => onStatus('Audience question could not be processed.'));
  }
  let retryMs = 1_000;
  while (!signal?.aborted) {
    const start = now();
    try {
      await runConnection({ identity, token, fetchImpl, WebSocketImpl, signal, notify: onStatus, accept, setTimer, clearTimer });
      return;
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof SubscriptionError) throw error;
      if (now() - start >= 60_000) retryMs = 1_000;
      onStatus('Audience disconnected; reconnecting.');
      try { await retryDelay(retryMs, undefined, { signal }); } catch (e) { if (signal?.aborted) return; throw e; }
      retryMs = Math.min(30_000, retryMs * 2);
    }
  }
}
