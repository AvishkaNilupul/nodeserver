const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs"),
  path = require("node:path");
function fixture(label = "Submit", both = false) {
  const messages = [];
  let listener,
    tick,
    phase = both ? "both" : "user",
    continueClicks = 0,
    submitClicks = 0;
  class Input {
    constructor() {
      this.v = "";
      this.disabled = false;
    }
    getClientRects() {
      return [{}];
    }
    dispatchEvent() {}
  }
  Object.defineProperty(Input.prototype, "value", {
    get() {
      return this.v;
    },
    set(v) {
      this.v = v;
    },
  });
  const user = new Input(),
    pass = new Input();
  const visible = (click) => ({
    disabled: false,
    getClientRects: () => [{}],
    click,
  });
  const next = {
      ...visible(() => {
        continueClicks++;
        phase = "password";
      }),
      textContent: "Continue",
    },
    submit = {
      ...visible(() => {
        submitClicks++;
        phase = "done";
      }),
      textContent: label,
    };
  const context = vm.createContext({
    HTMLInputElement: Input,
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    document: {
      body: { innerText: "Log in to Twitch" },
      querySelector: () => null,
      querySelectorAll: (q) =>
        q === "button"
          ? phase === "user"
            ? [next]
            : [submit]
          : q.includes('input[type="password"]')
            ? phase === "password" || phase === "both"
              ? [pass]
              : []
            : phase === "user" || phase === "both"
              ? [user]
              : [],
    },
    setInterval: (cb) => {
      tick = cb;
      return 1;
    },
    clearInterval() {},
    chrome: {
      runtime: {
        onMessage: {
          addListener: (cb) => {
            listener = cb;
          },
        },
        sendMessage: async (message) => {
          messages.push(message);
        },
      },
    },
  });
  vm.runInContext(
    fs.readFileSync(
      path.join(__dirname, "../extensions/twitch-capture/login.js"),
      "utf8",
    ),
    context,
  );
  const message = {
    type: "capture_login",
    login: "fixture",
    password: "synthetic_password",
  };
  listener(message, {}, () => {});
  return {
    run: () => tick(),
    counts: () => ({ continueClicks, submitClicks }),
    user,
    pass,
    message,
    messages,
    text: (value) => {
      context.document.body.innerText = value;
    },
  };
}
for (const label of ["Submit", "Log In", "Sign In"])
  test(
    "normal two-step login submits the " + label + " button exactly once",
    () => {
      const f = fixture(label);
      f.run();
      f.run();
      f.run();
      assert.equal(f.user.value, "fixture");
      assert.equal(f.pass.value, "synthetic_password");
      assert.deepEqual(f.counts(), { continueClicks: 1, submitClicks: 1 });
      assert.equal(f.message.password, "");
    },
  );
test("older combined login form submits directly", () => {
  const f = fixture("Log In", true);
  f.run();
  assert.deepEqual(f.counts(), { continueClicks: 0, submitClicks: 1 });
  assert.equal(f.user.value, "fixture");
  assert.equal(f.pass.value, "synthetic_password");
});
test("an unsupported-browser response stops submission and reports its exact failure", () => {
  const f = fixture();
  f.run();
  f.text("Your browser is not currently supported.");
  f.run();
  assert.equal(f.counts().submitClicks, 0);
  assert.equal(f.messages[0].type, "capture_login_error");
  assert.equal(f.messages[0].reason, "browser_unsupported");
});
test("a rejected username stops without attempting a password", () => {
  const f = fixture();
  f.text("This username does not exist. Please try again.");
  f.run();
  assert.equal(f.counts().submitClicks, 0);
  assert.equal(f.messages[0].type, "capture_login_error");
  assert.equal(f.messages[0].reason, "username_rejected");
});
