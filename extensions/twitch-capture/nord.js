"use strict";
const NordBridge = (() => {
  const id = "fjoaledfpmneenckfbpdfhkmimnjocfa";
  async function send(action, data = {}) {
    let timeout;
    try {
      const result = await Promise.race([
        chrome.runtime.sendMessage(id, {
          protocol: "twitch-nord-bridge/1",
          action,
          ...data,
        }),
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("nord_bridge_timeout")),
            action === "connect" ? 60000 : 8000,
          );
        }),
      ]);
      if (!result) throw new Error("nord_bridge_reply_lost");
      if (!result.ok)
        throw new Error(result?.error || "nord_bridge_unavailable");
      return {
        connected: result.connected === true,
        connecting: result.connecting === true,
        countryCode: /^[A-Z]{2}$/.test(result.countryCode)
          ? result.countryCode
          : "",
        busy: result.busy === true,
      };
    } catch (e) {
      if (/message (?:port|channel).*closed/i.test(e?.message || ""))
        throw new Error("nord_bridge_reply_lost");
      throw new Error(
        /^nord_|^rotation_/.test(e?.message || "")
          ? e.message
          : "nord_bridge_unavailable",
      );
    } finally {
      clearTimeout(timeout);
    }
  }
  return {
    status: () => send("status"),
    connect: (countryCode, requestId) =>
      send("connect", { countryCode, requestId }),
  };
})();
