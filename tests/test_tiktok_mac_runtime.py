import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

RUNTIME = Path(__file__).resolve().parents[1] / 'tools/tiktok-farm'
sys.path.insert(0, str(RUNTIME))
import api_worker
spec = importlib.util.spec_from_file_location('phone_bridge', RUNTIME / 'phone-bridge.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

class MacRuntimeTests(unittest.TestCase):
    def test_peak_rss_uses_kib_on_both_platforms(self):
        with patch.object(api_worker.resource, 'getrusage') as usage:
            usage.return_value.ru_maxrss = 64 * 1024 * 1024
            with patch.object(sys, 'platform', 'darwin'):
                self.assertEqual(api_worker.peak_rss_kib(), 64 * 1024)
                self.assertEqual(api_worker.api_route(), 'mac')
            usage.return_value.ru_maxrss = 64 * 1024
            with patch.object(sys, 'platform', 'linux'):
                self.assertEqual(api_worker.peak_rss_kib(), 64 * 1024)
                self.assertEqual(api_worker.api_route(), 'phone')

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS inherited descriptor contract')
    def test_mac_curl_reads_private_config_from_inherited_fd(self):
        with tempfile.TemporaryDirectory() as d:
            curl = Path(d) / 'curl'
            curl.write_text('#!' + sys.executable + '\n' + '''import sys,pathlib,json
args=sys.argv[1:]
config=pathlib.Path(args[args.index('--config')+1]).read_text()
assert 'synthetic-secret' in config
assert all('synthetic-secret' not in arg for arg in args)
assert sys.stdin.buffer.read() == b'fixture=one'
print(json.dumps({'ok':True}))
sys.stdout.write('200')
''')
            curl.chmod(0o700)
            with patch.dict(os.environ, {'PATH': d + os.pathsep + os.environ['PATH']}):
                result=bridge.request({'url':'https://webcast.tiktok.com/webcast/room/enter/',
                    'method':'POST','headers':[('Cookie','synthetic-secret')],
                    'body':'Zml4dHVyZT1vbmU='})
            self.assertEqual(result['http'],200)
            import base64
            self.assertTrue(json.loads(base64.b64decode(result['body']))['ok'])

class BackupRoleTests(unittest.TestCase):
    """The backup computer must never look like a second main computer."""
    def polls(self, role, replies):
        with tempfile.TemporaryDirectory() as d:
            waits, stop = [], Mock()
            stop.is_set.side_effect = lambda: len(waits) >= len(replies)
            stop.wait.side_effect = waits.append
            worker = Mock(state=Path(d), packet={'account': 'tiktok-01', 'server': 'https://example.test', 'workerKey': 'fixture'})
            control = Mock()
            control.post.side_effect = replies
            with patch.dict(os.environ, {'TIKTOK_HOST_ROLE': role}), \
                    patch.object(api_worker, 'Control', return_value=control) as made:
                api_worker.run_loop(worker, stop)
            return made.call_args.kwargs['host'], [c.args[0] for c in control.post.call_args_list], waits, worker

    def test_backup_uses_its_own_address_and_rests_while_standing_by(self):
        host, routes, waits, worker = self.polls('backup', [{'job': None, 'standby': True}, {'job': None}])
        self.assertEqual((host, routes, waits), ('backup', ['backup-poll', 'backup-poll'], [60, 15]))
        self.assertEqual(worker.status.call_args_list[0].args, ('standby',))
        worker.catalog.assert_not_called()

    def test_main_keeps_its_pace_so_the_server_sees_it_awake(self):
        host, routes, waits, _ = self.polls('', [{'job': None, 'standby': True}, {'job': None}])
        self.assertEqual((host, routes, waits), ('main', ['poll', 'poll'], [6, 6]))

    def test_an_older_server_without_the_backup_address_gives_it_nothing(self):
        host, routes, waits, worker = self.polls('backup', [OSError('control server HTTP 404')])
        self.assertEqual(routes, ['backup-poll'])
        worker.catalog.assert_not_called()
        worker.run.assert_not_called()

    def test_backup_never_picks_up_new_account_enrollments(self):
        for role, expected in (('backup', 0), ('', 1)):
            with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {'TIKTOK_HOST_ROLE': role}):
                (Path(d) / 'tiktok-01').mkdir(mode=0o700)
                os.chmod(d, 0o700)
                stop = threading.Event()
                with patch.object(api_worker, 'account_loop', side_effect=lambda *a: stop.set()), \
                        patch.object(api_worker, 'enrollment_loop') as enroll:
                    api_worker.run_fleet(Path(d), stop)
                self.assertEqual(enroll.call_count, expected)

    def test_only_the_backup_names_itself_in_requests(self):
        from api_control import Control
        for host, expected in (('backup', 'backup'), ('main', None)):
            with patch('api_control.http.client.HTTPSConnection') as made:
                response = made.return_value.getresponse.return_value
                response.status, response.read.return_value = 200, b'{}'
                Control('https://example.test', 'fixture', host=host).post('update', {'id': 'x'})
                self.assertEqual(json.loads(made.return_value.request.call_args.args[2]).get('host'), expected)

if __name__ == '__main__':
    unittest.main()
