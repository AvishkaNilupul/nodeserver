"use strict";
const status = document.getElementById("status");
async function update() {
  const d = await chrome.runtime.sendMessage({ type: "status" });
  status.textContent =
    d.status +
    "\n" +
    (d.nord?.connected
      ? "Nord bridge: " + d.nord.countryCode
      : "Nord bridge unavailable or disconnected.") +
    (d.rotation ? "\n" + d.rotation : "") +
    (d.privateCheck ? "\n" + d.privateCheck : "") +
    (d.captureError
      ? "\nCapture detail: " + d.captureError.replaceAll("_", " ")
      : "");
}
document.getElementById("pair").onclick = async () => {
  const input = document.getElementById("key");
  const r = await chrome.runtime.sendMessage({
    type: "pair",
    key: input.value.trim(),
  });
  input.value = "";
  status.textContent = r.ok
    ? "Paired. Start the queue from the dashboard."
    : "Invalid pairing key.";
};
document.getElementById("check").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "check" });
  await update();
};
document.getElementById("privateCheck").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "private_check" });
  await update();
};
update();
setInterval(update, 2000);
