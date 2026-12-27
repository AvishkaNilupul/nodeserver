"use strict";
(() => {
  if (window.top !== window) return;
  const emit = (type, message) =>
    window.postMessage(
      { type, ...(message ? { message } : {}) },
      location.origin,
    );
  window.addEventListener("message", async (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data || {};
    if (d.type === "NEXON_STUDIO_HELLO") emit("NEXON_STUDIO_READY");
    if (d.type === "NEXON_STUDIO_START" && /^[a-f\d]{24}$/.test(d.jobId)) {
      try {
        const r = await chrome.runtime.sendMessage({
          type: "start",
          jobId: d.jobId,
        });
        emit("NEXON_STUDIO_STATUS", r?.message || "Signup started.");
      } catch {
        emit("NEXON_STUDIO_STATUS", "Helper unavailable. Reload this tab.");
      }
    }
    if (d.type === "NEXON_STUDIO_STOP")
      void chrome.runtime.sendMessage({ type: "stop" });
  });
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (m.type === "status") {
      emit("NEXON_STUDIO_STATUS", m.message);
      return;
    }
    if (
      m.type !== "bridgeApi" ||
      !/^\/api\/nexon\/signup\/[a-f\d]{24}\/(bootstrap|event|code)$/.test(
        m.path,
      )
    )
      return;
    fetch(m.path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(m.body || {}),
    })
      .then(async (r) => {
        const d = await r.json();
        reply({ ok: r.ok && d.ok, data: d });
      })
      .catch(() =>
        reply({ ok: false, data: { error: "dashboard_connection_failed" } }),
      );
    return true;
  });
  emit("NEXON_STUDIO_READY");
})();
