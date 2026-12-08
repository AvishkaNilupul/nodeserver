const fs = require('fs');
const path = require('path');
const {prepareAccountProxy}=require('./proxy.cjs');
const {installTrace} = require('./diagnostics.cjs');
const {validateProfilePatch, bioField} = require('./profile.cjs');
const {waitForMutation}=require('./mutation.cjs');

class ActionError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new ActionError(code, message, status); };
function postUrl(value) {
  let u;
  try { u = new URL(value); } catch { fail('INVALID_POST', 'Use an Instagram post URL', 400); }
  const match = u.pathname.match(/^\/(?:[A-Za-z0-9_.]{1,30}\/)?(p|reel)\/([A-Za-z0-9_-]+)\/?$/);
  if (u.protocol !== 'https:' || u.hostname !== 'www.instagram.com' || u.port || u.username || u.password || !match)
    fail('INVALID_POST', 'Use an Instagram post URL', 400);
  return u.origin + '/' + match[1] + '/' + match[2] + '/';
}
async function profilePostUrls(page) {
  const links = await page.locator('a[href*="/p/"]').evaluateAll(anchors => anchors.map(e => e.getAttribute('href')));
  return [...new Set(links.map(href => {try {return postUrl(new URL(href, 'https://www.instagram.com').href);} catch {return null;}}).filter(Boolean))];
}
async function waitForNewProfilePost(page, previousPosts, {attempts = 40, interval = 500} = {}) {
  const previous = new Set(previousPosts);
  for (let i = 0; i < attempts; i++) {
    const url = (await profilePostUrls(page)).find(href => !previous.has(href));
    if (url) return url;
    if (i + 1 < attempts) await page.waitForTimeout(interval);
  }
  fail('RESULT_UNCERTAIN', 'Share was submitted but a new own-profile post is not yet visible; inspect before retrying.');
}
function username(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.]{1,30}$/.test(value)) fail('INVALID_USERNAME', 'Invalid Instagram username', 400);
  return value;
}
class Browser {
  constructor({account, dataDir, prepare = null, now = Date.now, browserIdentity = null, apiPort = 4115}) {
    this.account = account; this.dataDir = dataDir; this.prepare = prepare || (country=>prepareAccountProxy(country,dataDir));
    this.context = null; this.page = null; this.state = 'closed'; this.identity = null;
    this.now = now; this.connectionExpiresAt = null; this.trace = null;
    this.browserIdentity = browserIdentity; this.apiPort = apiPort; this.verifiedAt = null;
  }
  async open() {
    if (this.context) return;
    this.state = 'opening';
    const country = this.account.requestedCountry || this.account.creationLocation?.country || 'US';
    let proxy;
    try {proxy=await this.prepare(country);} catch {
      this.state='connection-unavailable'; this.identity=null;
      fail('PROXY_UNAVAILABLE','Could not prepare a verified country-matched proxy; check the saved proxy settings',503);
    }
    this.connectionExpiresAt = proxy.expiresAt;
    const {chromium} = require('../instagram-signup/node_modules/rebrowser-playwright');
    const directory = path.join(this.dataDir, 'browser');
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    const saved = require('./session.cjs').readSession(this.dataDir, this.account);
    const fp = this.browserIdentity;
    this.context = await chromium.launchPersistentContext(directory, {
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless: false, viewport: fp?.viewport || {width: 1280, height: 900}, locale: fp?.locale || 'en-US',
      timezoneId: fp?.timezone || (country === 'SG' ? 'Asia/Singapore' : 'America/New_York'),
      ...(fp ? {userAgent: fp.userAgent, screen: {width: fp.screen.width, height: fp.screen.height},
        deviceScaleFactor: fp.screen.pixelRatio, colorScheme: fp.prefersColorScheme || 'light',
        extraHTTPHeaders: {'Accept-Language': fp.languages.join(','), 'sec-ch-ua': fp.secChUa,
          'sec-ch-ua-mobile': fp.secChUaMobile, 'sec-ch-ua-platform': fp.secChUaPlatform}} : {}),
      acceptDownloads: false,
      proxy: {server: `${proxy.scheme}://${proxy.host}:${proxy.port}`, username: proxy.username, password: proxy.password},
      args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    });
    if (saved && !(await this.context.cookies('https://www.instagram.com')).some(c => c.name === 'sessionid' && c.value))
      await this.context.addCookies(saved.storageState.cookies.filter(c => c.expires <= 0 || c.expires * 1000 > Date.now()));
    if (fp) await this.context.addInitScript(require('../instagram-signup/fingerprint.cjs').initScript(fp));
    this.context.on('close', () => { this.trace?.stop(); this.trace = null; this.context = null; this.page = null; this.state = 'closed'; this.identity = null; this.connectionExpiresAt = null; });
    this.page = this.context.pages()[0] || await this.context.newPage();
    this.page.setDefaultTimeout(15000);
    this.trace = installTrace(this.page, this.dataDir);
    const probe = await this.context.newPage();
    try {
      await probe.goto('https://ipwho.is/', {waitUntil: 'domcontentloaded', timeout: 45000});
      const observed = JSON.parse(await probe.locator('body').innerText());
      if (!observed.success || observed.country_code !== country || observed.ip !== proxy.location.ip)
        fail('PROXY_MISMATCH', 'Browser exit did not match the verified account-country proxy');
      fs.writeFileSync(path.join(this.dataDir, 'connection-check.json'), JSON.stringify({country, browserCountry: observed.country_code,
        backendBrowserExitMatch: true, configurationSource:proxy.configurationSource||'injected', observedAt: new Date().toISOString(), expiresAt: proxy.expiresAt}), {mode: 0o600});
    } catch (error) {
      await this.context.close(); throw error;
    } finally {await probe.close().catch(() => {});}
    this.state = 'opened';
  }
  async dismiss() {
    for (const label of [/^Decline optional cookies$/i, /^Only allow essential cookies$/i, /^Not now$/i]) {
      const button = this.page.getByRole('button', {name: label}).first();
      if (await button.isVisible().catch(() => false)) await button.click();
    }
  }
  async check() {
    if (this.connectionExpiresAt && this.now() >= Date.parse(this.connectionExpiresAt)) {
      this.state = 'connection-expired'; this.identity = null;
      fail('CONNECTION_EXPIRED', 'The verified proxy window expired. Close and reopen the test browser before another login or action.');
    }
    const text = await this.page.locator('body').innerText();
    if (/\/challenge\/|\/checkpoint\/|\/accounts\/suspended|\/auth_platform\/(?:recaptcha|code|challenge)\//.test(this.page.url()) ||
      /confirm you.?re human|confirm your identity|enter (?:the |a )?(?:security|confirmation) code|two.factor authentication|enter your mobile number/i.test(text)) {
      this.state = 'needs-action'; this.identity = null;
      fail('NEEDS_ACTION', 'Instagram requires a check in the open test browser');
    }
  }
  async profileProof() {
    await this.check();
    const p = new URL(this.page.url()).pathname.replace(/\/$/, '').toLowerCase();
    const edit = this.page.getByRole('link', {name: /^Edit profile$/i}).or(this.page.getByRole('button', {name: /^Edit profile$/i}));
    await edit.first().waitFor({state: 'visible', timeout: 5000}).catch(() => {});
    if (p !== '/' + this.account.username.toLowerCase() || !await edit.first().isVisible().catch(() => false)) {
      this.state = 'unverified'; this.identity = null;
      fail('IDENTITY_UNVERIFIED', 'The expected signed-in own profile has not been verified');
    }
    this.identity = this.account.username; this.state = 'ready';
    this.verifiedAt = new Date().toISOString();
    await require('./session.cjs').saveSession(this);
    return {username: this.identity, source: 'matching-own-profile-edit-control', observedAt: new Date().toISOString()};
  }
  async login() {
    if (this.context) await this.check();
    await this.open();
    await this.page.goto(`https://www.instagram.com/${this.account.username}/`, {waitUntil: 'domcontentloaded', timeout: 60000});
    await this.dismiss();
    try {return await this.profileProof();} catch (error) {if (error.code !== 'IDENTITY_UNVERIFIED') throw error;}
    await this.page.goto('https://www.instagram.com/accounts/login/', {waitUntil: 'domcontentloaded', timeout: 60000});
    await this.dismiss(); await this.check();
    const user = this.page.getByRole('textbox', {name: /Mobile number, username or email/i}).or(this.page.locator('input[name="username"], input[autocomplete="username"]')).first();
    await user.waitFor({state: 'visible', timeout: 30000});
    await user.fill(this.account.username);
    await this.page.locator('input[type="password"]').fill(this.account.password);
    const loginResponses = [];
    const observe = async response => {
      if (!/login/i.test(response.url()) || response.request().method() !== 'POST') return;
      try {
        const data = await response.json();
        loginResponses.push({httpStatus: response.status(), status: data.status, authenticated: data.authenticated,
          user: data.user, message: typeof data.message === 'string' ? data.message.slice(0, 300) : undefined,
          errorType: data.error_type, twoFactorRequired: data.two_factor_required, checkpointRequired: !!data.checkpoint_url});
      } catch {}
    };
    this.page.on('response', observe);
    await this.page.getByRole('button', {name: /^Log in$/i}).click();
    this.state = 'logging-in';
    try {for (let i = 0; i < 45; i++) {
      await this.page.waitForTimeout(1000); await this.check(); await this.dismiss();
      if ((await this.context.cookies('https://www.instagram.com')).some(c => c.name === 'sessionid' && c.value)) break;
      if (i % 5 === 0) await this.diagnostic();
      const text = await this.page.locator('body').innerText();
      if (/password was incorrect|incorrect password|couldn.t log you in|sorry, there was a problem/i.test(text)) {
        this.state = 'login-rejected'; fail('LOGIN_REJECTED', 'Instagram rejected this login');
      }
    }} finally {
      this.page.off('response', observe);
      fs.writeFileSync(path.join(this.dataDir, 'login-result.json'), JSON.stringify(loginResponses, null, 2), {mode: 0o600});
    }
    if (!(await this.context.cookies('https://www.instagram.com')).some(c => c.name === 'sessionid' && c.value)) {
      this.state = 'login-unconfirmed'; fail('LOGIN_UNCONFIRMED', 'Login did not establish a signed-in session; inspect the open login page');
    }
    await this.page.goto(`https://www.instagram.com/${this.account.username}/`, {waitUntil: 'domcontentloaded', timeout: 60000});
    await this.page.waitForTimeout(2500); await this.dismiss();
    return this.profileProof();
  }
  async verify() {
    if (!this.page) fail('LOGIN_REQUIRED', 'Log in first');
    await this.check();
    await this.page.goto(`https://www.instagram.com/${this.account.username}/`, {waitUntil: 'domcontentloaded', timeout: 60000});
    await this.page.waitForTimeout(1500); await this.dismiss(); return this.profileProof();
  }
  async ready() { await this.verify(); }
  async profile() {
    await this.ready();
    await this.page.goto('https://www.instagram.com/accounts/edit/', {waitUntil: 'commit', timeout: 60000});
    await this.check();
    const field = await bioField(this.page);
    const website = this.page.getByRole('textbox', {name: /^Website$/i});
    return {username: this.account.username, bio: await field.inputValue(), editableFields: ['bio'],
      websiteEditable: await website.isEnabled().catch(() => false),
      profilePhotoControlAvailable: await this.page.getByRole('button', {name: /^Change photo$/i}).isVisible().catch(() => false),
      profilePhoto: {present: !(await require('./photo.cjs').editorPhoto(this)).isDefault},
      websiteReason: 'Instagram desktop editor requires the mobile app for link changes',
      displayNameEndpointAvailable: true, displayNameReason: 'Managed through the separate name endpoint in Meta Account; twice within 14 days'};
  }
  async name() {return require('./name.cjs').readName(this);}
  async updateName(input,submitted) {return require('./name.cjs').updateName(this,input,submitted);}
  async updatePhoto(file, submitted) {return require('./photo.cjs').updatePhoto(this,file,submitted);}
  async removePhoto(submitted) {return require('./photo.cjs').removePhoto(this,submitted);}
  async updateProfile(input, submitted = () => {}) {
    const patch = validateProfilePatch(input);
    const before = await this.profile();
    if (before.bio === patch.bio) return {username: this.account.username, bio: patch.bio, changed: false, verified: true};
    const field = await bioField(this.page);
    await field.fill(patch.bio);
    const submit = this.page.getByRole('button', {name: /^Submit$/i});
    await submit.waitFor({state: 'visible'});
    submitted();
    await submit.click();
    // A filled textarea is not saved-profile evidence. Wait for the save notice
    // when present, then load a fresh document and read its persisted value.
    await this.page.getByText(/profile saved|profile updated|changes saved/i).first()
      .waitFor({state: 'visible', timeout: 15000}).catch(() => {});
    await this.check();
    await this.page.reload({waitUntil: 'commit', timeout: 60000});
    const persisted = await bioField(this.page);
    await this.check();
    if (await persisted.inputValue() !== patch.bio)
      fail('RESULT_UNCERTAIN', 'Bio was submitted but the reloaded editor does not confirm it; inspect before retrying.');
    return {username: this.account.username, bio: patch.bio, changed: true, verified: true};
  }
  async likeLatest(target, submitted = () => {}) {
    target = username(target);
    await this.ready();
    await this.page.goto(`https://www.instagram.com/${target}/`, {waitUntil: 'commit', timeout: 60000});
    await this.page.getByRole('main').waitFor({state: 'visible', timeout: 30000});
    await this.check();
    if (new URL(this.page.url()).pathname.replace(/\/$/, '').toLowerCase() !== '/' + target.toLowerCase())
      fail('PROFILE_UNAVAILABLE', 'The requested profile did not open');
    const grid = this.page.getByRole('main').locator('a[href*="/p/"]');
    await grid.first().waitFor({state: 'visible', timeout: 20000}).catch(() => {});
    await this.check();
    const links = await grid.evaluateAll(anchors => anchors.filter(e => e.getClientRects().length).map(e => e.getAttribute('href')));
    const candidates = [...new Set(links.map(href => {
      try {return postUrl(new URL(href, 'https://www.instagram.com').href);} catch {return null;}
    }).filter(Boolean))].slice(0, 12);
    if (!candidates.length) fail('NO_ACCESSIBLE_POSTS', 'No accessible photo posts in this profile; it may be private, empty or unavailable');
    const dated = [];
    for (const url of candidates) {
      await this.page.goto(url.replace('/p/', '/' + target + '/p/'), {waitUntil: 'commit', timeout: 60000});
      await this.check();
      const article = this.page.locator('article').first();
      const root = await article.count() ? article : this.page.getByRole('main');
      await root.getByRole('link', {name: target, exact: true}).first().waitFor({state: 'visible', timeout: 15000});
      const time = root.locator('time[datetime]').first();
      await time.waitFor({state: 'visible', timeout: 15000});
      const publishedAt = await time.getAttribute('datetime');
      if (!Number.isFinite(Date.parse(publishedAt))) fail('POST_DATE_UNVERIFIED', 'Cannot determine which visible post is newest');
      dated.push({url, publishedAt});
    }
    dated.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
    const chosen = dated[0];
    const result = await this.like(chosen.url, true, () => submitted({username: target, url: chosen.url}));
    return {...result, username: target, publishedAt: chosen.publishedAt,
      selection: 'newest-visible-photo-post', inspected: dated.length};
  }
  async postLikeControl(label) {
    // Comment hearts can precede the post heart in DOM order. Anchor to the
    // post action bar containing Comment and Share rather than the whole page.
    const comment = this.page.getByRole('main').locator('svg[aria-label="Comment"]');
    await comment.waitFor({state: 'visible', timeout: 30000});
    const bar = comment.locator('xpath=ancestor::*[.//*[local-name()="svg" and (@aria-label="Like" or @aria-label="Unlike")] and .//*[local-name()="svg" and @aria-label="Share"]][1]');
    const control = bar.locator(`svg[aria-label="${label}"]`);
    if (await bar.count() !== 1 || await control.count() > 1)
      fail('POST_CONTROL_AMBIGUOUS', 'Cannot identify a unique post like control');
    return control;
  }
  async like(url, enabled = true, submitted = () => {}) {
    url = postUrl(url);
    await this.ready(); await this.page.goto(url, {waitUntil: 'domcontentloaded', timeout: 60000});
    await this.check();
    const wanted = enabled ? 'Unlike' : 'Like', opposite = enabled ? 'Like' : 'Unlike';
    const desired = await this.postLikeControl(wanted);
    const changed = !await desired.isVisible().catch(() => false);
    if (changed) {
      const control = await this.postLikeControl(opposite);
      await control.waitFor({state: 'visible'});
      const confirmed=waitForMutation(this.page,enabled?'like':'unlike');
      submitted();
      await control.locator('xpath=ancestor::*[@role="button" or self::button][1]').click();
      await confirmed;
      await (await this.postLikeControl(wanted)).waitFor({state: 'visible'});
    }
    await this.check();
    await this.page.reload({waitUntil: 'domcontentloaded', timeout: 60000});
    await this.check();
    await (await this.postLikeControl(wanted)).waitFor({state: 'visible', timeout: 15000});
    return {liked: enabled, changed, url, verified: true};
  }
  async follow(target, enabled = true, submitted = () => {}) {
    username(target); if (target.toLowerCase() === this.account.username.toLowerCase()) fail('SELF_FOLLOW', 'Cannot follow the signed-in account', 400);
    return require('./follow.cjs').follow(this,target,enabled,submitted);
  }
  async comment(url, text, submitted) {
    if (typeof text !== 'string' || !text.trim() || text.length > 2200) fail('INVALID_COMMENT', 'Comment must contain 1–2200 characters', 400);
    await this.ready(); await this.page.goto(postUrl(url), {waitUntil: 'domcontentloaded', timeout: 60000});
    await this.page.waitForTimeout(2000); await this.check();
    const field = this.page.getByPlaceholder(/Add a comment/i).first();
    await field.fill(text);
    const confirmed=waitForMutation(this.page,'comment');
    submitted();
    await field.press('Enter');
    await confirmed;
    await this.page.waitForTimeout(2500); await this.check();
    await this.page.reload({waitUntil:'domcontentloaded',timeout:60000});
    await this.check();
    await this.page.getByText(text,{exact:true}).first().waitFor({state:'visible',timeout:30000}).catch(()=>{});
    const visible = await this.page.getByText(text, {exact: true}).first().isVisible().catch(() => false);
    if (!visible) fail('RESULT_UNCERTAIN', 'Comment was submitted; visibility is unconfirmed. Inspect the post before retrying.');
    return {url: postUrl(url), text, verified: true};
  }
  async upload(file, caption, submitted) {
    await this.ready();
    if (!/\b0\s+posts?\b/i.test(await this.page.locator('body').innerText()))
      await this.page.locator('a[href*="/p/"]').first().waitFor({state: 'attached', timeout: 15000});
    const previousPosts = new Set(await profilePostUrls(this.page));
    const create = this.page.getByRole('link', {name: /^Create$/i}).or(this.page.getByRole('button', {name: /^Create$/i}));
    if (await create.first().isVisible().catch(() => false)) await create.first().click();
    else await this.page.locator('svg[aria-label="New post"], svg[aria-label="Create"]').first().click();
    const post = this.page.getByRole('link', {name: /^Post$/i}).or(this.page.getByRole('button', {name: /^Post$/i}));
    if (await post.first().isVisible().catch(() => false)) await post.first().click();
    await this.page.locator('input[type="file"]').first().setInputFiles(file);
    for (let i = 0; i < 2; i++) {
      await this.page.getByRole('button', {name: /^Next$/i}).or(this.page.getByRole('link', {name: /^Next$/i})).first().click();
      await this.page.waitForTimeout(1200);
    }
    if (caption) await this.page.locator('[contenteditable="true"][role="textbox"], textarea[aria-label*="caption" i]').first().fill(caption);
    submitted();
    await this.page.getByRole('button', {name: /^Share$/i}).or(this.page.getByRole('link', {name: /^Share$/i})).first().click();
    await Promise.race([
      this.page.getByText(/Your post has been shared/i).first().waitFor({state: 'visible', timeout: 60000}),
      this.page.waitForURL(url => url.hostname === 'www.instagram.com' && url.pathname === '/', {timeout: 60000}),
    ]);
    await this.dismiss();
    return this.confirmUpload([...previousPosts], caption);
  }
  async confirmUpload(previousPosts, caption) {
    await this.verify();
    const url = await waitForNewProfilePost(this.page, previousPosts);
    const navigationUrl = url.replace('/p/', '/' + this.account.username + '/p/');
    await this.page.goto(navigationUrl, {waitUntil: 'commit', timeout: 30000});
    await this.check();
    if (caption) await this.page.getByText(caption, {exact: true}).first().waitFor({state: 'visible', timeout: 30000});
    return {shared: true, url, caption, verified: true};
  }
  async diagnostic() {
    if (!this.page) return {state: this.state};
    const health = this.trace ? await this.trace.snapshot(this.context) : null;
    const directory = path.join(this.dataDir, 'diagnostic'); fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    await this.page.screenshot({path: path.join(directory, 'latest.png')});
    fs.chmodSync(path.join(directory, 'latest.png'), 0o600);
    const details = {state: this.state, url: this.page.url(), body: await this.page.locator('body').innerText(),
      inputs: await this.page.locator('input').evaluateAll(inputs => inputs.map(e => ({type: e.type, name: e.name, autocomplete: e.autocomplete, placeholder: e.placeholder, label: e.getAttribute('aria-label')})))};
    fs.writeFileSync(path.join(directory, 'latest.json'), JSON.stringify(details, null, 2), {mode: 0o600});
    const location = new URL(this.page.url());
    return {state: this.state, url: location.origin + location.pathname, screenshot: path.join(directory, 'latest.png'), health};
  }
  async close() {
    if (this.context && this.state === 'ready' && this.identity === this.account.username) await require('./session.cjs').saveSession(this);
    if (this.context) await this.context.close();
  }
}
module.exports = {Browser, ActionError, postUrl, username, profilePostUrls, waitForNewProfilePost};
