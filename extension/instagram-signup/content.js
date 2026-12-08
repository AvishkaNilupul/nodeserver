(() => {
  let identity, flow, busy = false, stage = '', lastMail = 0, code = null, completed = false;
  const send = message => chrome.runtime.sendMessage(message);
  async function tick() {
    if (busy || completed || !document.body) return;
    busy = true;
    try {
      if (!identity) {
        const result = await send({type: 'identity'});
        if (!result?.ok) return;
        identity = result.identity;
        flow = InstagramSignupFlow.create({document, identity, verified: result.verificationSubmitted === true});
      }
      const result = flow.step(code);
      if (result.stage !== stage) {
        const reply = await send({type: 'stage', stage: result.stage === 'created' ? 'checking-profile' : result.stage,
          browser: {userAgent: navigator.userAgent, language: navigator.language, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            viewport: innerWidth + '×' + innerHeight, extensionVersion: chrome.runtime.getManifest().version}});
        if (!reply?.ok) return;
        stage = result.stage;
      }
      // Persist the confirming stage before navigating away from the code form.
      result.act?.();
      if (result.stage === 'created') {
        const saved = await send({type: 'complete', username: result.username});
        if (saved?.ok) completed = true;
      }
      if (result.poll && Date.now() - lastMail > 8000) {
        lastMail = Date.now(); const mail = await send({type: 'verification'});
        if (mail?.ok && mail.code) code = mail.code;
      }
    } catch { /* Keep the same identity and retry connectivity, without logging credentials. */ }
    finally {busy = false;}
  }
  setInterval(tick, 1500); tick();
})();
