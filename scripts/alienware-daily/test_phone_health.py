import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import phone_health as health


class PhoneHealthTests(unittest.TestCase):
    def test_low_unplugged_battery_is_detected_but_charging_is_not(self):
        for plugged, expected in [('UNPLUGGED', True), ('PLUGGED_AC', False)]:
            battery={'percentage': 18,'temperature':25,'plugged':plugged}
            with patch.object(health.subprocess,'check_output',return_value=json.dumps(battery).encode()), patch.object(health.shutil,'disk_usage',return_value=SimpleNamespace(free=10000*1048576)):
                warnings=health.collect({})
            self.assertEqual('battery_low' in warnings,expected)

    def test_storage_temperature_and_failed_battery_reads_are_independent(self):
        with patch.object(health.subprocess,'check_output',side_effect=TimeoutError('private-error')), patch.object(health.shutil,'disk_usage',return_value=SimpleNamespace(free=200*1048576)):
            warnings=health.collect({})
        self.assertEqual(set(warnings),{'storage_low','battery_unavailable'})
        self.assertNotIn('private-error',json.dumps(warnings))
        with patch.object(health.subprocess,'check_output',return_value=b'{"percentage":90,"temperature":46}'), patch.object(health.shutil,'disk_usage',return_value=SimpleNamespace(free=10000*1048576)):
            self.assertIn('temperature_high',health.collect({}))

    def test_alert_delivery_retries_deduplicates_and_reports_recovery(self):
        state={};messages=[];read=lambda c:{'battery_low':'Battery low'}
        health.tick(state,{'enabled':True},lambda text:False,now=100,read=read)
        self.assertNotIn('deviceAlertCodes',state)
        send=lambda text:messages.append(text) or True
        health.tick(state,{'enabled':True},send,now=101,read=read)
        health.tick(state,{'enabled':True},send,now=102,read=read)
        self.assertEqual(len(messages),1)
        health.tick(state,{'enabled':True},send,now=103,read=lambda c:{})
        self.assertIn('recovered',messages[-1])
        self.assertEqual(state['deviceAlertCodes'],[])

    def test_disabled_monitor_does_not_query_device(self):
        with patch.object(health,'collect') as read:
            health.tick({}, {'enabled':False},lambda text:self.fail(text),read=read)
        read.assert_not_called()

    def test_corrupt_optional_configuration_becomes_a_redacted_alert(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'phone-health.json';p.write_text('private-bad-config')
            messages=[];state={}
            health.check(p,state,lambda text:messages.append(text) or True)
            self.assertIn('health_configuration',state['deviceAlertCodes'])
            self.assertNotIn('private-bad-config',messages[0])
