/* DOM-only driver: native fields and clicks, no private signup APIs or challenge solving. */
(function (root) {
  const visible = element => !!element && !element.disabled && element.getAttribute('aria-disabled') !== 'true' && element.getClientRects().length > 0;
  const label = element => [element.getAttribute('aria-label'), element.getAttribute('placeholder'), element.name, element.textContent,
    ...[...(element.labels || [])].map(node => node.textContent),
    ...(element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => element.ownerDocument.getElementById(id)?.textContent),
  ].filter(Boolean).join(' ').trim();
  const controls = document => [...document.querySelectorAll('input,select,[role="combobox"]')].filter(visible);
  function fill(element, value) {
    if (!element || element.value === value) return;
    const descriptor = Object.getOwnPropertyDescriptor(element.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value');
    descriptor.set.call(element, value);
    for (const type of ['input', 'change']) element.dispatchEvent(new Event(type, {bubbles: true}));
    element.dispatchEvent(new KeyboardEvent('keyup', {key: 'a', bubbles: true}));
    element.dispatchEvent(new FocusEvent('blur', {bubbles: true}));
  }
  function button(document, expression) {
    return [...document.querySelectorAll('button,[role="button"],input[type="submit"]')].find(element => visible(element) && expression.test(label(element)));
  }
  function choose(document, expression, target) {
    const control = controls(document).find(element => expression.test(label(element)));
    if (!control) return false;
    if (control.tagName === 'SELECT') {
      const option = [...control.options].find(option => String(option.value) === String(target) || option.textContent.trim().toLowerCase() === String(target).toLowerCase());
      if (!option) return false;
      fill(control, option.value); return control.value === option.value;
    }
    // Floating labels and selected values can be adjacent text nodes with no
    // whitespace ("MonthApril", "Day21"). Compare the value, not word boundaries.
    const selected = (control.textContent || '').replace(/\s+/g, ' ').trim()
      .replace(/^(?:select\s+)?(?:month|day|year)\s*/i, '').trim().toLowerCase();
    if (selected === String(target).toLowerCase()) {
      if (control.getAttribute('aria-expanded') === 'true') {control.click(); return false;}
      return true;
    }
    const option = [...document.querySelectorAll('[role="option"],[role="listbox"] [data-value]')]
      .find(element => visible(element) && (element.textContent.trim().toLowerCase() === String(target).toLowerCase() || element.getAttribute('data-value') === String(target)));
    // Instagram keeps all three lists mounted while closed. A hidden list must
    // not prevent opening the next birthday control.
    if (option) option.click(); else if (![...document.querySelectorAll('[role="listbox"]')].some(visible)) control.click();
    return false;
  }
  function create({document, identity, verified = false}) {
    let submitted = false, sentCode = '', submitAt = 0, profileAt = 0;
    return {step(code) {
      const text = document.body?.innerText || '';
      const location = document.location;
      if (/\/challenge\/|\/checkpoint\//.test(location.pathname) || /confirm you.re (?:a real person|human)|complete.*captcha|video selfie/i.test(text)) return {stage: 'challenge'};
      if (/enter.*(?:mobile|phone).*number|add.*phone number to continue/i.test(text)) return {stage: 'phone-required'};
      const fields = controls(document);
      const otp = fields.find(element => /confirmation code|security code|verification code/i.test(label(element)));
      if (otp) {
        if (code && code !== sentCode) {
          fill(otp, code);
          const next = button(document, /^continue$/i);
          if (next) return {stage: 'confirming', act: () => {next.click(); sentCode = code; verified = true;}};
        }
        return {stage: 'verification', poll: true};
      }
      const email = fields.find(element => /mobile number or email|email address/i.test(label(element)) || ['emailOrPhone', 'email'].includes(element.name) || element.type === 'email');
      if (email) {
        fill(email, identity.email);
        fill(fields.find(element => element.type === 'password'), identity.password);
        fill(fields.find(element => /full name/i.test(label(element)) || element.name === 'fullName'), identity.fullName);
        fill(fields.find(element => /username/i.test(label(element)) || element.name === 'username'), identity.username);
        const [year, month, day] = identity.birthDate.split('-').map(Number);
        const monthName = new Intl.DateTimeFormat('en', {month: 'long', timeZone: 'UTC'}).format(new Date(Date.UTC(year, month - 1, day)));
        const birthday = choose(document, /month/i, monthName) && choose(document, /day/i, day) && choose(document, /year/i, year);
        // Some legacy forms show birthday on a second page; never invent an accepted state.
        if (!birthday) return {stage: 'filling'};
        if (/username.*(?:isn.t available|not available|already|taken)|try another username/i.test(text)) return {stage: 'needs-action'};
        if (!identity.autoSubmit) return {stage: 'ready'};
        const submit = button(document, /^(submit|sign up)$/i);
        if (submit && !submitted) return {stage: 'submitted', act: () => {submit.click(); submitted = true; submitAt = Date.now();}};
        if (submitted && Date.now() - submitAt > 45000) return {stage: 'needs-action'};
        return {stage: 'submitted'};
      }
      const notNow = button(document, /^not now$/i);
      if (notNow && /notifications/i.test(text)) {notNow.click(); return {stage: 'checking-profile'};}
      const links = [...document.querySelectorAll('a[href]')];
      const own = links.find(link => {try {return new URL(link.href).pathname === '/' + identity.username + '/';} catch {return false;}});
      const edit = links.find(link => {try {return new URL(link.href).pathname === '/accounts/edit/';} catch {return false;}});
      if (verified && own && edit && location.pathname === '/' + identity.username + '/') return {stage: 'created', username: identity.username};
      if (verified && own && Date.now() - profileAt > 10000) {profileAt = Date.now(); own.click();}
      return {stage: 'checking-profile'};
    }};
  }
  root.InstagramSignupFlow = {create};
  if (typeof module !== 'undefined') module.exports = {create};
})(globalThis);
