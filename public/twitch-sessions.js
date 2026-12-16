"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const apiRoot = "/api/twitch-sessions";
  let page = 1,
    total = 0,
    selectedLogin = "",
    tests = [],
    executeId,
    removeLogin,
    closeId,
    busy = false;
  const states = {
    planned: "Ready to disconnect",
    executing: "Running · account held",
    awaiting_verify: "Waiting for verification",
    verified: "Unlinked · delivery test pending",
    failed: "Stopped before disconnect",
    review: "Review required · account held",
    cancelled: "Cancelled",
    closed_unresolved: "Closed · unresolved",
    historical: "Earlier verified test",
    recheck_changed: "Connection changed · reuse blocked",
  };
  function element(tag, text, cls) {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }
  function message(text, error = false) {
    $("status").hidden = false;
    $("status").textContent = text;
    $("status").className = error ? "error" : "ok";
  }
  function date(value) {
    return value ? new Date(value).toLocaleString() : "Unknown";
  }
  function action(label, task, cls) {
    const b = element("button", label, cls);
    b.type = "button";
    b.addEventListener("click", () => work(task, b));
    return b;
  }
  async function api(path = "", body, method, root = apiRoot) {
    const response = await fetch(root + path, {
      method: method || (body === undefined ? "GET" : "POST"),
      credentials: "same-origin",
      cache: "no-store",
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(180000),
    });
    if (response.status === 401) {
      location.href = "/admin-login.html";
      throw new Error("Sign in to continue");
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("The server could not complete this request");
    }
    if (!response.ok || !data.success)
      throw new Error(data.error || data.message || "Request failed");
    return data;
  }
  function human(code) {
    return String(code || "").replaceAll("_", " ");
  }
  async function work(task, button) {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    try {
      await task();
    } catch (e) {
      message(human(e.message), true);
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  }
  function showTab(id) {
    for (const name of ["vault", "lab", "capture"]) {
      $(name).hidden = name !== id;
      $(name + "Tab").setAttribute("aria-selected", String(name === id));
    }
  }
  function tab(lab) {
    showTab(lab ? "lab" : "vault");
  }
  $("vaultTab").onclick = () => {
    tab(false);
    work(sessionsLoad);
  };
  $("labTab").onclick = () => {
    tab(true);
    work(testsLoad);
  };
  async function sessionsLoad() {
    const data = await api(
      "?" + new URLSearchParams({ q: $("search").value.trim(), page }),
    );
    total = data.total;
    $("sessionCount").textContent = total;
    $("pageInfo").textContent = total
      ? `${total} sessions · page ${page}`
      : "No sessions stored yet";
    $("previousPage").disabled = page <= 1;
    $("nextPage").disabled = page * 30 >= total;
    const container = $("sessions");
    container.replaceChildren();
    if (!data.sessions.length)
      container.append(
        element(
          "div",
          "Import a captured session to start. Only metadata appears here.",
          "empty",
        ),
      );
    for (const row of data.sessions) {
      const card = element("div", undefined, "session"),
        head = element("div", undefined, "row-head");
      head.append(
        element("span", row.login, "login"),
        element(
          "span",
          row.validationStatus === "valid"
            ? "Validated"
            : human(row.validationStatus),
          row.validationStatus === "valid" ? "ok" : "warn",
        ),
      );
      card.append(
        head,
        element(
          "div",
          `${row.cookieCount} cookies · Twitch ID ${row.userId}\nCaptured ${date(row.capturedAt)} · Checked ${date(row.validatedAt)}\nAuth cookie expiry: ${date(row.authExpiresAt)} · Persistent cookie: ${row.hasPersistent ? "present" : "not captured"}`,
          "meta",
        ),
      );
      const actions = element("div", undefined, "actions");
      actions.append(
        action("Validate", async () => {
          await api(`/${row.login}/validate`, {});
          message(`${row.login}: session is valid`);
          await sessionsLoad();
        }),
        action("Inspect / test", async () => {
          tab(true);
          $("testLogin").value = row.login;
          await inspect(row.login);
        }),
        action("Delete", async () => {
          removeLogin = row.login;
          $("removeSummary").textContent =
            `Delete the encrypted website session for ${row.login}? Test evidence and the pool account remain.`;
          $("removeDialog").showModal();
        }),
      );
      card.append(actions);
      container.append(card);
    }
  }
  $("searchForm").onsubmit = (e) => {
    e.preventDefault();
    page = 1;
    work(sessionsLoad);
  };
  $("refreshSessions").onclick = () => work(sessionsLoad);
  $("previousPage").onclick = () => {
    page--;
    work(sessionsLoad);
  };
  $("nextPage").onclick = () => {
    page++;
    work(sessionsLoad);
  };
  $("cookieFile").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 95000)
      return message(
        "Import file exceeds 95 KB. Split the export into smaller batches.",
        true,
      );
    $("cookieJson").value = await file.text();
  };
  $("importForm").onsubmit = (e) => {
    e.preventDefault();
    work(async () => {
      let parsed;
      try {
        parsed = JSON.parse($("cookieJson").value);
      } catch {
        throw new Error("Invalid JSON. Check the exported cookie file.");
      }
      const body = Array.isArray(parsed)
        ? { login: $("importLogin").value.trim(), cookies: parsed }
        : parsed.login && parsed.cookies
          ? parsed
          : { jars: parsed };
      const data = await api("/import", body);
      // Clear secrets on every completed import, including per-account failures.
      $("cookieJson").value = "";
      $("cookieFile").value = "";
      parsed = null;
      const result = $("importResult");
      result.replaceChildren();
      for (const row of data.results)
        result.append(
          element(
            "p",
            row.success
              ? `${row.login}: validated and stored`
              : `${row.login}: ${human(row.error)}`,
            row.success ? "ok fine" : "error fine",
          ),
        );
      await sessionsLoad();
    }, e.submitter);
  };
  $("removeDialog").onclose = () => {
    if ($("removeDialog").returnValue === "remove")
      work(async () => {
        await api(`/${removeLogin}`, {}, "DELETE");
        message("Stored session deleted");
        await sessionsLoad();
      });
  };
  async function inspect(login) {
    selectedLogin = "";
    $("prepareForm").hidden = true;
    $("inspection").replaceChildren(
      element("p", "Reading live connections and inventory…"),
    );
    try {
      const data = await api(`/${encodeURIComponent(login)}/inspect`, {});
      selectedLogin = data.login;
      const summary = $("inspection");
      summary.replaceChildren(
        element(
          "p",
          `${data.login} · ${data.apps.length} publisher connections · ${data.games.length} games with claimed rewards`,
          "fine",
        ),
      );
      $("publisher").replaceChildren();
      $("game").replaceChildren();
      for (const app of data.apps) {
        const option = element("option", app.clientName);
        option.value = app.clientID;
        $("publisher").append(option);
      }
      for (const game of data.games) {
        const option = element(
          "option",
          `${game.game} · ${game.rewardCount} rewards · ${game.connected === true ? "connected" : game.connected === false ? "disconnected" : "unknown / mixed"}`,
        );
        option.value = game.gameId;
        option.disabled = game.connected !== true;
        $("game").append(option);
      }
      const firstConnected = data.games.find((g) => g.connected === true);
      if (firstConnected) $("game").value = firstConnected.gameId;
      $("prepareForm").hidden = !data.apps.length || !firstConnected;
      if ($("prepareForm").hidden)
        summary.append(
          element(
            "p",
            "No connected publisher and game pair is available for an unlink test.",
            "fine warn",
          ),
        );
    } catch (e) {
      $("inspection").replaceChildren();
      throw e;
    }
  }
  $("inspectForm").onsubmit = (e) => {
    e.preventDefault();
    work(() => inspect($("testLogin").value.trim()), e.submitter);
  };
  $("prepareForm").onsubmit = (e) => {
    e.preventDefault();
    work(async () => {
      await api("/tests", {
        login: selectedLogin,
        gameId: $("game").value,
        publisherClientId: $("publisher").value,
      });
      message(
        "Test prepared. Review its publisher and game before disconnecting.",
      );
      await testsLoad();
    }, e.submitter);
  };
  async function testsLoad() {
    const data = await api("/tests");
    tests = data.tests;
    $("testCount").textContent = tests.length;
    const container = $("tests");
    container.replaceChildren();
    if (!tests.length)
      container.append(
        element(
          "div",
          "Prepared tests and their verification evidence appear here.",
          "empty",
        ),
      );
    for (const row of tests) {
      const card = element("div", undefined, "test"),
        head = element("div", undefined, "row-head");
      head.append(
        element("span", row.login, "login"),
        element("span", states[row.state] || human(row.state), "state"),
      );
      card.append(
        head,
        element(
          "div",
          `${row.plan?.publisherName || "Publisher"} · ${row.plan?.before?.link?.game || row.plan?.target?.gameId || "Game"}\n${row.actor === "prior_one_account_test" ? "Earlier live test" : "Prepared"} ${date(row.actor === "prior_one_account_test" ? row.attemptAt : row.createdAt)}${row.attemptAt && row.actor !== "prior_one_account_test" ? " · Attempted " + date(row.attemptAt) : ""}`,
          "meta",
        ),
      );
      if (row.reason) card.append(element("p", human(row.reason), "fine"));
      if (row.result) {
        const checks = element("div", undefined, "checks");
        for (const [key, label] of [
          ["authorizationRemoved", "Grant removed"],
          ["otherAppsUnchanged", "Other grants intact"],
          ["inventoryStable", "Exact rewards"],
          ["linkDisconnected", "Rewards disconnected"],
        ])
          checks.append(
            element(
              "span",
              `${row.result[key] === true ? "✓" : "·"} ${label}`,
              row.result[key] === true ? "ok" : "warn",
            ),
          );
        card.append(checks);
      }
      const actions = element("div", undefined, "actions");
      if (row.active && row.state === "planned")
        actions.append(
          action(
            "Disconnect once",
            async () => {
              executeId = row._id;
              $("executeSummary").textContent =
                `${row.login} → ${row.plan.publisherName} (${row.plan.before.link.game}). This sends one publisher disconnect.`;
              $("executeDialog").showModal();
            },
            "danger",
          ),
        );
      if (row.attemptAt)
        actions.append(
          action("Recheck Twitch", async () => {
            await api(`/tests/${row._id}/recheck`, {});
            await testsLoad();
          }),
        );
      if (row.active)
        actions.append(
          action(
            row.state === "planned" ? "Cancel test" : "Close & release hold",
            async () => {
              closeId = row._id;
              $("closeDialog").showModal();
            },
          ),
        );
      card.append(actions);
      const details = element("details"),
        summary = element("summary", "View evidence"),
        pre = element("pre", JSON.stringify(row, null, 2));
      details.append(summary, pre);
      card.append(details);
      container.append(card);
    }
  }
  $("refreshTests").onclick = () => work(testsLoad);
  $("executeDialog").onclose = () => {
    if ($("executeDialog").returnValue === "execute")
      work(async () => {
        message("Checking custody and running the single disconnect…");
        const result = await api(`/tests/${executeId}/execute`, {});
        message(states[result.state] || human(result.reason));
        await testsLoad();
      });
  };
  $("closeDialog").onclose = () => {
    if ($("closeDialog").returnValue === "close")
      work(async () => {
        await api(`/tests/${closeId}/close`, {});
        message("Test closed. Same-game reuse remains blocked.");
        await testsLoad();
      });
  };
  const captureApi = (path = "", body) =>
    api(
      path + "?deviceId=" + $("captureProfile").value,
      body,
      undefined,
      "/api/twitch-capture",
    );
  let pairingKey = "";
  let vpnSettingsLoaded = false;
  async function soldBatchLoad() {
    const data = await api("/sold-overwatch");
    const b = data.batch;
    $("startSoldBatch").disabled = !!b?.active;
    $("pauseSoldBatch").disabled = !b?.active || b.paused;
    $("resumeSoldBatch").disabled = !b?.active || !b.paused;
    $("saveSoldBatchLanes").disabled = !b?.active || !b.paused;
    if (document.activeElement !== $("soldBatchLanes"))
      $("soldBatchLanes").value = String(b?.deviceIds?.length || 1);
    $("soldBatchStatus").textContent = b
      ? `${b.total} accounts · ${b.deviceIds?.length || 1} browser profile(s) · ${b.state}${b.active && b.paused ? " · paused" : ""}${b.reason ? " · " + human(b.reason) : ""} · ` +
        Object.entries(data.counts || {})
          .map(([key, count]) => `${human(key)}: ${count}`)
          .join(" · ")
      : "No sold-account batch started. Recycler integration off.";
    $("soldBatchRows").replaceChildren(
      ...(data.recent || []).map((r) =>
        element(
          "p",
          `${r.login} · ${human(r.state)}${r.reason ? " · " + human(r.reason) : ""}`,
          "fine",
        ),
      ),
    );
  }
  $("startSoldBatch").onclick = () =>
    work(async () => {
      await api("/sold-overwatch/start", {});
      await soldBatchLoad();
    });
  $("pauseSoldBatch").onclick = () =>
    work(async () => {
      await api("/sold-overwatch/pause", { paused: true });
      await soldBatchLoad();
    });
  $("resumeSoldBatch").onclick = () =>
    work(async () => {
      await api("/sold-overwatch/pause", { paused: false });
      await soldBatchLoad();
    });
  $("saveSoldBatchLanes").onclick = () =>
    work(async () => {
      await api("/sold-overwatch/lanes", {
        deviceIds:
          $("soldBatchLanes").value === "2"
            ? ["primary", "secondary"]
            : ["primary"],
      });
      await soldBatchLoad();
    });
  $("captureProfile").onchange = () => {
    vpnSettingsLoaded = false;
    pairingKey = "";
    $("copyCaptureKey").disabled = true;
    work(captureLoad);
  };
  async function captureLoad() {
    const profileId = $("captureProfile").value;
    await soldBatchLoad();
    if (profileId !== $("captureProfile").value) return;
    const data = await captureApi(),
      device = data.device;
    if (profileId !== $("captureProfile").value) return;
    $("captureCount").textContent = data.jobs.filter((j) => j.active).length;
    const box = $("captureDevice");
    box.replaceChildren(
      element(
        "div",
        device.online ? "Companion online" : "Companion offline",
        device.online ? "ok" : "warn",
      ),
      element(
        "div",
        `${device.paused ? "Queue paused" : "Queue running"} · ${human(device.status)}\nLast seen: ${date(device.lastSeenAt)}\nIP checkpoint: ${device.exitChanged ? "new exit available" : "waiting for a changed exit"}`,
        "meta",
      ),
    );
    const rotation = device.rotation || {};
    $("captureVpn").replaceChildren(
      element(
        "div",
        `${device.vpnMode === "automatic" ? "Automatic" : "Manual"} · ${device.vpnReady ? "Nord connected: " + device.vpnCountry : "Nord bridge not ready"}`,
        device.vpnReady ? "ok" : "warn",
      ),
      element(
        "div",
        rotation.state
          ? `Rotation ${human(rotation.state)} → ${rotation.countryCode}\n${date(rotation.finishedAt || rotation.startedAt || rotation.requestedAt)}${rotation.reason ? " · " + human(rotation.reason) : ""}`
          : "No rotation requested.",
        "meta",
      ),
    );
    if (!vpnSettingsLoaded) {
      $("vpnMode").value = device.vpnMode || "manual";
      $("vpnCountries").value = (device.vpnCountries || ["JP", "US"]).join(
        ", ",
      );
      vpnSettingsLoaded = true;
    }
    $("rotateVpn").disabled =
      !device.online ||
      !device.vpnReady ||
      !!device.currentJobId ||
      ["pending", "issued"].includes(rotation.state);
    const jobs = $("captureJobs");
    jobs.replaceChildren();
    if (!data.jobs.length)
      jobs.append(element("div", "No capture jobs yet.", "empty"));
    for (const row of data.jobs) {
      const card = element("div", undefined, "session"),
        head = element("div", undefined, "row-head");
      head.append(
        element("span", row.login, "login"),
        element(
          "span",
          row.localDisconnect && row.active && row.state === "captured"
            ? "Disconnecting on Mac"
            : human(row.state),
          "state",
        ),
      );
      card.append(
        head,
        element(
          "div",
          `${row.cookieCount ? row.cookieCount + " cookies · " : ""}${date(row.finishedAt || row.startedAt || row.createdAt)}${row.reason ? " · " + human(row.reason) : ""}`,
          "meta",
        ),
      );
      if (row.active)
        card.append(
          action("Close / release hold", async () => {
            await captureApi(`/jobs/${row._id}/close`, {});
            await captureLoad();
          }),
        );
      jobs.append(card);
    }
  }
  $("captureTab").onclick = () => {
    showTab("capture");
    work(captureLoad);
  };
  $("refreshCapture").onclick = () => work(captureLoad);
  $("vpnForm").onsubmit = (e) => {
    e.preventDefault();
    work(async () => {
      await captureApi("/vpn", {
        mode: $("vpnMode").value,
        countries: $("vpnCountries")
          .value.toUpperCase()
          .split(/[\s,]+/)
          .filter(Boolean),
      });
      message("VPN settings saved.");
      vpnSettingsLoaded = false;
      await captureLoad();
    });
  };
  $("rotateVpn").onclick = () =>
    work(async () => {
      await captureApi("/vpn/rotate", {});
      message(
        "VPN rotation requested. The login queue keeps its current pause state.",
      );
      await captureLoad();
    });
  $("startCapture").onclick = () =>
    work(async () => {
      await captureApi("/pause", { paused: false });
      message(
        "Capture queue started. The next login waits for its IP checkpoint.",
      );
      await captureLoad();
    });
  $("pauseCapture").onclick = () =>
    work(async () => {
      await captureApi("/pause", { paused: true });
      message("Queue paused. The current capture can finish.");
      await captureLoad();
    });
  $("captureQueueForm").onsubmit = (e) => {
    e.preventDefault();
    work(async () => {
      const logins = $("captureLogins")
        .value.split(/[\s,]+/)
        .filter(Boolean);
      const data = await captureApi("/queue", { logins });
      const result = $("captureQueueResult");
      result.replaceChildren();
      for (const row of data.results)
        result.append(
          element(
            "p",
            row.login + ": " + (row.success ? "queued" : human(row.error)),
            row.success ? "fine ok" : "fine error",
          ),
        );
      $("captureLogins").value = "";
      await captureLoad();
    }, e.submitter);
  };
  $("pairCapture").onclick = () =>
    work(async () => {
      const profileId = $("captureProfile").value;
      const data = await captureApi("/pair", {});
      if (profileId !== $("captureProfile").value) return;
      pairingKey = data.pairingKey;
      $("copyCaptureKey").disabled = false;
      message(
        "Pairing key created. Copy it into the Twitch Capture companion.",
      );
      setTimeout(() => {
        pairingKey = "";
        $("copyCaptureKey").disabled = true;
      }, 60000);
    });
  $("copyCaptureKey").onclick = () =>
    work(async () => {
      if (!pairingKey) throw new Error("Create a fresh pairing key");
      await navigator.clipboard.writeText(pairingKey);
      pairingKey = "";
      $("copyCaptureKey").disabled = true;
      message("Pairing key copied. Paste it into the companion.");
    });
  setInterval(() => {
    if (!document.hidden && !busy && !$("capture").hidden)
      captureLoad().catch(() => {});
  }, 10000);
  Promise.all([sessionsLoad(), testsLoad(), captureLoad()]).catch((e) =>
    message(human(e.message), true),
  );
  // Only metadata polls automatically. Twitch verification remains an explicit read.
  setInterval(() => {
    if (!document.hidden && !busy && !$("lab").hidden)
      testsLoad().catch(() => {});
  }, 20000);
})();
