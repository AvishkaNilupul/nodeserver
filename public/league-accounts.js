(() => {
  const element = (id) => document.getElementById(id);
  const stageNames = {
    signup_pending: "Signup pending",
    stock: "Stock",
    listing: "Publishing",
    listed: "On Eldorado",
    sold: "Sold",
    problem: "Needs attention",
  };
  let state;
  let editing = null;
  let secretTimer;
  let salesState = { listings: [], operations: [], sales: [] };
  let jobsState = [];
  let publication = null;
  let queuedRequests = null;

  function text(tag, value, className = "") {
    const node = document.createElement(tag);
    node.textContent = value;
    node.className = className;
    return node;
  }

  function date(value) {
    return value ? new Date(value).toLocaleString() : "Unverified";
  }

  function serverName(code) {
    return (
      state.servers.find((server) => server.code === code)?.name ||
      code ||
      "Unverified"
    );
  }

  async function api(url, body, method = "POST") {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401) {
      location.href =
        "/admin-login.html?next=" + encodeURIComponent(location.pathname);
      throw Error("Sign in required");
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw Error("The server could not return account data");
    }
    if (!response.ok || !data.success)
      throw Error(data.message || "Request failed");
    return data;
  }

  function clearSecrets() {
    document.querySelectorAll(".secret").forEach((node) => node.remove());
    clearTimeout(secretTimer);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearSecrets();
  });

  function renderMarket() {
    const root = element("market");
    root.replaceChildren();
    const permission = state.permission;
    let message = "Check Eldorado category access before preparing a sale.";
    if (permission.canSell === false)
      message = "Eldorado approval is required for this seller.";
    if (permission.canSell === true)
      message = "League account category access is enabled.";
    root.append(
      text("p", message, permission.canSell === true ? "good" : "warning"),
    );
    if (permission.checkedAt)
      root.append(
        text("p", "Last checked " + date(permission.checkedAt), "muted"),
      );
    if (permission.error) root.append(text("p", permission.error, "warning"));
  }

  async function reveal(account, row) {
    try {
      clearSecrets();
      const data = await api(
        "/api/league/accounts/" + account._id + "/credentials",
      );
      const lines = [
        account.stage === "signup_pending"
          ? "Reserved identity · signup unfinished"
          : "Saved Riot account",
        "Login: " + data.accountName,
        "Password: " + data.password,
        "Email: " + data.email,
        "Birth date: " + data.birthDate,
      ];
      row.append(text("pre", lines.join("\n"), "secret"));
      secretTimer = setTimeout(clearSecrets, 60000);
    } catch (error) {
      element("message").textContent = error.message;
    }
  }

  function renderAccounts() {
    const root = element("accounts");
    if (root.querySelector(".secret")) return;
    root.replaceChildren();
    const query = element("search").value.trim().toLowerCase();
    const stage = element("stage").value;
    const rows = state.accounts.filter((account) => {
      const values = [
        account.accountName,
        account.riotId,
        account.country,
        account.gameServer,
        account.requestedCountry,
        account.requestedServer,
        serverName(account.gameServer),
        serverName(account.requestedServer),
      ];
      return (
        (!stage || account.stage === stage) &&
        values.some((value) =>
          String(value || "")
            .toLowerCase()
            .includes(query),
        )
      );
    });
    if (!rows.length) {
      root.append(
        text(
          "p",
          state.accounts.length
            ? "No accounts match this filter."
            : "Created accounts will appear here after upload.",
          "empty",
        ),
      );
      return;
    }
    const list = text("div", "", "account-list");
    for (const account of rows) {
      const row = text("article", "", "account");
      const identity = text("div", "");
      identity.append(
        text("strong", account.accountName),
        text("small", account.riotId || "Riot ID unverified"),
        text(
          "small",
          account.signedUpAt
            ? "Created " + date(account.signedUpAt)
            : "Signup unfinished",
        ),
      );
      const region = text("div", "");
      region.append(
        text(
          "span",
          account.gameServer
            ? serverName(account.gameServer)
            : "Requested " + serverName(account.requestedServer),
          "pill",
        ),
        text(
          "small",
          account.regionCheckedAt
            ? "Server checked " + date(account.regionCheckedAt)
            : "League server unverified",
        ),
        text(
          "small",
          "Signup target " +
            (account.requestedCountry || "unknown") +
            " · proxy " +
            (account.proxyCountry || "unknown"),
        ),
      );
      const game = text("div", "");
      game.append(
        text(
          "span",
          account.gameInitialized
            ? "League setup checked"
            : "Needs League setup",
        ),
        text(
          "small",
          account.level == null ? "Level unverified" : "Level " + account.level,
        ),
        text(
          "small",
          (account.skinCount ?? "?") +
            " standard skins · " +
            (account.championCount ?? "?") +
            " champions",
        ),
      );
      const status = text("div", "");
      status.append(
        text("span", stageNames[account.stage] || account.stage, "pill"),
        text(
          "small",
          account.blockers.join(" · ") || "Account checks complete",
          account.blockers.length ? "warning" : "good",
        ),
      );
      if (account.listingUrl) {
        try {
          const url = new URL(account.listingUrl);
          if (
            url.protocol === "https:" &&
            ["www.eldorado.gg", "eldorado.gg"].includes(url.hostname)
          ) {
            const link = text("a", "View listing");
            link.href = url.href;
            link.target = "_blank";
            link.rel = "noopener";
            status.append(link);
          }
        } catch {}
      }
      const actions = text("div", "", "actions");
      const details = text("button", "Details");
      const revealButton = text("button", "Reveal");
      details.onclick = () => openDetails(account);
      revealButton.onclick = () => reveal(account, row);
      actions.append(details, revealButton);
      if (account.stage === "stock") {
        const publishButton = text("button", "Publish");
        publishButton.disabled = !!account.publishingBlockers?.length;
        publishButton.title = (account.publishingBlockers || []).join(" · ");
        publishButton.onclick = () => openPublication(account);
        actions.append(publishButton);
        if (account.publishingBlockers?.length)
          status.append(
            text(
              "small",
              "Before publishing: " + account.publishingBlockers.join(" · "),
              "muted",
            ),
          );
      }
      row.append(identity, region, game, status, actions);
      list.append(row);
    }
    root.append(list);
  }

  function render() {
    const summary = element("summary");
    summary.replaceChildren();
    for (const [name, value] of [
      ["Completed", state.summary.completed],
      ["Signup pending", state.summary.pending],
      ["Verified servers", state.summary.regions],
      ["Checks complete", state.summary.ready],
      ["Listed", state.summary.listed],
      ["Sold", state.summary.sold],
    ]) {
      const box = text("div", "", "stat");
      box.append(text("strong", value), text("span", name));
      summary.append(box);
    }
    const select = element("gameServer");
    const previous = select.value;
    select.replaceChildren(new Option("Unverified", ""));
    for (const server of state.servers)
      select.append(
        new Option(server.name + " (" + server.code + ")", server.code),
      );
    select.value = previous;
    renderAccounts();
    renderMarket();
    renderSales();
    renderJobs();
  }

  function openDetails(account) {
    clearSecrets();
    editing = account;
    const form = element("edit");
    form.reset();
    element("detailsTitle").textContent = account.accountName;
    element("detailStatus").textContent =
      stageNames[account.stage] + " · " + account.blockers.join(" · ");
    element("editMessage").textContent = "";
    for (const key of [
      "riotId",
      "rank",
      "previousRank",
      "level",
      "skinCount",
      "championCount",
      "blueEssence",
      "riotPoints",
      "notes",
      "gameEvidence",
    ]) {
      form.elements[key].value = account[key] ?? "";
    }
    for (const key of ["rankedReady", "tutorialStarted", "tutorialCompleted"])
      form.elements[key].value =
        account[key] == null ? "" : String(account[key]);
    element("inventoryStatus").textContent = account.inventoryCheckedAt
      ? "Inventory checked " +
        date(account.inventoryCheckedAt) +
        ": " +
        account.inventoryEvidence
      : "Inventory has not been verified for publication.";
    form.elements.country.value = account.country || "";
    form.elements.gameServer.value = account.gameServer || "";
    form.elements.evidence.value = account.regionEvidence || "";
    form.elements.gameInitialized.checked = !!account.gameInitialized;
    form.elements.emailVerified.checked = !!account.emailVerified;
    form.elements.loginVerified.checked = !!account.loginVerifiedAt;
    const locked = ["listing", "listed", "sold"].includes(account.stage);
    element("checks").disabled = locked || account.stage === "signup_pending";
    element("save").disabled = locked;
    element("details").showModal();
  }

  element("edit").onsubmit = async (event) => {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    const body = {};
    for (const key of ["riotId", "rank", "previousRank", "notes"])
      body[key] = fields[key].value;
    for (const key of [
      "level",
      "skinCount",
      "championCount",
      "blueEssence",
      "riotPoints",
    ]) {
      body[key] = fields[key].value === "" ? null : Number(fields[key].value);
    }
    for (const key of ["rankedReady", "tutorialStarted", "tutorialCompleted"])
      body[key] =
        fields[key].value === "" ? null : fields[key].value === "true";
    if (fields.inventoryCheck.value.trim())
      body.inventoryCheck = fields.inventoryCheck.value.trim();
    if (editing.stage !== "signup_pending") {
      body.emailVerified = fields.emailVerified.checked;
      body.loginVerified = fields.loginVerified.checked;
      body.gameInitialized = fields.gameInitialized.checked;
      body.gameEvidence = fields.gameEvidence.value.trim();
      if (fields.regionChecked.checked) {
        body.regionCheck = {
          country: fields.country.value.trim().toUpperCase(),
          gameServer: fields.gameServer.value,
          evidence: fields.evidence.value.trim(),
        };
      }
    }
    try {
      element("save").disabled = true;
      await api("/api/league/accounts/" + editing._id, body, "PATCH");
      element("details").close();
      await load();
    } catch (error) {
      element("editMessage").textContent = error.message;
    } finally {
      element("save").disabled = false;
    }
  };
  element("close").onclick = () => element("details").close();

  function renderSales() {
    const root = element("sales");
    root.replaceChildren();
    if (!salesState.listings.length)
      root.append(
        text(
          "p",
          "No League offers have been published. Complete an account’s inventory checks, then use Publish.",
          "empty",
        ),
      );
    for (const listing of salesState.listings) {
      const row = text("article", "", "sale-card");
      row.append(
        text("strong", listing.title),
        text(
          "p",
          listing.status +
            " · $" +
            Number(listing.priceUsd).toFixed(2) +
            " · remote stock " +
            (listing.remoteQuantity ?? "unconfirmed"),
        ),
      );
      if (listing.lastError)
        row.append(text("p", listing.lastError, "warning"));
      if (listing.lastCheckedAt)
        row.append(
          text("small", "Last checked " + date(listing.lastCheckedAt), "muted"),
        );
      if (/^https:\/\/www\.eldorado\.gg\//.test(listing.url)) {
        const link = text("a", "View offer");
        link.href = listing.url;
        link.target = "_blank";
        link.rel = "noopener";
        row.append(link);
      }
      root.append(row);
    }
    for (const op of salesState.operations.filter(
      (o) => !["confirmed", "rejected"].includes(o.state),
    ))
      root.append(
        text(
          "p",
          "Publication " +
            op.state +
            " · " +
            op.accountIds.length +
            " account(s). " +
            (op.error || "Its inventory remains reserved."),
          "warning",
        ),
      );
    for (const sale of salesState.sales || [])
      root.append(
        text(
          "p",
          "Order " +
            sale.orderId +
            " · " +
            sale.state +
            " · " +
            sale.accountIds.length +
            " account(s)" +
            (sale.needsAttention ? " · Needs attention" : ""),
          sale.needsAttention ? "warning" : "muted",
        ),
      );
  }
  function renderJobs() {
    const select = element("jobServer"),
      value = select.value;
    select.replaceChildren();
    for (const server of state.servers)
      select.append(
        new Option(server.name + " (" + server.code + ")", server.code),
      );
    select.value = value || "EUW1";
    const root = element("jobs");
    root.replaceChildren();
    if (!jobsState.length)
      root.append(text("p", "No server creation jobs.", "muted"));
    for (const job of jobsState)
      root.append(
        text(
          "p",
          job.requestedServer +
            " · " +
            job.state +
            (job.message ? " · " + job.message : "") +
            (job.localId ? " · identity " + job.localId.slice(0, 8) : ""),
          "job-row",
        ),
      );
  }
  async function previewPublication() {
    if (!publication) return;
    const data = await api("/api/league/sales/preview", {
      accountIds: [publication.account._id],
      priceUsd: Number(element("publishPrice").value),
    });
    element("publicationPreview").replaceChildren(
      text("h3", data.title),
      text("p", data.description),
      text(
        "p",
        data.listing
          ? "Adds to the existing offer at $" + Number(data.priceUsd).toFixed(2)
          : "New offer at $" + Number(data.priceUsd).toFixed(2),
      ),
    );
  }
  async function openPublication(account) {
    publication = { account, requestKey: crypto.randomUUID() };
    element("publicationMessage").textContent = "";
    element("publicationPreview").replaceChildren();
    element("publication").showModal();
    element("publishSubmit").disabled = true;
    try {
      await previewPublication();
      element("publishSubmit").disabled = false;
    } catch (error) {
      element("publicationMessage").textContent = error.message;
    }
  }
  element("closePublication").onclick = () => element("publication").close();
  element("publishPrice").onchange = async () => {
    element("publishSubmit").disabled = true;
    try {
      await previewPublication();
      element("publishSubmit").disabled = false;
      element("publicationMessage").textContent = "";
    } catch (error) {
      element("publicationMessage").textContent = error.message;
    }
  };
  element("publishForm").onsubmit = async (event) => {
    event.preventDefault();
    element("publishSubmit").disabled = true;
    try {
      const data = await api("/api/league/sales/publish", {
        accountIds: [publication.account._id],
        priceUsd: Number(element("publishPrice").value),
        requestKey: publication.requestKey,
      });
      element("publicationMessage").textContent =
        data.operation.state === "confirmed"
          ? "Publication confirmed."
          : "Publication " +
            data.operation.state +
            ". " +
            (data.operation.error ||
              "Reconcile before trying another request.");
      await load();
    } catch (error) {
      element("publicationMessage").textContent = error.message;
    } finally {
      element("publishSubmit").disabled = false;
    }
  };
  element("syncSales").onclick = async () => {
    element("syncSales").disabled = true;
    try {
      await api("/api/league/sales/sync", {});
      await load();
    } catch (error) {
      element("message").textContent = error.message;
    } finally {
      element("syncSales").disabled = false;
    }
  };
  element("queueJob").onsubmit = async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    try {
      const server = state.servers.find(
          (s) => s.code === element("jobServer").value,
        ),
        count = Number(element("jobCount").value);
      if (!Number.isInteger(count) || count < 1 || count > 20)
        throw Error("Choose one to twenty accounts");
      const target = server.code + ":" + count;
      if (!queuedRequests || queuedRequests.target !== target)
        queuedRequests = {
          target,
          keys: Array.from({ length: count }, () => crypto.randomUUID()),
        };
      for (const requestKey of queuedRequests.keys)
        await api("/api/league/jobs", {
          requestKey,
          requestedServer: server.code,
          requestedCountry: server.country,
        });
      queuedRequests = null;
      await load();
      element("message").textContent =
        "Creation jobs queued. The Mac provider handles the browser steps.";
    } catch (error) {
      element("message").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };

  async function load() {
    try {
      state = await api("/api/league/accounts");
      const extra = await Promise.allSettled([
        api("/api/league/sales"),
        api("/api/league/jobs"),
      ]);
      if (extra[0].status === "fulfilled") salesState = extra[0].value;
      if (extra[1].status === "fulfilled") jobsState = extra[1].value.jobs;
      render();
      element("message").textContent = extra.some(
        (result) => result.status === "rejected",
      )
        ? "Some marketplace or creator-job information could not be loaded."
        : "";
    } catch (error) {
      element("message").textContent = error.message;
    }
  }
  element("refresh").onclick = () => {
    clearSecrets();
    load();
  };
  element("search").oninput = renderAccounts;
  element("stage").onchange = renderAccounts;
  element("permission").onclick = async () => {
    element("permission").disabled = true;
    try {
      const data = await api("/api/league/eldorado/check", {});
      state.permission = data.permission;
      renderMarket();
    } catch (error) {
      element("message").textContent = error.message;
    } finally {
      element("permission").disabled = false;
    }
  };
  load();
  setInterval(() => {
    if (!document.hidden) load();
  }, 15000);
})();
