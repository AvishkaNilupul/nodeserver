import json
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import giveaway_claims as g
from test_worker import account_page

ACCOUNT = "AvishkaREX1"
IDENT = "2176886"


def page(*, cost=False, stock=10, country="JP", destination=None):
    values = {"user_country": country, "arp_tier": 1, "countryKeys": {"JP": {"1": stock}},
              "user_uuid": "user-test", "user_id": 123, "extraInfo": {"siteId": 1, "siteGroupId": 1},
              "token": {"token": "private-native-token"}}
    target = destination or f"/giveaways/{IDENT}/precheck?giveaway_uuid=campaign-test&amp;api_key=public-campaign-key&amp;user_uuid="
    return (account_page(ACCOUNT) + "\n" + "\n".join(f"var {k} = {json.dumps(v)};" for k, v in values.items())
            + f'<title>Test Key Giveaway | Alienware Arena</title><a id="giveaway-get-key" data-href="{target}">GET KEY</a>'
            + '<script>window.isGiveawayOpen = true; window.hcaptchaSiteKey = "5284a86e-b48e-45ae-b8e0-94e861901d32"; startGiveawayCaptcha(href);</script>'
            + ('<div id="arp-confirmation-modal">Spend 1000 ARP to claim this key?</div>' if cost else '<!-- ARP Confirmation Modal -->'))


CONFIG = {"provider": "2captcha", "apiKey": "private-provider-key", "accounts": [ACCOUNT],
          "maxTasksPerDay": 2, "maxTasksPerRun": 1, "giveawayIds": [IDENT], "discover": False}


class GiveawayTests(unittest.TestCase):
    def test_native_free_eligibility_and_exact_identity_parameters(self):
        offer = g.offer_from_html(page(), ACCOUNT, IDENT)
        self.assertEqual((offer["status"], offer["eligibleStock"]), ("eligible", 10))
        self.assertEqual(offer["query"]["user_uuid"], "user-test")
        self.assertEqual(json.loads(offer["query"]["extra_info"]),
                         {"siteId": 1, "siteGroupId": 1, "loginId": 99, "countryCode": "JP", "userId": 123})

    def test_paid_wrong_country_empty_stock_wrong_identity_never_eligible(self):
        self.assertEqual(g.offer_from_html(page(cost=True), ACCOUNT, IDENT)["status"], "arp_purchase_skipped")
        for html in (page(stock=0), page(country="US")):
            self.assertEqual(g.offer_from_html(html, ACCOUNT, IDENT)["status"], "no_eligible_stock")
        with self.assertRaisesRegex(g.worker.VisitError, "wrong_account"):
            g.offer_from_html(page().replace('"AvishkaREX1"', '"Other"'), ACCOUNT, IDENT)

    def test_private_query_and_external_destination_changes_are_rejected(self):
        for target in ("https://other.test/giveaways/2176886/precheck", "/giveaways/12/precheck", "/account/delete", "/giveaways/2176886/precheck?giveaway_uuid=x&amp;api_key=y&amp;user_uuid=&amp;arp=1000"):
            with self.assertRaises(g.ClaimError):
                g.offer_from_html(page(destination=target), ACCOUNT, IDENT)

    def test_missing_or_changed_captcha_flow_is_not_guessed(self):
        for old, new in (("startGiveawayCaptcha(href)", "differentFlow(href)"), ("hcaptchaSiteKey", "changedKey")):
            with self.assertRaisesRegex(g.ClaimError, "captcha_flow_changed"):
                g.offer_from_html(page().replace(old, new), ACCOUNT, IDENT)

    def test_only_public_giveaway_article_paths_are_discovered(self):
        html = '<a href="/ucf/show/123/boards/contest-and-giveaways-global/Giveaway/test">x</a>'
        html += '<a href="/ucf/show/456/boards/news/News/test">x</a>'
        self.assertEqual(g.discover(html + html), ["123"])

    def test_solver_resumes_task_without_recreating_and_redacts_errors(self):
        calls = []
        def call(url, data=None):
            calls.append((url, data))
            return {"status": 1, "request": "x" * 40}
        solver = g.Solver(CONFIG, call=call, pause=lambda _: None)
        self.assertEqual(solver.result("123")["token"], "x" * 40)
        self.assertNotIn("in.php", calls[0][0])
        failed = g.Solver(CONFIG, call=lambda *a: {"status": 0, "request": "PRIVATE ERROR VALUE"})
        with self.assertRaisesRegex(g.ClaimError, "^solver_task_rejected$"):
            failed.create(g.offer_from_html(page(), ACCOUNT, IDENT))

    def test_yescaptcha_uses_native_invisible_site_and_only_returned_agent(self):
        calls = []
        def call(url, data):
            calls.append((url, data))
            if url.endswith("createTask"):
                return {"errorId": 0, "taskId": "task"}
            return {"errorId": 0, "status": "ready", "solution": {"gRecaptchaResponse": "x" * 40, "userAgent": "provider-agent"}}
        solver = g.Solver({**CONFIG, "provider": "yescaptcha"}, call=call, pause=lambda _: None)
        task = solver.create(g.offer_from_html(page(), ACCOUNT, IDENT))
        self.assertTrue(calls[0][1]["task"]["isInvisible"])
        self.assertEqual(solver.result(task)["userAgent"], "provider-agent")

    def test_claim_request_matches_native_callback_without_exposing_code(self):
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.return_value = b'{"successMessage":"queued"}'
        offer = g.offer_from_html(page(), ACCOUNT, IDENT)
        g.submit(opener, offer, {"token": "solution-test", "userAgent": "same-agent"})
        req = opener.open.call_args.args[0]
        self.assertEqual(req.get_header("Authorization"), "private-native-token")
        self.assertEqual(req.get_header("User-agent"), "same-agent")
        self.assertEqual(parse_qs(urlsplit(req.full_url).query)["recaptcha_token"], ["solution-test"])

    def test_http200_without_assignment_ack_is_not_success(self):
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.return_value = b'{"authenticatorRequired":true}'
        with self.assertRaisesRegex(g.ClaimError, "claim_requires_attention"):
            g.submit(opener, g.offer_from_html(page(), ACCOUNT, IDENT), {"token": "token", "userAgent": "agent"})

    def test_native_captcha_rejection_is_distinguished_from_unknown_http_failure(self):
        opener = Mock()
        opener.open.side_effect = HTTPError("private-url", 400, "Bad Request", {}, io.BytesIO(b'{"errorMessage":"RecaptchaNotValidError"}'))
        with self.assertRaisesRegex(g.ClaimError, "^captcha_rejected$"):
            g.submit(opener, g.offer_from_html(page(), ACCOUNT, IDENT), {"token": "token", "userAgent": "agent"})

    def make_claims(self, directory, config=None):
        solver = Mock()
        solver.create.return_value = "123"
        solver.result.return_value = {"token": "x" * 40, "userAgent": "agent"}
        claims = g.Claims(directory, config or CONFIG, solver=solver, pause=lambda _: None,
                          now=lambda: "2026-12-23T04:00:00+00:00")
        claims.sync = Mock(return_value="published")
        return claims, solver

    def test_existing_key_never_spends_solver_credit_or_submits(self):
        with tempfile.TemporaryDirectory() as name:
            claims, solver = self.make_claims(Path(name))
            with patch.object(g, "inventory", return_value={IDENT: {"value": "private-code"}}), patch.object(g, "submit") as submit:
                self.assertEqual(claims.claim(Path(name), None, ACCOUNT, IDENT)["status"], "already_assigned")
                solver.create.assert_not_called()
                submit.assert_not_called()

    def test_interrupted_submission_reconciles_without_duplicate_requests(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            claims.state["claims"][ACCOUNT + ":" + IDENT] = {"status": "submitting", "taskId": "123", "title": "Test"}
            with patch.object(g, "inventory", return_value={}), patch.object(g, "submit") as submit:
                self.assertEqual(claims.claim(directory, None, ACCOUNT, IDENT)["status"], "awaiting_assignment")
                submit.assert_not_called()
                solver.create.assert_not_called()
            with patch.object(g, "inventory", return_value={IDENT: {"value": "private-code"}}):
                self.assertEqual(claims.claim(directory, None, ACCOUNT, IDENT)["status"], "verified")
                claims.sync.assert_called_once()
            saved = claims.path.read_text()
            self.assertNotIn("private-code", saved)
            self.assertEqual(claims.path.stat().st_mode & 0o777, 0o600)

    def test_solver_budget_and_ambiguous_creation_survive_restart(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            solver.create.side_effect = TimeoutError("private-provider-key")
            with patch.object(g, "inventory", return_value={}), patch.object(g.worker, "request_html", return_value=page()):
                with self.assertRaises(TimeoutError):
                    claims.claim(directory, None, ACCOUNT, IDENT)
                reloaded, second = self.make_claims(directory)
                self.assertEqual(reloaded.claim(directory, None, ACCOUNT, IDENT)["status"], "needs_review")
                second.create.assert_not_called()
                self.assertEqual(reloaded.state["dailyTasks"]["2026-12-23"], 1)
                self.assertNotIn("private-provider-key", reloaded.path.read_text())

    def test_verified_assignment_is_required_and_only_then_synced(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            with patch.object(g, "inventory", side_effect=[{}, {}, {IDENT: {"value": "private-code"}}]), \
                 patch.object(g.worker, "request_html", return_value=page()), patch.object(g, "submit") as submit:
                result = claims.claim(directory, None, ACCOUNT, IDENT)
                self.assertEqual((result["status"], result["arpSpent"]), ("verified", 0))
                submit.assert_called_once()
                claims.sync.assert_called_once()
                self.assertNotIn("private-code", claims.path.read_text())

    def test_queued_without_actual_inventory_assignment_remains_pending(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, _ = self.make_claims(directory)
            with patch.object(g, "inventory", return_value={}), patch.object(g.worker, "request_html", return_value=page()), patch.object(g, "submit"):
                self.assertEqual(claims.claim(directory, None, ACCOUNT, IDENT)["status"], "awaiting_assignment")
                claims.sync.assert_not_called()
                self.assertEqual(claims.state["claims"][ACCOUNT + ":" + IDENT]["status"], "queued")

    def test_interrupted_dashboard_sync_is_retried_without_claiming_again(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, _ = self.make_claims(directory)
            claims.state["claims"][ACCOUNT + ":" + IDENT] = {"status": "queued", "title": "Test"}
            claims.sync.side_effect = TimeoutError("private-value")
            with patch.object(g, "inventory", return_value={IDENT: {"value": "private-code"}}):
                with self.assertRaises(TimeoutError):
                    claims.claim(directory, None, ACCOUNT, IDENT)
                reloaded, solver = self.make_claims(directory)
                self.assertEqual(reloaded.claim(directory, None, ACCOUNT, IDENT)["status"], "verified")
                reloaded.sync.assert_called_once()
                solver.create.assert_not_called()

    def test_rejected_solution_is_not_paid_for_again_on_the_same_day(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            with patch.object(g, "inventory", return_value={}), patch.object(g.worker, "request_html", return_value=page()), \
                 patch.object(g, "submit", side_effect=g.ClaimError("captcha_rejected")):
                with self.assertRaisesRegex(g.ClaimError, "captcha_rejected"):
                    claims.claim(directory, None, ACCOUNT, IDENT)
                reloaded, second = self.make_claims(directory)
                self.assertEqual(reloaded.claim(directory, None, ACCOUNT, IDENT)["status"], "captcha_rejected")
                second.create.assert_not_called()
                self.assertNotIn("taskId", reloaded.state["claims"][ACCOUNT + ":" + IDENT])

    def test_paid_offer_and_daily_budget_stop_before_solver_call(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            with patch.object(g, "inventory", return_value={}), patch.object(g.worker, "request_html", return_value=page(cost=True)):
                self.assertEqual(claims.claim(directory, None, ACCOUNT, IDENT)["status"], "arp_purchase_skipped")
                solver.create.assert_not_called()
            claims.state["dailyTasks"]["2026-12-23"] = 2
            with patch.object(g, "inventory", return_value={}), patch.object(g.worker, "request_html", return_value=page()):
                self.assertEqual(claims.claim(directory, None, ACCOUNT, IDENT)["status"], "solver_budget_reached")
                solver.create.assert_not_called()

    def test_unrecognized_account_and_unbounded_budget_are_rejected(self):
        for config in ({**CONFIG, "accounts": ["Other"]}, {**CONFIG, "maxTasksPerDay": 999}):
            with tempfile.TemporaryDirectory() as name, self.assertRaises(g.ClaimError):
                self.make_claims(Path(name), config)

    def test_stale_tasks_stop_polling_without_being_recreated(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            claims.state["claims"][ACCOUNT + ":" + IDENT] = {
                "status": "solving", "taskId": "123", "startedAt": "2026-12-23T03:00:00+00:00", "title": "Test"}
            with patch.object(g, "inventory", return_value={}):
                self.assertEqual(claims.claim(directory, None, ACCOUNT, IDENT)["status"], "needs_review")
                solver.result.assert_not_called()
                solver.create.assert_not_called()

    def test_provider_changes_do_not_poll_another_providers_task(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, solver = self.make_claims(directory)
            claims.state["claims"][ACCOUNT + ":" + IDENT] = {
                "status": "solving", "taskId": "123", "provider": "yescaptcha", "title": "Test"}
            with patch.object(g, "inventory", return_value={}), patch.object(g.worker, "request_html", return_value=page()):
                with self.assertRaisesRegex(g.ClaimError, "solver_provider_changed"):
                    claims.claim(directory, None, ACCOUNT, IDENT)
                solver.result.assert_not_called()

    def test_unexpected_arp_debit_halts_later_claims(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            claims, _ = self.make_claims(directory)
            balances = [123, 122]
            def parse(*args):
                if balances:
                    return {"redeemableArp": balances.pop(0)}
                return {"redeemableArp": 122}
            real_offer = g.offer_from_html(page(), ACCOUNT, IDENT)
            with patch.object(g, "inventory", side_effect=[{}, {}, {IDENT: {"value": "private-code"}}]), \
                 patch.object(g, "offer_from_html", return_value=real_offer), patch.object(g.worker, "request_html", return_value=page()), \
                 patch.object(g.worker, "parse_account", side_effect=parse), patch.object(g, "submit"):
                result = claims.claim(directory, None, ACCOUNT, IDENT)
                self.assertEqual((result["status"], result["arpSpent"]), ("verified_arp_debit_halted", 1))
                self.assertTrue(claims.state["halted"][ACCOUNT])


if __name__ == "__main__":
    unittest.main()
