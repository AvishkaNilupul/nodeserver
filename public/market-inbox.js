(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const main = document.querySelector("main");
  const markets = {
    g2g: "G2G",
    eldorado: "Eldorado",
    ggsel: "GGSel",
    playerauctions: "PlayerAuctions",
    gameflip: "Gameflip",
  };
  const sources = Object.keys(markets);
  const entries = new Map(),
    drafts = new Map(),
    states = {};
  let mode = "all",
    source = "all",
    selected = "",
    active = null,
    review = null,
    busy = false,
    seq = 0,
    epoch = 0;
  const key = (t) => t.market + "/" + t.thread;
  const latest = (t) => Date.parse(t.last?.at) || 0;
  const isWaiting = (t) => ["incoming_last", "buyer_last"].includes(t.status);
  const label = (t) => t.name || t.subject || (t.order ? "Order #" + t.order : "Conversation");
  const marketBadge = (t) => node("span", "badge " + t.market, markets[t.market]);
  const time = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const date = (at) => new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
  function node(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function button(text, fn, cls) {
    const el = node("button", cls, text);
    el.type = "button";
    el.onclick = fn;
    return el;
  }
  async function call(market, action, input) {
    const res = await fetch("/market-inbox/" + market + "/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Market-Inbox": "1", Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify({ input }),
    });
    if (res.status === 401) {
      location.assign("/admin-login.html");
      throw new Error("Session expired.");
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data)
      throw new Error(data?.message || "Connection lost. Refresh to check the conversation.");
    return data;
  }
  function visible() {
    const term = $("search").value.toLowerCase().trim();
    return [...entries.values()]
      .filter(
        (t) =>
          (source === "all" || t.market === source) &&
          (mode === "all" || (mode === "unread" ? t.unread : isWaiting(t))) &&
          (!term ||
            [t.thread, t.name, t.subject, t.order, t.product, t.last?.text, markets[t.market]]
              .join(" ")
              .toLowerCase()
              .includes(term)),
      )
      .sort((a, b) => latest(b) - latest(a));
  }
  function row(t) {
    const el = button("", () => open(t), "row");
    el.setAttribute("aria-current", String(selected === key(t)));
    const title = label(t);
    const av = node("span", "avtr " + t.market, (t.name || markets[t.market]).slice(0, 2).toUpperCase());
    const body = node("div", "body"),
      heading = node("div", "line"),
      meta = node("div", "line");
    heading.append(node("b", "", title));
    if (t.unread) {
      const dot = node("i", "dot new");
      dot.title = "Unread";
      dot.setAttribute("aria-label", "Unread");
      heading.append(dot);
    }
    if (t.last)
      heading.append(
        node("time", "", date(t.last.at) === date(Date.now()) ? time(t.last.at) : date(t.last.at)),
      );
    const preview = node(
      "div",
      "preview",
      (t.last?.who === "seller" ? "You · " : "") + (t.last?.text || "No messages"),
    );
    meta.append(marketBadge(t));
    if (drafts.has(key(t))) meta.append(node("span", "tag waiting", "Draft"));
    else if (isWaiting(t)) meta.append(node("span", "tag waiting", "Buyer last"));
    else if (t.status === "seen") meta.append(node("span", "tag", "Seen"));
    else if (t.status === "promotion" || t.status === "purchase")
      meta.append(node("span", "tag", t.status));
    else if (t.last?.who === "seller") meta.append(node("span", "tag", "You replied"));
    body.append(heading, preview, meta);
    el.append(av, body);
    return el;
  }
  function render() {
    const threads = visible(),
      loading = sources.some((m) => states[m]?.loading);
    $("scope").textContent =
      (mode === "unread"
        ? "Unread · G2G and Eldorado up to 90 days · GGSel all dates · PlayerAuctions latest 250 · Gameflip only when flagged"
        : "Last 14 days") +
      " · " +
      threads.length +
      " shown" +
      (loading ? " · Updating…" : "");
    $("refresh").disabled = loading || busy;
    $("markets").replaceChildren();
    for (const [id, title] of Object.entries({ all: "All", ...markets })) {
      const b = button("", () => {
        source = id;
        render();
      });
      b.setAttribute("aria-pressed", String(source === id));
      const s = states[id];
      if (id !== "all") {
        const dot = node("i", "dot " + (s?.loading ? "loading" : s?.error ? "failed" : ""));
        b.append(dot);
        b.title = s?.error || (s?.loading ? "Loading" : s?.at ? "Checked " + time(s.at) : "");
      }
      b.append(document.createTextNode(title));
      $("markets").append(b);
    }
    for (const b of $("tabs").children) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
    $("issues").replaceChildren();
    $("more").replaceChildren();
    for (const m of sources) {
      const s = states[m];
      if (!s) continue;
      if (s.error) {
        const note = node("div", "", markets[m] + " · " + s.error);
        note.append(button("Retry", () => load(m, s.cursor)));
        $("issues").append(note);
      }
      if (source !== "all" && source !== m) continue;
      if (s.cursor && !s.loading)
        $("more").append(button("More " + markets[m], () => load(m, s.cursor)));
      const pa = m === "playerauctions";
      if (s.limited) {
        const scope =
          m === "gameflip"
            ? "Checked up to 3 recent orders on the first sales page"
            : pa
              ? "Latest 250 inbox entries"
              : "Latest 100 private chats";
        $("more").append(node("div", "", markets[m] + " · " + scope));
      }
      if (s.unreadNonOrder) {
        const kind = pa ? " unread system messages" : " unread outside order chats";
        $("more").append(node("div", "", markets[m] + " · " + s.unreadNonOrder + kind));
      }
    }
    const list = $("list");
    list.replaceChildren(...threads.map(row));
    if (!threads.length)
      list.append(
        node(
          "div",
          "blank",
          loading
            ? "Loading conversations…"
            : sources.some((m) => states[m]?.error)
              ? "No matches in the available chats."
              : "No matching conversations on these pages.",
        ),
      );
  }
  async function load(m, cursor) {
    const stamp = epoch;
    if (states[m]?.loading) return;
    states[m] = { ...states[m], loading: true, error: null };
    render();
    try {
      const data = await call(m, "list", { unread: mode === "unread", cursor });
      if (stamp !== epoch) return;
      for (const t of data.threads) {
        const old = entries.get(key(t));
        if (!old || latest(t) >= latest(old)) entries.set(key(t), t);
      }
      states[m] = {
        cursor: data.cursor,
        at: data.checkedAt,
        limited: data.limited,
        unreadNonOrder:
          data.unreadNonOrder + (m === "playerauctions" && cursor ? states[m].unreadNonOrder || 0 : 0),
      };
    } catch (e) {
      if (stamp === epoch) states[m] = { ...states[m], loading: false, cursor, error: e.message };
    }
    if (stamp === epoch) render();
  }
  function refresh() {
    epoch++;
    entries.clear();
    for (const m of sources) states[m] = null;
    for (const m of sources) load(m);
  }
  function notice(text, ok = false) {
    $("notice").textContent = text;
    $("notice").className = ok ? "ok" : "";
  }
  function controls() {
    const limit = active?.replyLimit || 2000;
    const value = $("reply").value;
    $("reply").disabled = !active || busy;
    $("reply").maxLength = limit;
    $("reload").disabled = busy;
    $("review").disabled = !active || busy || !value.trim() || value.length > limit;
    $("length").textContent = value.length + " / " + limit.toLocaleString("en-US");
    $("review").firstChild.nodeValue = busy ? (review ? "Sending…" : "Checking…") : "Review reply ";
    $("back").disabled = busy;
    $("refresh").disabled = busy || sources.some((m) => states[m]?.loading);
  }
  function peer(t) {
    $("paReadNote").hidden = t.market !== "playerauctions";
    $("gfReadNote").hidden = t.market !== "gameflip";
    $("buyer").textContent = label(t);
    $("source").replaceChildren(marketBadge(t));
    $("order").textContent =
      [
        t.order ? (t.market === "g2g" ? "Order mentioned · " : "Order · ") + t.order : null,
        t.product ? "Product " + t.product : null,
        t.subject && t.name ? t.subject : null,
      ]
        .filter(Boolean)
        .join(" · ") || "Thread · " + t.thread;
    $("order").title = $("order").textContent;
    $("replyLabel").textContent = "Reply on " + markets[t.market];
  }
  function showMessages(t) {
    const history = $("history");
    history.replaceChildren();
    if (t.limited) history.append(node("div", "day", "Showing the latest messages"));
    let day = "";
    for (const m of t.messages) {
      const when = new Date(m.at).toLocaleDateString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      if (when !== day) {
        history.append(node("div", "day", when));
        day = when;
      }
      const bubble = node("div", "bubble " + m.who);
      const who =
        m.who === "seller" ? "You" : m.who === "system" ? "System" : m.from || t.name || "Buyer";
      const text = node("div", "", m.text);
      text.dir = "auto";
      bubble.append(text, node("span", "stamp", who + " · " + time(m.at)));
      history.append(bubble);
    }
    if (!t.messages.length) history.append(node("div", "blank", "No messages in this chat."));
    history.scrollTop = history.scrollHeight;
  }
  async function open(t, success = "") {
    if (busy) return;
    const stamp = ++seq;
    selected = key(t);
    active = null;
    review = null;
    $("empty").hidden = true;
    $("chat").hidden = false;
    main.classList.add("viewing");
    $("reply").value = drafts.get(selected) || "";
    $("history").replaceChildren(node("div", "blank", "Loading conversation…"));
    peer(t);
    notice(success, !!success);
    controls();
    render();
    $("reload").onclick = () => open(t);
    try {
      const detail = await call(t.market, "thread", { thread: t.thread });
      if (stamp !== seq || selected !== key(detail)) return;
      active = detail;
      entries.set(selected, detail);
      peer(detail);
      showMessages(detail);
      controls();
      render();
    } catch (e) {
      if (stamp !== seq) return;
      $("history").replaceChildren(
        node("div", "blank", e.message),
        button("Retry", () => open(t), "outline"),
      );
    }
  }
  async function preview() {
    if (!active || busy) return;
    const { market, thread, revision } = active;
    const reply = $("reply").value.trim();
    busy = true;
    notice("");
    controls();
    try {
      const data = await call(market, "preview", { thread, revision, reply });
      if (data.thread !== thread || data.market !== market || !data.ticket)
        throw new Error("Reload and review the conversation.");
      review = { market, thread, reply, ticket: data.ticket };
      $("recipient").textContent = [
        markets[market],
        data.name,
        data.order
          ? (market === "g2g" ? "Order mentioned " : "Order ") + data.order
          : "Thread " + thread,
      ]
        .filter(Boolean)
        .join(" · ");
      $("draft").textContent = reply;
      $("send").textContent = "Send on " + markets[market];
      $("confirm").showModal();
    } catch (e) {
      notice(e.message);
    } finally {
      busy = false;
      controls();
    }
  }
  async function send() {
    if (!review || busy || !active || key(active) !== key(review)) return;
    const { market, thread, ticket, reply } = review;
    busy = true;
    controls();
    $("confirm").close();
    notice("Checking the thread and sending…");
    try {
      const data = await call(market, "send", { thread, ticket, reply });
      if (!data.sent) throw new Error("Delivery unconfirmed.");
      drafts.delete(selected);
      busy = false;
      review = null;
      const success = "Sent and verified on " + markets[market] + ".";
      if (market === "gameflip") {
        // The worker already fetched the verified chat. Avoid two more API calls.
        active = data.thread;
        entries.set(selected, active);
        $("reply").value = "";
        peer(active);
        showMessages(active);
        notice(success, true);
        render();
      } else await open(active, success);
    } catch (e) {
      notice(e.message + " Check the conversation before sending again.");
      active = null;
    } finally {
      review = null;
      busy = false;
      controls();
    }
  }
  $("reply").oninput = () => {
    if ($("reply").value) drafts.set(selected, $("reply").value);
    else drafts.delete(selected);
    controls();
    render();
  };
  $("confirm").onclose = () => {
    if (!busy) review = null;
  };
  $("cancel").onclick = () => $("confirm").close();
  $("review").onclick = preview;
  $("send").onclick = send;
  $("back").onclick = () => {
    main.classList.remove("viewing");
    seq++;
    selected = "";
    active = null;
    render();
  };
  $("search").oninput = render;
  $("refresh").onclick = () => {
    // PA detail marks read and Gameflip shares a tight budget with fulfillment.
    if (active && !["playerauctions", "gameflip"].includes(active.market)) open(active);
    refresh();
  };
  for (const b of $("tabs").children)
    b.onclick = () => {
      const wasUnread = mode === "unread";
      mode = b.dataset.mode;
      if (wasUnread !== (mode === "unread")) refresh();
      else render();
    };
  $("logoutBtn").onclick = async () => {
    await fetch("/admin-logout", { method: "POST" });
    location.assign("/admin-login.html");
  };
  fetch("/whoami")
    .then((r) => r.json())
    .then(({ admin }) => {
      const name = admin?.name || admin?.username || "Admin";
      $("meName").textContent = name;
      $("meAvatar").textContent = name[0].toUpperCase();
    })
    .catch(() => {});
  refresh();
})();
