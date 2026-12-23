#!/usr/bin/env node
// Keeps the Alienware accounts on the main device and moves them to the
// fail-safe while the main one is down (rules: utils/alienwareFailover.js).
//
//   node scripts/alienware-failover.js                 the service
//   node scripts/alienware-failover.js status
//   node scripts/alienware-failover.js mode auto|main|backup|off
//
// "main" and "backup" may also be written as the device's alias (pi, phone).
// ALIENWARE_FAILOVER_DIR (/var/lib/alienware-failover) holds config.json:
//   {"main":   {"name": "the Pi", "alias": "pi", "ssh": ["-i", "KEY", "USER@HOST"],
//               "guard": "~/alienware-daily/.venv/bin/python ~/alienware-daily/guard.py"},
//    "backup": {"name": "the phone", "alias": "phone", "ssh": [...], "guard": "..."}}
// ALIENWARE_FAILOVER_QUIET=1 logs the messages instead of sending them.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createFailover, MODES } = require("../utils/alienwareFailover");

const DIR = process.env.ALIENWARE_FAILOVER_DIR || "/var/lib/alienware-failover";
const TICK_MS = 60 * 1000;
const MAX_BYTES = 45 * 1024 * 1024;
const file = (name) => path.join(DIR, name);

function readJson(name) {
  try {
    return JSON.parse(fs.readFileSync(file(name), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err; // a damaged file must stop us, not look like a first start
  }
}
function writeJson(name, value) {
  const temporary = file(`${name}.new`);
  fs.writeFileSync(temporary, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(temporary, file(name));
}

const SSH = ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2"];

function createCall(config) {
  return (role, command, args = [], { input = null, timeoutMs = 60000 } = {}) =>
    new Promise((resolve) => {
      const device = config[role];
      const child = spawn("ssh", [...SSH, ...device.ssh, [device.guard, command, ...args].join(" ")], { stdio: ["pipe", "pipe", "pipe"] });
      const chunks = [];
      let size = 0;
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size <= MAX_BYTES) chunks.push(chunk);
        else child.kill("SIGKILL");
      });
      child.stderr.resume(); // may name hosts: never logged
      child.stdin.on("error", () => {});
      child.on("error", () => {});
      child.on("close", (code) => {
        clearTimeout(timer);
        const data = Buffer.concat(chunks);
        let json = null;
        if (command !== "export") {
          try {
            json = JSON.parse(data.toString("utf8"));
          } catch {
            json = null;
          }
        }
        const ok = code === 0 && !late && size <= MAX_BYTES;
        const error = ok ? null : (json && json.error) || (late ? "no_answer_in_time" : code === 255 ? "unreachable" : `exit_${code}`);
        resolve({ ok, json, data, error });
      });
      child.stdin.end(input || undefined);
    });
}

function roleOf(config, word) {
  const text = String(word || "").toLowerCase();
  if (MODES.includes(text)) return text;
  return ["main", "backup"].find((role) => String(config[role].alias || "").toLowerCase() === text) || null;
}

async function main() {
  const config = readJson("config.json");
  if (!config || !config.main || !config.backup) throw new Error("config.json is missing");
  const [command, value] = process.argv.slice(2);
  const mode = () => (readJson("mode.json") || {}).mode || "auto";

  if (command === "mode") {
    const wanted = roleOf(config, value);
    if (!wanted) throw new Error(`use: mode ${MODES.join("|")}`);
    writeJson("mode.json", { mode: wanted, at: new Date().toISOString() });
    console.log(`mode: ${wanted} (takes up to a minute)`);
    return;
  }
  if (command === "status") {
    console.log(JSON.stringify({ mode: mode(), ...(readJson("view.json") || {}) }, null, 1));
    return;
  }
  if (command) throw new Error(`unknown command "${command}"`);

  require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
  const quiet = process.env.ALIENWARE_FAILOVER_QUIET === "1";
  const log = (text) => console.log(`[alienware] ${new Date().toISOString().slice(0, 19)}Z ${text}`);
  const failover = createFailover({
    names: { main: config.main.name, backup: config.backup.name },
    saved: readJson("state.json"),
    options: config.options || {},
    call: createCall(config),
    save: (state) => writeJson("state.json", state),
    log,
    send: async (text) => {
      if (quiet) return true; // already in the log
      const r = await require("../utils/telegram").sendTelegram(text);
      return !!(r && r.sent > 0);
    },
  });
  log("started");
  let shown = "";
  for (;;) {
    const started = Date.now();
    try {
      const view = await failover.step(mode());
      writeJson("view.json", { at: new Date().toISOString(), ...view });
      const say = (role) => `${config[role].name} ${view[role] && view[role].good ? "ok" : `DOWN (${view[role] && view[role].error})`}`;
      const line = `on ${config[view.active].name} · ${say("main")} · ${say("backup")}`;
      if (line !== shown) log(line);
      shown = line;
    } catch (err) {
      log(`check failed: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, Math.max(5000, TICK_MS - (Date.now() - started))));
  }
}

module.exports = { createCall, roleOf };
if (require.main === module)
  main().catch((err) => {
    console.error("[alienware] stopped:", err.message);
    process.exit(1);
  });
