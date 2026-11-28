"use strict";

const $ = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
function display(text = "", error = false) {
  $("feedback").textContent = text;
  $("feedback").classList.toggle("error", error);
  $("feedback").hidden = !text;
}
async function request(path, body, csrf) {
  const headers = {};
  const options = { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(10000) };
  if (body !== undefined) {
    options.method = "POST";
    options.body = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
    if (csrf) headers["X-Studio-Token"] = csrf;
  }
  const response = await fetch("./api/" + path, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data;
  const text = response.status === 429 ? "Too many requests. Please wait before trying again." : "Studio could not complete this request.";
  const error = new Error(typeof data.error === "string" ? data.error : text);
  error.status = response.status;
  const seconds = Number(response.headers.get("Retry-After"));
  if (seconds > 0) error.retryAfter = Math.min(900000, seconds * 1000);
  throw error;
}

function maskStudioField(input) {
  if (getComputedStyle(input).getPropertyValue("-webkit-text-security") !== "disc") input.type = "password";
  input.hidden = false;
}

function loginPage() {
  const button = $("login");
  const input = $("password");
  maskStudioField(input);
  input.disabled = false;
  let pending = false;
  function update() { button.disabled = pending || !input.value; }
  input.addEventListener("input", update);
  input.addEventListener("change", update);
  update();
  $("login-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (pending || !input.value) return;
    pending = true;
    const password = input.value;
    input.value = "";
    button.disabled = true;
    display();
    try {
      await request("login", { password });
      location.replace("./");
    } catch (error) {
      display(error.status === 401 ? "That password was not accepted." : error.message, true);
      pending = false;
      update();
      input.focus();
    }
  });
  window.addEventListener("pagehide", () => { input.value = ""; });
}

function studioPage() {
  const games = [["Marble Circuit", "marble", "!pick"], ["Word Vault", "word", "!solve"],
    ["Echo Grid", "echo", "!echo"], ["Vector Run", "route", "!route"],
    ["Orbit Census", "orbit", "!count"], ["Number Forge", "forge", "!forge"]];
  const code = $("code");
  maskStudioField(code);
  let state = null;
  let available = false;
  let busy = false;
  let timer;
  let version = 0;
  let interval = 6000;
  let frame = $("frame");
  let pendingFrame = null;
  let frameVersion = "";
  let presentedSession;
  let stopFor;
  const durationFor = { live: 18000, test: 300 };

  function el(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function clearFrame() {
    frameVersion = "";
    presentedSession = null;
    if (pendingFrame) {
      pendingFrame.onload = pendingFrame.onerror = null;
      pendingFrame.removeAttribute("src");
      pendingFrame = null;
    }
    frame.removeAttribute("src");
    frame.hidden = true;
  }
  function lockPage() {
    ++version;
    clearTimeout(timer);
    clearFrame();
    code.value = "";
    state = null;
    available = false;
    busy = true;
    document.body.hidden = true;
    location.replace("./");
  }
  function sessionKey() { return state?.telemetry?.session || state?.started_at; }
  function running() { return ["starting", "live", "stopping", "external"].includes(state?.state); }
  function ready() {
    return available && state?.key_ready === true && !!state.csrf && !state.can_stop && ["idle", "error"].includes(state.state);
  }
  function telemetry() {
    const data = state?.telemetry;
    return available && running() && Number.isFinite(data?.updated_at) && Math.abs(Date.now()/1000 - data.updated_at) < 25 ? data : null;
  }
  function canStop() {
    return available && state?.can_stop === true && state.state !== "stopping" && !!state.csrf;
  }
  function updateFrame(t) {
    if (!t || document.hidden) { clearFrame(); return; }
    const session = sessionKey();
    if (session !== presentedSession) clearFrame();
    const key = session + ":" + t.updated_at;
    if (pendingFrame || key === frameVersion) return;
    presentedSession = session;
    frameVersion = key;
    const image = new Image();
    pendingFrame = image;
    const done = success => {
      if (image !== pendingFrame) return;
      image.onload = image.onerror = null;
      pendingFrame = null;
      if (!success) { frame.hidden = true; return; }
      image.id = "frame";
      image.alt = frame.alt;
      frame.replaceWith(image);
      frame = image;
    };
    image.onload = () => done(true);
    image.onerror = () => done(false);
    image.src = "./api/frame?t=" + Date.now();
  }
  const gameCards = games.map(([name, imageName, command]) => {
    const card = el("article");
    card.className = "game";
    const image = el("img");
    image.alt = "";
    image.src = "./images/" + imageName + ".webp";
    card.append(image, el("h3", name), el("code", command), el("small"));
    $("games").append(card);
    return card;
  });
  function updateActivity(t) {
    $("activity-period").textContent = t ? "Current show" : "";
    const stats = [["Game chat", t?.chat], ["Game commands", t?.commands],
      ["Accepted entries", t?.total_entries], ["This round", t?.entries]];
    $("metrics").replaceChildren(...stats.map(([title, value]) => {
      const cell = el("div");
      cell.append(el("small", title), el("strong", value ?? "—"));
      return cell;
    }));
    const scores = available && Array.isArray(state?.leaderboard) ? state.leaderboard : [];
    $("scores").replaceChildren(...(scores.length ? scores.slice(0, 10).map((s, i) =>
      el("li", (i + 1) + ". " + (s.name || s.display || "Player") + " · " + s.points + " pts")) : [el("li", "No scored players yet.")]));
    gameCards.forEach((card, i) => {
      const title = games[i][0];
      card.classList.toggle("current", title === t?.game);
      card.lastChild.textContent = title === t?.game ? "Now playing" : title === t?.next_game ? "Up next" : "";
    });
  }
  function inputs() {
    const startable = ready();
    $("options").hidden = available && running();
    $("options").disabled = busy || !startable;
    const current = $("current-settings");
    current.hidden = !$("options").hidden;
    if (!current.hidden) {
      const settings = [state.mode === "test" ? "Private test" : "Public broadcast"];
      if (state.duration > 0) settings.push(Math.round(state.duration / 60) + " min");
      if (Number.isFinite(state.fps)) settings.push(state.fps + " fps");
      if (Number.isFinite(state.volume)) settings.push(state.volume + "% volume");
      current.textContent = settings.join(" · ");
    }
    code.disabled = busy || !startable;
    if (!startable) code.value = "";
    $("start").disabled = busy || !startable || !/^[0-9]{3}$/.test(code.value);
    $("start").hidden = canStop() || state?.state === "stopping";
    $("start").textContent = $("mode").value === "test" ? "Start private test" : "Go live on WizNims";
    $("stop").hidden = !canStop();
    $("stop").disabled = busy;
    if (!canStop() || stopFor?.session !== sessionKey()) stopFor = null;
    $("stop").textContent = stopFor ? "Confirm end · WizNims" : state?.mode === "test" ? "End private test" : "End broadcast";
    $("logout").disabled = busy || !state?.csrf;
    $("action-note").textContent = !available ? "Waiting for the encoder." : running() ? "Your current show is running on the server."
      : state?.state === "occupied" ? "Another broadcast is using this channel." : !state?.key_ready ? "This channel is unavailable for streaming."
      : $("mode").value === "test" ? "Send a private bandwidth test to Twitch Inspector." : "Your show ends automatically after the selected duration.";
  }
  function paint() {
    inputs();
    const mode = state?.mode;
    const labels = { live: mode === "test" ? "Private test" : "Live", idle: "Ready", starting: "Starting", stopping: "Ending",
      transfer: "Please wait", occupied: "Channel in use", external: "External encoder", error: "Encoder error" };
    const quality = available && state?.fps;
    $("badge").textContent = available ? labels[state?.state] || "Unavailable" : "Unavailable";
    $("badge").classList.toggle("live", available && state?.state === "live");
    $("format").textContent = [30,60].includes(quality) ? "720p" + quality : "720p";
    $("screen-label").textContent = !available ? "Encoder unavailable" : running() ? "Waiting for a frame…" : "Standby";
    $("broadcast-status").textContent = !available ? "Status unavailable" : state?.twitch?.is_live === true ? "Twitch live"
      : state?.twitch?.is_live === false ? "Twitch offline" : "Twitch listing unavailable";
    $("ends").textContent = available && running() && Number.isFinite(state.started_at) && Number.isFinite(state.duration)
      ? "Ends at " + clock.format((state.started_at + state.duration) * 1000) : "";
    const t = telemetry();
    $("round").textContent = t ? [t.round ? "Round " + t.round : "", t.game, t.phase].filter(Boolean).join(" · ") : "Encoder preview";
    updateActivity(t);
  }
  function accept(value) {
    if (value?.channel !== "wiznims" || !value.csrf || typeof value.state !== "string") throw new Error("Invalid studio status.");
    state = value;
    available = value.state !== "unavailable";
  }
  async function refresh() {
    clearTimeout(timer);
    if (document.hidden || busy) return;
    const ticket = ++version;
    try {
      const data = await request("status");
      if (ticket !== version) return;
      accept(data);
      interval = available ? 6000 : 12000;
    } catch (error) {
      if (ticket !== version) return;
      if (error.status === 401) { lockPage(); return; }
      available = false;
      interval = error.retryAfter || Math.min(60000, Math.max(12000, interval * 2));
    } finally {
      if (version === ticket) {
        paint();
        updateFrame(telemetry());
        if (!document.hidden) timer = setTimeout(refresh, interval);
      }
    }
  }
  async function command(action, body) {
    if (busy || !state?.csrf) return;
    ++version;
    clearTimeout(timer);
    busy = true;
    code.value = "";
    stopFor = null;
    display();
    inputs();
    try {
      const response = await request(action, body, state.csrf);
      if (action === "logout") { lockPage(); return; }
      accept(response);
      display(action === "start" ? "Start accepted." : "Ending the broadcast.");
    } catch (error) {
      if (error.status === 401) { lockPage(); return; }
      display(error.name === "TimeoutError" ? "Request timed out. Checking the broadcast status." : error.message, true);
    } finally {
      if (!document.body.hidden) { busy = false; paint(); refresh(); }
    }
  }
  $("start-form").addEventListener("submit", event => {
    event.preventDefault();
    if (busy || $("start").disabled || !ready()) return;
    command("start", { mode: $("mode").value, duration: Number($("duration").value),
      fps: Number($("fps").value), volume: Number($("volume").value), confirmationCode: code.value });
  });
  code.addEventListener("input", inputs);
  for (const id of ["mode", "duration", "fps", "volume"]) $(id).addEventListener(id === "volume" ? "input" : "change", () => {
    if (id === "mode") $("duration").value = String(durationFor[$("mode").value]);
    if (id === "duration") durationFor[$("mode").value] = Number($("duration").value);
    $("volume-label").textContent = $("volume").value + "%";
    code.value = "";
    display();
    inputs();
  });
  $("stop").addEventListener("click", () => {
    if (busy || !canStop()) return;
    if (!stopFor || stopFor.session !== sessionKey()) { stopFor = { session: sessionKey() }; inputs(); return; }
    command("stop", {});
  });
  $("logout").addEventListener("click", () => command("logout", {}));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { clearTimeout(timer); clearFrame(); code.value = ""; stopFor = null; inputs(); }
    else refresh();
  });
  window.addEventListener("pagehide", () => { clearFrame(); code.value = ""; stopFor = null; });
  refresh();
}

if ($("login-form")) loginPage();
else studioPage();
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
