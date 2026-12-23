import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import twitch_playback as playback
import worker


class FakeProcess:
    stopped = False

    def poll(self): return 0 if self.stopped else None
    def terminate(self): self.stopped = True
    def kill(self): self.stopped = True
    def wait(self, timeout=None): return 0


class PlaybackTests(unittest.TestCase):
    def simulate(self, states, tracker_state="streamer_online", seconds=1800):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            (directory / 'twitch.json').write_text('{}')
            clock = [0]
            def sleep(value): clock[0] += value
            process = FakeProcess(); events = []; snapshots = iter(states)
            with patch.object(playback, 'extension_context', return_value=('1', 'test-jwt')), \
                 patch.object(playback, 'stream_url', return_value=('https://example.test/live', 160)), \
                 patch.object(playback, 'read_progress', side_effect=lambda path: (clock[0] * 30, clock[0])), \
                 patch.object(playback, 'tracker_poll', return_value={'state': tracker_state}), \
                 patch.object(playback.subprocess, 'Popen', return_value=process), \
                 patch.object(playback.time, 'monotonic', side_effect=lambda: clock[0]), \
                 patch.object(playback.time, 'sleep', side_effect=sleep):
                result = playback.watch(directory, 'channel', seconds, lambda: next(snapshots), events.append)
            self.assertTrue(process.stopped)
            self.assertFalse(list(directory.glob('*.progress')))
            return result, events, clock[0]

    def test_no_credit_stops_decoder_after_fifteen_minutes(self):
        snapshot = {'twitchArp': 0, 'twitchUnderCap': True}
        result, events, elapsed = self.simulate([snapshot] * 16)
        self.assertEqual((elapsed, result['status'], result['error']), (900, 'earning_stalled', 'twitch_no_credit'))
        self.assertEqual(events[-1]['healthCode'], 'twitch_no_credit')

    def test_a_new_point_resets_the_no_credit_window(self):
        zero = {'twitchArp': 0, 'twitchUnderCap': True}
        one = {'twitchArp': 1, 'twitchUnderCap': True}
        result, events, elapsed = self.simulate([zero] * 15 + [one] * 3, seconds=1020)
        self.assertEqual(result['status'], 'credit_verified')
        self.assertEqual(events[-1]['lastCreditAgeSeconds'], 120)
        self.assertIsNone(events[-1]['healthCode'])

    def test_reaching_cap_wins_over_no_credit_timeout(self):
        zero = {'twitchArp': 0, 'twitchUnderCap': True}
        result, events, elapsed = self.simulate([zero] * 15 + [{'twitchArp': 0, 'twitchUnderCap': False}])
        self.assertNotEqual(result['status'], 'earning_stalled')
        self.assertIsNone(events[-1]['healthCode'])

    def test_daily_counter_reset_starts_a_fresh_grace_period(self):
        old = {'twitchArp': 14, 'twitchUnderCap': True}
        new = {'twitchArp': 0, 'twitchUnderCap': True}
        result, events, elapsed = self.simulate([old] * 15 + [new] * 3, seconds=1020)
        self.assertNotEqual(result['status'], 'earning_stalled')
        self.assertEqual(events[-1]['lastCreditAgeSeconds'], 120)

    def test_permission_loss_stops_after_first_real_playback_pulse(self):
        snapshot = {'twitchArp': 0, 'twitchUnderCap': True}
        result, events, elapsed = self.simulate([snapshot] * 2, tracker_state='grant_permission')
        self.assertEqual((elapsed, result['error']), (60, 'tracker_permission_required'))

    def test_expired_twitch_session_is_classified_without_credentials(self):
        with patch.object(playback, 'urlopen', side_effect=HTTPError('private-token-url', 401, '', {}, None)):
            with self.assertRaisesRegex(playback.PlaybackError, '^twitch_session_expired_or_rejected$'):
                playback.extension_context({'token': 'test-token'}, 'channel')

    def test_already_capped_skips_token_and_video_requests(self):
        with patch.object(playback, "extension_context") as context:
            result = playback.watch(Path('/unused'), 'channel', 60, lambda: {"twitchUnderCap": False})
        self.assertEqual(result["status"], "already_capped")
        context.assert_not_called()

    def test_real_frame_progress_precedes_each_tracker_poll(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            (directory / 'twitch.json').write_text(json.dumps({"login":"test", "token":"test-token"}))
            clock = [0]
            def sleep(seconds): clock[0] += seconds
            states = iter([{"twitchArp":8,"twitchUnderCap":True}, {"twitchArp":9,"twitchUnderCap":True}])
            process = FakeProcess()
            with patch.object(playback, 'extension_context', return_value=('1','test-jwt')), \
                 patch.object(playback, 'stream_url', return_value=('https://example.test/live',160)), \
                 patch.object(playback, 'read_progress', return_value=(1800,60)), \
                 patch.object(playback, 'tracker_poll', return_value={"state":"streamer_online"}) as poll, \
                 patch.object(playback.subprocess, 'Popen', return_value=process), \
                 patch.object(playback.time, 'monotonic', side_effect=lambda: clock[0]), \
                 patch.object(playback.time, 'sleep', side_effect=sleep):
                result = playback.watch(directory, 'channel', 60, lambda: next(states))
            self.assertEqual(clock[0], 60)
            self.assertEqual((result['status'],result['creditedDuringRun']), ('credit_verified',1))
            poll.assert_called_once()
            self.assertTrue(process.stopped)
            self.assertEqual(list(directory.glob('*.progress')), [])

    def test_stalled_video_never_sends_a_tracker_request(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name);(directory/'twitch.json').write_text('{}')
            clock = [0]
            def sleep(seconds):clock[0] += seconds
            with patch.object(playback, 'extension_context', return_value=('1','test-jwt')), \
                 patch.object(playback, 'stream_url', return_value=('https://example.test/live',160)), \
                 patch.object(playback, 'read_progress', return_value=(0,0)), \
                 patch.object(playback, 'tracker_poll') as poll, \
                 patch.object(playback.subprocess, 'Popen', return_value=FakeProcess()), \
                 patch.object(playback.time, 'monotonic', side_effect=lambda: clock[0]), \
                 patch.object(playback.time, 'sleep', side_effect=sleep):
                with self.assertRaisesRegex(playback.PlaybackError, 'video_stalled'):
                    playback.watch(directory, 'channel', 60, lambda:{'twitchArp':8,'twitchUnderCap':True})
            poll.assert_not_called()

    def test_only_control_center_eligible_channels_are_selected(self):
        html = '''<a href="https://www.twitch.tv/not-approved">Other</a>
        <span id="control-center__twitch-arp"></span><a href="https://www.twitch.tv/arena_channel">Live</a>
        <a href="https://www.twitch.tv/arena_channel">Repeat</a>Time on Site
        <a href="https://www.twitch.tv/footer">Footer</a>'''
        self.assertEqual(worker.eligible_twitch_channels(html), ['arena_channel'])

    def test_progress_parser_handles_normal_ffmpeg_output(self):
        with tempfile.TemporaryDirectory() as name:
            path=Path(name)/'progress';path.write_text('frame=10\nout_time_us=500000\nframe=50\nout_time_us=2500000\n')
            self.assertEqual(playback.read_progress(path),(50,2.5))
