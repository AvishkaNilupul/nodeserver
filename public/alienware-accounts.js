(() => {
  const $ = id => document.getElementById(id);
  let accounts = [], sales = {}, busy = false, toggling = false;
  const states = { in_stock: "Available", in_unit: "Allocated", sold: "Sold", held: "Held", review: "Review",
    archive: "Archive", pending: "Pending", closed: "Closed", expired: "Closed", expiring: "Closing", dead: "Unavailable" };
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
  function earningOpportunities(snapshot) {
    const data = snapshot.opportunities;
    if (!data) return null;
    if (data.status !== "checked") return el("p", "Earning opportunities could not be checked.", "quiet");
    const pending = (data.items || []).filter(item => !["complete", "automatic", "scheduled"].includes(item.status));
    const panel = el("details", undefined, "opportunity-panel");
    panel.append(el("summary", pending.length + " earning opportunities to check"));
    panel.append(el("small", "Checked " + date(data.checkedAt)));
    const list = el("ul");
    for (const item of pending) {
      if (!/^\/(?:quests\/\d+|steam\/quests\/[a-z0-9-]+|steam\/community-event\/[a-z0-9-]+|ucf\/show\/\d+(?:\/[\w-]+)*)$/.test(item.path)) continue;
      const row = el("li"), link = el("a", item.title);
      link.href = "https://www.alienwarearena.com" + item.path;
      link.target = "_blank"; link.rel = "noopener noreferrer";
      const reward = typeof item.rewardArp === "number" ? item.rewardArp + " ARP if completed · " : "";
      row.append(link, el("small", reward + label(item.status)), el("small", item.note));
      list.append(row);
    }
    if (!pending.length) list.append(el("li", "No additional unfinished quests found."));
    panel.append(list);
    return panel;
  }
  function steamProgress(snapshot) {
    const data = snapshot.steamAutomation;
    if (!data || data.status === 'disabled') return null;
    const panel = el('details', undefined, 'steam-panel opportunity-panel');
    const phase = {idle:'Checking eligibility',queued:'Session queued',connecting:'Connecting',playing:'Recording playtime',settling:'Settling Steam minutes',completed:'Checking quest credit',failed:'Session needs attention'}[data.phase] || label(data.status);
    panel.append(el('summary', 'Steam · ' + phase + ' · ' + num(data.verifiedArp || 0) + ' ARP verified'));
    if (data.phase === 'playing' || data.phase === 'settling') panel.append(el('p', 'Recorded minutes update after the Steam session closes. Alienware credit is checked separately.', 'quiet'));
    if (data.steamID) panel.append(el('small', 'Linked Steam: ' + data.steamID));
    if (data.lastError) panel.append(el('p', label(data.lastError), 'quiet'));
    if (data.status === 'unavailable') panel.append(el('p', 'Steam check unavailable; scheduled to retry.', 'quiet'));
    const list = el('ul');
    for (const item of data.items || []) {
      if (!/^\/steam\/(quests|community-event)\/[a-z0-9-]+$/.test(item.path)) continue;
      const row = el('li'), link = el('a', item.title);
      link.href = 'https://www.alienwarearena.com' + item.path;
      link.target = '_blank'; link.rel = 'noopener noreferrer';
      row.append(link, el('small', label(item.status)));
      if (item.requiredMinutes) row.append(el('small', num(item.playedMinutes || 0) + ' / ' + num(item.requiredMinutes) + ' Steam minutes recorded'));
      if (item.verifiedArp) row.append(el('small', num(item.verifiedArp) + ' ARP verified'));
      list.append(row);
    }
    panel.append(list); return panel;
  }
  function renderAccounts() {
    const container = $("accounts");
    const expanded = new Set([...container.querySelectorAll(".account")]
      .filter(card => card.querySelector(".opportunity-panel:not(.steam-panel)")?.open).map(card => card.dataset.account));
    const steamExpanded = new Set([...container.querySelectorAll(".account")].filter(card => card.querySelector(".steam-panel")?.open).map(card => card.dataset.account));
    container.replaceChildren();
    for (const account of accounts) {
      const s = account.snapshot || {};
      const fresh = account.lastHeartbeatAt && Date.now() - +new Date(account.lastHeartbeatAt) < 15 * 60000;
      const card = el("article", undefined, "account"), head = el("div", undefined, "account-head"), title = el("div");
      card.dataset.account = account.account;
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
      const steam = steamProgress(s);
      if (steam) { steam.open = steamExpanded.has(account.account); body.append(steam); }
      const opportunities = earningOpportunities(s);
      if (opportunities) {
        if (opportunities.tagName === "DETAILS") opportunities.open = expanded.has(account.account);
        body.append(opportunities);
      }
      card.append(head, body, el("div", "Last successful Arena check: " + date(s.lastSuccessAt || s.checkedAt), "account-foot"));
      container.append(card);
    }
    if (!accounts.length) container.append(el("div", "Waiting for the first phone sync.", "empty"));
  }
  function renderSales() {
    const toggle = $("toggleListing"), cfg = sales;
    toggle.textContent = cfg.enabled ? "Pause auto-list" : "Enable auto-list";
    toggle.disabled = toggling;
    toggle.setAttribute("aria-pressed", String(cfg.enabled));
    const status = !cfg.enabled ? "Auto-list paused" : cfg.publishing ? "Auto-list on" : "Waiting for shop settings";
    $("shopStatus").textContent = status + " · Checked every 5 min · Sales close " + cfg.leadHours + "h before expiry";
    const select = $("saleFilter"), selected = select.value;
    select.replaceChildren(new Option("All statuses", ""));
    for (const [state, count] of Object.entries(cfg.counts)) select.add(new Option((states[state] || state) + " (" + count + ")", state));
    if (cfg.counts[selected]) select.value = selected;
    const container = $("offers");
    const expanded = new Set([...container.querySelectorAll("details[open]")].map(d => d.dataset.id));
    const existing = new Map([...container.querySelectorAll("img")].map(img => [img.dataset.id, img]));
    container.replaceChildren();
    for (const p of cfg.listings) {
      const card = el("article", undefined, "offer"), info = el("div"), img = existing.get(p.id) || el("img");
      const imagePath = "/api/alienware/covers/" + p.id + "?version=" + encodeURIComponent(p.expires || "preview");
      if (img.getAttribute("src") !== imagePath) { img.src = imagePath; img.alt = ""; img.dataset.id = p.id; }
      const cover = el("a"); cover.href = img.src; cover.target = "_blank"; cover.rel = "noopener";
      cover.setAttribute("aria-label", "View cover for " + p.title); cover.append(img);
      const meta = el("div", undefined, "offer-meta");
      meta.append(el("span", p.status, p.status === "active" ? "badge" : "badge stale"),
        el("b", "$" + p.price.toFixed(2)), el("span", p.quantity + " available"));
      const detail = el("details"); detail.dataset.id = p.id; detail.open = expanded.has(p.id);
      detail.append(el("summary", "Description & redemption"), el("p", p.description));
      info.append(meta, el("h3", p.title), el("small", p.cutoff ? "Expires " + p.expires + " · Auto-delist " +
        new Date(p.cutoff).toUTCString() : "On hold until the redemption deadline is verified."), detail);
      if (p.url && p.status === "active") { const link = el("a", "View on Eldorado"); link.href = p.url; link.target = "_blank"; link.rel = "noopener noreferrer"; info.append(link); }
      card.append(cover, info); container.append(card);
    }
    if (!cfg.listings.length) container.append(el("p", "No reviewed packs yet.", "empty"));
  }
  $("toggleListing").addEventListener("click", async () => {
    if (busy || toggling) return;
    toggling = true; $("toggleListing").disabled = true;
    try {
      await api("/api/alienware/auto-list", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !sales.enabled }) });
      await refresh();
    } catch (error) { notice(error.message); }
    finally { toggling = false; $("toggleListing").disabled = false; }
  });
  async function reveal(account, key) {
    const id = account.account + ":" + key.giveawayId;
    if (!revealed.has(id)) {
      const result = await api("/api/alienware/accounts/" + encodeURIComponent(account.account) + "/keys/" + key.giveawayId + "/reveal", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      revealed.set(id, result.code);
    }
    return revealed.get(id);
  }
  function openReview(key) {
    const form = $("reviewForm");
    form.reset();
    form.dataset.id = key.giveawayId;
    $("reviewTitle").textContent = key.title;
    $("reviewError").textContent = "";
    $("campaignFields").hidden = key.review === "deadline";
    for (const input of $("campaignFields").querySelectorAll("input")) input.disabled = $("campaignFields").hidden;
    $("review").showModal();
  }
  $("cancelReview").onclick = () => $("review").close();
  $("reviewForm").onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget, button = form.querySelector("[type=submit]");
    button.disabled = true;
    try {
      const fields = Object.fromEntries(new FormData(form));
      await api("/api/alienware/review/" + form.dataset.id, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...fields, verified: fields.verified === "on" }) });
      $("review").close();
      await refresh();
    } catch (err) { $("reviewError").textContent = err.message; }
    finally { button.disabled = false; }
  };
  function renderKeys() {
    const query = $("search").value.trim().toLowerCase(), accountFilter = $("accountFilter").value;
    const rows = [];
    for (const account of accounts) for (const key of account.keys || []) {
      if ($("saleFilter").value && key.shop.state !== $("saleFilter").value) continue;
      if ((!accountFilter || account.account === accountFilter) && (key.title + " " + account.account).toLowerCase().includes(query)) rows.push({ account, key });
    }
    rows.sort((a, b) => (+new Date(b.key.assignedAt) || 0) - (+new Date(a.key.assignedAt) || 0));
    const table = $("keys"); table.replaceChildren();
    for (const { account, key } of rows) {
      const tr = el("tr"), title = el("td"), link = el("a", key.title); link.href = key.url; link.target = "_blank"; link.rel = "noopener noreferrer";
      title.append(link, el("small", key.shop.reason));
      if (key.unusedConfirmedAt) title.append(el("small", "Unused at intake · " + new Date(key.unusedConfirmedAt).toISOString().slice(0, 10)));
      const status = el("td");
      status.append(el("span", states[key.shop.state] || key.shop.state, "state " + key.shop.state));
      const code = el("td", revealed.get(account.account + ":" + key.giveawayId) || key.codeHint || "••••••••", "code");
      const buttons = el("div", undefined, "actions"), actions = el("td");
      if (key.review) {
        const button = el("button", "Review", "button");
        button.onclick = () => openReview(key);
        buttons.append(button);
      }
      if (key.shop.locked) buttons.append(el("span", "Locked", "quiet"));
      else for (const action of ["Reveal", "Copy"]) {
        const button = el("button", action, "button secondary"); button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            const value = await reveal(account, key); code.textContent = value;
            if (!key.shop.locked) await refresh();
            if (action === "Copy") { await navigator.clipboard.writeText(value); button.textContent = "Copied"; setTimeout(() => { button.textContent = "Copy"; }, 1500); }
            notice("");
          } catch (error) { notice(error.message); }
          finally { button.disabled = false; }
        }); buttons.append(button);
      }
      actions.append(buttons); tr.append(title, el("td", account.account), el("td", key.assignedAt ? new Date(key.assignedAt).toLocaleDateString() : "—"), status, code, actions); table.append(tr);
    }
    $("emptyKeys").hidden = rows.length > 0; $("keyCount").textContent = rows.length + " codes";
  }
  async function refresh() {
    if (busy) return; busy = true; $("refresh").disabled = true;
    try {
      ({ accounts, sales } = await api("/api/alienware/accounts"));
      for (const a of accounts) for (const k of a.keys) if (k.shop.locked) revealed.delete(a.account + ":" + k.giveawayId);
      $("totalArp").textContent = num(accounts.reduce((n, a) => n + (a.snapshot?.redeemableArp || 0), 0));
      $("totalKeys").textContent = num(accounts.reduce((n, a) => n + (a.keys?.length || 0), 0));
      const fresh = accounts.filter(a => a.lastHeartbeatAt && Date.now() - +new Date(a.lastHeartbeatAt) < 15 * 60000).length;
      $("phoneStatus").textContent = accounts.length ? fresh + " / " + accounts.length + " synced" : "Waiting";
      const latest = Math.max(...accounts.map(a => +new Date(a.lastHeartbeatAt) || 0), 0);
      $("lastSync").textContent = latest ? "Last received " + date(latest) : "No phone snapshot received";
      const select = $("accountFilter"), known = new Set([...select.options].map(x => x.value));
      for (const account of accounts) if (!known.has(account.account)) { const option = el("option", account.account); option.value = account.account; select.append(option); }
      renderAccounts(); renderSales(); renderKeys(); notice("");
    } catch (error) { notice(error.message); }
    finally { busy = false; $("refresh").disabled = false; }
  }
  $("saleFilter").addEventListener("change", renderKeys);
  $("refresh").addEventListener("click", refresh); $("search").addEventListener("input", renderKeys); $("accountFilter").addEventListener("change", renderKeys);
  document.addEventListener("visibilitychange", () => { if (document.hidden) { revealed.clear(); renderKeys(); } else refresh(); });
  refresh(); setInterval(() => { if (!document.hidden) refresh(); }, 30000);
})();
