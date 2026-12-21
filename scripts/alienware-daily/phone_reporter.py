#!/usr/bin/env python3
"""Phone-local ARP reports via the owner's existing Telegram bot."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from datetime import datetime, timezone

from worker import private_json

HOUR = 3600


def epoch(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def change(value):
    return f"{value:+}" if isinstance(value, (int, float)) else "baseline"


def report(snapshot, recovered=False):
    quests = snapshot.get("dailyQuests", [])
    pending = [q for q in quests if q.get("status") not in ("already_complete", "completed_verified")]
    lines = [
        f"Alienware ARP {'recovered' if recovered else 'phone report'} — {snapshot['account']}",
        f"Redeemable: {snapshot['redeemableArp']} ARP ({change(snapshot.get('balanceChange'))} since previous check)",
        f"Lifetime: {snapshot['lifetimeArp']}; earned since tracking: {change(snapshot.get('earnedSinceTracking'))}",
        f"Login ARP recorded today: {snapshot.get('dailyLoginArp', 0)}; quest/game ARP: {snapshot.get('dailyQuestArp', 0)}",
        f"Time on site: {snapshot.get('timeOnSiteArp', '?')}/{snapshot.get('timeOnSiteCap', '?')}; Twitch ARP: {snapshot.get('twitchArp', '?')}",
        f"Streak: day {snapshot['streakDay']}/7; calendar: day {snapshot['calendarDay']}",
        f"Daily quests: {len(quests) - len(pending)}/{len(quests)} complete",
    ]
    if snapshot.get("status") != "daily_rewards_recorded":
        lines.append("Daily login reward credit is not fully verified.")
    if pending:
        lines.append("Needs attention: " + "; ".join(f"{q['title']} ({q['status']})" for q in pending))
    for field, label in (("timeOnSite", "Site time"), ("twitchPlayback", "Phone Twitch playback")):
        source = snapshot.get(field, {})
        if source.get("status") in ("failed", "request_failed", "heartbeat_rejected", "no_live_channels", "budget_reached"):
            lines.append(f"{label}: {source['status']} — phone will retry if the daily cap is incomplete.")
    lines.extend([f"Checked: {snapshot['checkedAt']}", f"Next phone visit: {snapshot['nextAttemptAt']}",
                  "Requests, tracking and this Telegram report run on the phone."])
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


def tick(state, snapshot, account, send, *, now=None):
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
            return state
        elif snapshot.get("status") not in ("daily_rewards_recorded", "visit_verified_reward_unverified"):
            failure = "invalid_worker_state"
        else:
            failure = None
    except Exception:
        failure = "missing_or_invalid_worker_state"
    if failure:
        if not state.get("failureAlerted") or state.get("failureCode") != failure or now - state.get("lastFailureSent", 0) >= 6 * HOUR:
            if send(f"Alienware ARP needs attention — {account}\n{failure}\nThe phone will retry. Interactive sign-in may be needed."):
                state.update(failureAlerted=True, failureCode=failure, lastFailureSent=now)
    elif state.get("lastReportedCheck") != snapshot["checkedAt"] or state.get("failureAlerted"):
        if send(report(snapshot, state.get("failureAlerted", False))):
            state.update(lastReportedCheck=snapshot["checkedAt"], failureAlerted=False)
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
                tick(state, snapshot, args.account, lambda text: send_telegram(config, text))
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
