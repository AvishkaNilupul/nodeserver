const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs"),
  path = require("node:path");
const ROOT = path.join(__dirname, "../extension/nexon-studio");
test("manual reCAPTCHA blocks form interaction and reports the pause once", async () => {
  let tick,
    events = [],
    writes = 0;
  const frame = {
    src: "https://www.google.com/recaptcha/enterprise/anchor",
    getBoundingClientRect: () => ({ width: 302, height: 78 }),
    getClientRects: () => [1],
  };
  const context = {
    window: {},
    location: {
      origin: "https://www.nexon.com",
      pathname: "/account/en/create",
    },
    document: {
      body: { innerText: "Enter your country and date of birth" },
      querySelectorAll: (selector) => (selector === "iframe" ? [frame] : []),
      querySelector: () => null,
    },
    chrome: {
      runtime: {
        sendMessage: async (m) => {
          if (m.type === "context")
            return { ok: true, job: {}, flags: {}, phase: "signup" };
          events.push(m);
          return { ok: true };
        },
      },
    },
    getComputedStyle: () => ({ visibility: "visible" }),
    HTMLInputElement: { prototype: {} },
    setInterval: (fn) => {
      tick = fn;
    },
    setTimeout,
    Date,
    Event: class {},
    FocusEvent: class {},
    MouseEvent: class {
      constructor(type) {
        this.type = type;
      }
    },
  };
  context.window.top = context.window;
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, "driver.js"), "utf8"),
    context,
  );
  await new Promise((r) => setImmediate(r));
  await tick();
  assert.equal(
    events.filter((e) => e.type === "event" && e.event === "challenge").length,
    1,
  );
  assert.equal(writes, 0);
  assert.ok(!events.some((e) => e.type === "once"));
});
test("background rejects unowned windows and refuses startup without private access before fetching credentials", async () => {
  let listener,
    calls = 0;
  const context = {
    URL,
    chrome: {
      storage: {
        session: {
          get: async () => ({
            run: {
              windowId: 5,
              siteTabId: 1,
              jobId: "000000000000000000000001",
            },
          }),
          set: async () => {},
        },
      },
      runtime: { onMessage: { addListener: (fn) => (listener = fn) } },
      windows: { onRemoved: { addListener: () => {} } },
      extension: { isAllowedIncognitoAccess: async () => false },
      tabs: {
        sendMessage: async () => {
          calls++;
        },
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, "background.js"), "utf8"),
    context,
  );
  const send = (m, s) => new Promise((r) => listener(m, s, r));
  assert.equal(
    (
      await send(
        { type: "context" },
        {
          url: "https://www.nexon.com/account/en/create",
          frameId: 0,
          tab: { windowId: 99 },
        },
      )
    ).ok,
    false,
  );
  const r = await send(
    { type: "start", jobId: "000000000000000000000001" },
    {
      url: "https://redeemhub.lets.game/nexon.html",
      frameId: 0,
      tab: { id: 1 },
    },
  );
  assert.equal(r.ok, false);
  assert.match(r.message, /Incognito/);
  assert.equal(calls, 1); // only safe status reporting, no bootstrap
});
test("helper requests no cookies, broad host access, or solver permissions", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, "manifest.json")),
  );
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts[1].all_frames, false);
});
test("driver completes the observed signup, auto-submitted code and fresh login flow without recreating the account", async () => {
  let stage = "country",
    tick,
    events = [],
    clicks = [],
    phase = "signup",
    flags = {};
  const job = {
    email: "fixture@outlook.com",
    password: "fixture-password",
    fullName: "Test Person",
    dateOfBirth: "1996-04-17",
    country: "US",
    acceptTerms: true,
    emailVerified: false,
    nexonTag: "",
  };
  const location = {
    origin: "https://www.nexon.com",
    pathname: "/account/en/create",
  };
  function el(text = "", click = () => {}) {
    return {
      textContent: text,
      childElementCount: 0,
      getClientRects: () => [1],
      click,
      dispatchEvent: (event) => {
        if (event.type === "mousedown") clicks.push("mousedown:" + text);
      },
      value: "",
    };
  }
  class Input {}
  Object.defineProperty(Input.prototype, "value", {
    set(v) {
      this._value = v;
      if (this.code) {
        stage = "verified";
        location.pathname = "/account/en/login/verify-complete";
      }
    },
    get() {
      return this._value;
    },
  });
  const input = (code) => {
    const e = new Input();
    Object.assign(e, {
      getClientRects: () => [1],
      dispatchEvent: () => {},
      code,
    });
    return e;
  };
  const email = input(false),
    password = input(false),
    name = input(false),
    code = input(true),
    terms = {
      checked: false,
      click() {
        this.checked = true;
      },
    },
    optional = { checked: false };
  const body = () =>
    ({
      country: "Enter your country and date of birth",
      form: "Create Your Nexon Account",
      code: "Verify Your Account",
      verified: "Successfully verified",
      overview: "Account Settings\nAccount\nVerified\nfixtureTag#1234",
      email: "Log in to Your Nexon Account",
      password: "Log in to Your Nexon Account",
    })[stage] || "";
  const doc = {
    body: {
      get innerText() {
        return body();
      },
    },
    querySelectorAll(selector) {
      if (selector === "iframe") return [];
      if (selector === "h5" && stage === "verified")
        return [el(job.email), el("fixtureTag#1234")];
      if (selector === "a,span,div")
        return [
          "Select your country",
          "United States",
          "Month",
          "4",
          "Day",
          "17",
          "Year",
          "1996",
          "fixtureTag#1234",
        ].map((t) => {
          const leaf = el(t, () => clicks.push(t));
          if (["Select your country", "Month", "Day", "Year"].includes(t)) {
            leaf.click = () => {
              throw Error("Dropdown label is not the toggle");
            };
            leaf.closest = () => el("toggle", () => clicks.push("toggle"));
          }
          return leaf;
        });
      if (selector === "a" && stage === "overview")
        return [
          {
            ...el("Logout", () => {
              clicks.push("Logout");
              stage = "email";
              location.pathname = "/account/en/login";
            }),
            href: "https://www.nexon.com/account/logout",
          },
        ];
      if (selector === "button") {
        const label = {
          country: "Continue",
          form: "Create Your Account",
          verified: "Continue",
          email: "Continue",
          password: "Log In",
        }[stage];
        if (!label) return [];
        return [
          el(label, () => {
            clicks.push(label);
            if (stage === "country") stage = "form";
            else if (stage === "form") {
              stage = "code";
              location.pathname = "/account/en/login/verify-account";
            } else if (stage === "verified") {
              stage = "overview";
              location.pathname = "/account/en/setting/account-overview";
            } else if (stage === "email") stage = "password";
            else if (stage === "password") {
              stage = "overview";
              location.pathname = "/account/en/setting/account-overview";
            }
          }),
        ];
      }
      return [];
    },
    querySelector(selector) {
      if (stage === "form")
        return (
          {
            "#email": email,
            "#password": password,
            "#fullname": name,
            "#agreeTou": terms,
            "#newsletter-opt-in": optional,
          }[selector] || null
        );
      if (stage === "code" && selector === "input:not([type=hidden])")
        return code;
      if (stage === "email" && selector.startsWith("input[type=email]"))
        return email;
      if (stage === "password" && selector === "input[type=password]")
        return password;
      return null;
    },
  };
  const context = {
    window: {},
    document: doc,
    location,
    HTMLInputElement: Input,
    Event: class {},
    FocusEvent: class {},
    MouseEvent: class {
      constructor(type) {
        this.type = type;
      }
    },
    getComputedStyle: () => ({ visibility: "visible" }),
    setInterval: (fn) => (tick = fn),
    setTimeout: (fn) => setImmediate(fn),
    Date,
    chrome: {
      runtime: {
        sendMessage: async (m) => {
          if (m.type === "context")
            return {
              ok: true,
              job: structuredClone(job),
              phase,
              flags: { ...flags },
            };
          if (m.type === "once") {
            if (flags[m.key]) return { ok: false };
            flags[m.key] = true;
            return { ok: true };
          }
          if (m.type === "code")
            return { ok: true, verification: { code: "ABC123" } };
          if (m.type === "event") {
            events.push(m.event);
            if (m.event === "email_verified") {
              job.emailVerified = true;
              job.nexonTag = m.nexonTag;
              phase = "post_signup";
            }
            if (m.event === "login_testing") phase = "login";
            if (m.event === "fresh_login_verified") phase = "complete";
            return { ok: true };
          }
        },
      },
    },
  };
  context.window.top = context.window;
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, "driver.js"), "utf8"),
    context,
  );
  for (let i = 0; i < 45 && phase !== "complete"; i++) {
    await new Promise((r) => setImmediate(r));
    await tick();
  }
  assert.equal(phase, "complete");
  assert.equal(events.filter((e) => e === "email_submitting").length, 1);
  assert.equal(clicks.filter((c) => c === "Create Your Account").length, 1);
  assert.equal(clicks.filter((c) => c === "Log In").length, 1);
  assert.equal(email.value, job.email);
  assert.equal(password.value, job.password);
  assert.ok(events.includes("email_verified"));
  assert.ok(events.includes("fresh_login_verified"));
  assert.equal(optional.checked, false);
  assert.ok(clicks.includes("mousedown:United States"));
});
