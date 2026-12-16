"use strict";
(() => {
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message.type !== "capture_login") return;
    respond({ started: true });
    let login = message.login,
      password = message.password,
      submitted = false,
      continued = false,
      count = 0;
    message.password = "";
    const visible = (e) => e && e.getClientRects().length && !e.disabled;
    const set = (e, v) => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set.call(e, v);
      e.dispatchEvent(new Event("input", { bubbles: true }));
      e.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const interval = setInterval(() => {
      count++;
      if (count > 90) {
        password = "";
        clearInterval(interval);
        return;
      }
      const text = document.body?.innerText || "";
      if (/this username does not exist/i.test(text)) {
        password = "";
        clearInterval(interval);
        chrome.runtime
          .sendMessage({
            type: "capture_login_error",
            reason: "username_rejected",
          })
          .catch(() => {});
        return;
      }
      if (/your browser is not currently supported/i.test(text)) {
        password = "";
        clearInterval(interval);
        chrome.runtime
          .sendMessage({
            type: "capture_login_error",
            reason: "browser_unsupported",
          })
          .catch(() => {});
        return;
      }
      if (
        document.querySelector('iframe[src*="captcha"]') ||
        /verify (?:your )?(?:email|identity)|enter (?:the )?(?:security |verification )?code/i.test(
          text,
        )
      ) {
        password = "";
        clearInterval(interval);
        chrome.runtime
          .sendMessage({ type: "capture_challenge" })
          .catch(() => {});
        return;
      }
      const user = [
        ...document.querySelectorAll(
          'input[autocomplete="username"],input[name="login"],input#login-username,input[type="text"],input[type="email"]',
        ),
      ].find(visible);
      const pass = [
        ...document.querySelectorAll('input[type="password"]'),
      ].find(visible);
      if (user && user.value !== login) set(user, login);
      const buttons = [...document.querySelectorAll("button")].filter(visible);
      if (pass && !submitted) {
        set(pass, password);
        const button = buttons.find((b) =>
          /^log\s?in$|^sign\s?in$|^submit$/i.test(b.textContent.trim()),
        );
        if (button) {
          submitted = true;
          password = "";
          button.click();
        }
      } else if (user && !pass && !continued) {
        const button = buttons.find((b) =>
          /^continue$|^next$/i.test(b.textContent.trim()),
        );
        if (button) {
          continued = true;
          button.click();
        }
      }
    }, 1000);
  });
})();
