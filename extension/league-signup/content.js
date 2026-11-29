(() => {
  let identity, flow, busy = false, stage = '', lastMail = 0, code = null;
  const send = message => chrome.runtime.sendMessage(message);
  const captchaReadiness = LeagueSignupFlow.createCaptchaReadiness(document);
  window.addEventListener('league-riot-prompt', event => {
    try {captchaReadiness.observePrompt(JSON.parse(event.detail));} catch {}
  });
  window.addEventListener('league-riot-result', event => {
    try {
      const receipt = JSON.parse(event.detail);
      if (receipt.type === 'error') flow?.pause();
      send({type: 'riot-result', receipt}).catch(() => {});
    } catch {}
  });

  async function tick() {
    if (busy || !document.body) return;
    busy = true;
    try {
      if (!identity) {
        const result = await send({type: 'identity'});
        if (!result?.ok) return;
        identity = result.identity;
        flow = LeagueSignupFlow.create({document, autoSubmit: identity.autoSubmit === true,
          manualAgreements: identity.manualAgreements === true, captchaReady: captchaReadiness.ready});
      }
      const result = flow.step(identity, code);
      if (result.stage !== stage) {
        stage = result.stage;
        await send({type: 'stage', stage});
      }
      // Mail polling continues while a form is paused, so manual recovery and
      // a later verification response still complete this same identity.
      if ((stage === 'verification' || result.pollVerification) && Date.now() - lastMail > 8000) {
        lastMail = Date.now();
        const verification = await send({type: 'verification'});
        if (!verification?.ok) throw Error('Verification reader failed. The same signup will retry.');
        if (verification.code) code = verification.code;
      }
    } catch (error) {
      console.warn('League helper:', error.name, String(error.stack || '').split('\n').slice(1, 3).join('\n'));
    } finally {
      busy = false;
    }
  }
  setInterval(tick, 1000);
})();
