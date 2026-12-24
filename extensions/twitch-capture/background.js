"use strict";
if (typeof importScripts === "function")
  importScripts(
    "nord.js",
    "connections.js",
    "local-disconnect.js",
    "private-session.js",
  );
const SERVER = "https://redeemhub.lets.game";
const privateCapture = createPrivateCapture(
  chrome,
  withDeadline,
  tabLoaded,
  async () => {
    const { pairingKey } = await withDeadline(
      chrome.storage.local.get("pairingKey"),
      "local_state_unavailable",
    );
    return pairingKey;
  },
);
let lastPrivateCheck = "";
let lastCaptureError = "";
let heartbeatBusy = false;
let rotationActive = false;
let lastNordStatus = null;
let lastRotationStatus = "";
let localStop = null;
let running = false,
  active = null,
  lastStatus = "Pair the companion from the Twitch dashboard.";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body, method = "POST", timeoutMs = 180000) {
  const { pairingKey } = await withDeadline(
    chrome.storage.local.get("pairingKey"),
    "local_state_unavailable",
    5000,
  );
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
  if (!r.ok || !d.success)
    throw Object.assign(new Error(d.error || "server_unavailable"), {
      retryable: r.status >= 500,
    });
  return d;
}
async function apiRead(path, timeoutMs = 5000) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await api(path, undefined, "GET", timeoutMs);
    } catch (error) {
      const transient =
        error.retryable === true ||
        ["TypeError", "TimeoutError", "AbortError", "SyntaxError"].includes(
          error.name,
        );
      if (!transient || attempt === 2) throw error;
      await wait(500 * (attempt + 1));
    }
  }
}
async function withDeadline(operation, reason, ms = 8000) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function stopLocal(reason, id, detail) {
  localStop = { reason, id, notified: localStop?.notified === true };
  lastStatus =
    "Stopped locally: " +
    reason.replaceAll("_", " ") +
    ". Review the dashboard, then use Check queue & VPN.";
  // A failed stop notification must not become an endless mutation retry loop.
  if (!localStop.notified) {
    localStop.notified = true;
    try {
      await api(
        "/stop",
        { reason, ...(detail ? { detail } : {}) },
        "POST",
        10000,
      );
    } catch {}
  }
  try {
    await withDeadline(
      chrome.storage.session.set({ halt: localStop }),
      "local_state_unavailable",
    );
  } catch {}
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
    const previous = (
      await withDeadline(
        chrome.storage.session.get("rotation"),
        "local_state_unavailable",
      )
    ).rotation;
    if (previous?.id === rotation.id) throw new Error("rotation_needs_review");
    await withDeadline(
      chrome.storage.session.set({
        rotation: { id: rotation.id, countryCode: rotation.countryCode },
      }),
      "local_state_unavailable",
    );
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
async function cookies(storeId) {
  return (
    await withDeadline(
      chrome.cookies.getAll({
        domain: "twitch.tv",
        ...(storeId ? { storeId } : {}),
      }),
      "cookie_access_failed",
    )
  ).filter((c) =>
    ["twitch.tv", "www.twitch.tv", "id.twitch.tv"].includes(
      c.domain.replace(/^\./, ""),
    ),
  );
}
async function clearCookies() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await cookies();
    if (!current.length) return;
    if (current.length > 500) throw new Error("cookie_cleanup_failed");
    await Promise.allSettled(
      current.map((c) =>
        withDeadline(
          chrome.cookies.remove({
            url: "https://" + c.domain.replace(/^\./, "") + (c.path || "/"),
            name: c.name,
            storeId: c.storeId,
            ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
          }),
          "cookie_cleanup_failed",
        ),
      ),
    );
  }
  if ((await cookies()).length) throw new Error("cookie_cleanup_failed");
}
async function closeCaptureTab(id) {
  if (id == null) return;
  try {
    await withDeadline(chrome.tabs.get(id), "capture_cleanup_failed");
    await withDeadline(chrome.tabs.remove(id), "capture_cleanup_failed");
  } catch (error) {
    if (!/No tab with id|Invalid tab ID/i.test(error.message || ""))
      throw new Error("capture_cleanup_failed");
  }
}
async function cleanupCapture(id, privateContext, isPrivate = false) {
  if (isPrivate) {
    await privateCapture.close(privateContext);
    return;
  }
  let failure;
  try {
    await closeCaptureTab(id);
  } catch (error) {
    failure = error;
  }
  try {
    await clearCookies();
  } catch {
    failure ||= new Error("cookie_cleanup_failed");
  }
  if (failure) throw failure;
}
async function recoverLocal(manual = false) {
  const saved = await withDeadline(
    chrome.storage.session.get(["active", "halt", "privateProbe"]),
    "local_state_unavailable",
  );
  if (saved.privateProbe) {
    try {
      await privateCapture.close(saved.privateProbe);
      await chrome.storage.session.remove("privateProbe");
    } catch {
      await stopLocal("private_session_cleanup_failed");
      return false;
    }
  }
  const halt = localStop || saved.halt;
  const marker = saved.active;
  if (!halt && !marker) return true;
  localStop = halt || null;
  if (halt && !manual) {
    lastStatus =
      "Stopped locally: " +
      halt.reason.replaceAll("_", " ") +
      ". Review the dashboard, then use Check queue & VPN.";
    return false;
  }
  const id = halt?.id || marker?.id;
  try {
    // Cleanup does not replay the login or release a server hold after interruption.
    if (marker)
      await cleanupCapture(
        marker.tabId,
        marker.privateContext,
        marker.isPrivate === true,
      );
    if (id && (await apiRead("/jobs/" + id + "/checkpoint")).job.active) {
      await stopLocal("capture_interrupted", id);
      return false;
    }
    await withDeadline(
      chrome.storage.session.remove(["active", "halt"]),
      "local_state_unavailable",
    );
    localStop = null;
    lastStatus =
      "Local cleanup verified. Use the dashboard to review or resume.";
    return false; // Any next credential handoff uses a separate, fresh tick.
  } catch {
    await stopLocal("local_recovery_failed", id);
    return false;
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
  await withDeadline(
    chrome.scripting.executeScript({
      target: { tabId: id },
      func: () => {
        window.localStorage.clear();
        window.sessionStorage.clear();
      },
    }),
    "login_tab_unavailable",
    15000,
  );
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
  active = {
    id: job.id,
    nonce: job.nonce,
    tabId: null,
    challenge: false,
    vpnRequired: job.vpnRequired,
    vpnCountry: job.vpnCountry,
    expectedIp: initialIp,
  };
  lastCaptureError = "";
  lastStatus = "Signing in: " + job.login;
  let tab,
    privateContext = null,
    captureStage = "checking VPN",
    saveAttempted = false,
    failureReason = null,
    localFlow = false,
    localDone = false;
  try {
    await withDeadline(
      chrome.storage.session.set({
        active: { id: job.id, login: job.login, isPrivate: true },
      }),
      "local_state_unavailable",
    );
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
    const recordPrivate = async (context) => {
      privateContext = context;
      active.privateContext = context;
      await withDeadline(
        chrome.storage.session.set({
          active: {
            id: job.id,
            login: job.login,
            isPrivate: true,
            privateContext: { ...context },
          },
        }),
        "local_state_unavailable",
      );
    };
    captureStage = "opening private window";
    privateContext = await privateCapture.open(initialIp, recordPrivate);
    captureStage = "checking private exit";
    await privateCapture.verify(privateContext, initialIp);
    active.privateReady = true;
    tab = await withDeadline(
      chrome.tabs.create({
        windowId: privateContext.windowId,
        url: "https://www.twitch.tv/login",
        active: true,
      }),
      "login_tab_unavailable",
    );
    privateContext.tabId = tab.id;
    active.tabId = tab.id;
    await recordPrivate(privateContext);
    captureStage = "preparing login page";
    await tabLoaded(tab.id);
    await prepareLoginTab(tab.id);
    await withDeadline(
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["login.js"],
      }),
      "login_tab_unavailable",
      15000,
    );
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
    await privateCapture.verify(privateContext, initialIp);
    if (active.failure) throw new Error(active.failure);
    await withDeadline(
      chrome.tabs.sendMessage(tab.id, {
        type: "capture_login",
        login: job.login,
        password: job.password,
      }),
      "login_tab_unavailable",
    );
    job.password = "";
    captureStage = "waiting for sign-in";
    let captured;
    const deadline = Date.now() + 100000;
    for (let i = 0; i < 100 && Date.now() < deadline; i++) {
      if (active.challenge) throw new Error("login_challenge");
      if (active.failure) throw new Error(active.failure);
      const current = await cookies(privateContext.cookieStoreId);
      const login = current
        .find((c) => c.name === "login")
        ?.value?.toLowerCase();
      const auth = current.find((c) => c.name === "auth-token")?.value;
      if (login && login !== job.login) throw new Error("login_failed");
      if (login === job.login && auth) {
        await wait(2500);
        captured = await cookies(privateContext.cookieStoreId);
        break;
      }
      await wait(1000);
    }
    if (!captured) throw new Error("login_timeout");
    captureStage = "checking final VPN exit";
    if (job.vpnRequired) {
      const nord = await nordStatus();
      if (
        !nord?.connected ||
        nord.connecting ||
        nord.busy ||
        nord.countryCode !== job.vpnCountry
      )
        throw new Error("capture_vpn_not_ready");
    }
    await privateCapture.verify(privateContext, initialIp);
    if (active.failure) throw new Error(active.failure);
    const finalIp = await exitIp();
    if (finalIp !== initialIp) throw new Error("capture_exit_changed");
    captureStage = "saving session";
    saveAttempted = true;
    const result = await api(
      "/jobs/" + job.id + "/capture",
      {
        nonce: job.nonce,
        cookies: captured,
        exitIp: finalIp,
      },
      "POST",
      60000,
    );
    if (result.localDisconnect) {
      localFlow = true;
      const token = captured.find((c) => c.name === "auth-token")?.value;
      if (!token) throw new Error("auth_cookie_required");
      await disconnectOnMac(job, initialIp, tab.id, token);
      localDone = true;
    }
    captured = null;
    if (!localFlow)
      lastStatus =
        "Saved " +
        result.login +
        " · " +
        result.cookieCount +
        " cookies. Ready for the next VPN checkpoint.";
  } catch (e) {
    const safeCaptureReason =
      /^(?:private|incognito|capture_vpn|cookie_access|login_tab|local_state)_[a-z_]+$/.test(
        e.message || "",
      )
        ? e.message
        : "capture_failed";
    lastCaptureError = safeCaptureReason + " during " + captureStage;
    if (localFlow) {
      const detail =
        /^(?:local|graphql|transport|integrity|publisher|sold|custody|session|token|identity|invalid|missing)_[a-z0-9_]{1,100}$/.test(
          e.code || "",
        )
          ? e.code
          : "local_operation_failed";
      await stopLocal("disconnect_requires_review", job.id, detail);
      return;
    }
    let committed;
    if (saveAttempted) {
      try {
        committed = (await apiRead("/jobs/" + job.id + "/checkpoint")).job;
      } catch {}
    }
    if (
      committed?.state === "captured" &&
      !committed.active &&
      committed.holdReleased
    ) {
      lastStatus =
        "Saved " + job.login + " · server confirmed after a lost reply.";
      return;
    }
    if (saveAttempted) {
      // The upload may still commit. Do not race it with a failure/hold release.
      await stopLocal("capture_result_uncertain", job.id);
      return;
    }
    failureReason = [
      "login_challenge",
      "login_failed",
      "username_rejected",
      "login_tab_unavailable",
      "login_timeout",
      "browser_unsupported",
    ].includes(e.message)
      ? e.message
      : "capture_failed";
    lastStatus = "Cleaning up: " + failureReason.replaceAll("_", " ");
  } finally {
    job.password = "";
    let cleaned = false;
    try {
      await cleanupCapture(tab?.id, privateContext, true);
      cleaned = true;
    } catch (error) {
      await stopLocal(
        [
          "capture_cleanup_failed",
          "private_session_cleanup_failed",
          "local_state_unavailable",
        ].includes(error.message)
          ? error.message
          : "cookie_cleanup_failed",
        job.id,
      );
    }
    if (cleaned) {
      if (localDone) {
        try {
          await api(
            "/jobs/" + job.id + "/local/finish",
            { nonce: job.nonce, cleanupVerified: true },
            "POST",
            15000,
          );
        } catch {
          let checkpoint;
          try {
            checkpoint = (await apiRead("/jobs/" + job.id + "/checkpoint")).job;
          } catch {}
          if (!checkpoint || checkpoint.active)
            await stopLocal("disconnect_requires_review", job.id);
        }
      }
      if (failureReason) {
        try {
          const result = await api(
            "/jobs/" + job.id + "/failed",
            { nonce: job.nonce, reason: failureReason, cleanupVerified: true },
            "POST",
            10000,
          );
          lastStatus = result.skipped
            ? "Skipped " +
              job.login +
              ": " +
              failureReason.replaceAll("_", " ") +
              (result.continuing ? ". Continuing queue." : ". Queue paused.")
            : "Paused: " + failureReason.replaceAll("_", " ");
        } catch {
          await stopLocal("capture_result_uncertain", job.id);
        }
      }
      try {
        await withDeadline(
          chrome.storage.session.remove("active"),
          "local_state_unavailable",
        );
      } catch {
        await stopLocal("local_state_unavailable", job.id);
      }
    }
    active = null;
  }
}
async function testPrivateWindow() {
  if (running || active || rotationActive) {
    lastPrivateCheck = "Companion busy. Try the private check when idle.";
    return false;
  }
  running = true;
  let context = null,
    success = false;
  lastPrivateCheck = "Checking private window and VPN…";
  try {
    const saved = await chrome.storage.session.get([
      "active",
      "halt",
      "privateProbe",
    ]);
    if (saved.active || saved.halt)
      throw new Error("private_session_needs_review");
    if (saved.privateProbe) {
      await privateCapture.close(saved.privateProbe);
      await chrome.storage.session.remove("privateProbe");
    }
    const nord = await nordStatus();
    if (!nord?.connected || nord.connecting || nord.busy)
      throw new Error("capture_vpn_not_ready");
    const ip = await exitIp();
    context = await privateCapture.open(ip, async (value) => {
      context = value;
      await chrome.storage.session.set({ privateProbe: { ...value } });
    });
    await privateCapture.verify(context, ip);
    const finalNord = await nordStatus();
    if (
      !finalNord?.connected ||
      finalNord.connecting ||
      finalNord.busy ||
      finalNord.countryCode !== nord.countryCode ||
      (await exitIp()) !== ip
    )
      throw new Error("capture_vpn_not_ready");
    lastPrivateCheck =
      "Private window VPN verified · " +
      nord.countryCode +
      ". No account login.";
    success = true;
  } catch (error) {
    const detail =
      /^(?:private|incognito|capture_vpn|cookie_access|login_tab)_[a-z_]+$/.test(
        error.message || "",
      )
        ? error.message
        : "private_check_failed";
    const chromeDetail = String(error.message || "")
      .replace(/https?:\/\/[^\s]+/g, "[page]")
      .slice(0, 180);
    console.warn(
      "Private preflight (no credentials):",
      error.name,
      chromeDetail,
    );
    lastPrivateCheck =
      "Private check stopped: " +
      detail.replaceAll("_", " ") +
      (detail === "private_check_failed" ? " · " + chromeDetail : "") +
      ". No account login.";
  } finally {
    try {
      await privateCapture.close(context);
      await chrome.storage.session.remove("privateProbe");
    } catch (error) {
      success = false;
      const cleanupDetail = String(error.message || "")
        .replace(/https?:\/\/[^\s]+/g, "[page]")
        .slice(0, 180);
      console.warn(
        "Private cleanup diagnostic (no credentials):",
        error.name,
        cleanupDetail,
      );
      lastPrivateCheck +=
        "\nPrivate window cleanup needs review: " +
        cleanupDetail +
        ". No account login.";
      await stopLocal("private_session_cleanup_failed");
    }
    running = false;
  }
  return success;
}
async function tick(manualRecovery = false) {
  if (running) {
    if ((active || rotationActive) && !heartbeatBusy) {
      heartbeatBusy = true;
      const current = active;
      try {
        const ip = await exitIp();
        const nord = await nordStatus();
        if (current?.vpnRequired) {
          if (
            !nord?.connected ||
            nord.connecting ||
            nord.busy ||
            nord.countryCode !== current.vpnCountry ||
            ip !== current.expectedIp
          )
            current.failure = "capture_vpn_not_ready";
          if (current.privateReady && current.privateContext?.cookieStoreId) {
            try {
              await privateCapture.verify(
                current.privateContext,
                current.expectedIp,
              );
            } catch {
              current.failure = "capture_vpn_not_ready";
            }
          }
        }
        await api("/poll", {
          heartbeat: true,
          exitIp: ip,
          version: chrome.runtime.getManifest().version,
          nord,
        });
      } catch {
        if (active === current && current?.vpnRequired)
          current.failure = "capture_vpn_not_ready";
      } finally {
        heartbeatBusy = false;
      }
    }
    return;
  }
  running = true;
  try {
    const { pairingKey } = await withDeadline(
      chrome.storage.local.get("pairingKey"),
      "local_state_unavailable",
    );
    if (!pairingKey) return;
    if (!(await recoverLocal(manualRecovery))) return;
    const ip = await exitIp();
    const d = await api("/poll", {
      exitIp: ip,
      version: chrome.runtime.getManifest().version,
      nord: await nordStatus(),
    });
    if (d.command === "login") await capture(d.job, ip);
    else if (d.command === "rotate_vpn") await rotateVpn(d.rotation, ip);
    else if (d.command === "wait_active" && d.job?.active) {
      await stopLocal("capture_interrupted", String(d.job._id));
    } else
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
    if (e.message === "local_state_unavailable") {
      await stopLocal("local_state_unavailable");
      return;
    }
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
      privateCheck: lastPrivateCheck,
      captureError: lastCaptureError,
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
  if (message.type === "private_check") {
    testPrivateWindow().then((ok) => respond({ ok }));
    return true;
  }
  if (message.type === "check") {
    tick(true);
    respond({ ok: true });
  }
});
chrome.alarms.create("capture-poll", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => tick());
chrome.runtime.onStartup.addListener(() => tick());
setInterval(tick, 5000);
tick();
