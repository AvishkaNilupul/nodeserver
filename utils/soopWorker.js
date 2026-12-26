// One SOOP account's farm loop. utils/soopFarm.js runs many of these inside a
// single Node process (docs/SOOP-FARM-CONTRACT.md §10).
//
// The loop is: choose a campaign -> check it is not already finished -> hold the
// bridge socket on a live channel -> watch the mission counter. Every wait is
// interruptible through `signal`, so a stop takes effect at once, and every
// decision is reported through `onEvent` as a plain sentence the panel can show.
const { isAuthError, isEgressError } = require("./soop/errors");
const { takes, firstGame, rankOf } = require("./soop/gameIdentity");

const DEFAULT_TIMINGS = {
  pollMs: 60000, // how often the mission counter is read while farming
  idleMs: 60000, // wait between looks when there is nothing to farm
  retryMs: 30000, // after a socket drop / stream end
  joinWaitMs: 10000,
  flatPolls: 3, // polls with no new minute before "not crediting"
  backoffMs: [120000, 300000, 600000, 900000],
  readFailures: 5, // unreadable counters in a row before rejoining
  // Idle looks in a row before the session ends with reason "idle" so the farm
  // can put the account to sleep. Infinity keeps the session waiting instead.
  parkAfterIdle: Infinity,
  // With an egress switcher in use (opts.egressEpoch), so that moving to the
  // other egress costs seconds and not minutes:
  linkLookMs: 1000, // how often a wait looks for a closed socket or a switch
  linkTries: 5, // failed connections in a row before they count as idle looks
  rejoinSpreadMs: 8000, // after a switch every account rejoins within this
};

// Resolves after `ms`, or immediately once `signal` aborts.
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener("abort", done, { once: true });
  });
}

// Which channel of a campaign was last really on air, shared by every session
// in the process so N accounts do not each re-probe every channel.
const channelMemo = new Map();
const MEMO_NONE_MS = 90000;

const goalOf = (camp, target) => {
  const steps = camp.steps || [];
  if (!steps.length) return null;
  return target === "first" ? steps[0] : steps[steps.length - 1];
};

// What a broadcast's own player info says about drops: true it carries them,
// false it does not, null it does not say — a reply without the field, or a
// value never seen from SOOP (1 and 0 are what it sends), which is not read as
// a "no".
function carriesDrops(info) {
  const v = info ? info.IS_DROPS : null;
  if (v === true || v === false) return v;
  const s = v === undefined || v === null ? "" : String(v).trim().toLowerCase();
  if (s === "1" || s === "y") return true;
  if (s === "0" || s === "n") return false;
  return null;
}

async function pickChannel(client, camp, now) {
  const key = String(camp.dropsIdx);
  // SOOP itself calling the campaign live is evidence that it is being
  // broadcast; for a campaign that left its list there is none.
  const listedLive = camp.live === true && camp.filter !== "unlisted";
  const memo = channelMemo.get(key);
  // "Nobody to join" stands for 90 s for every account. Not, though, when it
  // was reached by passing over a stream that said "no drops" and SOOP has
  // since listed the campaign as live: that stream is then to be joined.
  const noted = memo && memo.noneAt && now() - memo.noneAt < MEMO_NONE_MS;
  if (noted && !(listedLive && memo.passedOver)) return null;

  let order;
  if (camp.categoryWide) {
    // SOOP's cateList can name more than one category; each is asked in turn.
    const cates = Array.isArray(camp.cateNos) && camp.cateNos.length ? camp.cateNos : [camp.cateNo];
    order = [];
    for (const no of cates.slice(0, 3)) order.push(...((await client.categoryChannels(no, 5)) || []));
  } else {
    const list = camp.channels || [];
    order = [
      ...(memo && memo.bj ? [memo.bj] : []),
      ...list.filter((c) => c.onAir).map((c) => c.id),
      ...list.map((c) => c.id),
    ];
  }
  // The on-air flags go stale on remembered campaigns, so every candidate is
  // checked for real before a socket is opened on it. Being on air is not
  // enough: a listed co-streamer can be live with a stream of their own, and
  // SOOP counts nothing there. On 2026-10-13, with no Overwatch broadcast on,
  // 29 accounts joined such a stream 725 times in six hours and earned nothing;
  // its player info, when read, said IS_DROPS 0. So a stream that carries drops
  // wins, and one that says it does not is joined only when SOOP itself lists
  // the campaign as live (the first such stream, which is the one that was
  // joined before this rule) — never on the guess that a delisted campaign is.
  let dropsOff = null;
  let unread = false; // a channel that could not be asked, which says nothing about it
  for (const bj of [...new Set(order)].slice(0, 12)) {
    let failed = null;
    const info = await client.liveInfo(bj).catch((e) => {
      failed = e;
      return null;
    });
    if (isEgressError(failed)) unread = true;
    // No way out at all: the other channels would only fail the same way.
    if (failed && failed.code === "EGRESS") return null;
    if (!info || info.RESULT !== 1) continue;
    if (carriesDrops(info) !== false) {
      channelMemo.set(key, { bj, at: now() });
      return bj;
    }
    if (!dropsOff) dropsOff = bj;
  }
  if (dropsOff && listedLive) {
    channelMemo.set(key, { bj: dropsOff, at: now() });
    return dropsOff;
  }
  if (!unread) channelMemo.set(key, { noneAt: now(), passedOver: Boolean(dropsOff) });
  return null;
}

// opts: { id, getClient, plan, campaigns, resolveCampaign, progress, onEvent,
//         signal, clock, timings }
//   plan: { mode: "campaign"|"game"|"auto", dropsIdx, gameNo, target, codesOnly, priorityGameNo }
//     priorityGameNo: that game's campaigns are picked first, and an account
//     farming anything else leaves for one the moment it goes live
//   campaigns(): shared list of listed, normalised campaigns
//   resolveCampaign(dropsIdx): a campaign that left the list, or null
//   egressEpoch(): a number that changes when the farm moves to another egress,
//     null when no switcher is in use (soop/egressFailover.js)
//   onTrouble(kind, dropsIdx): "link" = could not get or keep a connection,
//     "flat" = joined and nothing is counted. Resolves true when the account was
//     moved to the farm's other connection (soop/egressLanes.js): getClient()
//     then answers a new client and egressEpoch() another value
//   progress: { get(dropsIdx) -> { max, done } | null, set(dropsIdx, patch) }
// Resolves with { reason: "stopped" | "finished" | "ended" | "auth" | "error" | "idle" }.
// "idle": nothing to farm for `parkAfterIdle` looks in a row — the farm's
// watcher starts a new session when something goes live.
async function runSession(opts) {
  const {
    id,
    getClient,
    plan,
    campaigns,
    resolveCampaign = async () => null,
    progress,
    onEvent = () => {},
    signal,
    egressEpoch = () => null,
    onTrouble = async () => false,
  } = opts;
  const clock = { now: Date.now, sleep, ...(opts.clock || {}) };
  const T = { ...DEFAULT_TIMINGS, ...(opts.timings || {}) };
  const stopped = () => !!(signal && signal.aborted);
  const emit = (o) => onEvent({ id, at: new Date(clock.now()), ...o });
  const wait = (ms) => clock.sleep(ms, signal);
  let joinedOn = null; // the egress this attempt started on
  let linkFails = 0;
  // Waits `ms`, less when `early()` says so; it is only asked with a switcher.
  async function waitUnless(ms, early) {
    if (egressEpoch() == null) {
      await wait(ms);
      return false;
    }
    const until = clock.now() + ms;
    while (!stopped()) {
      if (early()) return true;
      const left = until - clock.now();
      if (left <= 0) return false;
      await wait(Math.min(left, T.linkLookMs));
    }
    return false;
  }
  // Before trying again. A switch ends the wait at once: whatever failed, failed
  // on the egress that was left.
  async function waitRetry(ms) {
    if (!(await waitUnless(ms, () => egressEpoch() !== joinedOn))) return;
    linkFails = 0;
    await wait(Math.floor(Math.random() * T.rejoinSpreadMs));
  }
  // A connection that just failed is about to be replaced by the switcher, so
  // the first few failures do not send the account to sleep.
  const linkMayReturn = () => egressEpoch() != null && ++linkFails <= T.linkTries;
  // Asked before the wait, so an account that was moved rejoins within seconds.
  const movedAway = async (kind, camp) => {
    const moved = await Promise.resolve(onTrouble(kind, camp ? camp.dropsIdx : null)).catch(() => false);
    return moved === true;
  };
  const end = (reason, detail) => {
    emit({ k: "end", reason, detail: detail || "" });
    return { reason };
  };
  const isDone = (camp) => {
    const p = progress.get(camp.dropsIdx);
    const goal = goalOf(camp, plan.target);
    return !!(p && (p.done || (goal != null && (Number(p.max) || 0) >= goal)));
  };

  // One read of the account's mission counters at start: the panel can show
  // what it already has while it waits, and a dead login is caught before any
  // socket is opened. Anything but a dead login is ignored here.
  async function prime(client) {
    try {
      for (const m of await client.missions()) {
        const prev = progress.get(m.dropsIdx) || {};
        const minutes = Number(m.minutes) || 0;
        progress.set(m.dropsIdx, { minutes, max: Math.max(Number(prev.max) || 0, minutes) });
      }
    } catch (e) {
      if (isAuthError(e)) return e;
    }
    return null;
  }
  const wanted = (c) =>
    (!plan.codesOnly || !c.needsLink) && (c.steps || []).length > 0;
  // SOOP can flag a campaign live hours before its window opens; nothing is
  // counted until the start, so it is not farmable before then.
  const started = (c) => !c.startAt || new Date(c.startAt).getTime() - 120000 <= clock.now();
  const rank = (c) => rankOf(plan, c); // lowest first (soop/gameIdentity.js)
  const matches = (c) => takes(plan, c) && wanted(c);

  // -> { camp, channel } | { wait: detail, startAt? } | { finished } | { ended }
  async function choose(client) {
    const listed = await campaigns();
    let pool;
    if (plan.mode === "campaign") {
      const key = String(plan.dropsIdx);
      const hit =
        listed.find((c) => String(c.dropsIdx) === key) ||
        (await resolveCampaign(key));
      if (!hit) return { wait: `Campaign ${key} is not listed by SOOP yet` };
      if (isDone(hit)) return { finished: true };
      if (hit.endAt && new Date(hit.endAt).getTime() < clock.now()) {
        return { ended: true };
      }
      pool = [hit];
    } else {
      pool = listed.filter(matches).filter((c) => !isDone(c));
      if (!pool.length) {
        return { wait: "Nothing to farm right now — waiting for the next campaign" };
      }
    }

    // A campaign that left SOOP's list has no trustworthy live flag: try it.
    const live = pool
      .filter((c) => (c.live || c.filter === "unlisted") && started(c))
      .sort(
        (a, b) =>
          // listed-and-live first: a delisted campaign's state is only a guess
          (a.filter === "unlisted" ? 1 : 0) - (b.filter === "unlisted" ? 1 : 0) ||
          rank(a) - rank(b) ||
          (a.endAt ? new Date(a.endAt).getTime() : Infinity) -
            (b.endAt ? new Date(b.endAt).getTime() : Infinity),
      );
    if (!live.length) {
      const next = pool
        .filter((c) => c.startAt && new Date(c.startAt).getTime() > clock.now())
        .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0];
      const first = next || pool[0];
      return {
        wait: next
          ? "Campaign has not started yet"
          : "Campaign is not live right now — waiting for the next broadcast",
        camp: first,
        startAt: next ? next.startAt : null,
      };
    }
    for (const camp of live) {
      const channel = await pickChannel(client, camp, clock.now).catch(() => null);
      if (channel) return { camp, channel };
    }
    // Only a listed campaign is known to be live; a delisted one was a guess.
    const wait =
      live[0].filter === "unlisted"
        ? "Not on SOOP's list right now, and no channel is carrying its drops"
        : "Campaign is live but no channel is on air yet";
    return { wait, camp: live[0] };
  }

  // While farming something else: has a campaign of the priority game gone
  // live, with a channel really on air? (Without the channel check an account
  // would bounce between the two every poll.) -> the campaign, or null
  async function priorityLive(client, current) {
    if (!firstGame(plan) || plan.mode === "campaign" || rank(current) === 0) return null;
    const list = await campaigns().catch(() => null);
    if (!list) return null;
    const better = list
      .filter((x) => matches(x) && rank(x) < rank(current) && x.live && started(x) && !isDone(x))
      .sort((a, b) => rank(a) - rank(b));
    for (const c of better) {
      if (await pickChannel(client, c, clock.now).catch(() => null)) return c;
    }
    return null;
  }

  // Holds the bridge on one channel and watches the counter.
  // -> { done } | { auth } | { egress } | { notCrediting } | { retry } | { switchTo }
  async function farm(client, camp, channel) {
    const goal = goalOf(camp, plan.target);
    const base = { dropsIdx: camp.dropsIdx, title: camp.title, channel, goal };
    const readMinutes = async () => {
      const row = (await client.missions()).find(
        (m) => String(m.dropsIdx) === String(camp.dropsIdx),
      );
      return row ? Number(row.minutes) || 0 : 0;
    };
    const record = (minutes) => {
      const prev = progress.get(camp.dropsIdx) || {};
      const max = Math.max(Number(prev.max) || 0, minutes);
      const done = goal != null && max >= goal;
      progress.set(camp.dropsIdx, { minutes, max, goal, done, title: camp.title });
      return { max, done };
    };

    // Already finished? Then never open a socket for it.
    let last = 0;
    try {
      last = await readMinutes();
    } catch (e) {
      if (isAuthError(e)) return { auth: e.message };
      if (isEgressError(e)) return { egress: e.message };
      return { retry: "could not read progress: " + e.message };
    }
    if (record(last).done) return { done: true, minutes: last, goal };
    if (stopped()) return { retry: "stopped" };

    let lost = null;
    let ch = await client.liveInfo(channel).catch((e) => {
      if (isEgressError(e)) lost = e.message;
      return null;
    });
    if (lost) return { retry: "could not read the stream: " + lost, link: true };
    if (!ch || ch.RESULT !== 1) return { retry: "the stream went off air" };
    ch = (await client.liveInfo(channel, String(ch.BNO)).catch(() => null)) || ch;
    const saysNoDrops = carriesDrops(ch) === false;

    emit({ k: "state", state: "starting", detail: "Joining " + channel, ...base, minutes: last });
    const bridge = client.openBridge(channel, ch, {});
    try {
      const deadline = clock.now() + T.joinWaitMs;
      while (!bridge.joined && !bridge.closed && !stopped() && clock.now() < deadline) {
        await wait(250);
      }
      if (stopped()) return { retry: "stopped" };
      if (!bridge.joined) {
        if (bridge.error === "geo" || bridge.error === "egress") {
          return { egress: "could not confirm the egress country" };
        }
        return { retry: "the viewer socket did not join", link: true };
      }

      let credited = null;
      let everCredited = false;
      let flat = 0;
      let unreadable = 0;
      const crossed = new Set((camp.steps || []).filter((s) => s <= last));
      emit({ k: "state", state: "farming", detail: "Watching " + channel, ...base, minutes: last, credited });

      while (!stopped()) {
        await waitUnless(T.pollMs, () => bridge.closed);
        if (stopped()) break;
        let mins;
        try {
          mins = await readMinutes();
          unreadable = 0;
        } catch (e) {
          if (isAuthError(e)) return { auth: e.message };
          if (bridge.closed && egressEpoch() != null) {
            return { retry: "the viewer socket closed", everCredited, link: true };
          }
          if (++unreadable >= T.readFailures) {
            const left = isEgressError(e) ? { egress: e.message } : { retry: "progress unreadable: " + e.message };
            return { ...left, everCredited };
          }
          continue;
        }
        if (mins > last) {
          credited = true;
          everCredited = true;
          flat = 0;
        } else if (mins === last) {
          flat++;
        } else {
          flat = 0; // the counter restarts when the broadcast changes
        }
        last = mins;
        const { done } = record(mins);
        for (const s of camp.steps || []) {
          if (mins >= s && !crossed.has(s)) {
            crossed.add(s);
            emit({ k: "step", ...base, minutes: mins, step: s });
          }
        }
        if (flat >= T.flatPolls) credited = false;
        emit({ k: "state", state: "farming", detail: "Watching " + channel, ...base, minutes: mins, credited });
        if (done) return { done: true, minutes: mins, goal };
        const first = await priorityLive(client, camp);
        if (first) return { switchTo: first };
        if (bridge.closed) return { retry: "the viewer socket closed", everCredited, link: true };
        if (flat >= T.flatPolls) {
          return { notCrediting: true, minutes: mins, everCredited, saysNoDrops };
        }
      }
      return { retry: "stopped" };
    } finally {
      bridge.stop();
    }
  }

  let backoff = 0;
  let primed = false;
  let idle = 0;
  const park = () => ++idle >= T.parkAfterIdle;
  while (!stopped()) {
    let client;
    try {
      client = getClient();
      if (!client) throw new Error("account is not loaded");
    } catch (e) {
      emit({ k: "error", msg: e.message });
      return end("error", e.message);
    }
    if (!primed) {
      primed = true;
      const dead = await prime(client);
      if (dead) return end("auth", dead.message);
      if (stopped()) break;
    }

    let pick;
    joinedOn = egressEpoch();
    try {
      pick = await choose(client);
    } catch (e) {
      if (isAuthError(e)) return end("auth", e.message);
      emit({
        k: "state",
        state: "waiting",
        detail: isEgressError(e)
          ? "Cannot reach SOOP (egress is down) — retrying"
          : "Could not read the campaign list — retrying",
        error: e.message,
      });
      const moved = isEgressError(e) && (await movedAway("link"));
      if (!moved && !(isEgressError(e) && linkMayReturn()) && park()) return end("idle", "Could not read the campaign list");
      await waitRetry(T.idleMs);
      continue;
    }
    if (pick.finished) return end("finished");
    if (pick.ended) return end("ended", "The campaign ended before the goal was reached");
    if (pick.wait) {
      emit({
        k: "state",
        state: "waiting",
        detail: pick.wait,
        dropsIdx: pick.camp ? pick.camp.dropsIdx : null,
        title: pick.camp ? pick.camp.title : null,
        goal: pick.camp ? goalOf(pick.camp, plan.target) : null,
        startAt: pick.startAt || null,
      });
      if (park()) return end("idle", pick.wait);
      await waitRetry(T.idleMs);
      continue;
    }

    const { camp, channel } = pick;
    const out = await farm(client, camp, channel);
    if (stopped()) break;
    if (out.auth) return end("auth", out.auth);
    // It got as far as watching — or, when it left on a closed socket or an
    // unreadable counter, as far as being counted. Without the second half a
    // session's SECOND dropped socket, hours after the first, ended it as
    // "idle" and cost the 3-minute cool-down instead of one retry.
    if (out.done || out.notCrediting || out.switchTo || out.everCredited) {
      idle = 0;
      linkFails = 0;
    }
    if (out.switchTo) {
      emit({
        k: "switch",
        from: camp.title,
        dropsIdx: out.switchTo.dropsIdx,
        title: out.switchTo.title,
      });
      continue; // straight back to choose(), which puts the priority game first
    }
    if (out.done) {
      backoff = 0;
      emit({ k: "campaign-done", dropsIdx: camp.dropsIdx, title: camp.title, minutes: out.minutes, goal: out.goal });
      if (plan.mode === "campaign") return end("finished");
      continue;
    }
    const ref = { dropsIdx: camp.dropsIdx, title: camp.title, channel, goal: goalOf(camp, plan.target) };
    // A stream that says it carries no drops counts nothing on any connection.
    if (out.notCrediting && !out.saysNoDrops && (await movedAway("flat", camp))) {
      backoff = 0;
      emit({ k: "state", state: "waiting", detail: "SOOP is not counting minutes here — trying the other connection", ...ref });
      await waitRetry(T.retryMs);
      continue;
    }
    if (out.notCrediting) {
      // Minutes were flowing and then stopped: most likely the broadcast ended,
      // so start the back-off from the short end again.
      if (out.everCredited) backoff = 0;
      const ms = T.backoffMs[Math.min(backoff++, T.backoffMs.length - 1)];
      emit({
        k: "state",
        state: "backoff",
        detail:
          `Joined, but SOOP is not counting minutes${out.saysNoDrops ? " (the stream says it carries no drops)" : ""}` +
          ` — retrying in ${Math.round(ms / 60000)} min`,
        ...ref,
        minutes: out.minutes,
        credited: false,
      });
      await waitRetry(ms);
      continue;
    }
    if (out.egress) {
      emit({ k: "state", state: "waiting", detail: "Egress problem — " + out.egress, ...ref, error: out.egress });
      if (!(await movedAway("link", camp)) && !linkMayReturn() && park()) return end("idle", "Egress problem — " + out.egress);
      await waitRetry(T.idleMs);
      continue;
    }
    emit({ k: "state", state: "waiting", detail: "Rejoining — " + out.retry, ...ref });
    const moved = out.link && (await movedAway("link", camp));
    if (!moved && !(out.link && linkMayReturn()) && park()) return end("idle", "The stream went off air");
    await waitRetry(T.retryMs);
  }
  return end("stopped");
}

module.exports = { runSession, sleep, goalOf, pickChannel, carriesDrops, DEFAULT_TIMINGS, channelMemo };
