// Which computer may work on a TikTok account right now.
//
// The farm runs on a main computer with a second one standing by. Both hold the
// same saved sessions, and TikTok must never see one login working in two
// places, so the server hands work for an account to one of them at a time:
//
//   main -> backup   the main computer has been silent for silentMs. That is
//                    longer than a run's lease (3 min), so nothing it was doing
//                    can still be allowed to claim.
//   backup -> main   the main computer has been in steady contact for steadyMs
//                    and the backup is between jobs. A sleeping MacBook wakes
//                    for a few seconds every few minutes; those contacts are
//                    further apart than gapMs, so they never count as steady.
//
// The state is in memory on purpose. After a restart the main computer owns
// every account again and the backup waits out silentMs; a run still going on
// the backup keeps its lease in the database, which stops the main computer
// from being given anything for that account until it ends.
const SILENT_MS = 4 * 60_000;
const STEADY_MS = 10 * 60_000;
const GAP_MS = 150_000;
const HOSTS = ["main", "backup"];

const hostOf = (value) => (value === "backup" ? "backup" : "main");

function createHostGate({ now = Date.now, silentMs = SILENT_MS, steadyMs = STEADY_MS, gapMs = GAP_MS } = {}) {
  const startedAt = now();
  const slots = new Map(); // account -> { owner, busy, main: {since,last}, backup: {since,last} }

  function contact(account, host) {
    let slot = slots.get(account);
    if (!slot) slots.set(account, (slot = { owner: "main", busy: false, main: null, backup: null }));
    const time = now(), before = slot[host];
    if (!before || time - before.last > gapMs) slot[host] = { since: time, last: time };
    else before.last = time;
    return slot;
  }

  const mainIsSteady = (slot) => !!slot.main && now() - slot.main.since >= steadyMs && now() - slot.main.last <= gapMs;

  // A poll. allowed: this computer may be given work. changed: the account has
  // just moved to the other computer. The account counts as busy from
  // here until idle(): while the answer is being prepared, and for as long as
  // the computer works on what it was given (it only asks again once done).
  function ask(account, host) {
    const slot = contact(account, host);
    if (slot.owner === host) {
      // The backup only asks between jobs, so this is the moment to hand back.
      // Waiting for a poll with nothing to do could take hours: there is often
      // one more reward to check.
      if (host === "backup" && mainIsSteady(slot)) {
        slot.owner = "main";
        slot.busy = false;
        return { allowed: false, changed: true };
      }
      slot.busy = true;
      return { allowed: true, changed: false };
    }
    const other = slot[host === "main" ? "backup" : "main"];
    const otherGone = now() - (other ? other.last : startedAt) >= silentMs;
    const handBack = host === "main" && !slot.busy && mainIsSteady(slot);
    if (!otherGone && !handBack) return { allowed: false, changed: false };
    slot.owner = host;
    slot.busy = true;
    return { allowed: true, changed: true };
  }

  // The poll was answered with nothing to do.
  function idle(account, host) {
    const slot = slots.get(account);
    if (slot && slot.owner === host) slot.busy = false;
  }

  function view(host) {
    const accounts = {};
    let last = null, working = 0;
    for (const [account, slot] of slots) {
      if (!slot[host]) continue;
      accounts[account] = slot[host].last;
      last = Math.max(last || 0, slot[host].last);
      if (slot.owner === host && now() - slot[host].last < silentMs) working++;
    }
    return { host, last, working, accounts };
  }

  return { contact, ask, idle, view };
}

module.exports = { createHostGate, hostOf, HOSTS, SILENT_MS, STEADY_MS, GAP_MS };
