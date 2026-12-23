// Only unsolicited operator broadcasts pass through here. These are the
// application's own headings, never keywords searched for in a buyer's text.
// Unknown headings pass through so adding a new alarm cannot silently mute it.
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOUR = 60 * 60 * 1000;
const MAX_KEYS = 512;

const routine = [
  /^Auto-farm (?:SKIP|PLAN|REUSE|LIVE|DONE|BACKFILL|REPACK|PROBE ENDED|PROBE EXPIRED|cleanup|recycle)\b/,
  /^(?:Auto-farm|Stream-gate|Idle-no-campaign) — (?:woke|parked) /,
  /^(?:Auto-listed|Auto-relisted|Auto-refill|Post-event reprice)\b/,
  /^(?:No-claim fleet sizing|No-claim bots organized|No-claim Eldorado offer back on sale)\b/,
  /^(?:LISTED|ALSO LISTED on .+) \(auto-farm unclaimed stock\)/,
  /^(?:Twitch campaign|Prime Gaming|Epic free-games) watcher is live /,
  /^(?:Epic|Steam) listing is live on Eldorado\b/,
  /^Epic auto-distributor listed /,
  /^PlayerAuctions Epic offer \S+ is live with instant delivery /,
  /^G2G (?:Instant|Steam) offer .+ loaded into its stock /,
  /^G2G (?:Steam offer created:|offer moved to another bundle )/,
  /^Steam hour boost: .+ reached \d+ h on /,
  /^Bulk (?:farming )?offer (?:live|paused|resumed|expired): /,
  /^(?:TwitchDropsBot updated to |Rent-farm: rental stack |Recycler digest — )/,
  /^\d+ farming window\(s\) (?:ended — pulled off the bots|end in the next 3 days):/,
  /^Took \d+ sold account\(s\) with a dead Twitch token out of their bots /,
  /^Took \d+ suspended account\(s\) off \d+ live listing\(s\)/,
  /^Account pool check: /,
  /^AUTO-HEAL fixed \d+ issue\(s\)$/,
  /^.+: restarted \d+ bot\(s\) that had died and Docker /,
  /^.+ thread decay: .+ Auto-restarted to re-spin /,
  /^.+: Twitch changed a GQL response shape and the bot absorbed it /,
];

function classify(text) {
  if (typeof text !== "string") return "pass";
  const first = text.split("\n", 1)[0].trim();
  const heading = first.replace(/^[\p{Extended_Pictographic}\uFE0F]+\s*/u, "");

  // These callers use sent > 0 to advance their own durable retry state.
  // Keep their acknowledgements, sales (two can look identical), and requests
  // independent. RESTOCKED is itself a sale signal on stock-fed markets.
  if (
    /^(?:G2G (?:order |chat |delivery proof )|SOOP farm:|Eldorado login |The Eldorado cookie |\S+ paid[- ]order)/.test(
      heading,
    )
  )
    return "pass";
  if (/^(?:💰|🛒)/u.test(first) || /^(?:RESTOCKED |Bulk sale:|Bulk pack sold:)/.test(heading)) return "pass";

  // A summary can carry a failure alongside the successful work. Never
  // discard the exception, or assume truncated Guardian findings were low.
  if (/^GUARDIAN found /.test(heading)) {
    const count = Number(heading.match(/^GUARDIAN found (\d+) /)?.[1]);
    const issues = text.split("\n").filter((line) => line.startsWith("• "));
    if (count && issues.length === count && issues.every((line) => line.startsWith("• [low] "))) return "mute";
    return "alert";
  }
  if (routine.some((pattern) => pattern.test(heading))) {
    return /(?:\nIssues:|Failed:|⚠|🚨|🔴|need\(s\) a manual look|still need re-auth|CLAIMED by someone|not on sale yet:)/u.test(
      text,
    )
      ? "alert"
      : "mute";
  }

  // Only collapse exact operational repeats. A different order, campaign
  // window, severity, or error gets its own notification immediately.
  if (
    /^(?:⚠|🚨|🔴|🟠|🛑|🧱|🧩|💾|🕳|🚧|🚫|🔑|🗄|🔎|🔒)/u.test(first) ||
    /^(?:Auto-farm FAILED |Auto-farm is waiting |Twitch Drops: |Drop scanner: |Account listing low on stock: |G2G rent-farm order |Eldorado keep-alive |Bulk packs — )/.test(
      heading,
    )
  )
    return "alert";
  return "pass";
}

// One PM2 worker. Keep only bounded, opaque recipient/event hashes and expiry
// times across restarts. A missing/unwritable cache must never block a send.
function createFilter({
  file = path.join(
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
    "nodeserver",
    "telegram-alerts.json",
  ),
  now = () => Date.now(),
} = {}) {
  const recent = new Map();
  const pending = new Map();
  const keyFor = (chat, key) =>
    createHash("sha256")
      .update(JSON.stringify([process.env.TG_TOKEN, chat, key]))
      .digest("hex");

  if (file) {
    try {
      for (const [key, until] of JSON.parse(fs.readFileSync(file, "utf8"))) {
        if (/^[a-f0-9]{64}$/.test(key) && Number.isFinite(until) && until > now() && until <= now() + 24 * HOUR) {
          recent.set(key, until);
          if (recent.size === MAX_KEYS) break;
        }
      }
    } catch {
      /* first start or invalid cache */
    }
  }

  function save() {
    for (const [key, until] of recent) if (until <= now()) recent.delete(key);
    while (recent.size > MAX_KEYS) recent.delete(recent.keys().next().value);
    if (!file) return;
    const tmp = file + "." + process.pid + ".tmp";
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify([...recent]), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn("Telegram alert cache unavailable:", err.code);
    }
  }

  function resolveIncident(chats, incident) {
    let found = false;
    for (const chat of chats) {
      const key = keyFor(chat, "incident:" + incident);
      if (recent.delete(key)) found = true;
    }
    if (found) save();
    return found;
  }

  async function deliver(chat, text, send, incident) {
    if (!process.env.TG_TOKEN) return send(chat, text);
    const kind = incident ? "alert" : classify(text);
    if (kind === "pass") return send(chat, text);
    const skipped = { configured: true, suppressed: true };
    if (kind === "mute") return skipped;

    const key = keyFor(chat, incident ? "incident:" + incident : "alert:" + text);
    if (recent.get(key) > now()) return skipped;
    if (pending.has(key)) {
      const result = await pending.get(key);
      return result.ok ? skipped : result;
    }
    const attempt = send(chat, text);
    pending.set(key, attempt);
    try {
      const result = await attempt;
      if (result.ok) {
        recent.set(key, now() + (incident ? 24 : 1) * HOUR);
        save();
      }
      return result;
    } finally {
      pending.delete(key);
    }
  }
  return { deliver, resolveIncident };
}

module.exports = { classify, createFilter };
