// JavaScript, Nexon Studio browser UI, Node.js 20, MapleStory Global.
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
    ["accounts", "sales", "create", "activity"].forEach(
      (id) => ($("#" + id).hidden = id !== name),
    );
  }
  const selection = new Set();
  let selling = false,
    saleKey = "maple-na";
  const offers = () =>
    state.sales?.offers || (state.sales ? [state.sales] : []);
  const selectedOffer = () =>
    offers().find((s) => (s.key || "maple-na") === saleKey);
  $("#saleProfile").onchange = () => {
    saleKey = $("#saleProfile").value;
    selection.clear();
    $("#saleResult").textContent = "";
    renderSales();
  };
  function unitFor(id) {
    for (const s of offers()) {
      const unit = s.units.find((u) => u.id === id);
      if (unit) return unit;
      if (s.queue.includes(id)) return { state: "queued" };
    }
    return null;
  }
  function renderSales() {
    const picker = $("#saleProfile");
    picker.replaceChildren(
      ...offers().map((s) => {
        const option = node("option", s.title + " · $" + s.price.toFixed(2));
        option.value = s.key || "maple-na";
        return option;
      }),
    );
    picker.value = saleKey;
    picker.disabled = selling;
    const s = selectedOffer();
    $('[data-tab="sales"]').hidden = !s;
    if (!s) return;
    $("#offerTitle").textContent = s.title;
    $("#offerCopy").textContent = s.description;
    $("#offerPrice").textContent = "$" + s.price.toFixed(2) + " USD";
    $("#offerStatus").textContent = s.pending
      ? "Checking publication"
      : s.status +
        " · " +
        s.quantity +
        (s.status === "Active" ? " on sale" : " reserved");
    $("#offerLink").hidden = !s.url;
    if (s.url) $("#offerLink").href = s.url;
    const incident = s.lastMailIncident;
    $("#saleHealth").textContent = [
      s.issue && "Check required — " + s.issue.replaceAll("_", " "),
      s.command && "Waiting for " + s.command,
      s.lastPause &&
        "Last pause " +
          date(s.lastPause.at) +
          " (" +
          s.lastPause.reason.replaceAll("_", " ") +
          ")",
      incident &&
        "Mailbox " +
          incident.unit +
          " " +
          (incident.outcome === "recovered" ? "recovered" : "failed") +
          " after " +
          incident.attempts +
          (incident.attempts === 1 ? " attempt" : " attempts") +
          " at " +
          date(incident.at) +
          " (" +
          incident.reason.replaceAll("_", " ") +
          ")",
      s.lastHealthCheck && "Mail verified " + date(s.lastHealthCheck),
      s.checkedAt && "Last sync " + date(s.checkedAt),
    ]
      .filter(Boolean)
      .join(" · ");
    const list = $("#saleInventory");
    list.replaceChildren();
    for (const a of state.accounts) {
      const u = unitFor(a.id);
      const eligible =
        !u &&
        (a.saleProfile || "maple-na") === saleKey &&
        (saleKey === "maple-na"
          ? a.gameAccess !== "verified"
          : a.gameAccess === "verified") &&
        a.country === "US" &&
        a.emailVerifiedAt &&
        a.freshLoginVerifiedAt;
      if (!eligible) selection.delete(a.id);
      const row = node("label", null, "sale-row"),
        box = node("input"),
        who = node("span");
      box.type = "checkbox";
      box.checked = selection.has(a.id);
      box.disabled =
        !eligible ||
        selling ||
        (!box.checked && selection.size >= (s.maxUnits || 2));
      box.onchange = () => {
        if (box.checked) selection.add(a.id);
        else selection.delete(a.id);
        $("#saleResult").textContent = "";
        renderSales();
      };
      who.append(node("b", a.nexonTag), node("small", a.email));
      if (u?.orderId)
        who.append(node("small", u.orderId + " · " + date(u.soldAt)));
      row.append(
        box,
        who,
        badge(u?.state || (eligible ? "Available" : "Ineligible"), !!eligible),
      );
      list.append(row);
    }
    for (const b of document.querySelectorAll("#saleActions [data-op]")) {
      const op = b.dataset.op;
      b.hidden =
        op === "cancel"
          ? !s.queue.length
          : op === "pause"
            ? s.status !== "Active"
            : op === "resume"
              ? !["Paused", "Closed"].includes(s.status) || !s.quantity
              : op === "sync"
                ? !s.url && !s.pending
                : false;
      b.disabled =
        selling ||
        !!s.command ||
        (["check", "queue"].includes(op) && !selection.size) ||
        (op === "queue" && (!!s.queue.length || s.pending));
    }
  }
  $("#saleActions").onclick = async (e) => {
    const op = e.target.dataset.op;
    if (!op || selling) return;
    const ids = [...selection],
      price = selectedOffer().price;
    if (
      op === "queue" &&
      !confirm(
        "Publish " +
          ids.length +
          " account(s) at $" +
          price.toFixed(2) +
          " each on Eldorado? This sends the account and seven-day viewer passwords for instant delivery. The original inbox stays private. Limited mail access can lead to removal or refund.",
      )
    )
      return;
    if (op === "resume" && !confirm("Put the remaining accounts back on sale?"))
      return;
    selling = true;
    renderSales();
    const result = $("#saleResult");
    result.textContent =
      op === "check" ? "Checking mailbox ownership and access…" : "Submitting…";
    try {
      const response = await api("/sales", {
        key: saleKey,
        op,
        ids,
        price,
        limitedMail: op === "queue",
      });
      if (op === "queue") selection.clear();
      result.textContent = response.checked
        ? response.checked +
          " checked. Login records and exclusive inbox reads passed."
        : "Request accepted. The worker checks for updates every minute.";
    } catch (err) {
      result.textContent = err.message.replaceAll("_", " ");
    } finally {
      selling = false;
      await refresh();
      renderSales();
    }
  };
  function render() {
    renderSales();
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
      const reserved = unitFor(a.id);
      td.append(reserved ? badge(reserved.state, false) : button);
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
