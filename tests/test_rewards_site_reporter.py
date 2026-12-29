import importlib.util
import json
import unittest
import sys
from datetime import datetime, timezone
from pathlib import Path

location = Path(__file__).resolve().parents[1]/'tools/rewards-studio-report/site_reporter.py'
sys.path.insert(0, str(location.parent))
spec = importlib.util.spec_from_file_location('site_reporter', location)
reporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reporter)
from freebie_scan import clean_offers

class ReporterTests(unittest.TestCase):
    def test_only_bounded_status_leaves_the_worker(self):
        state = {'status': 'checked', 'error': 'SENSITIVE-EXAMPLE', 'cookies': ['SENSITIVE-EXAMPLE'], 'observed': {
            'dashboard': {'level': 'Member', 'availablePoints': 220, 'qualifyingPoints': 220, 'token': 'SENSITIVE-EXAMPLE'},
            'earn': {'levelUpCompleted': 0, 'streaks': {'Daily Set Streak': {'days': 1, 'target': 7, 'todayDone': 3, 'todayTarget': 3, 'password': 'SENSITIVE-EXAMPLE'}}},
            'nitro': {'months': 1, 'searchDays': 0, 'completedTasks': 0, 'taskCount': 4}}}
        value = reporter.build_report({'account': 'fixture-personal', 'secret': 'SENSITIVE-EXAMPLE'}, {'enabled': True, 'hour': 10, 'email': 'SENSITIVE-EXAMPLE'}, state,
            {'cookieCount': 30, 'restoreVerified': True, 'cookies': 'SENSITIVE-EXAMPLE'}, [], {'powerSource': 'battery', 'batteryPercent': 77}, None,
            datetime(2026, 12, 29, tzinfo=timezone.utc))
        self.assertNotIn('SENSITIVE-EXAMPLE', json.dumps(value))
        self.assertEqual(value['progress']['availablePoints'], 220)
        self.assertEqual(value['progress']['streaks']['Daily Set Streak']['todayDone'], 3)
        self.assertTrue(value['runner']['enabled'])
        self.assertEqual(value['session']['cookieCount'], 30)

    def test_invalid_primitive_data_never_becomes_progress(self):
        self.assertIsNone(reporter.number(True))
        self.assertIsNone(reporter.number(-1))
        self.assertIsNone(reporter.date('secret-not-a-date'))
        self.assertIsNone(reporter.date('2026-12-29T10:00:00'))

    def test_offer_filter_excludes_costs_secrets_and_foreign_urls(self):
        rows = [{'title': 'Free trial of Example', 'url': '/earn/quest/example?tracking=discarded'},
                {'title': 'Free trial of Example', 'url': '/earn/quest/example'},
                {'title': 'Xbox card 1,625 points', 'url': '/redeem/sku/paid'},
                {'title': 'Free thing', 'url': 'https://evil.example/earn/quest/foreign'},
                {'title': 'Free for user@example.com', 'url': '/earn/quest/email'},
                {'title': 'Sweepstakes free entry', 'url': '/earn/quest/raffle'},
                {'title': 'Free token: SECRET-EXAMPLE', 'url': '/earn/quest/token'}]
        self.assertEqual(clean_offers(rows), [{'title': 'Free trial of Example', 'url': 'https://rewards.bing.com/earn/quest/example', 'kind': 'trial'}])

if __name__ == '__main__':
    unittest.main()
