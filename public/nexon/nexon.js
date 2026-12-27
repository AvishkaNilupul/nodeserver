"use strict";
(() => {
  const $ = (s) => document.querySelector(s);
  let state = { accounts: [], jobs: [], active: null },
    helper = false,
    busy = false,
    refreshing = false;
  const node = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  const badge = (text, ok) =>
    node("span", text, "badge " + (ok ? "good" : "wait"));
  const date = (value) => (value ? new Date(value).toLocaleString() : "—");
  const createFeedback = node(
    "p",
    "Connect the Chrome helper before starting a signup.",
    "muted",
  );
  createFeedback.setAttribute("role", "status");
  $("#createButton").after(createFeedback);
  const notice = (text) => {
    $("#notice").textContent = text || "";
    createFeedback.textContent = text || "";
  };
  async function api(path, body) {
    const r = await fetch("/api/nexon" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      credentials: "same-origin",
      cache: "no-store",
    });
    const data = await r.json();
    if (!r.ok || !data.ok) throw Error(data.error || "Request failed");
    return data;
  }
  function tab(name) {
    document
      .querySelectorAll("[data-tab]")
      .forEach((b) => b.classList.toggle("selected", b.dataset.tab === name));
    ["accounts", "create", "activity"].forEach(
      (id) => ($("#" + id).hidden = id !== name),
    );
  }
  function render() {
    $("#total").textContent = state.accounts.length;
    $("#verified").textContent = state.accounts.filter(
      (a) => a.emailVerifiedAt,
    ).length;
    $("#logins").textContent = state.accounts.filter(
      (a) => a.freshLoginVerifiedAt,
    ).length;
    const needle = $("#search").value.toLowerCase(),
      rows = state.accounts.filter((a) =>
        (a.email + " " + a.nexonTag).toLowerCase().includes(needle),
      );
    $("#accountRows").replaceChildren();
    for (const a of rows) {
      const tr = node("tr"),
        who = node("td");
      who.append(node("b", a.email), node("small", a.nexonTag));
      tr.append(who, node("td", a.country));
      for (const [text, ok] of [
        [a.emailVerifiedAt ? "Verified" : "Pending", !!a.emailVerifiedAt],
        [
          a.freshLoginVerifiedAt ? "Passed" : "Untested",
          !!a.freshLoginVerifiedAt,
        ],
        [
          a.gameAccess === "verified" ? "Verified" : "Untested",
          a.gameAccess === "verified",
        ],
      ]) {
        const td = node("td");
        td.append(badge(text, ok));
        tr.append(td);
      }
      const td = node("td"),
        button = node("button", "View credentials");
      button.onclick = () => reveal(a.id);
      td.append(button);
      tr.append(td);
      $("#accountRows").append(tr);
    }
    $("#empty").hidden = rows.length > 0;
    $("#createButton").disabled = !!state.active || busy;
    $("#current").replaceChildren();
    if (state.active) {
      const j = state.active;
      $("#current").append(
        node("b", j.email || "Reserving inbox…"),
        node("p", j.status.replaceAll("_", " ")),
      );
      if (j.error)
        $("#current").append(node("p", j.error.replaceAll("_", " ")));
      if (j.status === "challenge")
        $("#current").append(
          node(
            "p",
            "Complete reCAPTCHA and click Continue in the signup window.",
          ),
        );
    } else $("#current").textContent = "No active signup.";
    $("#resume").hidden = !state.active;
    $("#cancel").hidden = !state.active;
    $("#history").replaceChildren();
    for (const j of state.jobs) {
      const section = node("article", null, "history-job");
      section.append(
        node("b", j.email || "Preparing"),
        node("p", j.status.replaceAll("_", " ") + " · " + date(j.createdAt)),
      );
      for (const e of [...j.events].reverse()) {
        const line = node("div", null, "event");
        line.append(
          node("time", date(e.at)),
          node(
            "span",
            e.type.replaceAll("_", " ") + (e.detail ? " · " + e.detail : ""),
          ),
        );
        section.append(line);
      }
      $("#history").append(section);
    }
  }
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      state = await api("/state");
      render();
    } catch (e) {
      notice(e.message);
    } finally {
      refreshing = false;
    }
  }
  function start(jobId) {
    if (!helper) {
      notice(
        "Load the Chrome helper and enable Allow in Incognito, then resume this attempt.",
      );
      return;
    }
    window.postMessage({ type: "NEXON_STUDIO_START", jobId }, location.origin);
    notice("Opening the private signup window…");
  }
  async function reveal(id) {
    try {
      const a = await api("/accounts/" + id + "/credentials", {});
      $("#credentialText").textContent =
        "Email: " +
        a.email +
        "\nPassword: " +
        a.password +
        "\nNexonTag: " +
        a.nexonTag;
      $("#credentials").showModal();
      setTimeout(() => {
        if ($("#credentials").open) $("#credentials").close();
      }, 60000);
    } catch (e) {
      notice(e.message);
    }
  }
  $("#credentials").addEventListener("close", () => {
    $("#credentialText").textContent = "";
  });
  document
    .querySelectorAll("[data-tab]")
    .forEach((b) => (b.onclick = () => tab(b.dataset.tab)));
  $("#search").oninput = render;
  $("#refresh").onclick = refresh;
  $("#resume").onclick = () => state.active && start(state.active.id);
  $("#cancel").onclick = async () => {
    if (
      !state.active ||
      !confirm(
        "Stop this attempt? Its mailbox and signup history will be retained.",
      )
    )
      return;
    try {
      await api("/signup/" + state.active.id + "/cancel", {});
      window.postMessage({ type: "NEXON_STUDIO_STOP" }, location.origin);
      await refresh();
      notice("Attempt stopped. Mailbox retained.");
    } catch (e) {
      notice(e.message);
    }
  };
  $("#createForm").onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!helper) {
      $("#create details").open = true;
      notice(
        "Connect the Chrome helper before reserving a new inbox. Setup is below.",
      );
      return;
    }
    busy = true;
    render();
    try {
      const form = new FormData(e.target);
      const r = await api("/signup", {
        country: form.get("country"),
        dateOfBirth: form.get("dateOfBirth"),
        fullName: form.get("fullName"),
        acceptTerms: form.get("acceptTerms") === "on",
      });
      e.target.elements.acceptTerms.checked = false;
      await refresh();
      start(r.job.id);
    } catch (err) {
      notice(err.message);
      await refresh();
    } finally {
      busy = false;
      render();
    }
  };
  $("#createForm").addEventListener(
    "invalid",
    (e) => notice(e.target.validationMessage),
    true,
  );
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    if (e.data?.type === "NEXON_STUDIO_READY") {
      helper = true;
      $("#helper").textContent = "Chrome helper connected";
      $("#helper").className = "badge good";
      createFeedback.textContent =
        "Helper connected. Complete the form, approve the required terms, then click Create account.";
    }
    if (e.data?.type === "NEXON_STUDIO_STATUS") {
      notice(String(e.data.message || "").slice(0, 250));
      void refresh();
    }
  });
  window.postMessage({ type: "NEXON_STUDIO_HELLO" }, location.origin);
  void refresh();
  setInterval(refresh, 10000);
})();
