const fs = require('fs');
const path = require('path');

// Never log URLs, query parameters, credentials, cookie values, request bodies,
// response bodies, or console text. The trace identifies the failing stage.
function stageFor(value) {
  let u;
  try { u = new URL(value); } catch { return null; }
  if (u.hostname === 'www.google.com' || u.hostname === 'www.recaptcha.net') {
    if (!u.pathname.includes('/recaptcha/')) return null;
    if (u.pathname.endsWith('/userverify')) return 'google-verify';
    if (u.pathname.endsWith('/reload')) return 'google-reload';
    return 'google-widget';
  }
  if (u.hostname === 'www.fbsbx.com' && u.pathname.includes('/captcha/')) return 'meta-captcha-frame';
  if (u.hostname === 'www.instagram.com') {
    if (u.pathname.includes('/auth_platform/recaptcha')) return 'instagram-checkpoint';
    if (u.pathname.includes('/login')) return 'instagram-login';
    if (u.pathname.includes('/graphql')) return 'instagram-graphql';
  }
  return null;
}
function installTrace(page, dataDir) {
  const filename = path.join(dataDir, 'browser-health.json');
  let report = {startedAt: new Date().toISOString(), events: []};
  const save = () => {
    const temporary = filename + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(report, null, 2), {mode: 0o600});
    fs.renameSync(temporary, filename);
  };
  const add = event => {report.events.push({...event, at: new Date().toISOString()}); report.events = report.events.slice(-100); save();};
  const response = r => {
    const stage = stageFor(r.url());
    if (stage) add({kind: 'response', stage, httpStatus: r.status()});
  };
  const failed = r => {
    const stage = stageFor(r.url());
    if (stage) {
      const error = r.failure()?.errorText || '';
      add({kind: 'request-failed', stage, error: /^net::ERR_[A-Z_]+$/.test(error) ? error : 'NETWORK_FAILURE'});
    }
  };
  const pageError = error => add({kind: 'script-error', error: ['TypeError','ReferenceError','SyntaxError','Error'].includes(error.name) ? error.name : 'SCRIPT_ERROR'});
  page.on('response', response); page.on('requestfailed', failed); page.on('pageerror', pageError);
  save();
  return {
    async snapshot(context) {
      const cookies = await context.cookies();
      report = {...report, observedAt: new Date().toISOString(),
        environment: await page.evaluate(() => ({webdriver: navigator.webdriver, cookieEnabled: navigator.cookieEnabled,
          userAgent: navigator.userAgent, language: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone})),
        hasRecaptchaCookie: cookies.some(c => c.name === '_GRECAPTCHA' && /(^|\.)google\.com$/.test(c.domain)),
        hasInstagramSession: cookies.some(c => c.name === 'sessionid' && /(^|\.)instagram\.com$/.test(c.domain) && !!c.value),
        frames: await Promise.all(page.frames().map(async frame => {
          const stage = stageFor(frame.url());
          if (!stage) return null;
          try {
            const state = await frame.evaluate(() => ({checkboxChecked: document.querySelector('#recaptcha-anchor')?.getAttribute('aria-checked') === 'true',
              tokenPresent: [...document.querySelectorAll('textarea[name="g-recaptcha-response"]')].some(e => !!e.value),
              retryMessage: /please try again/i.test(document.body?.innerText || ''),
              expiredMessage: /verification expired|challenge expired/i.test(document.body?.innerText || '')}));
            return {stage, ...state};
          } catch { return {stage, unreadable: true}; }
        })).then(frames => frames.filter(Boolean))};
      save(); return report;
    },
    stop() {page.off('response', response); page.off('requestfailed', failed); page.off('pageerror', pageError);},
  };
}
module.exports = {installTrace, stageFor};
