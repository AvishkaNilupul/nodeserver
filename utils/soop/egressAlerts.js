// What the operator is told about the SOOP egress switcher.
//
// One message per change, not per check. Every message is retried on later
// passes until Telegram has really taken it, because a failed connection is
// exactly when a send is likely to fail too. The texts start with "SOOP
// connection:", which utils/telegramFilter.js neither mutes nor collapses.
const MIN = 60 * 1000;

const DEFAULTS = Object.freeze({
  bothDownMs: 3 * MIN, // nothing left to farm through
  backupDownMs: 30 * MIN, // devices restart; only a lasting outage of a spare matters
  bothReminderMs: 60 * MIN,
  backupReminderMs: 24 * 60 * MIN,
});

// `overflow`: the switcher that only carries the accounts the first one has no
// room for (egressLanes.js). The first one reports the devices; this one speaks
// only when its own first choice stays away.
const minutes = (ms) => `${Math.max(1, Math.round(ms / MIN))} min`;

function createAlerts({ names, send, saved = null, overflow = false, now = Date.now, limits = {} } = {}) {
  const L = { ...DEFAULTS, ...limits };
  const s = { bothAt: 0, backupAt: 0, backup2At: 0, mainAt: 0, queue: [], ...(saved && typeof saved === "object" ? saved : {}) };
  const roles = Object.keys(names); // best first
  const spares = roles.filter((role) => role !== "main");
  if (!Array.isArray(s.queue)) s.queue = [];
  let sending = false;

  const downFor = (h) => (h.ok === false && h.failingSince != null ? now() - h.failingSince : 0);

  function planOverflow({ health, active }) {
    const down = downFor(health.main);
    if (down >= L.backupDownMs) {
      if (s.mainAt && now() - s.mainAt < L.backupReminderMs) return [];
      s.mainAt = now();
      return [
        `SOOP connection: the ${names.main} has not been able to carry the extra accounts for ${minutes(down)} (${health.main.error || "no answer"}).\n` +
          (health[active].ok ? `They farm through the ${names[active]} until it is back.` : "They farm with all the others until it is back."),
      ];
    }
    if (!s.mainAt || active !== "main" || !health.main.ok) return [];
    s.mainAt = 0;
    return [`SOOP connection: the ${names.main} carries the extra accounts again.`];
  }

  function plan(snap, moved) {
    if (overflow) return planOverflow(snap);
    const { health, active } = snap;
    const why = (role) => health[role].error || "no answer";
    const out = [];
    if (moved && moved.why === "down" && moved.to !== "main") {
      out.push(
        `SOOP connection: switched to the ${moved.to === "backup2" ? "second backup" : "backup"} (${names[moved.to]}).\n` +
          `The ${names[moved.from]} stopped working (${why(moved.from)}). Farming continues through the ${names[moved.to]}. ` +
          `It goes back by itself once the ${names.main} has been stable.`,
      );
    } else if (moved && moved.to === "main") {
      out.push(
        moved.why === "recovered"
          ? `SOOP connection: back on the ${names.main}.\nIt has been stable again, so farming returned to it. The ${names[moved.from]} is on standby.`
          : `SOOP connection: back on the ${names.main}.\nThe ${names[moved.from]} stopped working (${why(moved.from)}).`,
      );
    } else if (moved) {
      out.push(
        `SOOP connection: moved from the ${names[moved.from]} to the ${names[moved.to]}.\n` +
          `The ${names[moved.to]} has been stable again and comes first. The ${names.main} is still not back.`,
      );
    }

    const all = Math.min(...roles.map((role) => downFor(health[role])));
    if (all >= L.bothDownMs) {
      if (!s.bothAt || now() - s.bothAt >= L.bothReminderMs) {
        s.bothAt = now();
        out.push(
          `SOOP connection: ${roles.length > 2 ? `ALL ${roles.length}` : "BOTH"} are down (${minutes(all)}). Farming has stopped.\n` +
            roles.map((role) => `${names[role]}: ${why(role)}`).join("\n"),
        );
      }
    } else if (s.bothAt && roles.some((role) => health[role].ok)) {
      s.bothAt = 0;
      out.push(`SOOP connection: working again through the ${names[active]}.`);
    }

    // A spare alone: farming is fine, but one device fewer would catch a failure.
    for (const role of spares) {
      const key = `${role}At`;
      if (role !== active && health[active].ok && downFor(health[role]) >= L.backupDownMs) {
        if (!s[key] || now() - s[key] >= L.backupReminderMs) {
          s[key] = now();
          const ready = roles.filter((r) => r !== active && health[r].ok).map((r) => names[r]);
          out.push(
            `SOOP connection: the backup (${names[role]}) has been down for ${minutes(downFor(health[role]))}.\n` +
              `Farming is fine on the ${names[active]}, ` +
              (ready.length ? `and the ${ready.join(" and the ")} can still take over.` : "but there is no backup until it returns."),
          );
        }
      } else if (s[key] && health[role].ok) {
        s[key] = 0;
        out.push(`SOOP connection: the backup (${names[role]}) is ready again.`);
      }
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
