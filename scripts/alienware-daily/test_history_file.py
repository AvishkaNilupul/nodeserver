from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import daily_summary
import guard
import history_file

NOW = datetime(2027, 3, 1, 12, tzinfo=timezone.utc)


def row(day, visit, status='daily_rewards_recorded', pad=0):
    moment = (NOW-timedelta(days=day)).replace(hour=visit % 24, minute=0)
    return json.dumps({'checkedAt': moment.isoformat(), 'status': status, 'lifetimeArp': 10000-day*10+visit, 'pad': 'x'*pad})


class HistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)/'history.jsonl'

    def write(self, rows):
        self.path.write_text('\n'.join(rows)+'\n')

    def days(self):
        result = {}
        for line in self.path.read_text().splitlines():
            result.setdefault(json.loads(line)['checkedAt'][:10], []).append(json.loads(line))
        return result

    def test_small_file_is_not_touched(self):
        self.write([row(40, 1), row(0, 1)])
        before = (self.path.stat().st_mtime_ns, self.path.read_bytes())
        self.assertFalse(history_file.trim(self.path, now=NOW))
        self.assertEqual((self.path.stat().st_mtime_ns, self.path.read_bytes()), before)

    def test_recent_days_stay_whole_and_older_days_keep_the_last_good_visit(self):
        rows = [row(d, v, 'failed' if (d == 30 and v == 5) or d == 25 else 'daily_rewards_recorded') for d in range(39, -1, -1) for v in range(6)]
        self.write(rows)
        self.assertTrue(history_file.trim(self.path, now=NOW, limit=100))
        days = self.days()
        self.assertEqual(len(days), 40)
        for back in range(40):
            kept = days[(NOW-timedelta(days=back)).date().isoformat()]
            self.assertEqual(len(kept), 6 if back < 14 else 1, back)
        lifetime = lambda back: days[(NOW-timedelta(days=back)).date().isoformat()][-1]['lifetimeArp']
        self.assertEqual((lifetime(31), lifetime(30), lifetime(25)), (9695, 9704, 9755))
        self.assertEqual(self.path.read_text().splitlines()[-1], rows[-1])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ['history.jsonl'])

    def test_very_large_days_keep_fewer_whole_days(self):
        self.write([row(d, v, pad=1000) for d in range(19, -1, -1) for v in range(10)])
        self.assertTrue(history_file.trim(self.path, now=NOW, limit=100_000, target=100_000))
        self.assertEqual([len(v) for v in self.days().values()], [1]*13+[10]*7)

    def test_damaged_rows_do_not_stop_the_trim(self):
        self.write([row(30, 1), '{broken', row(30, 2), row(2, 1), '{broken too', row(0, 1)])
        self.assertTrue(history_file.trim(self.path, now=NOW, limit=100))
        self.assertEqual(self.path.read_text().splitlines(), [row(30, 2), row(2, 1), '{broken too', row(0, 1)])

    def test_interrupted_write_leaves_the_old_file(self):
        self.write([row(d, v) for d in range(30, -1, -1) for v in range(3)])
        before = self.path.read_bytes()
        with patch('history_file.os.fsync', side_effect=OSError), self.assertRaises(OSError):
            history_file.trim(self.path, now=NOW, limit=100)
        self.assertEqual(self.path.read_bytes(), before)

    def test_a_year_of_visits_fits_the_device_copy_and_the_daily_summary(self):
        self.write([row(d, v % 24, pad=6000) for d in range(364, -1, -1) for v in range(50 if d < 20 else 2)])
        history_file.trim(self.path, now=NOW, limit=1_000_000)
        self.assertLessEqual(self.path.stat().st_size, history_file.TARGET)
        self.assertLess(2*history_file.LIMIT, guard.MAX_STATE_BYTES/2)
        rows = daily_summary.visits(self.path.parent)
        self.assertGreaterEqual(len({r['checkedAt'][:10] for r in rows}), 3)


class WorkerTests(unittest.TestCase):
    def test_a_failed_trim_never_loses_the_visit(self):
        import worker
        with tempfile.TemporaryDirectory() as name, patch.object(worker, 'visit', side_effect=worker.VisitError('unexpected_redirect')), \
                patch('history_file.trim', side_effect=OSError) as trim, patch('builtins.print'):
            state = worker.run_once(Path(name), 'Owner')
            trim.assert_called_once()
            self.assertEqual(json.loads((Path(name)/'history.jsonl').read_text())['error'], state['error'])


if __name__ == '__main__':
    unittest.main()
