"use strict";
if (typeof importScripts === "function") importScripts("nord.js");
const SERVER = "https://redeemhub.lets.game";
let heartbeatBusy = false;
let rotationActive = false;
let lastNordStatus = null;
let lastRotationStatus = "";
let running = false,
  active = null,
  lastStatus = "Pair the companion from the Twitch dashboard.";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body, method = "POST", timeoutMs = 180000) {
  const { pairingKey } = await chrome.storage.local.get("pairingKey");
  if (!pairingKey) throw new Error("pairing_required");
  const r = await fetch(SERVER + "/api/twitch-capture-agent" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + pairingKey,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const d = await r.json();
  if (!r.ok || !d.success) throw new Error(d.error || "server_unavailable");
  return d;
}
async function exitIp() {
  const data = await api("/ip", undefined, "GET", 8000);
  if (typeof data.ip !== "string" || !/[.:]/.test(data.ip))
    throw new Error("ip_check_unavailable");
  return data.ip;
}
async function nordStatus() {
  try {
    lastNordStatus = await NordBridge.status();
  } catch {
    lastNordStatus = null;
  }
  return lastNordStatus;
}
async function rotateVpn(rotation, initialIp) {
  rotationActive = true;
  let stage = "bridge";
  lastStatus = "Switching NordVPN to " + rotation.countryCode + "…";
  try {
    const previous = (await chrome.storage.session.get("rotation")).rotation;
    if (previous?.id === rotation.id) throw new Error("rotation_needs_review");
    await chrome.storage.session.set({
      rotation: { id: rotation.id, countryCode: rotation.countryCode },
    });
    try {
      await NordBridge.connect(rotation.countryCode, rotation.id);
    } catch (e) {
      // Nord can close the command's reply channel while switching its proxy.
      // Reconcile through reads; never repeat this connection command.
      if (
        ![
          "nord_bridge_unavailable",
          "nord_bridge_timeout",
          "nord_bridge_reply_lost",
        ].includes(e?.message)
      )
        throw e;
    }
    stage = "exit_probe";
    let verified = false;
    const deadline = Date.now() + 35000;
    while (Date.now() < deadline) {
      try {
        const nord = await NordBridge.status();
        const ip = await exitIp();
        if (
          nord.connected &&
          !nord.connecting &&
          nord.countryCode === rotation.countryCode &&
          ip !== initialIp
        ) {
          await wait(1500);
          if ((await exitIp()) === ip) {
            verified = true;
            break;
          }
        }
      } catch {
        /* The proxy can drop existing sockets while changing exits. */
      }
      await wait(1500);
    }
    if (!verified) throw new Error("rotation_exit_unverified");
    stage = "server_proof";
    const result = await api("/vpn/result", {
      id: rotation.id,
      ok: true,
      countryCode: rotation.countryCode,
    });
    if (!result.verified) throw new Error("rotation_exit_unverified");
    lastStatus =
      "NordVPN " + rotation.countryCode + " · changed exit verified.";
    lastRotationStatus = lastStatus;
  } catch (e) {
    const reason = [
      "rotation_unconfirmed",
      "rotation_exit_unverified",
      "rotation_not_ready",
      "rotation_needs_review",
      "nord_bridge_unavailable",
      "nord_bridge_timeout",
      "nord_connection_failed",
    ].includes(e?.message)
      ? e.message
      : "vpn_" + stage + "_failed";
    lastStatus =
      "VPN rotation needs review: " + reason + ". No new login started.";
    lastRotationStatus = lastStatus;
    try {
      await api("/vpn/result", { id: rotation.id, ok: false, reason });
    } catch {}
  } finally {
    rotationActive = false;
  }
}
async function cookies() {
  return (await chrome.cookies.getAll({ domain: "twitch.tv" })).filter((c) =>
    ["twitch.tv", "www.twitch.tv", "id.twitch.tv"].includes(
      c.domain.replace(/^\./, ""),
    ),
  );
}
async function clearCookies() {
  for (const c of await cookies()) {
    try {
      await chrome.cookies.remove({
        url: "https://" + c.domain.replace(/^\./, "") + (c.path || "/"),
        name: c.name,
        storeId: c.storeId,
        ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
      });
    } catch {}
  }
}
async function tabLoaded(id) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      finish(new Error("login_timeout"));
    }, 30000);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      if (error) reject(error);
      else resolve();
    }
    function onUpdate(tabId, info) {
      if (tabId === id && info.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(onUpdate);
    // Subscribe before the async status read; its loading snapshot can be stale.
    chrome.tabs.get(id).then(
      (tab) => {
        if (tab.status === "complete") finish();
      },
      () => finish(new Error("login_tab_unavailable")),
    );
  });
}
async function prepareLoginTab(id) {
  await chrome.scripting.executeScript({
    target: { tabId: id },
    func: () => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    },
  });
  // Register before reload so a fast cached page cannot race this listener.
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("login_timeout"));
    }, 30000);
    function cleanup() {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(updated);
    }
    function updated(tabId, info) {
      if (tabId === id && info.status === "complete") {
        cleanup();
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.reload(id, { bypassCache: true }).catch(() => {
      cleanup();
      reject(new Error("login_failed"));
    });
  });
}
async function capture(job, initialIp) {
  // A fresh page must not inherit the previous account's client-side auth state.
  active = { id: job.id, nonce: job.nonce, tabId: null, challenge: false };
  await chrome.storage.session.set({
    active: { id: job.id, login: job.login },
  });
  lastStatus = "Signing in: " + job.login;
  let tab;
  try {
    if (job.vpnRequired) {
      const nord = await nordStatus();
      if (
        !nord?.connected ||
        nord.connecting ||
        nord.busy ||
        nord.countryCode !== job.vpnCountry ||
        (await exitIp()) !== initialIp
      )
        throw new Error("capture_vpn_not_ready");
    }
    await clearCookies();
    tab = await chrome.tabs.create({
      url: "https://www.twitch.tv/login",
      active: true,
    });
    active.tabId = tab.id;
    await tabLoaded(tab.id);
    await prepareLoginTab(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["login.js"],
    });
    await chrome.tabs.sendMessage(tab.id, {
      type: "capture_login",
      login: job.login,
      password: job.password,
    });
    job.password = "";
    let captured;
    for (let i = 0; i < 100; i++) {
      if (active.challenge) throw new Error("login_challenge");
      if (active.failure) throw new Error(active.failure);
      const current = await cookies();
      const login = current
        .find((c) => c.name === "login")
        ?.value?.toLowerCase();
      const auth = current.find((c) => c.name === "auth-token")?.value;
      if (login && login !== job.login) throw new Error("login_failed");
      if (login === job.login && auth) {
        await wait(2500);
        captured = await cookies();
        break;
      }
      await wait(1000);
    }
    if (!captured) throw new Error("login_timeout");
    const finalIp = await exitIp();
    if (finalIp !== initialIp) throw new Error("capture_exit_changed");
    const result = await api("/jobs/" + job.id + "/capture", {
      nonce: job.nonce,
      cookies: captured,
      exitIp: finalIp,
    });
    captured = null;
    lastStatus =
      "Saved " +
      result.login +
      " · " +
      result.cookieCount +
      " cookies. Ready for the next VPN checkpoint.";
  } catch (e) {
    const reason = [
      "login_challenge",
      "login_failed",
      "username_rejected",
      "login_tab_unavailable",
      "login_timeout",
      "browser_unsupported",
    ].includes(e.message)
      ? e.message
      : "capture_failed";
    lastStatus = "Paused: " + reason.replaceAll("_", " ");
    try {
      await api("/jobs/" + job.id + "/failed", { nonce: job.nonce, reason });
    } catch {
      /* Held server job stays visible for operator review. */
    }
  } finally {
    job.password = "";
    if (tab)
      try {
        await chrome.tabs.remove(tab.id);
      } catch {}
    await clearCookies();
    active = null;
    await chrome.storage.session.remove("active");
  }
}
async function tick() {
  if (running) {
    if ((active || rotationActive) && !heartbeatBusy) {
      heartbeatBusy = true;
      try {
        const ip = await exitIp();
        await api("/poll", {
          heartbeat: true,
          exitIp: ip,
          version: chrome.runtime.getManifest().version,
          nord: await nordStatus(),
        });
      } catch {
        /* The capture's main request owns its error handling. */
      } finally {
        heartbeatBusy = false;
      }
    }
    return;
  }
  const { pairingKey } = await chrome.storage.local.get("pairingKey");
  if (!pairingKey) return;
  running = true;
  try {
    const ip = await exitIp();
    const d = await api("/poll", {
      exitIp: ip,
      version: chrome.runtime.getManifest().version,
      nord: await nordStatus(),
    });
    if (d.command === "login") await capture(d.job, ip);
    else if (d.command === "rotate_vpn") await rotateVpn(d.rotation, ip);
    else
      lastStatus =
        {
          paused: "Paused from dashboard.",
          idle: "Ready. Add accounts in the dashboard.",
          change_vpn:
            "Waiting: change location in NordVPN. The next login needs a different exit IP.",
          wait_active:
            "A capture is in progress or needs review. Check the dashboard.",
          wait_vpn: "Waiting for VPN rotation verification.",
          bridge_required:
            "Nord bridge unavailable or disconnected. No new login started.",
        }[d.command] || "Ready";
  } catch (e) {
    lastStatus =
      e.message === "agent_unauthorized"
        ? "Pairing key is invalid. Pair this browser again."
        : "Connection unavailable. No new login started.";
  } finally {
    running = false;
  }
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (
    message.type === "capture_login_error" &&
    active &&
    sender.tab?.id === active.tabId &&
    ["browser_unsupported", "login_failed", "username_rejected"].includes(
      message.reason,
    )
  ) {
    active.failure = message.reason;
    respond({ ok: true });
    return;
  }
  if (
    message.type === "capture_challenge" &&
    active &&
    sender.tab?.id === active.tabId
  ) {
    active.challenge = true;
    respond({ ok: true });
    return;
  }
  if (sender.tab) return;
  if (message.type === "status") {
    respond({
      status: lastStatus,
      running,
      active: !!active,
      nord: lastNordStatus,
      rotation: lastRotationStatus,
    });
    return;
  }
  if (message.type === "pair") {
    if (!/^[a-f0-9]{64}$/.test(message.key || "")) {
      respond({ ok: false });
      return;
    }
    chrome.storage.local.set({ pairingKey: message.key }).then(() => {
      respond({ ok: true });
      tick();
    });
    return true;
  }
  if (message.type === "check") {
    tick();
    respond({ ok: true });
  }
});
chrome.alarms.create("capture-poll", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => tick());
chrome.runtime.onStartup.addListener(() => tick());
setInterval(tick, 5000);
tick();
