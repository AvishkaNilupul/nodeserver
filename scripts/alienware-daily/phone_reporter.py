#!/usr/bin/env python3
"""Phone-local ARP reports via the owner's existing Telegram bot."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from datetime import datetime, timezone

import daily_summary
import promo_calendar
from worker import ORIGIN, private_json

HOUR = 3600
# Steps of ordinary Steam work. A library check passes through them and means nothing;
# real play shows in the quest's own status.
ROUTINE_STEAM = {'idle', 'queued', 'connecting', 'playing', 'settling', 'completed'}
# The guard sets this; the same code runs on the main device and the fail-safe.
DEVICE = os.environ.get("ALIENWARE_DEVICE", "phone")
ATTENTION = {
    "session_expired_or_challenge": "Alienware login expired or requires verification. Refresh this account's cookies.",
    "session_cookie_missing": "Alienware session cookie is missing. Restore this account's cookies.",
    "twitch_session_expired_or_rejected": "Twitch rejected its saved session. Refresh this account's Twitch session.",
    "tracker_permission_required": "Arena Rewards Tracker needs its Twitch user-ID sharing permission restored.",
    "wrong_twitch_identity": "The saved Twitch session belongs to a different account. Check its configuration.",
    "twitch_no_credit": f"Video played for 15 minutes without new Twitch ARP below the cap. Playback stopped; the {DEVICE} will retry.",
    "playback_progress_stale": f"The {DEVICE}'s playback progress stopped updating for 10 minutes. Check the worker and network.",
    "bonus_action_unverified": "A birthday claim or free pass enrollment needs verification. Check its reported status; no dates or access settings were changed.",
    "worker_phase_stalled": f"The {DEVICE} worker stopped progressing through its current step. Check the process and network.",
    "reward_spend_unverified": "An upgrade or token exchange has an uncertain result. Its spend is paused to prevent duplicates.",
    "reward_action_unavailable": f"The reward action could not be checked. The {DEVICE} will retry; its saved spend journal is preserved.",
    "twitch_counter_unavailable": "The Twitch ARP counter is unavailable. Credit cannot be verified.",
}


def epoch(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def change(value):
    return f"{value:+}" if isinstance(value, (int, float)) else "baseline"


def report_fingerprint(snapshot):
    fields = ('account', 'status', 'redeemableArp', 'lifetimeArp', 'streakDay', 'calendarDay',
              'calendarReward', 'dailyLoginArp', 'dailyQuestArp', 'timeOnSiteArp', 'timeOnSiteCap',
              'twitchArp', 'twitchUnderCap')
    value = {key: snapshot.get(key) for key in fields}
    value['quests'] = sorted((q.get('id', ''), q.get('title', ''),
        'complete' if q.get('complete') or q.get('status') in ('already_complete', 'completed_verified')
        else q.get('status', 'needs_interaction')) for q in snapshot.get('dailyQuests', []))
    battle = snapshot.get('battlePass', {})
    value['pass'] = {key: battle.get(key) for key in ('path', 'tokens')}
    for source, keys in (('rewardActions', ('scion', 'store')), ('bonusActions', ('enrollment', 'birthday'))):
        value[source] = {key: {field: snapshot.get(source, {}).get(key, {}).get(field)
            for field in ('status', 'opensAt', 'totalArpConverted', 'totalArpCredited')}
            for key in keys}
    inventory = snapshot.get('opportunities', {})
    value['opportunities'] = {'status': inventory.get('status'), 'items': sorted(
        (item.get('id', ''), item.get('status', ''), item.get('rewardArp')) for item in inventory.get('items', []))}
    # Days only: a normal recheck must stay quiet.
    promo = snapshot.get('promoCalendar', {})
    if promo.get('status') not in (None, 'not_running', 'unavailable'):
        value['promo'] = [promo.get('id'), [(d['day'], d['state']) for d in promo.get('days', [])]]
        status = promo.get('automation', {}).get('status')
        if status not in (None, 'disabled', 'not_running', 'checked'):
            value['promo'].append(status)
    steam = snapshot.get('steamAutomation', {})
    value['steam'] = {k:steam.get(k) for k in ('status', 'steamID', 'phase', 'lastError', 'verifiedArp')}
    if value['steam']['phase'] in ROUTINE_STEAM:
        value['steam']['phase'] = 'routine'
    value['steam']['items'] = [(i.get('path'), i.get('status'), i.get('verifiedArp')) for i in steam.get('items', [])]
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def milestone_ids(snapshot):
    battle = snapshot.get('battlePass', {})
    return {str(battle.get('path', '')) + '#' + str(item.get('milestone', item.get('id', item.get('title', ''))))
            for item in battle.get('claimed', [])}


def report(snapshot, recovered=False):
    quests = snapshot.get("dailyQuests", [])
    pending = [q for q in quests if q.get("status") not in ("already_complete", "completed_verified")]
    lines = [
        f"Alienware ARP {'recovered' if recovered else DEVICE + ' report'} — {snapshot['account']}",
        f"Redeemable: {snapshot['redeemableArp']} ARP ({change(snapshot.get('balanceChange'))} since previous check)",
        f"Lifetime: {snapshot['lifetimeArp']}; earned since tracking: {change(snapshot.get('earnedSinceTracking'))}",
        f"Login ARP recorded today: {snapshot.get('dailyLoginArp', 0)}; quest/game ARP: {snapshot.get('dailyQuestArp', 0)}",
        f"Time on site: {snapshot.get('timeOnSiteArp', '?')}/{snapshot.get('timeOnSiteCap', '?')}; Twitch ARP: {snapshot.get('twitchArp', '?')}",
        f"Streak: day {snapshot['streakDay']}/7; calendar: day {snapshot['calendarDay']}",
        f"Daily quests: {len(quests) - len(pending)}/{len(quests)} complete",
    ]
    if snapshot.get("calendarReward"):
        lines.append("Calendar reward: " + snapshot["calendarReward"])
    battle = snapshot.get("battlePass", {})
    if battle:
        lines.append(f"Battle pass: {battle.get('status')}; tokens: {battle.get('tokens', '?')}; "
                     f"ARP credited this check: {battle.get('arpCredited', 0)}")
        if battle.get("claimed"):
            lines.append("Battle pass rewards: " + "; ".join(item['title'] for item in battle["claimed"]))
    bonus = snapshot.get("bonusActions", {})
    if bonus:
        enrollment = bonus.get("enrollment", {})
        birthday = bonus.get("birthday", {})
        lines.append(f"Free pass enrollment: {enrollment.get('status', '?')}")
        lines.append(f"Birthday gift: {birthday.get('status', '?')}; ARP credited: {birthday.get('arpCredited', 0)}; fragments: {birthday.get('fragmentsCredited', 0)}")
    actions = snapshot.get("rewardActions", {})
    if actions and actions.get("status") != "disabled":
        scion = actions.get("scion", {})
        store = actions.get("store", {})
        lines.append(f"Scion auto-upgrade: {scion.get('status', '?')}")
        lines.append(f"Token exchange: {store.get('status', '?')}; ARP credited: {store.get('arpCredited', 0)}; total converted: {store.get('totalArpConverted', 0)}")
        if store.get("opensAt"):
            lines.append(f"Token store opens: {store['opensAt']}")
        if actions.get("status") != "checked" or any(x.get("status") == "needs_review" for x in (scion, store)):
            lines.append("Reward action needs attention; ambiguous spends will not be repeated.")
    if snapshot.get("status") != "daily_rewards_recorded":
        lines.append("Daily login reward credit is not fully verified.")
    if pending:
        lines.append("Needs attention: " + "; ".join(f"{q['title']} ({q['status']})" for q in pending))
        lines.extend(f"Play by hand: {ORIGIN}/quests/{q['id']}" for q in pending[:5]
                     if q.get("status") == "needs_interaction" and str(q.get("id", "")).isdigit()
                     and str(q.get("href", "")).endswith(f"/quests/{q['id']}"))
    calendar = promo_calendar.summary(snapshot.get("promoCalendar"))
    if calendar:
        lines.append(calendar)
    steam = snapshot.get('steamAutomation', {})
    if steam and steam.get('status') != 'disabled':
        lines.append(f"Steam: {steam.get('phase', steam.get('status'))}; verified ARP: {steam.get('verifiedArp', 0)}")
        if steam.get('lastError'):
            lines.append('Steam session: ' + steam['lastError'].replace('_', ' '))
        lines.extend(f"{i['title']}: {i['status'].replace('_', ' ')}; {i.get('playedMinutes', 0)}/{i.get('requiredMinutes') or '?'} min" for i in steam.get('items', [])[:6])
    opportunities = snapshot.get('opportunities', {})
    available = [item for item in opportunities.get('items', [])
                 if item.get('kind') != 'daily' and item.get('status') not in ('complete', 'automatic', 'scheduled')]
    if opportunities.get('status') == 'unavailable':
        lines.append(f'Earning opportunities could not be checked; the {DEVICE} will recheck.')
    if available:
        lines.append('Other earning opportunities: ' + '; '.join(
            item['title'] + ' (' + item.get('status', 'check').replace('_', ' ') + ')'
            for item in available[:6]))
    for field, label in (("timeOnSite", "Site time"), ("twitchPlayback", f"{DEVICE[0].upper() + DEVICE[1:]} Twitch playback")):
        source = snapshot.get(field, {})
        if source.get("status") in ("failed", "request_failed", "heartbeat_rejected", "no_live_channels", "budget_reached", "earning_stalled"):
            lines.append(f"{label}: {source['status']} — {DEVICE} will retry if the daily cap is incomplete.")
            if source.get("error") in ATTENTION:
                lines.append(ATTENTION[source["error"]])
    lines.extend([f"Checked: {snapshot['checkedAt']}", f"Next {DEVICE} visit: {snapshot['nextAttemptAt']}",
                  f"Alienware checks and Telegram reports run on the {DEVICE}; Steam sessions run on the server."])
    return "\n".join(lines)[:4000]


def send_telegram(config, text, *, open_url=urlopen, pause=time.sleep):
    sent = 0
    recipients = list(dict.fromkeys(config.get("chatIds", [])))
    if not config.get("token") or not recipients:
        return False
    for recipient in recipients:
        ok = False
        for attempt in range(3):
            request = Request("https://api.telegram.org/bot" + config["token"] + "/sendMessage",
                              data=json.dumps({"chat_id": recipient, "text": text}).encode(),
                              headers={"Content-Type": "application/json"}, method="POST")
            try:
                with open_url(request, timeout=10) as response:
                    result = json.loads(response.read(20000))
                if result.get("ok") is True:
                    ok = True
                    break
            except HTTPError as error:
                if error.code != 429 and error.code < 500:
                    break
            except Exception:
                pass
            if attempt < 2:
                pause(2)
        sent += int(ok)
    # Do not mark a report delivered when any configured recipient failed.
    return sent == len(recipients)


def running_health(snapshot, playback, account, now):
    phase = snapshot.get("phase")
    if phase:
        age = now - epoch(snapshot.get("phaseUpdatedAt", snapshot["checkedAt"]))
        if phase != "twitch":
            return "worker_phase_stalled" if age > (2400 if phase == "site_time" else 600) else None
        if (not playback or playback.get("account") != account or playback.get("runCheckedAt") != snapshot["checkedAt"]):
            return "worker_phase_stalled" if age > 600 else None
    # Ignore a previous run's progress, including another account's file.
    if not playback or playback.get("account") != account or playback.get("runCheckedAt") != snapshot["checkedAt"]:
        return None
    if now - epoch(playback["updatedAt"]) > 600:
        return "playback_progress_stale"
    return playback.get("healthCode") if playback.get("healthCode") in ATTENTION else None


def tick(state, snapshot, account, send, *, now=None, playback=None):
    now = time.time() if now is None else now
    try:
        if snapshot.get("account") != account:
            raise ValueError()
        checked = epoch(snapshot["checkedAt"])
        due = epoch(snapshot["nextAttemptAt"])
        if checked > now + 600:
            failure = "phone_clock_ahead"
        elif now > due + HOUR:
            failure = "phone_visit_overdue"
        elif snapshot.get("status") == "failed":
            failure = snapshot.get("error", "visit_failed")
        elif snapshot.get("status") == "running":
            failure = running_health(snapshot, playback, account, now)
            if not failure:
                return state
        elif snapshot.get("status") not in ("daily_rewards_recorded", "visit_verified_reward_unverified"):
            failure = "invalid_worker_state"
        else:
            code = snapshot.get("twitchPlayback", {}).get("error")
            failure = code if code in ATTENTION else None
            actions = snapshot.get("rewardActions", {})
            if not failure and any(actions.get(k, {}).get("status") == "needs_review" for k in ("scion", "store")):
                failure = "reward_spend_unverified"
            if not failure and actions.get("status") not in (None, "checked", "disabled"):
                failure = "reward_action_unavailable"
            if not failure and any(snapshot.get("bonusActions", {}).get(k, {}).get("status") in
                                   ("unavailable", "credit_unverified", "enrollment_unverified", "requires_interaction", "requires_verification")
                                   for k in ("enrollment", "birthday")):
                failure = "bonus_action_unverified"
    except Exception:
        failure = "missing_or_invalid_worker_state"
    if failure:
        if not state.get("failureAlerted") or state.get("failureCode") != failure or now - state.get("lastFailureSent", 0) >= 6 * HOUR:
            detail = ATTENTION.get(failure, f"The {DEVICE} will retry. Interactive sign-in may be needed.")
            converted = snapshot.get("rewardActions", {}).get("store", {}).get("totalArpConverted", 0)
            if converted:
                detail += f"\nVerified token conversions so far: {converted} ARP."
            if send(f"Alienware ARP needs attention — {account}\n{failure}\n{detail}"):
                state.update(failureAlerted=True, failureCode=failure, lastFailureSent=now)
    elif state.get("lastReportedCheck") != snapshot["checkedAt"] or state.get("failureAlerted"):
        fingerprint = report_fingerprint(snapshot)
        known = set(state.get('notifiedMilestones', []))
        new_claims = milestone_ids(snapshot) - known
        quiet = state.get('lastReportFingerprint') == fingerprint and not new_claims and not state.get('failureAlerted')
        if quiet or send(report(snapshot, state.get("failureAlerted", False))):
            state.update(lastReportedCheck=snapshot["checkedAt"], failureAlerted=False,
                         lastReportFingerprint=fingerprint,
                         notifiedMilestones=sorted(known | milestone_ids(snapshot))[-200:])
            state.pop("failureCode", None)
    return state


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path.home() / "alienware-daily")
    parser.add_argument("--account", required=True)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    directory = args.directory
    with (directory / "reporter.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.exit(2, "Phone reporter is already running.\n")
        state_path = directory / "phone-telegram-state.json"
        state = json.loads(state_path.read_text()) if state_path.exists() else {}
        while True:
            try:
                config = json.loads((directory / "telegram.json").read_text())
                try:
                    snapshot = json.loads((directory / "state.json").read_text())
                except Exception:
                    snapshot = {}
                before = json.dumps(state, sort_keys=True)
                try:
                    playback = json.loads((directory / "playback-status.json").read_text())
                except Exception:
                    playback = None
                tick(state, snapshot, args.account, lambda text: send_telegram(config, text), playback=playback)
                if snapshot.get("account") == args.account:
                    promo_calendar.alerts(state, snapshot.get("promoCalendar"), args.account,
                                          lambda text: send_telegram(config, text), time.time())
                health_path = directory / "phone-health.json"
                if health_path.exists():
                    import phone_health
                    phone_health.check(health_path, state, lambda text: send_telegram(config, text))
                try:
                    daily_summary.run(state, directory, lambda text: send_telegram(config, text), time.time(), ATTENTION)
                except Exception:
                    print("daily_summary_failed", flush=True)
                import server_sync
                sync = server_sync.publish(directory, args.account)
                if sync.get("status") == "unavailable" and sync.get("failureCount", 0) >= 3:
                    if not state.get("serverSyncAlerted"):
                        if send_telegram(config, f"Alienware dashboard sync needs attention — {args.account}\nThe {DEVICE} is running but could not update the server page. It will retry."):
                            state["serverSyncAlerted"] = True
                elif sync.get("status") in ("synced", "heartbeat") and state.get("serverSyncAlerted"):
                    if send_telegram(config, f"Alienware dashboard sync recovered — {args.account}"):
                        state["serverSyncAlerted"] = False
                private_json(state_path, state)
                if json.dumps(state, sort_keys=True) != before:
                    print(json.dumps({"at": datetime.now(timezone.utc).isoformat(), "phoneReportStateUpdated": True,
                                      "lastReportedCheck": state.get("lastReportedCheck"),
                                      "failureAlerted": state.get("failureAlerted", False)}), flush=True)
            except Exception:
                print("phone_report_cycle_failed", flush=True)
            if args.once:
                return
            time.sleep(300)


if __name__ == "__main__":
    main()
