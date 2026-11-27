const VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
const SEND_URL = 'https://api.twitch.tv/helix/chat/messages';
const VALIDATION_INTERVAL = 55 * 60 * 1000;
const REQUEST_TIMEOUT = 10_000;

function failure(delivery, description) {
  return Object.assign(new Error(description), { delivery });
}

export function formatCastLine({ speaker, text } = {}) {
  if (typeof speaker !== 'string' || !/^[A-Za-z][A-Za-z -]{0,23}$/.test(speaker) || speaker !== speaker.trim()) {
    throw failure('not_sent', 'Cast speaker must be a short name.');
  }
  if (typeof text !== 'string' || !text.trim() || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) {
    throw failure('not_sent', 'Cast text must be one nonempty line without control characters.');
  }
  const line = `[Automated cast · ${speaker}] ${text.trim()}`;
  if (line.length > 500) throw failure('not_sent', 'Cast line exceeds the 500-character limit.');
  return line;
}

async function readToken(fetchImpl, token, stopSignal) {
  if (typeof token !== 'string' || token !== token.trim() || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || token.length > 4096) {
    throw failure('not_sent', 'Provide bare Twitch user and app access tokens.');
  }
  let response;
  try {
    response = await fetchImpl(VALIDATE_URL, {
      headers: { Authorization: `OAuth ${token}` }, redirect: 'error',
      signal: AbortSignal.any([stopSignal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
    });
    if (response.ok) {
      const data = await response.json();
      if (data && typeof data.client_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(data.client_id)
          && Number.isSafeInteger(data.expires_in) && data.expires_in > 0) return data;
    }
  } catch { /* Never include a transport error or token-service body in a diagnostic. */ }
  const http = response ? ` (HTTP ${response.status})` : '';
  const error = failure('not_sent', `Could not validate Twitch authorization${http}. No line was submitted.`);
  if (response?.status === 401) error.code = 'invalid_token';
  throw error;
}

export async function createCastPublisher({ channel, token, appToken, fetchImpl = fetch, now = Date.now }) {
  if (typeof channel !== 'string' || !/^[a-zA-Z0-9_]{1,25}$/.test(channel)) {
    throw failure('not_sent', 'Provide a Twitch broadcaster login.');
  }
  const login = channel.toLowerCase();
  const stopped = new AbortController();
  let identity, validUntil = 0, checking, timer;

  async function validate() {
    const began = now();
    const [owner, app] = await Promise.all([
      readToken(fetchImpl, token, stopped.signal), readToken(fetchImpl, appToken, stopped.signal),
    ]);
    if (owner.login !== login || typeof owner.user_id !== 'string' || !/^[0-9]+$/.test(owner.user_id)) {
      throw failure('not_sent', 'The user token must belong to the requested channel broadcaster.');
    }
    if (app.login != null || app.user_id != null || app.client_id !== owner.client_id) {
      throw failure('not_sent', 'Use an app access token from the same Twitch application as the broadcaster token.');
    }
    if (!Array.isArray(owner.scopes) || !['user:write:chat', 'user:bot'].every(s => owner.scopes.includes(s))) {
      throw failure('not_sent', 'Broadcaster authorization requires user:write:chat and user:bot.');
    }
    if (identity && (identity.userId !== owner.user_id || identity.clientId !== owner.client_id)) {
      throw failure('not_sent', 'Twitch authorization identity changed. Restart the cast session.');
    }
    identity = Object.freeze({ login, userId: owner.user_id, clientId: owner.client_id,
      scopes: Object.freeze([...owner.scopes]) });
    validUntil = began + Math.min(VALIDATION_INTERVAL, owner.expires_in * 1000, app.expires_in * 1000);
  }

  function refresh() {
    if (checking) return checking;
    validUntil = 0;
    checking = validate().catch(error => {
      if (error.code === 'invalid_token') close();
      throw error;
    }).finally(() => { checking = null; });
    return checking;
  }

  function close() {
    clearInterval(timer);
    stopped.abort();
  }

  await refresh();
  // Twitch requires validation even when the operator leaves a session idle.
  timer = setInterval(() => { refresh().catch(() => { /* Remains unvalidated until a successful check. */ }); },
    VALIDATION_INTERVAL);
  timer.unref();

  async function send(turn) {
    const message = formatCastLine(turn);
    if (message.includes(token) || message.includes(appToken)) {
      throw failure('not_sent', 'Cast line contains a credential and was withheld.');
    }
    if (stopped.signal.aborted) throw failure('not_sent', 'Cast publisher is closed.');
    if (now() >= validUntil) await refresh();
    if (stopped.signal.aborted) throw failure('not_sent', 'Cast publisher is closed.');
    if (now() >= validUntil) throw failure('not_sent', 'Twitch authorization expired before submission.');

    let response;
    try {
      // A user-token send also reaches other channels in Shared Chat. Only app
      // token sends accept Twitch's atomic source-channel-only routing control.
      response = await fetchImpl(SEND_URL, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${appToken}`, 'Client-Id': identity.clientId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ broadcaster_id: identity.userId, sender_id: identity.userId, for_source_only: true, message }),
        signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
      });
    } catch {
      throw failure('unknown', 'Twitch delivery is unknown after a transport failure. The line was not retried.');
    }
    if (!response.ok) {
      if (response.status === 401) close();
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw failure('rejected', `Twitch rejected the cast line (HTTP ${response.status}).`);
      }
      throw failure('unknown', `Twitch delivery is unknown (HTTP ${response.status}). The line was not retried.`);
    }
    let receipt;
    try { receipt = (await response.json()).data?.[0]; } catch { /* The POST may already have succeeded. */ }
    if (receipt?.is_sent === false) {
      throw failure('rejected', 'Twitch received the request and dropped the cast line.');
    }
    if (receipt?.is_sent !== true || typeof receipt.message_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(receipt.message_id)) {
      throw failure('unknown', 'Twitch did not confirm delivery. The line was not retried.');
    }
    return { delivery: 'confirmed', messageId: receipt.message_id };
  }

  return Object.freeze({ get identity() { return identity; }, signal: stopped.signal, send, close });
}
