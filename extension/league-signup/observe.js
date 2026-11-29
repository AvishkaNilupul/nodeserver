// Observe Riot's own normal signup result. Never alter its request or answer a
// challenge. Forward a small receipt, never passwords, cookies or auth tokens.
(() => {
  const nativeFetch = window.fetch;
  function receipt(url, body, result) {
    try {
      const endpoint = new URL(url, location.href);
      if (endpoint.origin !== location.origin || endpoint.pathname !== '/api/v1/login') return null;
      const request = typeof body === 'string' ? JSON.parse(body) : null;
      if (!request || !['signup', 'verification'].includes(request.type)) return null;
      return {requestType: request.type, username: request.type === 'signup' ? request.username : null,
        type: ['success', 'verification', 'error', 'signup'].includes(result.type) ? result.type : 'pending',
        errorCode: typeof result.error === 'string' && /^[a-z0-9_-]{1,100}$/i.test(result.error) ? result.error : null};
    } catch {return null;}
  }
  function notifyPrompt(url, result) {
    try {
      const endpoint = new URL(url, location.href);
      if (endpoint.origin !== location.origin || endpoint.pathname !== '/api/v1/login' ||
          result.type !== 'signup' || !result.signup || typeof result.signup !== 'object') return;
      const key = result.captcha?.hcaptcha?.key;
      // Riot's global CAPTCHA flag alone does not require a widget. Its current
      // signup prompt must provide the site key before Riot renders one.
      window.dispatchEvent(new CustomEvent('league-riot-prompt', {detail: JSON.stringify({
        captchaRequired: typeof key === 'string' && key.length > 0,
      })}));
    } catch {}
  }
  function notify(value) {
    // Synchronous dispatch queues the extension message before Riot's response
    // handler can navigate away. postMessage would race that navigation.
    if (value) window.dispatchEvent(new CustomEvent('league-riot-result', {detail: JSON.stringify(value)}));
  }
  window.fetch = async function(input, options) {
    const response = await nativeFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : input?.url;
      if (new URL(url, location.href).pathname === '/api/v1/login') {
        const body = options?.body ?? (input instanceof Request ? await input.clone().text() : null);
        // Await only JSON cloning, so the receipt is posted before Riot redirects.
        const result = await response.clone().json();
        notifyPrompt(url, result);
        notify(receipt(url, body, result));
      }
    } catch {}
    return response;
  };
  const open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
  const urls = new WeakMap();
  XMLHttpRequest.prototype.open = function(method, url) {
    urls.set(this, url); return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function(body) {
    this.addEventListener('load', () => {
      try {
        const result = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
        notifyPrompt(urls.get(this), result);
        notify(receipt(urls.get(this), body, result));
      } catch {}
    }, {once: true});
    return send.apply(this, arguments);
  };
})();
