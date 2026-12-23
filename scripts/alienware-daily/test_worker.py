import http.cookiejar
import json
from pathlib import Path
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.request import Request

import worker


def account_page(username="Owner"):
    values = {"user_is_logged_in": True, "user_username": username, "login_id": 99,
              "consecutive_logins": {"count": 7}, "monthly_logins": {"count": 28},
              "arp_balance": 123, "arp_lifetime": 456}
    return "\n".join(f"var {key} = {json.dumps(value)};" for key, value in values.items())


class WorkerTests(unittest.TestCase):
    def test_account_and_calendar_are_parsed_from_server_state(self):
        result = worker.parse_account(account_page(), "Owner")
        self.assertEqual((result["streakDay"], result["calendarDay"], result["redeemableArp"]), (7, 28, 123))

    def test_wrong_account_is_rejected(self):
        with self.assertRaisesRegex(worker.VisitError, "wrong_account"):
            worker.parse_account(account_page("Other"), "Owner")

    def test_http_200_network_block_is_rejected(self):
        with self.assertRaisesRegex(worker.VisitError, "network_blocked"):
            worker.parse_account("We have detected an issue with your network", "Owner")

    def test_login_form_and_changed_schema_are_rejected(self):
        with self.assertRaisesRegex(worker.VisitError, "session_expired"):
            worker.parse_account('<form id="login-form">', "Owner")
        with self.assertRaisesRegex(worker.VisitError, "account_page_changed"):
            worker.parse_account(account_page().replace('var monthly_logins', 'var changed'), "Owner")

    def test_login_page_with_stale_signed_in_globals_is_rejected(self):
        with self.assertRaisesRegex(worker.VisitError, 'session_expired_or_challenge'):
            worker.parse_account('<title>Log in to your account | Alienware Arena</title>' + account_page(), 'Owner')

    def test_script_values_are_never_evaluated(self):
        with self.assertRaisesRegex(worker.VisitError, "account_page_changed"):
            worker.js_value('var number = process.exit();', "number")

    def test_only_current_day_summary_rows_count(self):
        html = '''<div class="card-table-row"><div>Daily Login Calendar</div><div>4</div><div>2026-12-21</div></div>
        <div class="details-row-item">Daily Login Calendar 4 2026-12-21</div>
        <div class="card-table-row"><div>Daily Login Streak</div><div>3</div><div>2026-12-20</div></div>'''
        self.assertEqual(worker.parse_reward_log(html, "2026-12-21"),
                         [{"type": "Calendar", "arp": 4, "date": "2026-12-21"}])

    def test_redirect_cannot_disclose_cookie_to_another_origin(self):
        handler = worker.SameOriginRedirect()
        for url in ("https://other.example/", "http://www.alienwarearena.com/", "https://www.alienwarearena.com:444/"):
            with self.assertRaisesRegex(worker.VisitError, "unexpected_redirect"):
                handler.redirect_request(Request(worker.ORIGIN), None, 302, "", {}, url)

    def test_cookie_import_minimizes_scope_and_permissions(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            source, destination = directory / "import.json", directory / "cookies.txt"
            source.write_text(json.dumps([
                {"domain": ".alienwarearena.com", "name": "PHPSESSID", "value": "test-only"},
                {"domain": ".alienwarearena.com", "name": "analytics", "value": "exclude"},
                {"domain": "other.example", "name": "PHPSESSID", "value": "exclude"},
            ]))
            worker.import_cookies(source, destination)
            jar = http.cookiejar.MozillaCookieJar(str(destination))
            jar.load(ignore_discard=True)
            self.assertEqual([(c.name, c.domain, c.secure) for c in jar],
                             [("PHPSESSID", "www.alienwarearena.com", True)])
            self.assertEqual(destination.stat().st_mode & 0o777, 0o600)
            request = Request(worker.ORIGIN + "/control-center")
            jar.add_cookie_header(request)
            self.assertEqual(request.get_header("Cookie"), "PHPSESSID=test-only")

    def test_failure_is_redacted_and_retries_after_an_hour(self):
        with tempfile.TemporaryDirectory() as name:
            with patch.object(worker, "visit", side_effect=RuntimeError("secret-header-value")), patch("builtins.print"):
                state = worker.run_once(Path(name), "Owner")
            self.assertEqual(state["status"], "failed")
            self.assertNotIn("secret-header-value", json.dumps(state))
            delta = datetime.fromisoformat(state["nextAttemptAt"]) - datetime.fromisoformat(state["checkedAt"])
            self.assertEqual(delta.total_seconds(), 3600)

    def test_next_daily_handles_restart_and_midnight(self):
        self.assertEqual(worker.next_daily(datetime(2026, 12, 21, 23, tzinfo=timezone.utc)),
                         datetime(2026, 12, 22, 1, tzinfo=timezone.utc))
        self.assertEqual(worker.next_daily(datetime(2026, 12, 22, 0, 5, tzinfo=timezone.utc)),
                         datetime(2026, 12, 22, 1, tzinfo=timezone.utc))

    def test_capped_accounts_recheck_without_delaying_daily_visit(self):
        result = {'account': 'Owner', 'redeemableArp': 100, 'lifetimeArp': 150,
                  'status': 'daily_rewards_recorded', 'timeOnSiteArp': 5, 'timeOnSiteCap': 5,
                  'twitchUnderCap': False, 'rewardLog': [], 'questRewardLog': []}
        for hour, minute, expected_minutes in [(12, 0, 30), (0, 50, 10)]:
            fixed = datetime(2026, 12, 23, hour, minute, tzinfo=timezone.utc)
            class Clock(datetime):
                @classmethod
                def now(cls, tz=None): return fixed
            with tempfile.TemporaryDirectory() as name, patch.object(worker, 'datetime', Clock), patch.object(worker, 'visit', return_value=result), patch('builtins.print'):
                state = worker.run_once(Path(name), 'Owner')
            self.assertEqual((datetime.fromisoformat(state['nextAttemptAt']) - fixed).total_seconds(), expected_minutes * 60)

    def test_unfinished_cap_retains_hourly_retry(self):
        result = {'account': 'Owner', 'redeemableArp': 100, 'lifetimeArp': 150,
                  'status': 'daily_rewards_recorded', 'timeOnSiteArp': 4, 'timeOnSiteCap': 5,
                  'rewardLog': [], 'questRewardLog': []}
        fixed = datetime(2026, 12, 23, 12, tzinfo=timezone.utc)
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None): return fixed
        with tempfile.TemporaryDirectory() as name, patch.object(worker, 'datetime', Clock), patch.object(worker, 'visit', return_value=result), patch('builtins.print'):
            state = worker.run_once(Path(name), 'Owner')
        self.assertEqual((datetime.fromisoformat(state['nextAttemptAt']) - fixed).total_seconds(), 3600)

    def test_history_tracks_net_balance_separately_from_earned_arp(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            previous = {"redeemableArp": 100, "lifetimeArp": 150, "lastSuccessAt": "2026-12-20T01:00:00+00:00"}
            worker.private_json(directory / "state.json", previous)
            result = {"redeemableArp": 90, "lifetimeArp": 157, "status": "daily_rewards_recorded",
                      "rewardLog": [{"arp": 2}], "questRewardLog": [{"arp": 5}]}
            with patch.object(worker, "visit", return_value=result), patch("builtins.print"):
                state = worker.run_once(directory, "Owner")
            self.assertEqual((state["balanceChange"], state["earnedSinceTracking"]), (-10, 7))
            self.assertEqual((state["dailyLoginArp"], state["dailyQuestArp"]), (2, 5))
            self.assertEqual(json.loads((directory / "history.jsonl").read_text()), state)

    def test_quest_links_require_explicit_click_claim_or_allowed_content_page(self):
        html = '''<table><tr><td><a class="quest-title" data-quest-id="12" data-award-on-click="true" href="/whatisarena" aria-label="Learn Arena">Arena</a></td>
        <td><span class="quest-item-progress">Incomplete</span></td><td>5 ARP</td></tr></table>'''
        quests = worker.parse_quests(html)
        self.assertEqual((quests[0]["id"], quests[0]["complete"], quests[0]["rewardArp"]), ("12", False, 5))
        refreshed = html.replace('>Incomplete<', '>Complete<')
        with patch.object(worker, "request_html", side_effect=["content", "{}", account_page() + refreshed]) as request:
            _, results = worker.complete_simple_quests(None, html, "Owner")
        self.assertEqual(results[0]["status"], "completed_verified")
        self.assertEqual([c.args[1] for c in request.call_args_list],
                         ["/whatisarena", "/ajax/user/quest-award/12", "/control-center"])

    def test_game_quest_and_completed_quest_do_not_trigger_claim_requests(self):
        html = '''<tr><td><a class="quest-title" data-quest-id="42" data-award-on-click="false" href="/quests/42">Game</a></td><td><span class="quest-item-progress">Incomplete</span></td></tr>'''
        with patch.object(worker, "request_html") as request:
            _, result = worker.complete_simple_quests(None, html, "Owner")
        request.assert_not_called()
        self.assertEqual(result[0]["status"], "needs_interaction")
        with patch.object(worker, "request_html") as request:
            _, result = worker.complete_simple_quests(None, html.replace('>Incomplete<', '>Complete<'), "Owner")
        request.assert_not_called()
        self.assertEqual(result[0]["status"], "already_complete")

    def test_sensitive_actions_and_external_quest_links_are_never_visited(self):
        for url in ("/logout", "/account/password", "https://other.example/whatisarena", "/rewards/birthday-gift/claim/1", "/whatisarena?change=1", "javascript:alert(1)"):
            self.assertIsNone(worker.visit_path(url))
        self.assertEqual(worker.visit_path("/ucf/show/123/boards/news/title"), "/ucf/show/123/boards/news/title")

    def test_game_prize_log_is_counted_separately_from_login_and_twitch(self):
        html = '''<div class="card-table-row"><div>Game Prize</div><div>15</div><div>2026-12-21</div></div>
        <div class="card-table-row">Complete Quest 10 2026-12-21</div><div class="card-table-row">Steam Quest 40 2026-12-21</div>
        <div class="card-table-row">Twitch Passive 5 2026-12-21</div>'''
        self.assertEqual(worker.parse_quest_arp(html, "2026-12-21"),
                         [{"type": "Game Prize", "arp": 15, "date": "2026-12-21"}, {"type": "Complete Quest", "arp": 10, "date": "2026-12-21"}])

    def test_daily_source_counters_and_capped_time_skip(self):
        html = account_page() + 'let dailyArpData = {"timeOnSiteArp":5,"timeOnSiteCap":5,"twitchData":{"totalPoints":8,"bonusPoints":0,"timeWatched":42,"underCap":true}};'
        state = worker.parse_account(html, "Owner")
        self.assertEqual((state["timeOnSiteArp"], state["twitchArp"]), (5, 8))
        with patch.object(worker, "request_html") as request:
            _, result = worker.time_on_site(None, html, "Owner")
        request.assert_not_called()
        self.assertEqual(result["status"], "already_capped")

    def test_time_on_site_waits_real_cadence_and_checks_credit(self):
        html = account_page() + 'let dailyArpData = {"timeOnSiteArp":0,"timeOnSiteCap":1};'
        after = html.replace('"timeOnSiteArp":0', '"timeOnSiteArp":1')
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, limit): return b'{"success":true}'
        class Opener:
            def open(self, request, timeout):
                self.request = request
                return Response()
        opener = Opener()
        ticks = [0]
        def pause(seconds): ticks[0] += seconds
        with patch.object(worker, "request_html", return_value=after):
            _, result = worker.time_on_site(opener, html, "Owner", pause=pause, clock=lambda: ticks[0])
        self.assertEqual(ticks[0], 60)
        self.assertEqual(opener.request.full_url, worker.ORIGIN + "/tos/track")
        self.assertEqual(json.loads(opener.request.data), {"url": worker.ORIGIN + "/control-center"})
        self.assertEqual((result["status"], result["creditedDuringRun"]), ("cap_verified", 1))

    def test_partial_daily_sources_retry_and_publish_running_state(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name);(directory/'twitch.json').write_text('{}')
            def visit(unused, account):
                self.assertEqual(json.loads((directory/'state.json').read_text())['status'],'running')
                return {'redeemableArp':100,'lifetimeArp':150,'status':'daily_rewards_recorded',
                        'rewardLog':[],'questRewardLog':[],'twitchUnderCap':True}
            with patch.object(worker,'visit',side_effect=visit),patch('builtins.print'):
                state=worker.run_once(directory,'Owner')
            delta=datetime.fromisoformat(state['nextAttemptAt'])-datetime.fromisoformat(state['checkedAt'])
            self.assertEqual(delta.total_seconds(),3600)

    def test_native_cosmetic_and_fragment_calendar_rewards_need_no_arp_log_row(self):
        for reward, src in [("Socks Border", "https://media.alienwarearena.com/media/socks.png"),
                            ("5 fragments", "https://media.alienwarearena.com/images/artifacts/calendar_fragment.png")]:
            html = f'<div id="monthly-days-4"><div><img src="{src}" alt="Day 28 reward: {reward}"></div></div>'
            status, title = worker.login_reward_status(html, {'calendarDay':28}, [{'type':'Streak','arp':5}])
            self.assertEqual(status, 'daily_rewards_recorded')
            self.assertEqual(title, reward)

    def test_missing_arp_log_or_placeholder_calendar_does_not_become_success(self):
        for html, log in [('<div id="monthly-days-4"><img src="/AW-calendar-reward.svg" alt="Day 28 reward: 5 ARP"></div>', [{'type':'Streak','arp':5}]),
                          ('<img src="https://media.alienwarearena.com/media/a.png" alt="Day 28 reward: Border">',[{'type':'Streak','arp':5}]),
                          ('<div id="monthly-days-4"><img src="https://media.alienwarearena.com/media/a.png" alt="Day 28 reward: Border"></div>',[])]:
            status, unused = worker.login_reward_status(html, {'calendarDay':28}, log)
            self.assertEqual(status, 'visit_verified_reward_unverified')

    def test_phase_publication_preserves_the_playback_run_identifier(self):
        with tempfile.TemporaryDirectory() as d:
            directory=Path(d)
            state={'account':'Owner','status':'running','checkedAt':'2026-12-22T01:00:00+00:00'}
            worker.private_json(directory/'state.json',state)
            worker.publish_phase(directory,'Owner','battle_pass')
            result=json.loads((directory/'state.json').read_text())
            self.assertEqual(result['checkedAt'],state['checkedAt'])
            self.assertEqual(result['phase'],'battle_pass')
            with self.assertRaises(worker.VisitError):worker.publish_phase(directory,'Other','battle_pass')

    def test_reward_action_failure_schedules_an_hourly_retry(self):
        with tempfile.TemporaryDirectory() as d:
            result={'redeemableArp':123,'lifetimeArp':456,'status':'daily_rewards_recorded',
                    'rewardLog':[],'questRewardLog':[],'rewardActions':{'status':'unavailable'}}
            with patch.object(worker,'visit',return_value=result),patch('builtins.print'):
                state=worker.run_once(Path(d),'Owner')
            delta=datetime.fromisoformat(state['nextAttemptAt'])-datetime.fromisoformat(state['checkedAt'])
            self.assertEqual(delta.total_seconds(),3600)



class RegionRedirectTest(unittest.TestCase):
    """The Pi leaves through a country that the site sends to eu. first."""

    def opener(self, location, always=False):
        import email
        import http.cookiejar
        import io
        from urllib.request import BaseHandler, HTTPCookieProcessor, build_opener
        from urllib.response import addinfourl
        seen = self.seen = []

        class Site(BaseHandler):
            handler_order = 100

            def https_open(self, request):
                seen.append((request.full_url, request.get_header("Cookie")))
                bounced = always or "home_site" not in (request.get_header("Cookie") or "")
                headers = (f"Location: {location}\nSet-Cookie: home_site=eu.alienwarearena.com; "
                           "Domain=.alienwarearena.com; Path=/; Max-Age=604800\n\n") if bounced else "X: y\n\n"
                answer = addinfourl(io.BytesIO(b"page"), email.message_from_string(headers), request.full_url, 302 if bounced else 200)
                answer.msg = "answer"
                return answer
        self.jar = http.cookiejar.CookieJar()
        return build_opener(Site(), worker.SameOriginRedirect(), HTTPCookieProcessor(self.jar))

    def test_the_region_offer_is_answered_by_asking_again(self):
        opener = self.opener("https://eu.alienwarearena.com/control-center")
        self.assertEqual(worker.request_html(opener, "/control-center"), "page")
        self.assertEqual([url for url, _ in self.seen], ["https://www.alienwarearena.com/control-center"] * 2)
        worker.request_html(opener, "/control-center")
        self.assertEqual(len(self.seen), 3)

    def test_it_asks_only_once_more(self):
        with self.assertRaisesRegex(worker.VisitError, "unexpected_redirect"):
            worker.request_html(self.opener("https://eu.alienwarearena.com/control-center", always=True), "/control-center")
        self.assertEqual(len(self.seen), 2)

    def test_other_places_are_still_refused_at_once(self):
        for place in ("https://eu.alienwarearena.com/login", "https://eu.alienwarearena.com.evil.example/control-center",
                      "http://eu.alienwarearena.com/control-center", "https://example.com/control-center"):
            with self.assertRaisesRegex(worker.VisitError, "unexpected_redirect"):
                worker.request_html(self.opener(place), "/control-center")
            self.assertEqual(len(self.seen), 1, place)


if __name__ == "__main__":
    unittest.main()
