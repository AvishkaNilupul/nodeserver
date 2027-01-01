#!/usr/bin/env python3
"""Daily Alienware Arena visits using a private cookie jar; Python stdlib only."""
import argparse
import fcntl
import http.cookiejar
import json
import os
from pathlib import Path
import re
import time
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPCookieProcessor, Request, build_opener

ORIGIN = "https://www.alienwarearena.com"
UTC = timezone.utc


class VisitError(Exception):
    pass


class RegionRedirect(VisitError):
    """The site offered its regional address (eu., ...) and set its region cookie."""


class SameOriginRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urlsplit(req.full_url), urlsplit(urljoin(req.full_url, newurl))
        if new[:2] != urlsplit(ORIGIN)[:2]:
            if (new.scheme == "https" and re.fullmatch(r"[a-z]{2,4}\.alienwarearena\.com", new.netloc)
                    and new.path == old.path):
                raise RegionRedirect("unexpected_redirect")
            raise VisitError("unexpected_redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def private_json(path, value):
    temporary = path.with_suffix(".new")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as out:
        json.dump(value, out, indent=2)
        out.write("\n")
    os.chmod(temporary, 0o600)
    temporary.replace(path)


def import_cookies(source, destination):
    jar = http.cookiejar.MozillaCookieJar(str(destination))
    for cookie in json.loads(source.read_text()):
        if cookie.get("name") != "PHPSESSID":
            continue
        if cookie.get("domain", "").lstrip(".") not in ("alienwarearena.com", "www.alienwarearena.com"):
            continue
        value = cookie.get("value", "")
        if not isinstance(value, str) or not value or re.search(r"[\s;\r\n]", value):
            raise VisitError("invalid_session_cookie")
        jar.set_cookie(http.cookiejar.Cookie(
            0, "PHPSESSID", value, None, False, "www.alienwarearena.com", False,
            False, "/", True, True, None, False, None, None, {"HttpOnly": None}, False,
        ))
    if not list(jar):
        raise VisitError("session_cookie_missing")
    save_jar(jar, destination)


def save_jar(jar, path):
    temporary = path.with_suffix(".new")
    # Create privately before CookieJar opens it, including on the first run.
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.close(fd)
    os.chmod(temporary, 0o600)
    jar.save(str(temporary), ignore_discard=True)
    temporary.replace(path)


def js_value(html, name):
    match = re.search(r"\b(?:var|let|const)\s+" + re.escape(name) + r"\s*=\s*([^;]+);", html)
    if not match:
        raise VisitError("account_page_changed")
    try:
        return json.loads(match[1])
    except (ValueError, TypeError):
        raise VisitError("account_page_changed") from None


def parse_account(html, expected):
    if "We have detected an issue with your network" in html:
        raise VisitError("network_blocked")
    if (re.search(r"<title>\s*Log in to your account\b", html, re.I)
            or not re.search(r"\bvar\s+user_is_logged_in\s*=\s*true\s*;", html)):
        raise VisitError("session_expired_or_challenge")
    if js_value(html, "user_username") != expected:
        raise VisitError("wrong_account")
    streak = js_value(html, "consecutive_logins")
    monthly = js_value(html, "monthly_logins")
    values = {
        "account": expected,
        "loginId": js_value(html, "login_id"),
        "streakDay": streak.get("count") if isinstance(streak, dict) else None,
        "calendarDay": monthly.get("count") if isinstance(monthly, dict) else None,
        "redeemableArp": js_value(html, "arp_balance"),
        "lifetimeArp": js_value(html, "arp_lifetime"),
    }
    for key in ("loginId", "streakDay", "calendarDay", "redeemableArp", "lifetimeArp"):
        if type(values[key]) is not int or values[key] < 0:
            raise VisitError("account_page_changed")
    if not values["loginId"] or not values["streakDay"] or not values["calendarDay"]:
        raise VisitError("login_not_registered")
    try:
        daily = js_value(html, "dailyArpData")
    except VisitError:
        daily = None
    if isinstance(daily, dict):
        for key in ("timeOnSiteArp", "timeOnSiteCap"):
            if type(daily.get(key)) is int and daily[key] >= 0:
                values[key] = daily[key]
        twitch = daily.get("twitchData", {})
        if isinstance(twitch, dict) and type(twitch.get("totalPoints")) is int:
            values["twitchArp"] = twitch["totalPoints"] + twitch.get("bonusPoints", 0)
            values["twitchMinutes"] = twitch.get("timeWatched")
            values["twitchUnderCap"] = twitch.get("underCap")
            values["twitchUpdatedAt"] = twitch.get("updatedAt")
    return values


class CalendarRewards(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.depth = 0
        self.rewards = {}
        self.kinds = {}
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "div":
            if self.depth:
                self.depth += 1
            elif re.fullmatch(r"monthly-days-\d+", attrs.get("id", "")):
                self.depth = 1
        if self.depth and tag == "img":
            match = re.fullmatch(r"Day (\d+) reward: (.+)", attrs.get("alt", ""))
            if match:
                day, reward = int(match[1]), match[2]
                self.rewards[day] = reward
                src = attrs.get("src", "")
                if re.fullmatch(r"\d+ fragments", reward, re.I) and "calendar_fragment.png" in src:
                    self.kinds[day] = "non_arp"
                elif (src.startswith("https://media.alienwarearena.com/") and "ARP" not in reward.upper()
                      and "{{" not in reward and not re.match(r"^\d+", reward)):
                    self.kinds[day] = "non_arp"
                else:
                    self.kinds[day] = "arp_or_unknown"

    def handle_endtag(self, tag):
        if tag == "div" and self.depth:
            self.depth -= 1


def login_reward_status(html, snapshot, reward_log):
    types = {entry["type"] for entry in reward_log}
    calendar = CalendarRewards(html)
    reward = calendar.rewards.get(snapshot["calendarDay"])
    # A fragment or cosmetic calendar day has no Calendar ARP log entry.
    # The authenticated monthly counter establishes the registered login;
    # the current native calendar identifies the non-ARP reward explicitly.
    non_arp = calendar.kinds.get(snapshot["calendarDay"]) == "non_arp"
    verified = "Streak" in types and ("Calendar" in types or non_arp)
    return ("daily_rewards_recorded" if verified else "visit_verified_reward_unverified", reward)


def publish_phase(directory, account, phase):
    path = directory / "state.json"
    state = json.loads(path.read_text())
    if state.get("account") != account or state.get("status") != "running":
        raise VisitError("worker_state_mismatch")
    private_json(path, {**state, "phase": phase, "phaseUpdatedAt": datetime.now(UTC).isoformat()})


class LogRows(HTMLParser):
    def __init__(self):
        super().__init__()
        self.depth = 0
        self.parts = []
        self.rows = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "div":
            if self.depth:
                self.depth += 1
            elif "card-table-row" in attrs.get("class", "").split():
                self.depth = 1
                self.parts = []

    def handle_endtag(self, tag):
        if tag == "div" and self.depth:
            self.depth -= 1
            if not self.depth:
                self.rows.append(" ".join(" ".join(self.parts).split()))

    def handle_data(self, data):
        if self.depth:
            self.parts.append(data)


def parse_reward_log(html, day):
    rows = LogRows()
    rows.feed(html)
    result = []
    for row in rows.rows:
        match = re.search(r"Daily Login (Calendar|Streak)\s+([+-]?\d+)\s+(\d{4}-\d{2}-\d{2})\b", row)
        if match and match[3] == day:
            result.append({"type": match[1], "arp": int(match[2]), "date": match[3]})
    return result


def parse_quest_arp(html, day):
    rows = LogRows()
    rows.feed(html)
    entries = []
    for row in rows.rows:
        match = re.search(r"\b(Game Prize|Complete Quest|Daily Quests?)\s+([+-]?\d+)\s+(\d{4}-\d{2}-\d{2})\b", row)
        if match and match[3] == day:
            entries.append({"type": match[1], "arp": int(match[2]), "date": match[3]})
    return entries


class QuestRows(HTMLParser):
    def __init__(self):
        super().__init__()
        self.current = None
        self.rows = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "tr":
            self.current = {"text": [], "progress": [], "progressOpen": False}
        elif self.current is not None:
            if tag == "a" and "quest-title" in attrs.get("class", "").split():
                self.current.update({"id": attrs.get("data-quest-id", ""),
                                     "title": attrs.get("aria-label", "Quest").removeprefix("Play "),
                                     "href": attrs.get("href", ""),
                                     "awardOnClick": attrs.get("data-award-on-click") == "true"})
            if tag == "span" and "quest-item-progress" in attrs.get("class", "").split():
                self.current["progressOpen"] = True

    def handle_data(self, data):
        if self.current is not None:
            self.current["text"].append(data)
            if self.current["progressOpen"]:
                self.current["progress"].append(data)

    def handle_endtag(self, tag):
        if self.current is not None:
            if tag == "span":
                self.current["progressOpen"] = False
            if tag == "tr":
                if "id" in self.current:
                    self.current["complete"] = bool(re.search(r"\bComplete\b", " ".join(self.current.pop("progress"))))
                    self.current.pop("progressOpen")
                    reward = re.search(r"\b(\d+)\s+ARP\b", " ".join(self.current.pop("text")))
                    self.current["rewardArp"] = int(reward[1]) if reward else None
                    self.rows.append(self.current)
                self.current = None


def parse_quests(html):
    parser = QuestRows()
    parser.feed(html)
    return parser.rows


def refresh_quest_results(html, results):
    previous = {quest['id']: quest['status'] for quest in results}
    current = []
    for quest in parse_quests(html):
        status = previous.get(quest['id'], 'needs_interaction')
        if quest['complete']:
            status = 'completed_verified' if status == 'completed_verified' else 'already_complete'
        elif status in ('completed_verified', 'already_complete'):
            status = 'not_credited'
        current.append({**quest, 'status': status})
    return current


def visit_path(href):
    parsed = urlsplit(urljoin(ORIGIN, href))
    if parsed[:2] != urlsplit(ORIGIN)[:2] or parsed.query:
        return None
    # Only ordinary content pages; never profile changes, purchases, or games.
    if re.fullmatch(r"/(?:whatisarena|about|faq-contact|steam/questsetup|ucf/(?:show/\d+(?:/[\w-]+)*|Giveaway)|relay/[\w-]+)", parsed.path):
        return parsed.path
    return None


def complete_simple_quests(opener, html, account):
    results = []
    attempted = set()
    quests = parse_quests(html)
    for quest in quests[:10]:
        entry = {**quest, "status": "already_complete" if quest["complete"] else "needs_interaction"}
        if not quest["complete"] and quest["id"] not in attempted:
            attempted.add(quest["id"])
            content_path = visit_path(quest["href"])
            can_claim = quest["awardOnClick"] and bool(re.fullmatch(r"\d+", quest["id"]))
            if can_claim or content_path:
                try:
                    if content_path:
                        request_html(opener, content_path)
                    if can_claim:
                        # This exact GET is advertised by the Control Center click handler.
                        request_html(opener, "/ajax/user/quest-award/" + quest["id"])
                    updated_html = request_html(opener, "/control-center")
                    parse_account(updated_html, account)
                    updated = {q["id"]: q for q in parse_quests(updated_html)}
                    done = updated.get(quest["id"], {}).get("complete", False)
                    entry["status"] = "completed_verified" if done else "not_credited"
                    html = updated_html
                except Exception:
                    entry["status"] = "request_failed"
        results.append(entry)
    return html, results


def request_html(opener, path):
    try:
        return read_html(opener, path)
    except RegionRedirect:
        # Outside some countries the first request of a week only sets the region
        # cookie. The sign-in lives on the main address, so ask there once more.
        return read_html(opener, path)


def read_html(opener, path):
    with opener.open(Request(ORIGIN + path, headers={"User-Agent": "AlienwareDailyVisit/1.0"}), timeout=25) as response:
        if response.status != 200:
            raise VisitError("http_error")
        body = response.read(2_000_001)
        if len(body) > 2_000_000:
            raise VisitError("response_too_large")
        return body.decode("utf-8")


def next_daily(now):
    candidate = now.replace(hour=1, minute=0, second=0, microsecond=0)
    return candidate if candidate > now else candidate + timedelta(days=1)


def time_on_site(opener, html, account, *, budget_seconds=1800, pause=time.sleep, clock=time.monotonic):
    before = parse_account(html, account)
    earned, cap = before.get("timeOnSiteArp"), before.get("timeOnSiteCap")
    if earned is None or cap is None:
        return html, {"status": "unavailable"}
    if earned >= cap:
        return html, {"status": "already_capped", "arp": earned, "cap": cap, "creditedDuringRun": 0}
    started = clock()
    initial = earned
    polls = 0
    status = "budget_reached"
    while clock() - started < budget_seconds:
        request = Request(ORIGIN + "/tos/track", method="POST",
                          data=json.dumps({"url": ORIGIN + "/control-center"}).encode(),
                          headers={"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                                   "X-Requested-With": "XMLHttpRequest", "Origin": ORIGIN,
                                   "Referer": ORIGIN + "/control-center"})
        try:
            with opener.open(request, timeout=25) as response:
                result = json.loads(response.read(10000))
            if result.get("success") is not True:
                status = "heartbeat_rejected"
                break
            polls += 1
            # Keep the same real one-minute cadence as the site's client.
            # Never submit a claimed duration or accelerate elapsed time.
            pause(min(60, max(0, budget_seconds - (clock() - started))))
            html = request_html(opener, "/control-center")
            snapshot = parse_account(html, account)
            earned, cap = snapshot.get("timeOnSiteArp", earned), snapshot.get("timeOnSiteCap", cap)
            if earned >= cap:
                status = "cap_verified"
                break
        except Exception:
            status = "request_failed"
            break
    return html, {"status": status, "arp": earned, "cap": cap,
                  "creditedDuringRun": earned - initial, "polls": polls,
                  "elapsedSeconds": int(clock() - started)}


def eligible_twitch_channels(html):
    start = html.find('id="control-center__twitch-arp"')
    if start < 0:
        return []
    end = html.find("Time on Site", start)
    section = html[start:end if end >= 0 else len(html)]
    return list(dict.fromkeys(re.findall(r'href="https://(?:www\.)?twitch\.tv/([a-zA-Z0-9_]{1,50})"', section)))


def watch_twitch(directory, opener, html, account):
    if not (directory / "twitch.json").exists():
        return html, {"status": "not_configured"}
    snapshot = parse_account(html, account)
    if snapshot.get("twitchUnderCap") is False:
        return html, {"status": "already_capped", "creditedDuringRun": 0}
    channels = eligible_twitch_channels(html)
    if not channels:
        return html, {"status": "no_live_channels"}
    from twitch_playback import watch, PlaybackError
    run_checked_at = json.loads((directory / "state.json").read_text())["checkedAt"]
    def read_status():
        return parse_account(request_html(opener, "/control-center"), account)
    def progress(value):
        private_json(directory / "playback-status.json", {
            "account": account, "runCheckedAt": run_checked_at,
            "updatedAt": datetime.now(UTC).isoformat(), **value})
        print(json.dumps({"source": "phone_twitch_playback", **value}), flush=True)
    progress({"phase": "starting"})
    last_error = "playback_unavailable"
    for channel in channels[:3]:
        try:
            result = watch(directory, channel, 3600, read_status, progress)
            return request_html(opener, "/control-center"), result
        except Exception as error:
            if isinstance(error, VisitError):
                raise
            last_error = str(error) if isinstance(error, PlaybackError) else "playback_transport_failed"
            if last_error in ("twitch_session_expired_or_rejected", "wrong_twitch_identity"):
                break
    return request_html(opener, "/control-center"), {"status": "failed", "error": last_error}



class BattlePassPage(HTMLParser):
    """Read only the site's explicit free reward forms and milestone states."""
    def __init__(self, html):
        super().__init__()
        self.forms = []
        self.form = None
        self.markers = {}
        self.tokens = None
        self.read_tokens = False
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "div" and "bp-marker" in attrs.get("class", "").split():
            self.markers[attrs.get("data-milestone-id")] = {
                "title": attrs.get("title", ""), "state": attrs.get("data-state")}
        if tag == "strong" and "data-token-count" in attrs:
            self.read_tokens = True
        if tag == "form":
            self.form = {"action": attrs.get("action", ""), "milestone": attrs.get("data-milestone-id"),
                         "method": attrs.get("method", "").lower(), "fields": {},
                         "claim": "data-claim-form" in attrs}
        if tag == "input" and self.form is not None and attrs.get("name"):
            self.form["fields"][attrs["name"]] = attrs.get("value", "")

    def handle_endtag(self, tag):
        if tag == "strong":
            self.read_tokens = False
        if tag == "form" and self.form is not None:
            form = self.form
            self.form = None
            if (form["claim"] and form["method"] == "post"
                    and re.fullmatch(r"/battle-pass/claim/\d+", form["action"])
                    and set(form["fields"]) == {"_csrf_token"} and form["fields"]["_csrf_token"]
                    and form["milestone"] in self.markers):
                self.forms.append(form)

    def handle_data(self, data):
        if self.read_tokens and data.strip().isdigit():
            self.tokens = int(data.strip())


def collect_battle_pass(opener, control_html, account):
    # No enrollment, spending or new-season decisions in the daily collector.
    paths = re.findall(r'href=["\'](/control-center/battle-pass/\d+)["\']', control_html)
    if not paths:
        return {"status": "not_available", "claimed": []}
    path = paths[0]
    claimed = []
    result = {"status": "checked", "path": path, "claimed": claimed}
    try:
        html = request_html(opener, path)
        before = parse_account(html, account)
        page = BattlePassPage(html)
        if "Your Battle Pass Has Started!" not in html:
            return {**result, "status": "not_started"}
        attempted = set()
        for unused in range(20):
            forms = [f for f in page.forms if f["action"] not in attempted]
            if not forms:
                break
            form = forms[0]
            attempted.add(form["action"])
            request = Request(ORIGIN + form["action"], method="POST",
                              data=urlencode(form["fields"]).encode(),
                              headers={"User-Agent": "AlienwareDailyVisit/1.0",
                                       "Content-Type": "application/x-www-form-urlencoded",
                                       "Origin": ORIGIN, "Referer": ORIGIN + path})
            with opener.open(request, timeout=25) as response:
                response.read()
            html = request_html(opener, path)
            parse_account(html, account)
            page = BattlePassPage(html)
            marker = page.markers.get(form["milestone"], {})
            if marker.get("state") != "claimed":
                result["status"] = "claim_unverified"
                break
            claimed.append({"milestone": form["milestone"], "title": marker["title"]})
        else:
            result["status"] = "claim_limit_reached"
        after = parse_account(html, account)
        result.update(tokens=page.tokens, arpCredited=after["redeemableArp"] - before["redeemableArp"])
        if claimed and result["status"] == "checked":
            result["status"] = "claimed_verified"
    except Exception:
        # Raw errors and parsed forms can contain the session's CSRF token.
        result["status"] = "unavailable"
    return result


def visit(directory, account):
    jar_path = directory / "cookies.txt"
    if not jar_path.exists():
        raise VisitError("session_cookie_missing")
    jar = http.cookiejar.MozillaCookieJar(str(jar_path))
    jar.load(ignore_discard=True)
    opener = build_opener(SameOriginRedirect(), HTTPCookieProcessor(jar))
    try:
        publish_phase(directory, account, "login")
        account_html = request_html(opener, "/control-center")
        result = parse_account(account_html, account)
        import bonus_actions
        bonus = bonus_actions.BonusActions(directory, opener, account)
        publish_phase(directory, account, "pass_enrollment")
        enrollment = bonus.enroll(account_html)
        publish_phase(directory, account, "birthday")
        birthday = bonus.birthday(account_html)
        account_html = request_html(opener, "/control-center")
        publish_phase(directory, account, "promo_calendar")
        import promo_claims
        promo_result = promo_claims.run(directory, jar, account, account_html)
        account_html = request_html(opener, "/control-center")
        publish_phase(directory, account, "site_time")
        account_html, time_result = time_on_site(opener, account_html, account)
        publish_phase(directory, account, "simple_quests")
        account_html, quests = complete_simple_quests(opener, account_html, account)
        publish_phase(directory, account, "twitch")
        account_html, twitch_result = watch_twitch(directory, opener, account_html, account)
        publish_phase(directory, account, "battle_pass")
        battle_pass = collect_battle_pass(opener, account_html, account)
        import reward_actions
        publish_phase(directory, account, "reward_actions")
        reward_result = reward_actions.run(directory, opener, account)
        account_html = request_html(opener, "/control-center")
        result = parse_account(account_html, account)
        # A Scion upgrade may unlock one more real Twitch point after the first
        # playback run already reached the old cap.
        if reward_result.get("scion", {}).get("status") == "upgraded_verified" and result.get("twitchUnderCap") is True:
            publish_phase(directory, account, "twitch")
            account_html, twitch_result = watch_twitch(directory, opener, account_html, account)
            result = parse_account(account_html, account)
        publish_phase(directory, account, "steam_quests")
        import steam_quests
        steam_result = steam_quests.run(directory, opener, account, account_html)
        account_html = request_html(opener, "/control-center")
        result = parse_account(account_html, account)
        result["steamAutomation"] = steam_result
        result["bonusActions"] = {"enrollment": enrollment, "birthday": birthday}
        result["rewardActions"] = reward_result
        result["battlePass"] = battle_pass
        result["timeOnSite"] = time_result
        result["twitchPlayback"] = twitch_result
        quests = refresh_quest_results(account_html, quests)
        result["dailyQuests"] = quests
        publish_phase(directory, account, "opportunities")
        try:
            import opportunities
            result["opportunities"] = opportunities.describe(account_html, quests, reward_result, battle_pass)
        except Exception:
            result["opportunities"] = {"status": "unavailable", "items": []}
        try:
            import promo_calendar
            result["promoCalendar"] = {**promo_calendar.describe(account_html), "automation": promo_result}
        except Exception:
            result["promoCalendar"] = {"status": "unavailable", "days": []}
        # Reuse the browser's ordinary read-only ARP log, scoped to this UTC day.
        publish_phase(directory, account, "reward_log")
        today = datetime.now(UTC).date()
        day = today.isoformat()
        tomorrow = (today + timedelta(days=1)).isoformat()
        result["rewardLog"] = []
        result["questRewardLog"] = []
        try:
            # The site's upper date bound is exclusive (same-day range is empty).
            log_html = request_html(opener, f"/account/arp-log?from={day}&to={tomorrow}&max=100")
            parse_account(log_html, account)
            result["rewardLog"] = parse_reward_log(log_html, day)
            result["questRewardLog"] = parse_quest_arp(log_html, day)
        except Exception:
            result["rewardLogStatus"] = "unavailable"
        if (directory / "server-sync.json").exists():
            publish_phase(directory, account, "account_inventory")
            try:
                import server_sync
                result["serverInventory"] = server_sync.refresh_inventory(directory, opener, account)
            except Exception:
                result["serverInventory"] = {"status": "unavailable"}
        result["status"], result["calendarReward"] = login_reward_status(account_html, result, result["rewardLog"])
        return result
    finally:
        # Preserve ordinary Set-Cookie rotations even when validation fails.
        save_jar(jar, jar_path)


def run_once(directory, account):
    now = datetime.now(UTC)
    state_path = directory / "state.json"
    previous = json.loads(state_path.read_text()) if state_path.exists() else {}
    private_json(state_path, {**previous, "account": account, "status": "running", "checkedAt": now.isoformat(),
                             "phase": "starting", "phaseUpdatedAt": now.isoformat(),
                             "nextAttemptAt": (now + timedelta(hours=4)).isoformat()})
    try:
        result = visit(directory, account)
        completed = datetime.now(UTC)
        baseline_balance = previous.get("baselineRedeemableArp", previous.get("redeemableArp", result["redeemableArp"]))
        baseline_lifetime = previous.get("baselineLifetimeArp", previous.get("lifetimeArp", result["lifetimeArp"]))
        pending = ((type(result.get("timeOnSiteArp")) is int and type(result.get("timeOnSiteCap")) is int
                    and result["timeOnSiteArp"] < result["timeOnSiteCap"])
                   or ((directory / "twitch.json").exists() and result.get("twitchUnderCap") is True)
                   or result.get("rewardActions", {}).get("status") not in (None, "checked", "disabled")
                   or any(result.get("rewardActions", {}).get(k, {}).get("status") == "needs_review"
                          for k in ("scion", "store"))
                   or any(result.get("bonusActions", {}).get(k, {}).get("status") in
                          ("unavailable", "credit_unverified", "enrollment_unverified", "requires_interaction", "requires_verification")
                          for k in ("enrollment", "birthday")))
        import reward_actions
        next_visit = completed + timedelta(hours=1) if pending else min(next_daily(completed), completed + timedelta(minutes=30))
        scheduled = reward_actions.next_check(directory, next_visit, completed)
        if not pending:
            import steam_quests
            scheduled = steam_quests.next_check(result.get("steamAutomation", {}), scheduled, completed)
        state = {"checkedAt": completed.isoformat(), "lastSuccessAt": completed.isoformat(),
                 "startedAt": now.isoformat(), "phase": "completed", "phaseUpdatedAt": completed.isoformat(),
                 "nextAttemptAt": scheduled.isoformat(), **result,
                 "trackingStartedAt": previous.get("trackingStartedAt", previous.get("lastSuccessAt", now.isoformat())),
                 "baselineRedeemableArp": baseline_balance, "baselineLifetimeArp": baseline_lifetime,
                 "balanceChange": result["redeemableArp"] - previous["redeemableArp"] if "redeemableArp" in previous else None,
                 "lifetimeChange": result["lifetimeArp"] - previous["lifetimeArp"] if "lifetimeArp" in previous else None,
                 "netBalanceChangeSinceTracking": result["redeemableArp"] - baseline_balance,
                 "earnedSinceTracking": result["lifetimeArp"] - baseline_lifetime,
                 "dailyLoginArp": sum(entry["arp"] for entry in result["rewardLog"]),
                 "dailyQuestArp": sum(entry["arp"] for entry in result["questRewardLog"])}
    except Exception as error:
        # Never log raw exceptions: network errors can include headers or URLs.
        code = str(error) if isinstance(error, VisitError) else "transport_or_storage_error"
        state = {**previous, "checkedAt": now.isoformat(), "status": "failed", "error": code,
                 "nextAttemptAt": (now + timedelta(hours=1)).isoformat()}
    private_json(state_path, state)
    with (directory / "history.jsonl").open("a") as history:
        os.chmod(directory / "history.jsonl", 0o600)
        history.write(json.dumps(state) + "\n")
    try:
        import history_file
        history_file.trim(directory / "history.jsonl")
    except Exception:
        # The visit itself is saved; a long history is only a housekeeping problem.
        print("history_trim_failed", flush=True)
    print(json.dumps(state), flush=True)
    return state


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path.home() / "alienware-daily")
    parser.add_argument("--account", required=True)
    parser.add_argument("--import-cookies", type=Path)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    args.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    args.directory.chmod(0o700)
    with (args.directory / "worker.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.exit(2, "Alienware worker is already running.\n")
        if args.import_cookies:
            import_cookies(args.import_cookies, args.directory / "cookies.txt")
        if args.once:
            parser.exit(1 if run_once(args.directory, args.account)["status"] == "failed" else 0)
        recovering = True
        while True:
            state_path = args.directory / "state.json"
            state = json.loads(state_path.read_text()) if state_path.exists() else {}
            due = datetime.fromisoformat(state["nextAttemptAt"]) if state.get("nextAttemptAt") else datetime.now(UTC)
            if recovering and state.get("status") == "running":
                due = datetime.now(UTC)
            recovering = False
            if datetime.now(UTC) >= due:
                run_once(args.directory, args.account)
            time.sleep(60)


if __name__ == "__main__":
    main()
