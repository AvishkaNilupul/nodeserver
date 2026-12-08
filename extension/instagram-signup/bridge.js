if (location.origin === 'http://127.0.0.1:4114' && location.pathname === '/') {
  window.addEventListener('message', async event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== 'instagram-local-request') return;
    const {id, type, token} = event.data;
    if (!['connect', 'start', 'resume', 'status'].includes(type) || typeof id !== 'string') return;
    try {
      const result = await chrome.runtime.sendMessage({type, token});
      window.postMessage({channel: 'instagram-local-response', id, result}, location.origin);
    } catch {
      window.postMessage({channel: 'instagram-local-response', id, result: {ok: false, error: 'Reload this page after enabling Instagram Studio'}}, location.origin);
    }
  });
}
