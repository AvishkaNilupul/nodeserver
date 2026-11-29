(function (root) {
  function isVisible(element, document) {
    if (!element || !element.getClientRects().length) return false;
    for (let current = element; current?.nodeType === 1; current = current.parentElement) {
      if (current.hidden || current.getAttribute('aria-hidden') === 'true') return false;
      const style = document.defaultView?.getComputedStyle(current);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) return false;
    }
    return true;
  }

  function createCaptchaReadiness(document) {
    const loaded = new WeakSet();
    let promptRequiresCaptcha = null;
    function isCheckboxFrame(element) {
      if (element?.tagName !== 'IFRAME') return false;
      try {
        const url = new URL(element.src, document.location?.href);
        return (url.hostname === 'hcaptcha.com' || url.hostname.endsWith('.hcaptcha.com')) &&
          /(?:^|[&#])frame=checkbox(?:-invisible)?(?:&|$)/.test(url.hash);
      } catch {return false;}
    }
    // Register before Riot mounts its asynchronously loaded widget. A disabled
    // native button alone does not represent the widget's readiness.
    document.addEventListener('load', event => {
      if (isCheckboxFrame(event.target)) loaded.add(event.target);
    }, true);
    function ready() {
      let config;
      try {config = JSON.parse(document.getElementById('config')?.textContent || '{}');}
      catch {return false;}
      if (config.captcha?.enabled === false || promptRequiresCaptcha === false) return true;
      const frames = [...document.querySelectorAll('iframe')].filter(isCheckboxFrame);
      if (frames.length) return frames.every(frame => loaded.has(frame));
      // An enabled global flag waits for the actual signup prompt. That prompt
      // distinguishes an omitted widget from one still mounting.
      return config.captcha?.enabled !== true && promptRequiresCaptcha !== true;
    }
    function observePrompt(value) {
      if (typeof value?.captchaRequired === 'boolean') promptRequiresCaptcha = value.captchaRequired;
    }
    return {ready, observePrompt};
  }

  function create({document, autoSubmit = false, manualAgreements = false, captchaReady = () => true, now = Date.now, visible = element => isVisible(element, document)} = {}) {
    const query = selector => [...document.querySelectorAll(selector)].find(visible);
    const submissions = new Map();
    let readyKey = '', readyAt = 0, paused = false;
    let passwordInitialized = false, passwordReadyAt = null, passwordRecoveryUsed = false;

    function agreementControl() {
      const input = query('input#tos-checkbox, input[name="tou_agree"]');
      if (input) return {input, target: input};
      // Riot's visible label activates its opacity-zero native checkbox.
      // Only that exact associated label may activate the styled agreement;
      // hidden controls or hidden ancestors are still excluded.
      for (const checkbox of document.querySelectorAll('input#tos-checkbox')) {
        const style = document.defaultView?.getComputedStyle(checkbox);
        if (checkbox.disabled || checkbox.hidden || checkbox.getAttribute('aria-hidden') === 'true' ||
            !checkbox.getClientRects().length || !style || Number(style.opacity) !== 0 ||
            style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) ||
            !checkbox.parentElement || !visible(checkbox.parentElement)) continue;
        const label = [...document.querySelectorAll('label[for="tos-checkbox"]')].find(element =>
          element.control === checkbox && visible(element));
        if (label) return {input: checkbox, target: label};
      }
      return null;
    }

    function set(element, value) {
      if (!element || element.value === value) return;
      element.focus?.();
      const prototype = element.tagName === 'SELECT' ? root.HTMLSelectElement?.prototype : root.HTMLInputElement?.prototype;
      const setter = prototype && Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) setter.call(element, value);
      else element.value = value;
      const EventClass = document.defaultView?.Event || root.Event;
      element.dispatchEvent(new EventClass('input', {bubbles: true}));
      element.dispatchEvent(new EventClass('change', {bubbles: true}));
    }

    function click(element) {
      element.scrollIntoView?.({block: 'center'});
      element.focus?.();
      element.click();
    }

    function step(identity, code) {
      const cookieReject = [...document.querySelectorAll('button')].find(element =>
        visible(element) && element.textContent?.trim() === 'Reject All');
      const cookieClose = cookieReject || query('button[aria-label="Close this consent banner"]');
      if (cookieClose) {
        click(cookieClose);
        return {stage: 'challenge'};
      }
      // Challenges remain available for a direct browser action.
      if (query('iframe[title="Main content of the hCaptcha challenge"], iframe[src*="frame=challenge"], iframe[src*="arkoselabs.com"]')) return {stage: 'challenge'};
      const email = query('input[name="email_address"]');
      const username = query('input[name="username"]');
      const password = query('input[name="password"]');
      const confirm = query('input[name="password-confirm"]');
      const date = query('[data-testid="riot-signup-birthdate"], [data-testid="input-birthday"]');
      // Riot's current DateField puts its test ID on each input, with a
      // day/month/year suffix, rather than on a containing element.
      const dateFields = [...document.querySelectorAll('input[name="birth_date_day"], input[name="birth_date_month"], input[name="birth_date_year"], input[data-testid="riot-signup-birthdate-day"], input[data-testid="riot-signup-birthdate-month"], input[data-testid="riot-signup-birthdate-year"], input[data-testid="input-birthday-day"], input[data-testid="input-birthday-month"], input[data-testid="input-birthday-year"]')].filter(visible);
      const agreement = agreementControl();
      const terms = query('[data-testid="btn-accept-tos"], input#tos-checkbox, input[name="tou_agree"]') || agreement?.target;
      const otp = query('[data-testid="otp-input"], [data-testid="verification-input"], input[autocomplete="one-time-code"]');
      let stage, ready = true;

      if (email) {
        stage = 'email';
        set(email, identity.email);
      } else if (dateFields.length || date) {
        stage = 'birthdate';
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(identity.birthDate || '');
        const values = match ? {year: match[1], month: match[2], day: match[3]} : {};
        const fields = dateFields.length ? dateFields : [...date.querySelectorAll('input')].filter(visible);
        const recognized = new Set();
        fields[0]?.focus();
        ready = fields.length === 3;
        for (const field of fields) {
          const name = field.name || field.getAttribute('name') || '';
          const testId = field.dataset?.testid || field.getAttribute('data-testid') || '';
          const part = /^birth_date_(day|month|year)$/.exec(name)?.[1] ||
            /^(?:riot-signup-birthdate|input-birthday)-(day|month|year)$/.exec(testId)?.[1] ||
            (!dateFields.length && {YYYY: 'year', MM: 'month', DD: 'day'}[(field.placeholder || '').toUpperCase()]);
          if (!values[part] || recognized.has(part)) ready = false;
          else {
            recognized.add(part);
            set(field, values[part]);
          }
        }
        ready = ready && recognized.size === 3;
      } else if (username && !password) {
        stage = 'username';
        set(username, identity.username);
      } else if (password) {
        stage = 'password';
        if (username) set(username, identity.username);
        const passwordChanged = password.value !== identity.password;
        set(password, identity.password);
        // Give Riot's dependent account state a tick to commit before filling
        // confirmation. Its strength validator also loads asynchronously.
        if (!passwordInitialized || passwordChanged) {
          passwordInitialized = true;
          ready = false;
        } else {
          if (confirm) set(confirm, identity.password);
          ready = !!confirm && password.value === identity.password && confirm.value === identity.password;
        }
        if (!ready) passwordReadyAt = null;
      } else if (terms) {
        stage = 'terms';
      } else if (otp) {
        stage = 'verification';
        if (!/^\d{6}$/.test(code || '')) return {stage};
        const fields = otp.tagName === 'INPUT' ? [otp] : [...otp.querySelectorAll('input')].filter(visible);
        if (fields.length === 6) fields.forEach((element, index) => set(element, code[index]));
        else if (fields.length === 1) set(fields[0], code);
        else return {stage};
      } else return {stage: 'challenge'};
      if (stage !== 'password') passwordReadyAt = null;

      for (const optional of document.querySelectorAll('input#newsletter, input[name="newsletter"], input[name="third_party_opt_in"]')) {
        if (optional.checked) optional.click();
      }
      if (!autoSubmit) return {stage};
      if (stage === 'terms' && manualAgreements) return {stage};
      if (['email', 'password', 'terms'].includes(stage) && !captchaReady()) return {stage};
      // A new mail code may be tried once even after the previous code failed.
      // Other rejected steps remain manual until the saved signup is resumed.
      if (paused && stage !== 'verification') return {stage: 'needs-action'};
      const key = stage === 'verification' ? stage + ':' + code : stage;
      const prior = submissions.get(key);
      const error = query('[role="alert"], [data-testid="error-text"]');
      if (submissions.has(key)) {
        if (error?.textContent?.trim()) {
          paused = true;
          return {stage: 'failed', pollVerification: stage === 'verification'};
        }
        return {stage: now() - prior > 15000 ? 'needs-action' : 'submitted', pollVerification: stage === 'verification'};
      }
      if (error?.textContent?.trim() && stage !== 'verification') {
        paused = true;
        return {stage: 'failed'};
      }
      if (stage === 'terms') {
        const area = document.querySelector('#tos-scrollable-area');
        if (area && area.scrollTop + area.clientHeight < area.scrollHeight - 30) {
          area.scrollTop = area.scrollHeight;
          area.dispatchEvent(new (document.defaultView?.Event || root.Event)('scroll', {bubbles: true}));
          return {stage};
        }
      }
      if (agreement && !agreement.input.checked && !agreement.input.disabled) click(agreement.target);
      const button = query('[data-testid="btn-accept-tos"], [data-testid="btn-signup-submit"], [data-testid="btn-otp-submit"]');
      if (stage === 'password' && ready) {
        if (passwordReadyAt === null) passwordReadyAt = now();
        if (!passwordRecoveryUsed && button && (button.disabled || button.getAttribute('aria-disabled') === 'true') &&
            now() - passwordReadyAt >= 8000) {
          // An early strength check can cache TooWeak before Riot's scorer
          // loads. One normal confirmation change revalidates the same saved
          // password; the next tick refills it and still waits for an enabled
          // native button. Never repeat this recovery or change the password.
          passwordRecoveryUsed = true;
          passwordReadyAt = null;
          readyKey = '';
          set(confirm, '');
          return {stage};
        }
      }
      if (key !== readyKey) {
        readyKey = key;
        readyAt = now();
      }
      if (!ready || !button || button.disabled || button.getAttribute('aria-disabled') === 'true' || now() - readyAt < 1200) return {stage};
      submissions.set(key, now());
      click(button);
      return {stage};
    }

    return {step, set, pause: () => {paused = true;}};
  }
  if (typeof module === 'object' && module.exports) module.exports = {create, isVisible, createCaptchaReadiness};
  else root.LeagueSignupFlow = {create, createCaptchaReadiness};
})(globalThis);
