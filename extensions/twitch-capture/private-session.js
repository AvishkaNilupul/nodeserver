"use strict";
// All private windows in a Chrome profile share one cookie store. Never borrow
// an existing private session or clear cookies belonging to another window.
function createPrivateCapture(chromeApi, deadline, loaded, probeKey) {
  const probeUrl = "https://redeemhub.lets.game/admin-login.html";
  const privateWindows = async () =>
    (
      await deadline(
        chromeApi.windows.getAll({ populate: true }),
        "private_session_unavailable",
      )
    ).filter((window) => window.incognito);
  const ownedTabs = (context) =>
    [context.probeTabId, context.tabId].filter(Number.isInteger);
  async function assertExclusive(context) {
    const windows = await privateWindows();
    if (
      windows.some(
        (window) =>
          window.id !== context.windowId ||
          (window.tabs || []).some(
            (tab) => !ownedTabs(context).includes(tab.id),
          ),
      )
    )
      throw new Error("private_session_in_use");
    return windows;
  }
  async function verify(context, expectedIp) {
    const windows = await assertExclusive(context);
    const window = windows.find((item) => item.id === context.windowId);
    const tab = window?.tabs?.find((item) => item.id === context.probeTabId);
    if (!tab?.incognito || tab.url !== probeUrl)
      throw new Error("private_session_unavailable");
    const key = await probeKey();
    if (!key) throw new Error("private_probe_auth_required");
    const result = await deadline(
      chromeApi.scripting.executeScript({
        target: { tabId: context.probeTabId },
        // This runs in Chrome's isolated extension world in the private tab.
        // The scoped key is sent only to its existing server, never to the DOM,
        // page storage, URLs, or a third-party IP provider.
        args: [key],
        func: async (pairingKey) => {
          const response = await fetch(
            "https://redeemhub.lets.game/api/twitch-capture-agent/ip",
            {
              cache: "no-store",
              credentials: "omit",
              redirect: "error",
              headers: { Authorization: "Bearer " + pairingKey },
              signal: AbortSignal.timeout(8000),
            },
          );
          if (!response.ok) throw new Error("private_exit_unavailable");
          return (await response.json()).ip;
        },
      }),
      "private_exit_unavailable",
      12000,
    );
    if (result.length !== 1 || result[0].result !== expectedIp)
      throw new Error("private_exit_mismatch");
  }
  async function open(expectedIp, record) {
    if (
      !(await deadline(
        chromeApi.extension.isAllowedIncognitoAccess(),
        "private_session_unavailable",
      ))
    )
      throw new Error("incognito_permission_required");
    if ((await privateWindows()).length)
      throw new Error("private_session_in_use");
    const window = await deadline(
      chromeApi.windows.create({
        incognito: true,
        focused: true,
        url: probeUrl,
      }),
      "private_session_unavailable",
      15000,
    );
    const context = {
      windowId: window.id,
      probeTabId: window.tabs?.[0]?.id,
      tabId: null,
      cookieStoreId: null,
    };
    // Persist the IDs before further reads, so interrupted workers can clean up.
    await record(context);
    if (!window.incognito || !Number.isInteger(context.probeTabId))
      throw new Error("private_session_unavailable");
    await loaded(context.probeTabId);
    const stores = await deadline(
      chromeApi.cookies.getAllCookieStores(),
      "cookie_access_failed",
    );
    const store = stores.find((item) =>
      item.tabIds.includes(context.probeTabId),
    );
    if (!store || typeof store.id !== "string" || !store.id)
      throw new Error("cookie_access_failed");
    context.cookieStoreId = store.id;
    await record(context);
    return context;
  }
  async function close(context) {
    if (
      !(await deadline(
        chromeApi.extension.isAllowedIncognitoAccess(),
        "private_session_cleanup_failed",
      ))
    )
      throw new Error("private_session_cleanup_failed");
    if (!context?.windowId) {
      if ((await privateWindows()).length)
        throw new Error("private_session_cleanup_failed");
      return;
    }
    const windows = await privateWindows();
    const window = windows.find((item) => item.id === context.windowId);
    if (window) {
      // An operator's added tab must never be closed with our window.
      if (
        (window.tabs || []).some((tab) => !ownedTabs(context).includes(tab.id))
      ) {
        for (const tab of window.tabs || []) {
          if (ownedTabs(context).includes(tab.id))
            await deadline(
              chromeApi.tabs.remove(tab.id),
              "private_session_cleanup_failed",
            );
        }
        throw new Error("private_session_cleanup_failed");
      }
      try {
        await deadline(
          chromeApi.windows.remove(context.windowId),
          "private_session_cleanup_failed",
        );
      } catch (error) {
        if (
          (await privateWindows()).some((item) => item.id === context.windowId)
        )
          throw error;
      }
    }
    // Destroying the last private window destroys its cookies/cache/storage.
    // A concurrent private window would retain them: stop instead of claiming cleanup.
    for (let attempt = 0; attempt < 4; attempt++) {
      const remaining = await privateWindows();
      if (!remaining.length) return;
      if (
        remaining.some((item) => item.id !== context.windowId) ||
        attempt === 3
      )
        throw new Error("private_session_cleanup_failed");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return { open, verify, close };
}
if (typeof module !== "undefined") module.exports = { createPrivateCapture };
