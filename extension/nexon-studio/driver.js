"use strict";
(() => {
  if (
    window.top !== window ||
    location.origin !== "https://www.nexon.com" ||
    !location.pathname.startsWith("/account/")
  )
    return;
  let driving = false,
    lastChallenge = false,
    lastCodeAt = 0,
    codeStartedAt = 0,
    finished = false;
  const send = (m) => chrome.runtime.sendMessage(m);
  const event = async (type, extra = {}) => {
    const r = await send({ type: "event", event: type, ...extra });
    if (!r?.ok) throw Error(r?.message || "State update failed");
  };
  const visible = (e) =>
    !!e &&
    e.getClientRects().length > 0 &&
    getComputedStyle(e).visibility !== "hidden";
  const text = () => document.body.innerText.replace(/\s+/g, " ");
  const button = (name) =>
    [...document.querySelectorAll("button")].find(
      (e) =>
        visible(e) && e.textContent.trim().toLowerCase() === name.toLowerCase(),
    );
  const exact = (value) =>
    [...document.querySelectorAll("a,span,div")].find(
      (e) =>
        visible(e) &&
        e.childElementCount === 0 &&
        e.textContent.trim() === value,
    );
  const set = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
  };
  const once = async (key) => (await send({ type: "once", key }))?.ok;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function choose(label, value) {
    const el = exact(label);
    if (!el) throw Error("Country or birthday control unavailable");
    const toggle = el.closest?.(".dropdown-toggle") || el;
    if (typeof toggle.focus === "function") {
      toggle.focus();
      toggle.dispatchEvent(new FocusEvent("focus"));
    } else toggle.click();
    let choice;
    for (let attempt = 0; attempt < 30 && !choice; attempt++) {
      await wait(100);
      choice = exact(value);
    }
    if (!choice) throw Error("Requested country or birthday unavailable");
    const option = choice.closest?.("a") || choice;
    option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await wait(100);
  }
  async function tick() {
    if (driving || finished) return;
    driving = true;
    try {
      const ctx = await send({ type: "context" });
      if (!ctx?.ok || ctx.phase === "complete") {
        finished = ctx?.phase === "complete";
        return;
      }
      const j = ctx.job,
        body = text();
      const challenge = [...document.querySelectorAll("iframe")].some((e) => {
        const rect = e.getBoundingClientRect();
        return (
          /recaptcha/i.test(e.src) &&
          visible(e) &&
          rect.width > 250 &&
          rect.height > 50
        );
      });
      if (challenge) {
        if (!lastChallenge) {
          lastChallenge = true;
          await event("challenge");
        }
        return;
      }
      if (/Successfully verified/i.test(body)) {
        const email = [...document.querySelectorAll("h5")]
          .map((e) => e.textContent.trim())
          .find((t) => t.includes("@"));
        const tag = [...document.querySelectorAll("h5")]
          .map((e) => e.textContent.trim())
          .find((t) => /^.{1,60}#\d{4,8}$/.test(t));
        if (email !== j.email || !tag)
          throw Error("Verified account identity did not match");
        if (!j.emailVerified)
          await event("email_verified", { email, nexonTag: tag });
        if (await once("continue_verified")) button("Continue")?.click();
        return;
      }
      if (
        /Account Settings/i.test(body) &&
        /Account\s+Verified/i.test(body) &&
        j.nexonTag &&
        body.includes(j.nexonTag)
      ) {
        if (ctx.flags.login_password) {
          await event("fresh_login_verified", {
            email: j.email,
            nexonTag: j.nexonTag,
          });
          finished = true;
          return;
        }
        if (!ctx.flags.logout) {
          const tag = exact(j.nexonTag);
          tag?.click();
          await wait(250);
          const out = [...document.querySelectorAll("a")].find(
            (e) => visible(e) && /\/account\/logout/.test(e.href),
          );
          if (out && (await once("logout"))) {
            await event("login_testing");
            out.click();
          }
          return;
        }
      }
      if (location.pathname.includes("verify-account")) {
        if (!codeStartedAt) codeStartedAt = Date.now();
        if (Date.now() - codeStartedAt > 5 * 60000) {
          await event("paused");
          finished = true;
          return;
        }
        if (Date.now() - lastCodeAt < 12000) return;
        lastCodeAt = Date.now();
        const r = await send({ type: "code" }),
          code = r?.verification?.code;
        if (code && /^[A-Z0-9]{6}$/.test(code)) {
          const field = document.querySelector("input:not([type=hidden])");
          if (field) {
            set(field, code);
            await wait(1200);
            if (location.pathname.includes("verify-account"))
              button("Verify")?.click();
          }
        }
        return;
      }
      if (
        ctx.phase === "signup" &&
        /Enter your country and date of birth/i.test(body)
      ) {
        if (ctx.flags.country) return;
        const country = {
          US: "United States",
          GB: "United Kingdom",
          CA: "Canada",
          AU: "Australia",
          DE: "Germany",
          FR: "France",
        }[j.country];
        const [year, month, day] = j.dateOfBirth.split("-");
        await choose("Select your country", country);
        await choose("Month", String(Number(month)));
        await choose("Day", String(Number(day)));
        await choose("Year", year);
        if (await once("country")) {
          await event("country_submitted");
          button("Continue")?.click();
        }
        return;
      }
      if (
        ctx.phase === "signup" &&
        document.querySelector("#fullname") &&
        document.querySelector("#email") &&
        document.querySelector("#password")
      ) {
        if (ctx.flags.signup) return;
        set(document.querySelector("#email"), j.email);
        set(document.querySelector("#password"), j.password);
        set(document.querySelector("#fullname"), j.fullName);
        const optional = document.querySelector("#newsletter-opt-in");
        if (optional?.checked) optional.click();
        const terms = document.querySelector("#agreeTou");
        if (!j.acceptTerms || !terms)
          throw Error("Required terms approval missing");
        if (!terms.checked) terms.click();
        await event("form_filled");
        await event("email_submitting");
        if (await once("signup")) button("Create Your Account")?.click();
        return;
      }
      if (ctx.phase === "login" || ctx.phase === "post_signup") {
        const password = document.querySelector("input[type=password]");
        if (password && visible(password) && !ctx.flags.login_password) {
          set(password, j.password);
          if (await once("login_password")) button("Log In")?.click();
          return;
        }
        const email = document.querySelector(
          'input[type=email],input[placeholder="Email Address or Nexon ID"]',
        );
        if (email && visible(email) && !ctx.flags.login_email) {
          set(email, j.email);
          if (await once("login_email")) button("Continue")?.click();
          return;
        }
        const login = [...document.querySelectorAll("a")].find(
          (e) =>
            visible(e) &&
            /\/account\/(?:en\/)?login(?:\?|$)/.test(e.href) &&
            e.textContent.trim().toLowerCase() === "log in",
        );
        if (login && location.pathname.includes("setting")) {
          login.click();
          return;
        }
      }
      const alert = document.querySelector("[role=alert]");
      if (
        alert &&
        visible(alert) &&
        alert.textContent.trim() &&
        !lastChallenge
      ) {
        await event("paused");
        finished = true;
      }
    } catch (error) {
      console.warn("[Nexon Studio]", error.message);
      try {
        await event("paused");
      } catch {}
      finished = true;
    } finally {
      driving = false;
    }
  }
  void tick();
  setInterval(tick, 1500);
})();
