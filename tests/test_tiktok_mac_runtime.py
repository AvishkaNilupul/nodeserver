import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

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

if __name__ == '__main__':
    unittest.main()
