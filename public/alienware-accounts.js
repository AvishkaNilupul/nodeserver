(() => {
  const $ = id => document.getElementById(id);
  let accounts = [], busy = false;
  const revealed = new Map();
  const num = value => typeof value === "number" ? value.toLocaleString() : "—";
  const date = value => value && Number.isFinite(+new Date(value)) ? new Date(value).toLocaleString() : "Not recorded";
  const label = value => String(value || "Not configured").replaceAll("_", " ");
  function el(tag, text, cls) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (cls) node.className = cls; return node; }
  function notice(message) { $("notice").textContent = message; $("notice").hidden = !message; }
  async function api(path, options = {}) {
    const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...options });
    if (response.status === 401) { location.assign("/admin-login.html"); throw new Error("Sign in to view this page"); }
    const body = await response.json();
    if (!response.ok || !body.success) throw new Error(body.message || "Request could not be completed");
    return body;
  }
  function detail(list, title, value) { list.append(el("dt", title), el("dd", value)); }
  function renderAccounts() {
    const container = $("accounts"); container.replaceChildren();
    for (const account of accounts) {
      const s = account.snapshot || {};
      const fresh = account.lastHeartbeatAt && Date.now() - +new Date(account.lastHeartbeatAt) < 15 * 60000;
      const card = el("article", undefined, "account"), head = el("div", undefined, "account-head"), title = el("div");
      title.append(el("h3", account.account), el("div", account.email || "Email not synced yet", "email"));
      head.append(title, el("span", fresh ? (s.status === "running" ? "Running · " + label(s.phase) : "Phone connected") : "Sync is stale", "badge" + (fresh ? "" : " stale")));
      const body = el("div", undefined, "account-body"), balance = el("div", num(s.redeemableArp), "balance");
      balance.append(el("span", "redeemable ARP"));
      const progress = el("div", undefined, "progress"), bar = el("i");
      bar.style.width = Math.max(0, Math.min(100, (s.redeemableArp || 0) / 20)) + "%"; progress.append(bar);
      body.append(balance, progress, el("small", num(Math.max(0, 2000 - (s.redeemableArp || 0))) + " ARP to the 2,000 goal"));
      const stats = el("div", undefined, "stats");
      for (const [name, value] of [["Lifetime ARP", num(s.lifetimeArp)], ["Twitch today", num(s.twitchArp)], ["Site today", num(s.timeOnSiteArp) + " / " + num(s.timeOnSiteCap)]]) {
        const cell = el("div", undefined, "stat"); cell.append(el("small", name), el("b", value)); stats.append(cell);
      }
      const list = el("dl", undefined, "details");
      detail(list, "Twitch", account.twitchLogin || "Not synced");
      detail(list, "Daily login", "Streak " + num(s.streakDay) + " · calendar " + num(s.calendarDay));
      detail(list, "Calendar", s.calendarReward || "Not recorded");
      detail(list, "Battle pass", label(s.battlePass?.status) + " · " + num(s.battlePass?.tokens) + " tokens");
      detail(list, "Scion", label(s.rewardActions?.scion?.status));
      detail(list, "Token exchange", label(s.rewardActions?.store?.status));
      detail(list, "Birthday gift", label(s.bonusActions?.birthday?.status));
      detail(list, "Next phone run", date(s.nextAttemptAt));
      body.append(stats, list);
      card.append(head, body, el("div", "Last successful Arena check: " + date(s.lastSuccessAt || s.checkedAt), "account-foot"));
      container.append(card);
    }
    if (!accounts.length) container.append(el("div", "Waiting for the first phone sync.", "empty"));
  }
  async function reveal(account, key) {
    const id = account.account + ":" + key.giveawayId;
    if (!revealed.has(id)) {
      const result = await api("/api/alienware/accounts/" + encodeURIComponent(account.account) + "/keys/" + key.giveawayId + "/reveal", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      revealed.set(id, result.code);
    }
    return revealed.get(id);
  }
  function renderKeys() {
    const query = $("search").value.trim().toLowerCase(), accountFilter = $("accountFilter").value;
    const rows = [];
    for (const account of accounts) for (const key of account.keys || []) {
      if ((!accountFilter || account.account === accountFilter) && (key.title + " " + account.account).toLowerCase().includes(query)) rows.push({ account, key });
    }
    rows.sort((a, b) => (+new Date(b.key.assignedAt) || 0) - (+new Date(a.key.assignedAt) || 0));
    const table = $("keys"); table.replaceChildren();
    for (const { account, key } of rows) {
      const tr = el("tr"), title = el("td"), link = el("a", key.title); link.href = key.url; link.target = "_blank"; link.rel = "noopener noreferrer";
      title.append(link, el("small", "Saved giveaway · redemption unverified"));
      const code = el("td", revealed.get(account.account + ":" + key.giveawayId) || key.codeHint || "••••••••", "code");
      const buttons = el("div", undefined, "actions"), actions = el("td");
      for (const action of ["Reveal", "Copy"]) {
        const button = el("button", action, "button secondary"); button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            const value = await reveal(account, key); code.textContent = value;
            if (action === "Copy") { await navigator.clipboard.writeText(value); button.textContent = "Copied"; setTimeout(() => { button.textContent = "Copy"; }, 1500); }
            notice("");
          } catch (error) { notice(error.message); }
          finally { button.disabled = false; }
        }); buttons.append(button);
      }
      actions.append(buttons); tr.append(title, el("td", account.account), el("td", key.assignedAt ? new Date(key.assignedAt).toLocaleDateString() : "—"), code, actions); table.append(tr);
    }
    $("emptyKeys").hidden = rows.length > 0; $("keyCount").textContent = rows.length + " codes";
  }
  async function refresh() {
    if (busy) return; busy = true; $("refresh").disabled = true;
    try {
      accounts = (await api("/api/alienware/accounts")).accounts;
      $("totalArp").textContent = num(accounts.reduce((n, a) => n + (a.snapshot?.redeemableArp || 0), 0));
      $("totalKeys").textContent = num(accounts.reduce((n, a) => n + (a.keys?.length || 0), 0));
      const fresh = accounts.filter(a => a.lastHeartbeatAt && Date.now() - +new Date(a.lastHeartbeatAt) < 15 * 60000).length;
      $("phoneStatus").textContent = accounts.length ? fresh + " / " + accounts.length + " synced" : "Waiting";
      const latest = Math.max(...accounts.map(a => +new Date(a.lastHeartbeatAt) || 0), 0);
      $("lastSync").textContent = latest ? "Last received " + date(latest) : "No phone snapshot received";
      const select = $("accountFilter"), known = new Set([...select.options].map(x => x.value));
      for (const account of accounts) if (!known.has(account.account)) { const option = el("option", account.account); option.value = account.account; select.append(option); }
      renderAccounts(); renderKeys(); notice("");
    } catch (error) { notice(error.message); }
    finally { busy = false; $("refresh").disabled = false; }
  }
  $("refresh").addEventListener("click", refresh); $("search").addEventListener("input", renderKeys); $("accountFilter").addEventListener("change", renderKeys);
  document.addEventListener("visibilitychange", () => { if (document.hidden) { revealed.clear(); renderKeys(); } else refresh(); });
  refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 30000);
})();
