// What the operator is told about the SOOP egress switcher.
//
// One message per change, not per check. Every message is retried on later
// passes until Telegram has really taken it, because a failed connection is
// exactly when a send is likely to fail too. The texts start with "SOOP
// connection:", which utils/telegramFilter.js neither mutes nor collapses.
const MIN = 60 * 1000;

const DEFAULTS = Object.freeze({
  bothDownMs: 3 * MIN, // nothing left to farm through
  backupDownMs: 30 * MIN, // the Pi restarts often; only a lasting outage matters
  bothReminderMs: 60 * MIN,
  backupReminderMs: 24 * 60 * MIN,
});

const minutes = (ms) => `${Math.max(1, Math.round(ms / MIN))} min`;

function createAlerts({ names, send, saved = null, now = Date.now, limits = {} } = {}) {
  const L = { ...DEFAULTS, ...limits };
  const s = { bothAt: 0, backupAt: 0, queue: [], ...(saved && typeof saved === "object" ? saved : {}) };
  if (!Array.isArray(s.queue)) s.queue = [];
  let sending = false;

  const downFor = (h) => (h.ok === false && h.failingSince != null ? now() - h.failingSince : 0);

  function plan(snap, moved) {
    const { main, backup } = snap.health;
    const out = [];
    if (moved && moved.to === "backup") {
      out.push(
        `SOOP connection: switched to the backup (${names.backup}).\n` +
          `The ${names.main} stopped working (${main.error || "no answer"}). Farming continues through the ${names.backup}. ` +
          `It goes back by itself once the ${names.main} has been stable.`,
      );
    } else if (moved) {
      out.push(
        moved.why === "recovered"
          ? `SOOP connection: back on the ${names.main}.\nIt has been stable again, so farming returned to it. The ${names.backup} is on standby.`
          : `SOOP connection: back on the ${names.main}.\nThe ${names.backup} stopped working (${backup.error || "no answer"}).`,
      );
    }

    const both = Math.min(downFor(main), downFor(backup));
    if (both >= L.bothDownMs) {
      if (!s.bothAt || now() - s.bothAt >= L.bothReminderMs) {
        s.bothAt = now();
        out.push(
          `SOOP connection: BOTH are down (${minutes(both)}). Farming has stopped.\n` +
            `${names.main}: ${main.error || "no answer"}\n${names.backup}: ${backup.error || "no answer"}`,
        );
      }
    } else if (s.bothAt && (main.ok || backup.ok)) {
      s.bothAt = 0;
      out.push(`SOOP connection: working again through the ${names[snap.active]}.`);
    }

    // The backup alone: farming is fine, but nothing would catch the main.
    if (main.ok && downFor(backup) >= L.backupDownMs) {
      if (!s.backupAt || now() - s.backupAt >= L.backupReminderMs) {
        s.backupAt = now();
        out.push(
          `SOOP connection: the backup (${names.backup}) has been down for ${minutes(downFor(backup))}.\n` +
            `Farming is fine on the ${names.main}, but there is no backup until it returns.`,
        );
      }
    } else if (s.backupAt && backup.ok) {
      s.backupAt = 0;
      out.push(`SOOP connection: the backup (${names.backup}) is ready again.`);
    }
    return out;
  }

  // Resolves true when there is something new to save.
  async function pass(snap, moved = null) {
    const before = JSON.stringify(s);
    s.queue.push(...plan(snap, moved));
    if (s.queue.length > 10) s.queue.splice(0, s.queue.length - 10);
    if (!sending) {
      sending = true;
      try {
        while (s.queue.length) {
          const text = s.queue[0];
          if (!(await send(text))) break;
          if (s.queue[0] === text) s.queue.shift();
        }
      } finally {
        sending = false;
      }
    }
    return JSON.stringify(s) !== before;
  }

  return { pass, snapshot: () => ({ ...s, queue: [...s.queue] }) };
}

module.exports = { createAlerts, DEFAULTS };
