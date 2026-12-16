"use strict";

// Injected into the pinned Nord worker by build.py; no vendor source is tracked.
function installTwitchNordBridge({
  runtime,
  storage,
  companionId,
  getStatus,
  connect,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const protocol = "twitch-nord-bridge/1";
  const countries = {
    CA: 38,
    FR: 74,
    DE: 81,
    JP: 108,
    NL: 153,
    SG: 195,
    GB: 227,
    US: 228,
  };
  let busy = false;
  function cleanStatus(value) {
    const countryCode = String(value?.countryCode || "").toUpperCase();
    return {
      connected: value?.connected === true,
      connecting: value?.connecting === true,
      countryCode: /^[A-Z]{2}$/.test(countryCode) ? countryCode : "",
    };
  }
  runtime.onMessageExternal.addListener((message, sender, respond) => {
    if (
      sender?.id !== companionId ||
      (sender.url &&
        !sender.url.startsWith("chrome-extension://" + companionId + "/"))
    )
      return false;
    if (
      !message ||
      message.protocol !== protocol ||
      !["status", "connect"].includes(message.action)
    ) {
      respond({ ok: false, error: "invalid_bridge_request" });
      return false;
    }
    (async () => {
      if (message.action === "status")
        return { ok: true, protocol, ...cleanStatus(await getStatus()), busy };
      const { countryCode, requestId } = message;
      if (
        !Object.hasOwn(countries, countryCode) ||
        !/^[a-f0-9]{32}$/.test(requestId || "")
      )
        return { ok: false, error: "invalid_bridge_target" };
      if (busy) return { ok: false, error: "rotation_busy" };
      // Acquire before the first await, including storage reads.
      busy = true;
      try {
        const previous = (await storage.get("twitchCaptureRotation"))
          .twitchCaptureRotation;
        if (previous?.requestId === requestId) {
          return {
            ok: previous.state === "complete",
            error:
              previous.state === "complete"
                ? undefined
                : "rotation_needs_review",
            ...cleanStatus(await getStatus()),
          };
        }
        const before = cleanStatus(await getStatus());
        if (
          !before.connected ||
          before.connecting ||
          before.countryCode === countryCode
        )
          return { ok: false, error: "rotation_not_ready" };
        await storage.set({
          twitchCaptureRotation: { requestId, countryCode, state: "started" },
        });
        await connect(countries[countryCode]);
        let after = cleanStatus(await getStatus());
        // Nord's action can resolve before proxy verification clears loading.
        for (
          let i = 0;
          i < 20 &&
          (!after.connected ||
            after.connecting ||
            after.countryCode !== countryCode);
          i++
        ) {
          await wait(1000);
          after = cleanStatus(await getStatus());
        }
        if (
          !after.connected ||
          after.connecting ||
          after.countryCode !== countryCode
        )
          return { ok: false, error: "rotation_unconfirmed" };
        await storage.set({
          twitchCaptureRotation: { requestId, countryCode, state: "complete" },
        });
        return { ok: true, ...after };
      } finally {
        busy = false;
      }
    })().then(respond, () =>
      respond({ ok: false, error: "nord_connection_failed" }),
    );
    return true;
  });
}

module.exports = { installTwitchNordBridge };
