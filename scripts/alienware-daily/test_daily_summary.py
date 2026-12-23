from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest

import daily_summary as daily
import phone_reporter as reporter


def visit(account, when, lifetime, balance, **more):
    return {'account': account, 'checkedAt': when+':00+00:00', 'startedAt': when+':00+00:00', 'status': 'daily_rewards_recorded',
            'lifetimeArp': lifetime, 'redeemableArp': balance, 'dailyLoginArp': 3, 'dailyQuestArp': 10, 'timeOnSiteArp': 5,
            'timeOnSiteCap': 5, 'twitchArp': 16, 'twitchUnderCap': False, **more}


def at(text):
    return datetime.fromisoformat(text).replace(tzinfo=timezone.utc).timestamp()


class DailySummaryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.other = self.root/'accounts'/'Second'
        self.other.mkdir(parents=True)
        self.sent, self.state = [], {}
        steam = {'items': [{'title': 'CS2', 'status': 'completed'}, {'title': 'Aimlabs', 'status': 'awaiting_credit'},
                           {'title': 'Paid game', 'status': 'requires_ownership'}]}
        self.first = [visit('First', '2026-12-22T23:50', 163, 144), visit('First', '2026-12-23T23:50', 244, 225),
                      visit('First', '2026-12-24T02:10', 268, 249, steamAutomation=steam, dailyQuests=[
                          {'id': '6368', 'title': 'Gift', 'href': '/quests/6368', 'status': 'needs_interaction'},
                          {'id': '6378', 'title': 'Video', 'href': '/ucf/show/1/x', 'status': 'needs_interaction'}])]
        self.second = [visit('Second', '2026-12-22T23:50', 45, 44), visit('Second', '2026-12-23T23:50', 119, 118),
                       visit('Second', '2026-12-24T02:12', 143, 142)]
        self.write()

    def write(self):
        for folder, rows in ((self.root, self.first), (self.other, self.second)):
            (folder/'history.jsonl').write_text(''.join(json.dumps(r)+'\n' for r in rows))
            (folder/'state.json').write_text(json.dumps(rows[-1]))

    def run_at(self, when, ok=True, folder=None):
        send = lambda text: (self.sent.append(text) or True) if ok else False
        return daily.run(self.state, folder or self.root, send, at(when), reporter.ATTENTION)

    def test_one_message_shows_both_accounts_and_the_total(self):
        for when in ('2026-12-24T02:15', '2026-12-24T02:20', '2026-12-24T20:00'):
            self.run_at(when)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0], '\n'.join([
            'Alienware daily summary — 24 December', '',
            'First: 249 ARP', 'Earned: yesterday +81, today so far +24',
            'Today: login 3, site time 5/5, Twitch 16 (full), quests 10',
            'Steam: CS2 done; Aimlabs played, waiting for its ARP',
            'By hand: Gift https://www.alienwarearena.com/quests/6368', '',
            'Second: 142 ARP', 'Earned: yesterday +74, today so far +24',
            'Today: login 3, site time 5/5, Twitch 16 (full), quests 10', '',
            'All accounts: 391 ARP, +155 yesterday', '', 'Everything is working.']))
        self.run_at('2026-12-25T04:01')
        self.assertEqual(len(self.sent), 2)

    def test_waits_until_every_account_finished_todays_collecting(self):
        done = self.second[-1]
        for change in ({'twitchUnderCap': True}, {'timeOnSiteArp': 3}, {'status': 'running'}, {'dailyLoginArp': 0},
                       {'startedAt': '2026-12-23T23:58:00+00:00'}):
            self.second[-1] = {**done, **change}; self.write()
            self.run_at('2026-12-24T02:15')
            self.assertEqual(self.sent, [], change)
        self.second[-1] = done; self.write()
        self.run_at('2026-12-24T00:10')
        self.assertEqual(self.sent, [])
        self.run_at('2026-12-24T02:20')
        self.assertEqual(len(self.sent), 1)

    def test_a_stuck_account_is_shown_at_the_latest_time(self):
        self.second[-1] = {**self.second[1], 'checkedAt': '2026-12-24T02:00:00+00:00', 'status': 'failed', 'error': 'session_expired_or_challenge'}
        self.write()
        self.run_at('2026-12-24T03:55')
        self.assertEqual(self.sent, [])
        self.run_at('2026-12-24T04:00')
        self.assertIn('Second: 118 ARP', self.sent[0])
        self.assertIn('no finished visit yet today', self.sent[0])
        self.assertIn('Alienware login expired', self.sent[0])
        self.assertNotIn('Everything is working', self.sent[0])

    def test_failed_delivery_is_retried(self):
        self.run_at('2026-12-24T02:15', ok=False)
        self.assertNotIn('dailySummaryDay', self.state)
        self.run_at('2026-12-24T02:20')
        self.assertEqual((len(self.sent), self.state['dailySummaryDay']), (1, '2026-12-24'))

    def test_only_the_first_accounts_reporter_sends(self):
        self.run_at('2026-12-24T05:00', folder=self.other)
        self.assertEqual((self.sent, self.state), ([], {}))

    def test_a_missing_day_is_not_guessed(self):
        del self.first[0]; self.write()
        self.run_at('2026-12-24T02:15')
        self.assertIn('First: 249 ARP\nEarned: today so far +24\n', self.sent[0])
        self.assertIn('All accounts: 391 ARP\n', self.sent[0])

    def test_long_history_reads_only_the_end(self):
        filler = json.dumps(visit('First', '2026-12-20T10:00', 1, 1, pad='x'*4000))+'\n'
        path = self.root/'history.jsonl'
        path.write_text(filler*1000+path.read_text())
        rows = daily.visits(self.root)
        self.assertLess(len(rows), 1000)
        self.assertEqual(rows[-1]['lifetimeArp'], 268)


class QuietLibraryCheckTests(unittest.TestCase):
    def prints(self, **steam):
        return reporter.report_fingerprint({'account': 'First', 'steamAutomation': {'status': 'checked', 'lastError': '',
            'items': [{'path': '/steam/quests/a', 'status': 'completed', 'verifiedArp': 15}], **steam}})

    def test_library_check_is_quiet_but_play_and_problems_report(self):
        base = self.prints(phase='completed')
        for phase in ('queued', 'connecting', 'settling', 'playing'):
            self.assertEqual(self.prints(phase=phase), base)
        self.assertNotEqual(self.prints(phase='failed'), base)
        self.assertNotEqual(self.prints(phase='completed', lastError='login_required'), base)
        self.assertNotEqual(self.prints(phase='playing', items=[{'path': '/steam/quests/a', 'status': 'playing', 'verifiedArp': 0}]), base)


if __name__ == '__main__':
    unittest.main()
