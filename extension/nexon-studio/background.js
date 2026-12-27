"use strict";
let processing = false;
const get = async () => (await chrome.storage.session.get("run")).run;
const put = (run) => chrome.storage.session.set({ run });
function site(sender) {
  try {
    const u = new URL(sender.url);
    return (
      sender.frameId === 0 &&
      ((u.origin === "https://redeemhub.lets.game" &&
        u.pathname === "/nexon.html") ||
        u.origin === "http://127.0.0.1:4133")
    );
  } catch {
    return false;
  }
}
function nexon(sender, r) {
  try {
    const u = new URL(sender.url);
    return (
      sender.frameId === 0 &&
      sender.tab?.windowId === r?.windowId &&
      u.origin === "https://www.nexon.com" &&
      u.pathname.startsWith("/account/")
    );
  } catch {
    return false;
  }
}
async function api(r, op, body = {}) {
  const out = await chrome.tabs.sendMessage(r.siteTabId, {
    type: "bridgeApi",
    path: "/api/nexon/signup/" + r.jobId + "/" + op,
    body,
  });
  if (!out?.ok) throw Error(out?.data?.error || "dashboard_connection_failed");
  return out.data;
}
async function status(r, message) {
  try {
    await chrome.tabs.sendMessage(r.siteTabId, { type: "status", message });
  } catch {}
}
async function ownedWindow(r) {
  try {
    const w = await chrome.windows.get(r.windowId);
    return w.incognito === true;
  } catch {
    return false;
  }
}
async function start(sender, jobId) {
  if (processing) return { message: "Another helper action is in progress." };
  processing = true;
  try {
    if (!(await chrome.extension.isAllowedIncognitoAccess()))
      throw Error("Enable Allow in Incognito for Nexon Studio.");
    let r = await get();
    if (r && (await ownedWindow(r))) {
      if (r.jobId !== jobId)
        throw Error("Finish or stop the existing signup first.");
      if (!r.paused) {
        await chrome.windows.update(r.windowId, { focused: true });
        r.siteTabId = sender.tab.id;
        await put(r);
        return {
          message:
            "Existing signup window opened. Complete any manual step there.",
        };
      }
      r.restarting = true;
      await put(r);
      await chrome.windows.remove(r.windowId);
    }
    if ((await chrome.windows.getAll()).some((w) => w.incognito))
      throw Error(
        "Close other private windows before starting an isolated signup.",
      );
    r = {
      jobId,
      siteTabId: sender.tab.id,
      windowId: null,
      flags: {},
      startedAt: Date.now(),
    };
    const j = await api(r, "bootstrap");
    r.job = j;
    r.phase = j.emailVerified || j.recover ? "login" : "signup";
    // Open blank first so a content script cannot race assignment of the owned window.
    const w = await chrome.windows.create({
      incognito: true,
      url: "about:blank",
      focused: true,
    });
    r.windowId = w.id;
    await put(r);
    await chrome.tabs.update(w.tabs[0].id, {
      url:
        "https://www.nexon.com/account/en/" +
        (r.phase === "signup" ? "create" : "login"),
    });
    return { message: "Signup window opened. reCAPTCHA is manual." };
  } finally {
    processing = false;
  }
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  (async () => {
    if (m.type === "start" && site(sender) && /^[a-f\d]{24}$/.test(m.jobId))
      return start(sender, m.jobId);
    let r = await get();
    if (m.type === "stop" && site(sender) && r?.siteTabId === sender.tab.id) {
      if (await ownedWindow(r)) await chrome.windows.remove(r.windowId);
      await chrome.storage.session.remove("run");
      return { ok: true };
    }
    if (!r || !nexon(sender, r)) return { ok: false };
    if (m.type === "context")
      return { ok: true, job: r.job, phase: r.phase, flags: r.flags };
    if (m.type === "once") {
      if (
        ![
          "country",
          "signup",
          "login_email",
          "login_password",
          "logout",
          "continue_verified",
        ].includes(m.key) ||
        r.flags[m.key]
      )
        return { ok: false };
      r.flags[m.key] = true;
      await put(r);
      return { ok: true };
    }
    if (m.type === "event") {
      const body = { type: m.event };
      if (["email_verified", "fresh_login_verified"].includes(m.event)) {
        body.email = m.email;
        body.nexonTag = m.nexonTag;
      }
      await api(r, "event", body);
      if (m.event === "email_verified") {
        r.job.nexonTag = m.nexonTag;
        r.job.emailVerified = true;
        r.phase = "post_signup";
      }
      if (m.event === "paused") r.paused = true;
      if (m.event === "login_testing") r.phase = "login";
      if (m.event === "fresh_login_verified") {
        r.phase = "complete";
        r.job.password = "";
      }
      if (m.event === "challenge")
        await status(
          r,
          "Complete reCAPTCHA and click Continue in the signup window.",
        );
      if (m.event === "paused")
        await status(
          r,
          "Signup paused. Check the message in the private window, then resume the same attempt.",
        );
      if (m.event === "fresh_login_verified")
        await status(
          r,
          "Account verified and fresh login passed. Saved to the account library.",
        );
      await put(r);
      return { ok: true };
    }
    if (m.type === "code") return { ok: true, ...(await api(r, "code")) };
    return { ok: false };
  })()
    .then((result) => reply(result))
    .catch(async (e) => {
      let r = await get();
      if (r) await status(r, e.message);
      reply({ ok: false, message: e.message });
    });
  return true;
});
chrome.windows.onRemoved.addListener(async (id) => {
  const r = await get();
  if (r?.windowId === id && !r.restarting) {
    if (r.phase !== "complete") {
      try {
        await api(r, "event", { type: "paused" });
      } catch {}
    }
    const current = await get();
    if (current?.windowId === id) await chrome.storage.session.remove("run");
  }
});
