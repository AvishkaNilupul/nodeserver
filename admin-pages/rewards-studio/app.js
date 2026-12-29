"use strict";
const $ = id => document.getElementById(id);
const date = value => value ? new Date(value).toLocaleString() : "Not reported";
const count = value => value == null ? "—" : value.toLocaleString();
function attention(row) {
  const messages = [];
  if (!row.runner.enabled) messages.push("Daily automation is paused.");
  if (row.runner.needsSession || !row.session.saved) messages.push("Refresh the saved session in the local Studio.");
  if (row.runner.needsBingSession) messages.push("Bing identity needs checking in the local Studio; search tasks are being skipped.");
  if (row.runner.status === "needs_attention") messages.push("The worker needs attention. Check its local Studio before the next daily run.");
  if (row.progress.level !== "Gold") messages.push("Nitro stays unactivated until Gold is reached, to preserve the three-month offer.");
  else messages.push("Gold is reached. Verify the actual three-month offer and Rewards desktop-app step before activating Nitro.");
  if (row.device.powerSource === "battery") messages.push("M1 is on battery. Keep it charged for the consecutive-day streaks.");
  $("attention").replaceChildren();
  for (const text of messages) { const li = document.createElement("li"); li.textContent = text; $("attention").append(li); }
}
function render(data) {
  const row = data.snapshot;
  $("notice").hidden = !data.stale;
  $("notice").textContent = data.connected ? "M1 has not reported in 15 minutes. This is its last saved status; the account check and device connection have separate timestamps." : "Waiting for the first MacBook Air 1 report.";
  if (!row) return;
  $("deviceStatus").textContent = data.stale ? "M1 report overdue" : "M1 connected";
  $("deviceStatus").classList.toggle("stale", data.stale);
  $("heartbeat").textContent = "Device last seen " + date(row.receivedAt);
  $("routine").textContent = row.runner.enabled ? "Daily automation enabled" : "Daily automation paused";
  $("nextRun").textContent = row.runner.nextRunAfter ? "Next run after " + date(row.runner.nextRunAfter) : "No run scheduled";
  $("power").textContent = row.device.powerSource === "battery" ? "Battery · " + count(row.device.batteryPercent) + "%" : row.device.powerSource === "ac" ? "Connected to power" : "Power status unavailable";
  $("session").textContent = row.session.saved && row.session.restoreVerified ? "Saved session ready on M1" : "Saved session needs checking";
  const p = row.progress;
  $("level").textContent = p.level || "Not reported";
  $("balance").textContent = count(p.availablePoints) + " available points";
  if (p.qualifyingPoints == null) $("goldProgress").removeAttribute("value"); else $("goldProgress").value = p.qualifyingPoints;
  $("qualifying").textContent = p.qualifyingPoints == null ? "Monthly progress not reported" : count(p.qualifyingPoints) + "/750 qualifying points this month";
  $("activities").textContent = count(p.levelUpCompleted) + " / 2";
  $("streaks").replaceChildren();
  for (const [name, value] of Object.entries(p.streaks)) {
    const line = document.createElement("p"), label = document.createElement("span"), score = document.createElement("strong");
    label.textContent = name.replace(" Streak", ""); score.textContent = value ? count(value.days) + "/" + count(value.target) : "Not reported";
    line.append(label, score); $("streaks").append(line);
  }
  const daily = p.streaks["Daily Set Streak"];
  $("dailySet").textContent = daily?.todayTarget ? "Today’s Daily Set: " + count(daily.todayDone) + "/" + count(daily.todayTarget) + " complete" : "Today’s task count not reported";
  $("offer").textContent = p.nitro.months ? p.nitro.months + "-month offer" : "Not reported";
  $("quest").textContent = count(p.nitro.completedTasks) + "/" + count(p.nitro.taskCount) + " quest tasks complete";
  if (p.nitro.searchDays == null) $("questProgress").removeAttribute("value"); else $("questProgress").value = p.nitro.searchDays;
  $("questDays").textContent = count(p.nitro.searchDays) + "/5 search days";
  $("worker").textContent = "Last worker result: " + row.runner.status.replaceAll("_", " ");
  $("checked").textContent = "Rewards account checked " + date(row.runner.lastCheckedAt);
  $("received").textContent = "Report received " + date(row.receivedAt);
  attention(row);
  $("offersChecked").textContent = row.offers ? "Last successful scan " + date(row.offers.lastSuccessAt) : "Waiting for the first scan";
  $("freeOffers").replaceChildren();
  for (const offer of row.offers?.items || []) {
    const article = document.createElement("article"), title = document.createElement("h3"), link = document.createElement("a"), detail = document.createElement("p");
    link.textContent = offer.title; link.href = offer.url; link.target = "_blank"; link.rel = "noopener noreferrer";
    title.append(link); detail.textContent = offer.kind === "trial" ? "Trial offer · check eligibility and renewal terms. Nitro waits for Gold." : "Offer to review · requirements and expiry are on the linked page.";
    article.append(title, detail); $("freeOffers").append(article);
  }
  $("emptyOffers").hidden = row.offers?.status === "checked" && row.offers.items.length > 0;
  $("emptyOffers").textContent = !row.offers ? "No offer scan reported yet." : row.offers.status === "needs_session" ? "Offer scan needs the saved browser sign-in refreshed. Previous results may be out of date." : row.offers.status !== "checked" ? "Offer scan could not complete. Previous results may be out of date." : "No matching free offers or quests found in this scan.";
  $("history").replaceChildren();
  for (const run of row.history.slice().reverse()) {
    const tr = document.createElement("tr");
    for (const value of [date(run.checkedAt), run.status.replaceAll("_", " "), count(run.points), count(run.bingDays) + "/7", count(run.dailySetDays) + "/7"]) {
      const td = document.createElement("td"); td.textContent = value; tr.append(td);
    }
    $("history").append(tr);
  }
  $("emptyHistory").hidden = row.history.length > 0;
}
async function refresh() {
  $("refresh").disabled = true;
  try {
    const response = await fetch("/api/rewards-studio/status", { credentials: "same-origin", cache: "no-store" });
    if (response.status === 401) { location.assign("/admin-login.html?next=%2Frewards-studio"); return; }
    const data = await response.json(); if (!response.ok) throw Error(data.message || "Status unavailable"); render(data);
  } catch (error) { $("notice").hidden = false; $("notice").textContent = error.message; }
  finally { $("refresh").disabled = false; }
}
$("refresh").addEventListener("click", refresh);
refresh(); setInterval(refresh, 30000);
