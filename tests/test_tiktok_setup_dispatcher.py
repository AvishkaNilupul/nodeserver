import importlib.util
from pathlib import Path
from types import SimpleNamespace
import sys
import threading
import unittest
from unittest.mock import Mock, patch

TOOLS = Path(__file__).resolve().parents[1] / 'tools/tiktok-farm'
sys.path.insert(0, str(TOOLS))
spec = importlib.util.spec_from_file_location('parallel_setup', TOOLS/'setup-worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class SetupDispatcherTests(unittest.TestCase):
    def test_two_jobs_overlap_without_a_third_poll_or_duplicate_slot(self):
        release = threading.Event()
        started = {slot: threading.Event() for slot in ('tiktok-15', 'tiktok-16')}
        def run(_control, job, _args):
            started[job['account']].set()
            release.wait(3)
        control = Mock()
        control.post.side_effect = [{'job': {'account': slot}} for slot in started]
        dispatcher = worker.SetupDispatcher(control, SimpleNamespace(max_running=2))
        with patch.object(worker, 'setup', side_effect=run), patch.object(worker, 'capacity', return_value={}), \
                patch.object(worker, 'cleanup_candidates', return_value=[]):
            try:
                self.assertTrue(dispatcher.poll()); self.assertTrue(started['tiktok-15'].wait(2))
                self.assertFalse(dispatcher.start({'account':'tiktok-15'}))
                self.assertTrue(dispatcher.poll()); self.assertTrue(started['tiktok-16'].wait(2))
                self.assertEqual(dispatcher.busy_accounts(), ['tiktok-15','tiktok-16'])
                self.assertFalse(dispatcher.poll())
                self.assertEqual(control.post.call_count, 2)
                self.assertEqual(control.post.call_args.args[1]['busyAccounts'], ['tiktok-15'])
            finally:
                release.set()
                for thread in dispatcher.threads.values(): thread.join(3)

    def test_failed_account_does_not_stop_its_peer_or_keep_its_slot_busy(self):
        release = threading.Event(); peer_started = threading.Event(); failed = threading.Event()
        def run(_control, job, _args):
            if job['account'] == 'tiktok-15':
                failed.set()
                raise OSError('private failure detail must not be logged')
            peer_started.set(); release.wait(3)
        dispatcher = worker.SetupDispatcher(Mock(), SimpleNamespace(max_running=2))
        with patch.object(worker, 'setup', side_effect=run), patch('builtins.print') as output:
            try:
                dispatcher.start({'account':'tiktok-16'}); self.assertTrue(peer_started.wait(2))
                dispatcher.start({'account':'tiktok-15'}); self.assertTrue(failed.wait(2))
                dispatcher.threads['tiktok-15'].join(2)
                self.assertEqual(dispatcher.busy_accounts(), ['tiktok-16'])
                self.assertTrue(dispatcher.threads['tiktok-16'].is_alive())
                self.assertNotIn('private failure', str(output.call_args_list))
            finally:
                release.set()
                for thread in dispatcher.threads.values(): thread.join(3)

    def test_capacity_counts_held_windows_orphans_and_not_yet_booted_jobs(self):
        rows = {'tiktok-15-managed':{}, 'unrelated-orphan':{}}
        pilot = {'records':lambda: rows, 'is_active':lambda _row: True}
        with patch.object(worker.runpy,'run_path',return_value=pilot), \
                patch.object(worker.shutil,'disk_usage',return_value=SimpleNamespace(free=20*1024**3)):
            full = worker.capacity(2)
            self.assertFalse(full['capacityAvailable'])
            self.assertEqual(full['activeAccounts'], ['tiktok-15'])
            rows.pop('unrelated-orphan')
            self.assertFalse(worker.capacity(2, ['tiktok-16'])['capacityAvailable'])
            self.assertTrue(worker.capacity(2, ['tiktok-15'])['capacityAvailable'])

    def test_full_physical_capacity_can_resume_a_held_account_and_skips_busy_cleanup(self):
        control = Mock(); control.post.return_value = {'job':{'account':'tiktok-15'}, 'cleanup':['tiktok-16']}
        dispatcher = worker.SetupDispatcher(control, SimpleNamespace(max_running=2))
        release = threading.Event(); started = threading.Event()
        def run(*_args): started.set(); release.wait(3)
        busy = Mock(); busy.is_alive.return_value = True
        dispatcher.threads['tiktok-16'] = busy
        candidate = {'account':'tiktok-16','credentialVersion':'fixture'}
        with patch.object(worker,'capacity',return_value={'capacityAvailable':False,
                'activeAccounts':['tiktok-15','tiktok-16']}), \
                patch.object(worker,'cleanup_candidates',return_value=[candidate]), \
                patch.object(worker,'setup',side_effect=run), patch.dict(worker.device_tools, {'Device':Mock()}) as devices:
            try:
                self.assertTrue(dispatcher.poll()); self.assertTrue(started.wait(2))
                payload = control.post.call_args.args[1]
                self.assertFalse(payload['capacityAvailable'])
                self.assertEqual(payload['activeAccounts'], ['tiktok-15','tiktok-16'])
                self.assertEqual(payload['busyAccounts'], ['tiktok-16'])
                self.assertEqual(payload['cleanupCandidates'], [])
                devices['Device'].assert_not_called()
            finally:
                release.set(); dispatcher.threads['tiktok-15'].join(3)


if __name__ == '__main__': unittest.main()
