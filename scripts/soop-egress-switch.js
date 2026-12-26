#!/usr/bin/env node
// Runs the SOOP egress switcher (utils/soop/egressFailover.js) as a service.
//
//   SOOP_SWITCH_PORT     local SOCKS port the farm uses        (1087)
//   SOOP_SWITCH_MAIN     name:port:countries of the main       (phone:1080:JP)
//   SOOP_SWITCH_BACKUP   the same for the backup               (Pi:1086:LK)
//   SOOP_SWITCH_BACKUP2  the same for a second backup, used when both others
//                        are down                              (none)
//   SOOP_EGRESS_STATE_FILE   shared with the app               (/var/lib/soop-egress/state.json)
//   SOOP_SWITCH_CHECK_MS     time between checks               (10000)
//   SOOP_SWITCH_OVERFLOW=1   this one carries only the overflow accounts: it reports a lasting outage, nothing else
//   SOOP_SWITCH_QUIET=1      log alerts instead of sending them (rehearsals)
//
//   --once   check every egress, print the result, change nothing
const path = require("node:path");

require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const { ROLES, adoptRoles, createPolicy, createForwarder, readState, writeState } = require("../utils/soop/egressFailover");
const { check } = require("../utils/soop/egressCheck");
const { createAlerts } = require("../utils/soop/egressAlerts");

function upstream(text, fallback) {
  const [name, port, countries] = String(text || fallback).split(":");
  const p = Number(port);
  if (!name || !Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`bad egress "${text || fallback}"`);
  return { name, port: p, countries: String(countries || "").split(",").map((c) => c.trim().toUpperCase()).filter(Boolean) };
}

const ROUTES = {
  main: upstream(process.env.SOOP_SWITCH_MAIN, "phone:1080:JP"),
  backup: upstream(process.env.SOOP_SWITCH_BACKUP, "Pi:1086:LK"),
  ...(process.env.SOOP_SWITCH_BACKUP2 ? { backup2: upstream(process.env.SOOP_SWITCH_BACKUP2) } : {}),
};
const USED = ROLES.filter((role) => ROUTES[role]);
const NAMES = Object.fromEntries(USED.map((role) => [role, ROUTES[role].name]));
const PORT = Number(process.env.SOOP_SWITCH_PORT || 1087);
const CHECK_MS = Math.max(1000, Number(process.env.SOOP_SWITCH_CHECK_MS || 10000));
const STATE = process.env.SOOP_EGRESS_STATE_FILE || "/var/lib/soop-egress/state.json";

// { main: result, backup: result, ... }
async function checkAll() {
  const results = await Promise.all(USED.map((role) => check(ROUTES[role])));
  return Object.fromEntries(USED.map((role, i) => [role, results[i]]));
}

async function main() {
  // The saved state follows a device by its name, so two with one name would mix them up.
  if (new Set(Object.values(NAMES)).size !== USED.length) throw new Error("every egress needs its own name");
  if (process.argv.includes("--once")) {
    const seen = await checkAll();
    console.log(JSON.stringify(Object.fromEntries(USED.map((role) => [role, { ...ROUTES[role], ...seen[role] }]))));
    return;
  }
  const saved = adoptRoles(readState(STATE), NAMES);
  const policy = createPolicy({ saved, roles: USED });
  const quiet = process.env.SOOP_SWITCH_QUIET === "1";
  const alerts = createAlerts({
    names: NAMES,
    saved: saved && saved.alerts,
    overflow: process.env.SOOP_SWITCH_OVERFLOW === "1",
    send: async (text) => {
      if (quiet) {
        console.log("[alert] " + text.replace(/\n/g, " | "));
        return true;
      }
      const r = await require("../utils/telegram").sendTelegram(text);
      return !!(r && r.sent > 0);
    },
  });
  const forwarder = createForwarder({ portOf: () => ROUTES[policy.active].port });
  const save = () =>
    writeState(STATE, { ...policy.snapshot(), alerts: alerts.snapshot(), names: NAMES, at: Date.now() });

  save(); // the farm must be able to read an epoch before the first connection
  await forwarder.listen(PORT);
  console.log(`[soop switch] 127.0.0.1:${PORT} -> ${ROUTES[policy.active].name} (epoch ${policy.snapshot().epoch})`);

  let logged = "";
  for (;;) {
    const started = Date.now();
    try {
      const seen = await checkAll();
      for (const role of USED) policy.record(role, seen[role]);
      const moved = policy.decide();
      save(); // before the cut: see rule 2 in egressFailover.js
      if (moved) {
        const cut = forwarder.cutAll();
        console.log(`[soop switch] ${ROUTES[moved.from].name} -> ${ROUTES[moved.to].name} (${moved.why}), epoch ${moved.epoch}, ${cut} connection(s) cut`);
      }
      const line = USED.map((role) => `${NAMES[role]} ${seen[role].ok ? "ok " + seen[role].cc : "FAIL " + seen[role].error}`).join(" · ");
      if (line !== logged) console.log(`[soop switch] ${new Date().toISOString().slice(0, 19)}Z ${line}`);
      logged = line;
      // Not awaited: a slow Telegram must not delay the next check.
      alerts.pass(policy.snapshot(), moved).then((changed) => changed && save()).catch((err) => console.error("[soop switch] alert failed:", err.message));
    } catch (err) {
      console.error("[soop switch] check failed:", err.message);
    }
    await new Promise((r) => setTimeout(r, Math.max(1000, CHECK_MS - (Date.now() - started))));
  }
}

main().catch((err) => {
  console.error("[soop switch] stopped:", err.message);
  process.exit(1);
});
