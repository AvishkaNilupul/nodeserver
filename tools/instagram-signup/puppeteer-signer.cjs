// Playwright Chromium signer. Replaces the Chrome-extension flow with a fresh
// isolated browser per identity, deterministic fingerprint, humanized
// interaction and warm-up. Called by local-app.cjs; runs in-process so stage
// updates go straight to the vault.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const fingerprint = require('./fingerprint.cjs');
const {completionEvidence} = require('./completion.cjs');
const {pollWithOneResend} = require('./resend.cjs');
const {browserConnectionOptions,verifyDirectBrowser} = require('./network.cjs');
const {makeRng, sleep, humanType, hoverAndClick, idleScroll, warmUp} = require('./humanize.cjs');

// Extra stealth evasions applied on every new document, BEFORE the fingerprint
// init-script runs. Mirrors the evasions used in tools/epic-claim-worker/stealth.js
// but adapted for CJS and Chromium.
function stealthInit() {
  return `(() => {
    // Hide the "HeadlessChrome" token and the automation banner.
    const origUA = navigator.userAgent;
    if (/HeadlessChrome/i.test(origUA)) {
      Object.defineProperty(Navigator.prototype, 'userAgent', {get: () => origUA.replace(/HeadlessChrome/g, 'Chrome')});
    }
    // sourceURL leak: errors thrown from puppeteer's addInitScript carry a
    // "pptr://" or "playwright://" suffix. Strip it from toString output.
    const nativeToString = Function.prototype.toString;
    Function.prototype.toString = function () {
      const r = nativeToString.call(this);
      return r.replace(/\\n\\/\\/# sourceURL=(?:pptr|playwright):\\/\\/[^\\s]+/g, '');
    };
    // iframe.contentWindow: ensure accessing it doesn't throw for same-origin
    // frames created from data: URLs (one of stealth's canonical evasions).
    try {
      const iframe = document.createElement('iframe');
      iframe.srcdoc = ''; iframe.style.display = 'none';
      (document.documentElement || document.body).appendChild(iframe);
      iframe.remove();
    } catch {}
    // media.codecs — Chrome returns 'probably' for common ones; headless Chrome
    // returns '' for several.
    if (HTMLMediaElement && HTMLMediaElement.prototype.canPlayType) {
      const orig = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type) {
        if (/video\\/mp4|video\\/webm|audio\\/mpeg|audio\\/aac/i.test(type || '')) return 'probably';
        if (/video\\/ogg|audio\\/ogg|audio\\/wav/i.test(type || '')) return 'maybe';
        return orig.call(this, type);
      };
    }
    // Battery API — presence + sane values. Playwright Chromium often lacks it.
    if (!navigator.getBattery) {
      navigator.getBattery = () => Promise.resolve({charging: true, chargingTime: 0, dischargingTime: Infinity, level: 0.87 + Math.random() * 0.1,
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true});
    }
  })();`;
}

// Chromium launch arguments. Every flag here is defended: it either disables a
// Playwright-native banner/tell, or blocks a fingerprintable surface.
function launchArgs(fp) {
  return [
    '--disable-blink-features=AutomationControlled',
    '--disable-features=IsolateOrigins,site-per-process,WebRtcHideLocalIpsWithMdns',
    '--disable-site-isolation-trials',
    '--disable-web-security=false',
    '--no-default-browser-check',
    '--no-first-run',
    '--no-service-autorun',
    '--password-store=basic',
    '--use-mock-keychain',
    `--window-size=${fp.viewport.width},${fp.viewport.height + 90}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-dinosaur-easter-egg',
    '--enable-features=NetworkService,NetworkServiceInProcess',
    '--disable-background-networking',
    '--disable-breakpad',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-extensions',
    '--metrics-recording-only',
    '--mute-audio',
  ];
}

// Proxy conversion for Playwright's launch option. Our proxy objects come from
// steam-signup/regions.cjs, which always supplies {scheme, host, port, username, password}.
function proxyOption(proxy) {
  if (!proxy) return undefined;
  return {server: `${proxy.scheme}://${proxy.host}:${proxy.port}`, username: proxy.username, password: proxy.password,
    bypass: 'localhost,127.0.0.1,::1'};
}

// Resolve a profile directory under the vault folder. Deterministic per identity
// so resumes stay inside the same browser profile (cookies + localStorage persist).
function profileDir(dataDir, identityId) {
  const safe = String(identityId).replace(/[^A-Za-z0-9_-]/g, '');
  const dir = path.join(dataDir, 'profiles', safe);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(dir, 0o700);
  return dir;
}

// Choose a username regeneration that doesn't look algorithmic. "akari.studio_9f6643"
// → IG classifies that as a bot name very quickly. We blend human bits per identity.
const GIVENS = ['chloe','maya','ivy','noa','ellie','sana','mika','lia','juno','ren','kai','leo','theo','mila','nora','ava','emi','yuki','aya','rina'];
const FAMILY = ['walker','hart','vega','kim','sato','ito','hale','yuen','park','cruz','west','lane','holt','may','quinn','chen','sol','wren'];
function humanUsername(identityId, rng) {
  const g = GIVENS[Math.floor(rng() * GIVENS.length)];
  const f = FAMILY[Math.floor(rng() * FAMILY.length)];
  const style = Math.floor(rng() * 4);
  const num = String(100 + Math.floor(rng() * 900));
  if (style === 0) return `${g}.${f}${num.slice(-2)}`;
  if (style === 1) return `${g}_${f}${num.slice(-2)}`;
  if (style === 2) return `${g}${f}.${num.slice(0,2)}`;
  return `${g}${num}${f.slice(0, 3)}`;
}
function humanFullName(rng) {
  const g = GIVENS[Math.floor(rng() * GIVENS.length)];
  const f = FAMILY[Math.floor(rng() * FAMILY.length)];
  return `${g[0].toUpperCase() + g.slice(1)} ${f[0].toUpperCase() + f.slice(1)}`;
}

function signerIdentity(identity, rng = makeRng(identity.id)) {
  const fullName = /^.{0,2}$|studio|signup|user\d{3}$/i.test(identity.fullName || '') ? humanFullName(rng) : identity.fullName;
  const username = /_[0-9a-f]{6}$|studio|\.signup|^user\d/i.test(identity.username || '') ? humanUsername(identity.id, rng) : identity.username;
  return {username, fullName};
}

// Birthday dropdowns on IG: Instagram pre-mounts three closed listboxes with
// zero rectangles, with floating labels joined to the selected text
// ("MonthApril", "Day21"). Same contract flow.js in the extension handles, now
// in the puppeteer context.
async function pickDropdown(page, which, target) {
  const control = await page.evaluateHandle((label) => {
    const walk = [...document.querySelectorAll('input,select,[role="combobox"]')]
      .filter(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length > 0);
    return walk.find(el => new RegExp(label, 'i').test(
      [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.name, el.textContent].filter(Boolean).join(' ')
    )) || null;
  }, which);
  if (!control) return false;
  const matched = await control.evaluate((el, target) => {
    const selected = (el.textContent || '').replace(/\s+/g, ' ').trim().replace(/^(?:select\s+)?(?:month|day|year)\s*/i, '').trim().toLowerCase();
    return selected === String(target).toLowerCase();
  }, String(target));
  if (matched) return true;
  await control.click({delay: 60});
  await sleep(220);
  const option = await page.evaluateHandle((target) => {
    return [...document.querySelectorAll('[role="option"],[role="listbox"] [data-value]')]
      .filter(el => el.getClientRects().length > 0)
      .find(el => el.textContent.trim().toLowerCase() === String(target).toLowerCase() || el.getAttribute('data-value') === String(target)) || null;
  }, String(target));
  const resolved = await option.asElement();
  if (!resolved) return false;
  await resolved.click({delay: 60});
  await sleep(180);
  return true;
}

// Run one signer attempt end to end. callbacks let the caller persist stage
// transitions to the vault without this file depending on the vault.
async function runSigner({identity, proxy, country, dataDir, mail, callbacks = {}, chromiumChannel = 'chrome'}) {
  // Lazy require so a missing browser-automation lib doesn't crash the server import.
  // rebrowser-playwright is a drop-in Playwright fork with the Runtime.Enable CDP leak
  // patched and `--enable-automation` stripped. Fall back to plain playwright for
  // local dev if the fork isn't installed yet.
  let chromium;
  try {({chromium} = require('rebrowser-playwright'));}
  catch {({chromium} = require('playwright'));}
  const rng = makeRng(identity.id);
  const fp = fingerprint.generate(identity.id, country || identity.requestedCountry || 'US');
  // Rewrite poorly-shaped fullName/username at signer time if they look algorithmic.
  const {fullName, username} = signerIdentity(identity, rng);
  const dir = profileDir(dataDir, identity.id);
  const stage = async (name, extra = {}) => { try { return await callbacks.onStage?.(name, extra); } catch { return {cookiesSaved:false}; } };
  await stage('opening', {username, fullName});
  const connectionOptions = browserConnectionOptions(identity.networkMode, proxy);
  // Real Chrome channel preferred — its TLS/HTTP2 fingerprint differs from
  // vanilla Chromium and Meta trains integrity on the former. Fall back to
  // Chromium automatically if Chrome is not installed on this Mac.
  const launchOpts = {
    headless: false,
    viewport: fp.viewport,
    screen: {width: fp.screen.width, height: fp.screen.height},
    deviceScaleFactor: fp.screen.pixelRatio,
    userAgent: fp.userAgent,
    locale: fp.locale,
    timezoneId: fp.timezone,
    colorScheme: fp.prefersColorScheme || 'light',
    acceptDownloads: false,
    bypassCSP: false,
    proxy: connectionOptions.proxy,
    permissions: [],
    extraHTTPHeaders: {
      'Accept-Language': fp.languages.map((l, i) => i === 0 ? l : `${l};q=${(0.9 - i * 0.1).toFixed(1)}`).join(','),
      'sec-ch-ua': fp.secChUa,
      'sec-ch-ua-mobile': fp.secChUaMobile,
      'sec-ch-ua-platform': fp.secChUaPlatform,
      'sec-ch-ua-platform-version': fp.secChUaPlatformVersion,
      'sec-ch-ua-full-version-list': fp.secChUaFullVersionList,
      'sec-ch-ua-full-version': `"${fp.chromeVersion}"`,
      'sec-ch-ua-arch': fp.os === 'macOS' ? '"arm"' : '"x86"',
      'sec-ch-ua-bitness': '"64"',
      'sec-ch-ua-model': '""',
      'sec-ch-ua-wow64': '?0',
    },
    args: [...launchArgs(fp),...connectionOptions.args],
    ignoreDefaultArgs: ['--enable-automation', '--enable-blink-features=IdleDetection'],
  };
  // Prefer launching the user's REAL installed Chrome (not Playwright's bundled
  // "Chrome for Testing", which has its own detectable build signatures). We
  // probe the standard install paths and pass executablePath directly — more
  // reliable than `channel: 'chrome'` across Playwright forks.
  const realChromePaths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    process.env.CHROME_PATH,
  ].filter(Boolean);
  const realChrome = realChromePaths.find(p => { try { return require('fs').existsSync(p); } catch { return false; } });
  let context;
  try {
    const opts = realChrome
      ? {...launchOpts, executablePath: realChrome}
      : {...launchOpts, channel: chromiumChannel === 'chrome' ? 'chrome' : undefined};
    context = await chromium.launchPersistentContext(dir, opts);
    try { await callbacks.onStage?.('opening', {signerChromeBinary: realChrome || '(playwright-bundled)'}); } catch {}
  } catch (error) {
    if (/Chromium distribution .*chrome.* is not found|Executable doesn't exist|Failed to launch/i.test(String(error))) {
      context = await chromium.launchPersistentContext(dir, launchOpts);
    } else throw error;
  }
  const signupTrace = identity.traceSignup ? require('./signup-trace.cjs').attachSignupTrace(context,{dataDir,id:identity.id}) : null;
  await context.addInitScript(stealthInit());
  await context.addInitScript(fingerprint.initScript(fp));
  // Proxy auth is handled via the launch option above, but set a request-level
  // handler as a safety net for edge cases (some CONNECT auths retry).
  await context.route('**/*', route => route.continue());
  const page = context.pages()[0] || await context.newPage();
  const result = {username, fullName, fingerprintSeed: fp.seed, timezone: fp.timezone, locale: fp.locale, viewport: fp.viewport, platform: fp.platform, chromeVersion: fp.chromeVersion};
  const diagnose = async (label) => {
    try {
      const url = page.url();
      const body = (await page.locator('body').innerText({timeout: 2000}).catch(() => '')) || '';
      // Dump every visible input/select so we can see what Meta's form actually exposes.
      const inputDump = await page.evaluate(() => {
        const visible = el => !!el && !el.disabled && el.getClientRects().length > 0;
        const describe = el => ({tag: el.tagName, type: el.type || '', name: el.name || '', id: el.id || '',
          ariaLabel: el.getAttribute('aria-label') || '', placeholder: el.getAttribute('placeholder') || '',
          autocomplete: el.getAttribute('autocomplete') || '', title: el.getAttribute('title') || '',
          labels: [...(el.labels || [])].map(n => (n.textContent || '').trim()).join('|'),
          ariaLabelledby: (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => (document.getElementById(id)?.textContent || '').trim()).join('|')});
        return [...document.querySelectorAll('input,select,textarea')].filter(visible).map(describe);
      }).catch(() => []);
      const shotDir = path.join(dir, 'diagnostic');
      fs.mkdirSync(shotDir, {recursive: true, mode: 0o700});
      const shotPath = path.join(shotDir, `${label}-${Date.now()}.png`);
      await page.screenshot({path: shotPath, fullPage: false}).catch(() => {});
      const dumpPath = path.join(shotDir, `${label}-${Date.now()}.inputs.json`);
      try { fs.writeFileSync(dumpPath, JSON.stringify(inputDump, null, 2)); } catch {}
      await stage('failed', {error: `${label} @ ${url} :: ${body.slice(0, 300).replace(/\s+/g, ' ')}`, diagnosticScreenshot: shotPath, diagnosticUrl: url, diagnosticBody: body.slice(0, 1200), diagnosticInputs: dumpPath, fingerprintSeed: fp.seed, signerTimezone: fp.timezone, signerChromeVersion: fp.chromeVersion});
    } catch {}
  };
  // Instagram migrated the signup UI to a Meta-Account one-page form that uses
  // floating labels (not placeholder attributes), which breaks every CSS/placeholder
  // selector written against the old /accounts/emailsignup. The extension's flow.js
  // handled this by walking every input/select and matching on a composite label
  // string (aria-label + placeholder + name + textContent + <label>s + aria-labelledby
  // targets). Port that approach here as an evaluateHandle call.
  const findField = async (pattern) => {
    const handle = await page.evaluateHandle((source) => {
      const re = new RegExp(source, 'i');
      const visible = el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length > 0;
      const label = el => [
        el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('autocomplete'),
        el.name, el.type, el.textContent,
        ...[...(el.labels || [])].map(n => n.textContent),
        ...((el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => el.ownerDocument.getElementById(id)?.textContent || '')),
      ].filter(Boolean).join(' ').trim();
      return [...document.querySelectorAll('input,select,textarea')].filter(visible).find(el => re.test(label(el))) || null;
    }, pattern);
    return handle.asElement();
  };
  // Composite label regex: unanchored so partial matches work (Meta joins label
  // text with input attrs into one composite string). Word boundaries around
  // common terms prevent cross-field collision.
  const findContact  = () => findField('mobile number or email|email address|\\bemail\\b|emailOrPhone');
  const findPassword = () => findField('\\bpassword\\b');
  const findName     = () => findField('full name|\\bname\\b|fullname');
  const findUsername = () => findField('\\busername\\b|user name');
  const findSubmit = async () => {
    const handle = await page.evaluateHandle(() => {
      const visible = el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length > 0;
      // Prefer innerText over textContent so hidden "Loading…" spans in Meta's
      // React button don't poison the match. Also check aria-label and value.
      const composite = el => ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.value || '')).replace(/\s+/g, ' ').trim().toLowerCase();
      // Match any button whose visible or accessible label contains a submit-ish verb.
      const terms = /\b(submit|sign up|create account|continue|next|confirm|verify)\b/;
      // Avoid matching the "I already have an account" button or terms links.
      const avoid = /already|have an account|log in|privacy policy|cookies policy|terms/;
      return [...document.querySelectorAll('button,[role="button"],input[type="submit"],div[role="button"],div[tabindex="0"]')]
        .filter(visible)
        .find(el => { const c = composite(el); return terms.test(c) && !avoid.test(c); }) || null;
    });
    return handle.asElement();
  };
  const findSelect = async (pattern) => {
    const handle = await page.evaluateHandle((source) => {
      const re = new RegExp(source, 'i');
      const visible = el => !!el && el.getClientRects().length > 0;
      const label = el => [el.getAttribute('aria-label'), el.getAttribute('title'), el.name, el.id,
        ...[...(el.labels || [])].map(n => n.textContent)].filter(Boolean).join(' ').trim();
      return [...document.querySelectorAll('select')].filter(visible).find(el => re.test(label(el))) || null;
    }, pattern);
    return handle.asElement();
  };
  const awaitEmailOrDiagnose = async () => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const url = page.url();
      if (/\/accounts\/suspended|\/accounts\/login|\/accounts\/disabled|\/challenge\/|\/checkpoint\//.test(url)) {
        await diagnose(`blocked-on-load-${url.split('/')[3] || 'redirect'}`);
        throw new Error(`Signup blocked at load: ${url}`);
      }
      for (const label of [/^Decline optional cookies$/i, /^Only allow essential cookies$/i, /^Allow all cookies$/i, /^Accept all$/i, /^Accept$/i]) {
        const btn = await page.getByRole('button', {name: label}).first().elementHandle({timeout: 400}).catch(() => null);
        if (btn) { await btn.click({timeout: 2000}).catch(() => {}); await sleep(400 + rng() * 300); }
      }
      const toggle = await page.getByRole('button', {name: /sign up with email|use email/i}).first().elementHandle({timeout: 400}).catch(() => null);
      if (toggle) { await toggle.click({timeout: 2000}).catch(() => {}); await sleep(600 + rng() * 400); }
      if (await findContact()) return;
      await sleep(900);
    }
    await diagnose('contact-field-never-appeared');
    throw new Error('Signup contact field did not appear within budget');
  };
  const humanTypeHandle = async (handle, value) => {
    if (!handle) throw new Error('Field handle missing');
    // Make sure the input is visible before we reach for it.
    await handle.scrollIntoViewIfNeeded({timeout: 2000}).catch(() => {});
    const box = await handle.boundingBox();
    if (box) {
      const tx = box.x + box.width * (0.3 + rng() * 0.4);
      const ty = box.y + box.height * (0.3 + rng() * 0.4);
      await page.mouse.move(tx, ty, {steps: 15 + Math.floor(rng() * 15)});
      await sleep(60 + rng() * 100);
      await page.mouse.down(); await sleep(30 + rng() * 60); await page.mouse.up();
      await sleep(120 + rng() * 180);
    }
    await handle.focus().catch(() => {});
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Meta+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await sleep(60 + rng() * 100);
    for (let i = 0; i < value.length; i++) {
      const base = 45 + rng() * 125;
      if (rng() < 0.015 && /[A-Za-z]/.test(value[i])) {
        await page.keyboard.type('abcdefghijklmnopqrstuvwxyz'[Math.floor(rng() * 26)], {delay: base});
        await sleep(180 + rng() * 260);
        await page.keyboard.press('Backspace');
        await sleep(80 + rng() * 120);
      }
      await page.keyboard.type(value[i], {delay: base});
      if (i > 0 && i % (3 + Math.floor(rng() * 3)) === 0) await sleep(40 + rng() * 140);
    }
    await sleep(120 + rng() * 220);
  };
  const pickBirthday = async (year, month, day) => {
    const monthName = new Intl.DateTimeFormat('en', {month: 'long', timeZone: 'UTC'}).format(new Date(Date.UTC(year, month - 1, day)));
    const monthSel = await findSelect('month');
    if (monthSel) {
      await monthSel.selectOption({label: monthName}).catch(async () => monthSel.selectOption(String(month))).catch(() => {});
      await sleep(240 + rng() * 300);
      const daySel = await findSelect('day');
      if (daySel) await daySel.selectOption({label: String(day)}).catch(() => daySel.selectOption(String(day)));
      await sleep(240 + rng() * 300);
      const yearSel = await findSelect('year');
      if (yearSel) await yearSel.selectOption({label: String(year)}).catch(() => yearSel.selectOption(String(year)));
      await sleep(300 + rng() * 400);
      return true;
    }
    // Fallback: role=combobox listboxes (old form).
    if (!(await pickDropdown(page, 'month', monthName))) return false;
    await sleep(240 + rng() * 300);
    if (!(await pickDropdown(page, 'day', day))) return false;
    await sleep(240 + rng() * 300);
    if (!(await pickDropdown(page, 'year', year))) return false;
    return true;
  };
  try {
    if (identity.networkMode === 'direct') await stage('opening',await verifyDirectBrowser(page,identity));
    await stage('filling', {phase: 'warmup', fingerprintSeed: fp.seed, signerTimezone: fp.timezone, signerChromeVersion: fp.chromeVersion});
    await warmUp(page, {rng});
    // Capture whether warmup landed on a blocked / logged-out IG root.
    const rootUrl = page.url();
    if (/\/accounts\/suspended|\/challenge\/|\/checkpoint\//.test(rootUrl)) {
      await diagnose('warmup-landed-blocked');
      throw new Error(`Warmup landed on ${rootUrl}`);
    }
    await page.goto('https://www.instagram.com/accounts/emailsignup/', {waitUntil: 'domcontentloaded', timeout: 60000});
    await sleep(1800 + rng() * 2200);
    await idleScroll(page, {rng, cycles: 1});
    await stage('filling', {phase: 'form', fingerprintSeed: fp.seed, signerTimezone: fp.timezone, signerChromeVersion: fp.chromeVersion});
    await awaitEmailOrDiagnose();
    // Field resolution can be transiently null during Meta's React re-renders —
    // retry a few times before declaring the field missing.
    const resolveField = async (finder, label) => {
      for (let i = 0; i < 6; i++) {
        const h = await finder().catch(() => null);
        if (h) return h;
        await sleep(500 + rng() * 300);
      }
      await diagnose(`${label}-not-resolvable`);
      throw new Error(`${label} field never resolved`);
    };
    // New Meta Account one-page form: contact → password → birthday → name → username → Submit.
    await humanTypeHandle(await resolveField(findContact, 'contact'), identity.email);
    await sleep(300 + rng() * 400);
    await humanTypeHandle(await resolveField(findPassword, 'password'), identity.password);
    await sleep(400 + rng() * 500);
    const [year, month, day] = String(identity.birthDate).split('-').map(Number);
    const picked = await pickBirthday(year, month, day);
    if (!picked) {
      await diagnose('birthday-pick-failed');
      throw new Error('Birthday dropdowns did not accept values');
    }
    await sleep(400 + rng() * 400);
    await humanTypeHandle(await resolveField(findName, 'name'), fullName);
    await sleep(300 + rng() * 400);
    await humanTypeHandle(await resolveField(findUsername, 'username'), username);
    await sleep(700 + rng() * 900);
    const submitHandle = await resolveField(findSubmit, 'submit');
    // Scroll submit into view first — boundingBox returns page coords, but
    // page.mouse.* uses viewport coords. Off-screen click = empty click.
    await submitHandle.scrollIntoViewIfNeeded({timeout: 3000}).catch(() => {});
    await sleep(300 + rng() * 300);
    const submitBox = await submitHandle.boundingBox();
    // Verify the button's rect actually intersects the viewport before mouse.*;
    // if not, fall through to .click() which handles scrolling itself.
    const vp = page.viewportSize() || {width: 1280, height: 800};
    const inView = submitBox && submitBox.y >= 0 && submitBox.y + submitBox.height <= vp.height
      && submitBox.x >= 0 && submitBox.x + submitBox.width <= vp.width;
    if (submitBox && inView) {
      const tx = submitBox.x + submitBox.width * (0.3 + rng() * 0.4);
      const ty = submitBox.y + submitBox.height * (0.3 + rng() * 0.4);
      await page.mouse.move(tx, ty, {steps: 18 + Math.floor(rng() * 10)});
      await sleep(80 + rng() * 120);
      await page.mouse.down(); await sleep(50 + rng() * 60); await page.mouse.up();
    } else {
      // Humanized path lost; let Playwright handle the click (it auto-scrolls,
      // retries, and dispatches a real trusted event).
      await submitHandle.click({timeout: 5000, delay: 60 + Math.floor(rng() * 80)}).catch(async () => {
        // Last-resort: dispatch in page. React's synthetic handler accepts this.
        await submitHandle.evaluate(el => el.click()).catch(() => {});
      });
    }
    await stage('submitted');
    // 5. Monitor for OTP vs challenge vs phone-required.
    const deadline = Date.now() + 180_000;
    let lastStage = 'submitted';
    let verificationSubmitted = false;
    let resendFlowUsed = false;
    // Capture the original form body so we can tell if IG hasn't advanced.
    const initialBody = (await page.locator('body').innerText().catch(() => '')) || '';
    let stuckChecksLeft = 6; // ~15s @ 2.5s per iter
    while (Date.now() < deadline) {
      await sleep(2500 + rng() * 1500);
      const url = page.url();
      const body = (await page.locator('body').innerText().catch(() => '')) || '';
      // Pre-compute whether a code-ish input is on screen; used by both
      // the OTP branch (to avoid false positives on ambient legal text) and
      // the email-link-flow branch (to detect no input visible at all).
      const codeInputPresent = await page.evaluate(() => {
        const vis = el => !!el && el.getClientRects().length > 0;
        const inputs = [...document.querySelectorAll('input')].filter(vis);
        return inputs.some(el => {
          const bits = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.name, el.getAttribute('autocomplete'), el.id,
            ...[...(el.labels || [])].map(n => n.textContent || ''),
            ...((el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => (document.getElementById(id)?.textContent || '')))].filter(Boolean).join(' ').toLowerCase();
          return /confirmation|verification|security|one.?time|otp|\bcode\b|digit/.test(bits) || el.getAttribute('autocomplete') === 'one-time-code';
        });
      }).catch(() => false);
      // Inline validation / rejection detection: red error text that appears
      // on the SAME signup URL means our submit landed but IG refused.
      if (url.includes('/accounts/emailsignup/') &&
          /\b(?:username|password|email)\b[^.]{0,60}?(?:isn'?t|is not|not)\s+available|please (?:choose|enter) another|that username|try a different|couldn'?t create|something went wrong|please (?:correct|fix) the error|enter a valid|username .* (?:is )?(?:not|isn'?t|unavailable|taken)/i.test(body)) {
        await diagnose('inline-validation-error');
        lastStage = 'needs-action';
        break;
      }
      if (/\/challenge\/|\/checkpoint\/|\/accounts\/suspended|\/accounts\/disabled/.test(url)
        || /confirm you.?re (?:a real person|human)|video selfie|verify it.?s you|confirm your identity|solve the (?:puzzle|challenge)/i.test(body)) {
        await stage('challenge', {phase: `url=${url}`}); lastStage = 'challenge'; break;
      }
      if (/enter.*(?:mobile|phone).*number|add.*phone number to continue|we need to verify your phone/i.test(body)) {
        await stage('phone-required', {phase: `url=${url}`}); lastStage = 'phone-required'; break;
      }
      if (codeInputPresent && /confirmation code|security code|verification code|we sent (?:you )?a code|enter the code|check your email for the code|enter the \d-digit code|we emailed you a code|we just sent/i.test(body)) {
        await stage('verification', {phase: `url=${url}`});
        // Diagnose on first entry so we can SEE what IG rendered (helps us tell
        // 'OTP shown, email silently held' from 'OTP shown, email delivered').
        if (lastStage !== 'verification') {
          try {
            const vdir = path.join(dir, 'diagnostic');
            fs.mkdirSync(vdir, {recursive: true, mode: 0o700});
            const vpath = path.join(vdir, `verification-entry-${Date.now()}.png`);
            await page.screenshot({path: vpath, fullPage: false}).catch(() => {});
          } catch {}
        }
        // Only submit the code ONCE. If we've already confirmed, don't re-type —
        // IG shows a brief post-submit intermediate state that still matches the
        // OTP regex, which would otherwise make us loop re-typing the same code.
        if (lastStage === 'confirming') {
          await sleep(1500);
          continue;
        }
        let code;
        if (mail && identity.resendCodeOnce === true && !resendFlowUsed) {
          resendFlowUsed = true;
          const outcome = await pollWithOneResend({mail,identity,page,onResend:async evidence => {
            let diagnosticScreenshot;
            if (evidence.entryClicked) {
              const directory = path.join(dir,'diagnostic');fs.mkdirSync(directory,{recursive:true,mode:0o700});
              diagnosticScreenshot = path.join(directory,`resend-state-${Date.now()}.png`);
              await page.screenshot({path:diagnosticScreenshot,fullPage:false}).catch(()=>{});
            }
            await stage('verification',{phase:evidence.entryClicked ? 'code-resend-clicked' : 'requesting-code-resend',resendEvidence:evidence,diagnosticScreenshot});
          }});
          code = outcome.code;
          if (!code) {
            await diagnose(outcome.evidence?.reason === 'control-unavailable' ? 'resend-control-unavailable' : 'email-timeout-after-one-resend');
            const finalBody = await page.locator('body').innerText().catch(()=>'');
            lastStage = /\/challenge\/|\/checkpoint\/|\/accounts\/(?:suspended|disabled)/.test(page.url()) || /confirm you.?re (?:human|a real person)|video selfie|confirm your identity/i.test(finalBody)
              ? 'challenge' : /enter.*(?:mobile|phone).*number|add.*phone number to continue/i.test(finalBody) ? 'phone-required' : 'needs-action';
            await stage(lastStage,{phase:'email-timeout-after-one-resend'});
            break;
          }
        } else code = mail ? await mail.pollCode(identity, {timeout: 120_000}).catch(() => null) : null;
        if (code) {
          const codeField = await findField('confirmation|verification|security|one.?time|otp|\\bcode\\b|digit');
          if (codeField) await humanTypeHandle(codeField, code);
          await sleep(400 + rng() * 400);
          const confirmBtn = await findSubmit();
          if (confirmBtn) {
            // Same scroll fix as primary submit — boundingBox is page coords,
            // mouse.* is viewport coords. Off-screen = empty click.
            await confirmBtn.scrollIntoViewIfNeeded({timeout: 3000}).catch(() => {});
            await sleep(250 + rng() * 250);
            const cb = await confirmBtn.boundingBox();
            const vp = page.viewportSize() || {width: 1280, height: 800};
            const inView = cb && cb.y >= 0 && cb.y + cb.height <= vp.height && cb.x >= 0 && cb.x + cb.width <= vp.width;
            if (cb && inView) {
              await page.mouse.move(cb.x + cb.width * 0.5, cb.y + cb.height * 0.5, {steps: 15});
              await sleep(80);
              await page.mouse.down(); await sleep(50); await page.mouse.up();
            } else {
              await confirmBtn.click({timeout: 5000, delay: 60}).catch(async () => {
                await confirmBtn.evaluate(el => el.click()).catch(() => {});
              });
            }
          }
          if (!confirmBtn || !codeField) {
            await diagnose('confirmation-controls-unavailable');
            lastStage = 'needs-action';
            break;
          }
          verificationSubmitted = true;
          await stage('confirming');
          // Capture IG's response without holding up the monitor loop.
          void (async () => {
            const confirmingAt = Date.now();
            for (const seconds of [2, 15, 45]) {
              await sleep(Math.max(0, confirmingAt + seconds * 1000 - Date.now()));
              if (page.isClosed()) return;
              try {
                const diagnosticDir = path.join(dir, 'diagnostic');
                fs.mkdirSync(diagnosticDir, {recursive: true, mode: 0o700});
                const capturePath = path.join(diagnosticDir, `post-confirm-${Date.now()}`);
                const shotPath = `${capturePath}.png`;
                await page.screenshot({path: shotPath, fullPage: true});
                const dump = await page.evaluate(() => {
                  const visible = el => {
                    const style = getComputedStyle(el);
                    return el.getClientRects().length > 0 && style.display !== 'none'
                      && style.visibility !== 'hidden' && style.visibility !== 'collapse';
                  };
                  return {
                    bodyText: (document.body?.innerText || '').slice(0, 2000),
                    inputsDump: [...document.querySelectorAll('input')].filter(visible).map(el => ({
                      id: el.id, type: el.type, name: el.name,
                      ariaLabel: el.getAttribute('aria-label') || '',
                      autocomplete: el.getAttribute('autocomplete') || '',
                      labelsText: [...(el.labels || [])].map(label => label.innerText || label.textContent || '').join('|'),
                      currentValue: el.value,
                    })),
                    buttonsDump: [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(visible).map(el => ({
                      text: el.innerText || el.value || '',
                      ariaLabel: el.getAttribute('aria-label') || '',
                      disabled: !!el.disabled,
                      ariaDisabled: el.getAttribute('aria-disabled'),
                    })),
                  };
                });
                fs.writeFileSync(`${capturePath}.json`, JSON.stringify({url: page.url(), ...dump, ts: new Date().toISOString()}, null, 2), {mode: 0o600});
                await stage('debug-capture', {phase: `post-confirm-t${seconds}`, diagnosticScreenshot: shotPath});
              } catch (error) {
                await stage('debug-capture', {phase: `post-confirm-t${seconds}`, error: `Post-confirm capture failed: ${error.message || error}`});
              }
            }
          })().catch(() => {});
          lastStage = 'confirming';
        } else {
          lastStage = 'verification';
        }
        continue;
      }
      const completion = completionEvidence({url, body, username, fullName, verificationSubmitted});
      if (completion) {
        result.keepBrowserOpen = await captureCreatedSession(context, identity, completion, stage);
        lastStage = 'created';
        break;
      }
      // Email-link flow: body talks about checking email but no input field is
      // on screen — IG wants the user to click a magic link. Capture + flag.
      if (lastStage === 'submitted' &&
          /(check your email|we sent (?:you )?(?:an )?email|open the email|verify.*email|activate your account|tap the link|click the link)/i.test(body) &&
          !codeInputPresent) {
        try {
          const vdir = path.join(dir, 'diagnostic');
          fs.mkdirSync(vdir, {recursive: true, mode: 0o700});
          const vpath = path.join(vdir, `email-link-flow-${Date.now()}.png`);
          await page.screenshot({path: vpath, fullPage: false}).catch(() => {});
          await stage('needs-action', {phase: 'email-link-flow', diagnosticScreenshot: vpath, diagnosticUrl: url, diagnosticBody: body.slice(0, 1200)});
        } catch {}
        lastStage = 'needs-action';
        break;
      }
      // Early "stuck" detection: body unchanged and URL unchanged for first
      // ~15s means our submit click never fired. Capture diagnostic early.
      if (url.includes('/accounts/emailsignup/') && body.length > 0 && body === initialBody) {
        stuckChecksLeft -= 1;
        if (stuckChecksLeft === 0) {
          await diagnose('submit-click-did-not-change-page');
          lastStage = 'needs-action';
          break;
        }
      } else {
        stuckChecksLeft = 6; // reset on any page change
      }
    }
    // If the monitor budget ran out without a recognized post-submit state,
    // capture what IG actually showed so we can refine the patterns next round.
    if (lastStage === 'submitted') {
      await diagnose('post-submit-timeout-monitor');
      lastStage = 'needs-action';
    }
    result.finalStage = lastStage; result.finalUrl = page.url();
    return result;
  } catch (error) {
    // Only report 'failed' if diagnose() hasn't already attached richer context.
    if (!/@\s+https?:\/\//.test(String(error.message || ''))) await stage('failed', {error: error.message || String(error), fingerprintSeed: fp.seed, signerTimezone: fp.timezone, signerChromeVersion: fp.chromeVersion});
    throw error;
  } finally {
    await signupTrace?.stop().catch(() => {});
    // Close the browser only on 'created'. Leave it open on every non-created
    // outcome so the operator can inspect what IG rendered.
    if (result.finalStage === 'created' && !result.keepBrowserOpen) {
      await context.close().catch(() => {});
    }
  }
}

async function captureCreatedSession(context, identity, completion, stage) {
  let storageState;
  if (identity.saveCookies !== false) {
    try {storageState = await context.storageState();} catch {}
  }
  const saved = await stage('created', {...completion, storageState});
  return identity.saveCookies !== false && (!storageState || saved?.cookiesSaved === false);
}

module.exports = {runSigner, humanUsername, humanFullName, signerIdentity, profileDir, captureCreatedSession};
