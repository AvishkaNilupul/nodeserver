import json
import unittest
from unittest.mock import patch

import phone_reporter as reporter


class ReporterTests(unittest.TestCase):
    def setUp(self):
        self.snapshot = {"account": "Owner", "checkedAt": "2026-12-21T10:00:00Z", "nextAttemptAt": "2026-12-22T01:00:00Z",
                         "status": "daily_rewards_recorded", "redeemableArp": 100, "lifetimeArp": 150,
                         "streakDay": 1, "calendarDay": 1, "dailyLoginArp": 2, "dailyQuestArp": 5,
                         "timeOnSiteArp": 5, "timeOnSiteCap": 5, "twitchArp": 8}
        self.now = reporter.epoch("2026-12-21T12:00:00Z")

    def test_report_includes_each_source_and_phone_execution(self):
        text = reporter.report(self.snapshot)
        self.assertIn("quest/game ARP: 5", text)
        self.assertIn("Time on site: 5/5; Twitch ARP: 8", text)
        self.assertIn("run on the phone", text)

    def test_battle_pass_report_separates_tokens_and_new_arp(self):
        snapshot = {**self.snapshot, "battlePass": {"status": "claimed_verified", "tokens": 20,
                    "arpCredited": 25, "claimed": [{"title": "25 ARP"}]}}
        text = reporter.report(snapshot)
        self.assertIn("tokens: 20; ARP credited this check: 25", text)
        self.assertIn("Battle pass rewards: 25 ARP", text)

    def test_reward_actions_report_waiting_success_and_attention(self):
        for status in ['waiting_free_fragments', 'upgraded_verified', 'needs_review']:
            snapshot = {**self.snapshot, 'rewardActions': {'status': 'checked',
                        'scion': {'status': status}, 'store': {'status': 'converted_verified', 'arpCredited': 250}}}
            text = reporter.report(snapshot)
            self.assertIn('Scion auto-upgrade: ' + status, text)
            self.assertIn('ARP credited: 250', text)
            if status == 'needs_review': self.assertIn('needs attention', text)

    def test_delivery_failure_retries_and_success_deduplicates(self):
        state = {}
        reporter.tick(state, self.snapshot, "Owner", lambda text: False, now=self.now)
        self.assertNotIn("lastReportedCheck", state)
        messages = []
        send = lambda text: messages.append(text) or True
        reporter.tick(state, self.snapshot, "Owner", send, now=self.now)
        reporter.tick(state, self.snapshot, "Owner", send, now=self.now)
        self.assertEqual(len(messages), 1)

    def test_healthy_rechecks_are_quiet_until_material_account_or_task_change(self):
        state, messages = {}, []
        send = lambda text: messages.append(text) or True
        reporter.tick(state, self.snapshot, 'Owner', send, now=self.now)
        later = {**self.snapshot, 'checkedAt': '2026-12-21T11:00:00Z', 'balanceChange': 0,
                 'twitchMinutes': 99, 'twitchUpdatedAt': '2026-12-21 11:00:00'}
        reporter.tick(state, later, 'Owner', send, now=self.now)
        self.assertEqual(len(messages), 1)
        self.assertEqual(state['lastReportedCheck'], later['checkedAt'])
        changed = {**later, 'checkedAt': '2026-12-21T11:30:00Z', 'redeemableArp': 105}
        reporter.tick(state, changed, 'Owner', send, now=self.now)
        self.assertEqual(len(messages), 2)
        task = {**changed, 'checkedAt': '2026-12-21T11:45:00Z', 'dailyQuests': [
            {'id': '8', 'title': 'New gift', 'status': 'needs_interaction'}]}
        reporter.tick(state, task, 'Owner', send, now=self.now)
        self.assertEqual(len(messages), 3)

    def test_failed_changed_report_is_not_recorded_as_delivered(self):
        state = {}
        reporter.tick(state, self.snapshot, 'Owner', lambda text: True, now=self.now)
        old = dict(state)
        changed = {**self.snapshot, 'checkedAt': '2026-12-21T11:30:00Z', 'redeemableArp': 105}
        reporter.tick(state, changed, 'Owner', lambda text: False, now=self.now)
        self.assertEqual(state, old)
        reporter.tick(state, changed, 'Owner', lambda text: True, now=self.now)
        self.assertEqual(state['lastReportedCheck'], changed['checkedAt'])

    def test_new_cosmetic_claim_reports_once_and_transient_claim_clear_is_quiet(self):
        state, messages = {}, []
        send = lambda text: messages.append(text) or True
        base = {**self.snapshot, 'battlePass': {'path': '/control-center/battle-pass/3', 'tokens': 20, 'claimed': []}}
        reporter.tick(state, base, 'Owner', send, now=self.now)
        claimed = {**base, 'checkedAt': '2026-12-21T11:00:00Z', 'battlePass': {
            **base['battlePass'], 'claimed': [{'milestone': '2', 'title': 'A border'}]}}
        reporter.tick(state, claimed, 'Owner', send, now=self.now)
        reporter.tick(state, {**base, 'checkedAt': '2026-12-21T11:30:00Z'}, 'Owner', send, now=self.now)
        self.assertEqual(len(messages), 2)

    def test_verified_claim_and_already_complete_are_same_material_state(self):
        base = {**self.snapshot, 'dailyQuests': [{'id': '1', 'title': 'Read', 'complete': False, 'status': 'completed_verified'}]}
        next_run = {**base, 'checkedAt': '2026-12-21T11:30:00Z', 'dailyQuests': [
            {'id': '1', 'title': 'Read', 'complete': True, 'status': 'already_complete', 'rewardArp': 10}]}
        self.assertEqual(reporter.report_fingerprint(base), reporter.report_fingerprint(next_run))

    def test_failure_and_recovery_are_reported(self):
        state = {};messages = []
        send = lambda text: messages.append(text) or True
        reporter.tick(state, {**self.snapshot, "status": "failed", "error": "session_expired"}, "Owner", send, now=self.now)
        reporter.tick(state, self.snapshot, "Owner", send, now=self.now)
        self.assertIn("session_expired", messages[0])
        self.assertIn("recovered", messages[1])

    def test_wrong_account_alerts_instead_of_reporting_balances(self):
        messages = []
        reporter.tick({}, self.snapshot, "Other", lambda text: messages.append(text) or True, now=self.now)
        self.assertIn("invalid_worker_state", messages[0])
        self.assertNotIn("Redeemable", messages[0])

    def test_telegram_requires_actual_ok_and_does_not_emit_token_on_errors(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, limit): return b'{"ok":true}'
        self.assertTrue(reporter.send_telegram({"token":"test-token", "chatIds":["test-chat"]}, "test",
                                             open_url=lambda request, timeout: Response()))
        with patch("builtins.print") as output:
            self.assertFalse(reporter.send_telegram({"token":"test-token", "chatIds":["test-chat"]}, "test",
                                                   open_url=lambda request, timeout: (_ for _ in ()).throw(RuntimeError("test-token")), pause=lambda seconds: None))
        output.assert_not_called()

    def test_running_worker_does_not_send_a_stale_or_failed_report(self):
        messages = []
        reporter.tick({}, {**self.snapshot,"status":"running"}, "Owner", lambda text: messages.append(text) or True, now=self.now)
        self.assertEqual(messages, [])

    def test_live_fault_alert_deduplicates_and_finished_success_recovers(self):
        snapshot = {**self.snapshot, 'status': 'running'}
        live = {'account': 'Owner', 'runCheckedAt': snapshot['checkedAt'],
                'updatedAt': '2026-12-21T12:00:00Z', 'healthCode': 'twitch_no_credit'}
        messages = []; state = {}; send = lambda text: messages.append(text) or True
        reporter.tick(state, snapshot, 'Owner', send, now=self.now, playback=live)
        reporter.tick(state, snapshot, 'Owner', send, now=self.now, playback=live)
        self.assertEqual(len(messages), 1)
        self.assertIn('15 minutes', messages[0])
        reporter.tick(state, self.snapshot, 'Owner', send, now=self.now)
        self.assertIn('recovered', messages[-1])
        self.assertFalse(state['failureAlerted'])

    def test_previous_run_and_wrong_account_progress_do_not_trigger_alert(self):
        for live in ({'account': 'Other', 'runCheckedAt': self.snapshot['checkedAt']},
                     {'account': 'Owner', 'runCheckedAt': '2026-12-20T10:00:00Z'}):
            messages = []
            reporter.tick({}, {**self.snapshot, 'status': 'running'}, 'Owner',
                          lambda text: messages.append(text) or True, now=self.now, playback=live)
            self.assertEqual(messages, [])

    def test_playback_that_stops_publishing_is_reported(self):
        live = {'account': 'Owner', 'runCheckedAt': self.snapshot['checkedAt'],
                'updatedAt': '2026-12-21T11:49:00Z'}
        messages = []
        reporter.tick({}, {**self.snapshot, 'status': 'running'}, 'Owner',
                      lambda text: messages.append(text) or True, now=self.now, playback=live)
        self.assertIn('playback_progress_stale', messages[0])

    def test_completed_playback_session_failure_is_not_a_healthy_balance_report(self):
        messages = []; state = {}
        snapshot = {**self.snapshot, 'twitchPlayback': {'status': 'failed', 'error': 'twitch_session_expired_or_rejected'}}
        reporter.tick(state, snapshot, 'Owner', lambda text: messages.append(text) or True, now=self.now)
        self.assertTrue(state['failureAlerted'])
        self.assertIn('Refresh this account', messages[0])
        self.assertNotIn('Redeemable', messages[0])

    def test_failed_alert_delivery_is_retried(self):
        state = {}
        snapshot = {**self.snapshot, 'status': 'failed', 'error': 'session_expired_or_challenge'}
        reporter.tick(state, snapshot, 'Owner', lambda text: False, now=self.now)
        self.assertNotIn('failureAlerted', state)
        messages = []
        reporter.tick(state, snapshot, 'Owner', lambda text: messages.append(text) or True, now=self.now)
        self.assertIn("Refresh this account's cookies", messages[0])


    def test_phase_stalls_alert_before_the_old_multi_hour_deadline(self):
        snapshot={**self.snapshot,'status':'running','phase':'reward_actions',
                  'phaseUpdatedAt':'2026-12-21T11:49:00Z'}
        messages=[]
        reporter.tick({},snapshot,'Owner',lambda text:messages.append(text) or True,now=self.now)
        self.assertIn('worker_phase_stalled',messages[0])

    def test_long_site_cadence_and_current_video_progress_are_not_false_stalls(self):
        snapshot={**self.snapshot,'status':'running','phase':'site_time',
                  'phaseUpdatedAt':'2026-12-21T11:30:00Z'}
        messages=[]
        send=lambda text:messages.append(text) or True
        reporter.tick({},snapshot,'Owner',send,now=self.now)
        snapshot['phase']='twitch'
        live={'account':'Owner','runCheckedAt':snapshot['checkedAt'],'updatedAt':'2026-12-21T11:59:00Z'}
        reporter.tick({},snapshot,'Owner',send,now=self.now,playback=live)
        self.assertEqual(messages,[])

    def test_stale_playback_from_a_finished_phase_does_not_trigger_a_false_alert(self):
        snapshot={**self.snapshot,'status':'running','phase':'battle_pass',
                  'phaseUpdatedAt':'2026-12-21T11:59:00Z'}
        old={'account':'Owner','runCheckedAt':snapshot['checkedAt'],'updatedAt':'2026-12-21T11:00:00Z'}
        messages=[]
        reporter.tick({},snapshot,'Owner',lambda text:messages.append(text) or True,now=self.now,playback=old)
        self.assertEqual(messages,[])

    def test_uncertain_spend_alert_deduplicates_and_recovery_reports(self):
        snapshot={**self.snapshot,'rewardActions':{'status':'checked','scion':{'status':'needs_review'},
                  'store':{'totalArpConverted':250}}}
        messages=[];state={};send=lambda text:messages.append(text) or True
        reporter.tick(state,snapshot,'Owner',send,now=self.now)
        reporter.tick(state,snapshot,'Owner',send,now=self.now)
        self.assertEqual(len(messages),1)
        self.assertIn('reward_spend_unverified',messages[0])
        self.assertIn('250 ARP',messages[0])
        reporter.tick(state,self.snapshot,'Owner',send,now=self.now)
        self.assertIn('recovered',messages[-1])


    def test_bonus_claims_report_actual_credit_and_unverified_states_alert(self):
        snapshot={**self.snapshot,'bonusActions':{'enrollment':{'status':'started_verified'},
                  'birthday':{'status':'claimed_verified','arpCredited':50,'fragmentsCredited':5}}}
        text=reporter.report(snapshot)
        self.assertIn('Free pass enrollment: started_verified',text)
        self.assertIn('Birthday gift: claimed_verified; ARP credited: 50; fragments: 5',text)
        snapshot['bonusActions']['birthday']['status']='credit_unverified'
        messages=[]
        reporter.tick({},snapshot,'Owner',lambda text:messages.append(text) or True,now=self.now)
        self.assertIn('bonus_action_unverified',messages[0])
