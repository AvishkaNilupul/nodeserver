import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest import mock

import guard

LINUX = sys.platform.startswith(("linux", "android"))


class GuardTest(unittest.TestCase):
    def make(self, name="Pi", spend=True, boot="boot-1", arp=1):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        base = Path(folder.name)
        (base / "accounts/B").mkdir(parents=True)
        (base / "guard").mkdir()
        (base / "guard/config.json").write_text(json.dumps({"device": name, "spend": spend, "accounts": [
            {"account": "A", "directory": "."}, {"account": "B", "directory": "accounts/B"}]}))
        for account, directory in (("A", base), ("B", base / "accounts/B")):
            (directory / "cookies.txt").write_text(f"PHPSESSID {name}")
            (directory / "state.json").write_text(json.dumps({"account": account, "status": "x", "arp": arp}))
            (directory / "reward-actions-state.json").write_text(json.dumps({"spent": name}))
        self.wall, self.clock, self.boot = 1000.0, 50.0, boot
        return guard.Guard(base, boot=lambda: self.boot, clock=lambda: self.clock, wall=lambda: self.wall,
                           pause=lambda seconds: setattr(self, "clock", self.clock + seconds))

    def refused(self, code, call):
        with self.assertRaises(guard.Refused) as caught:
            call()
        self.assertEqual(str(caught.exception), code)

    def test_a_lease_ends_by_itself(self):
        g = self.make()
        self.assertIsNone(g.lease())
        g.grant(1, 900, 1000)
        self.assertEqual(g.lease(), {"epoch": 1, "secondsLeft": 900})
        self.clock += 901
        self.assertIsNone(g.lease())

    def test_a_restart_ends_the_lease_whatever_the_clock_says(self):
        g = self.make()
        g.grant(1, 900, 1000)
        self.boot, self.clock, self.wall = "boot-2", 3.0, 500.0
        self.assertIsNone(g.lease())

    def test_a_grant_from_a_wrong_clock_or_a_late_one_is_refused(self):
        g = self.make()
        self.refused("clock_skew", lambda: g.grant(1, 900, 1000 - 121))
        self.refused("clock_skew", lambda: g.grant(1, 900, 1000 + 121))
        g.grant(1, 900, 1000 - 100)
        self.assertEqual(g.lease()["secondsLeft"], 800)

    def test_a_revoked_epoch_never_comes_back(self):
        g = self.make()
        g.grant(4, 900, 1000)
        self.assertTrue(g.revoke(4)["stopped"])
        self.refused("old_epoch", lambda: g.grant(4, 900, 1000))
        g.revoke(2)
        self.refused("old_epoch", lambda: g.grant(4, 900, 1000))
        self.assertEqual(g.grant(5, 900, 1000)["lease"]["epoch"], 5)

    def test_not_stopped_while_any_job_still_holds_its_lock(self):
        g = self.make()
        with (g.base / "accounts/B/worker.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            answer = g.revoke(1, wait=3)
            self.assertFalse(answer["stopped"])
            self.refused("still_running", lambda: g.import_state(self.make("phone").export_state()))
        self.assertTrue(g.status()["stopped"])

    def test_the_state_travels_but_the_spending_journal_stays(self):
        phone, pi = self.make("phone", spend=False, arp=7), self.make("Pi")
        pi.import_state(phone.export_state())
        self.assertEqual(json.loads((pi.base / "accounts/B/state.json").read_text())["arp"], 7)
        self.assertEqual((pi.base / "cookies.txt").stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads((pi.base / "reward-actions-state.json").read_text()), {"spent": "Pi"})
        phone.import_state(pi.export_state())
        self.assertEqual(json.loads((phone.base / "reward-actions-state.json").read_text()), {"spent": "Pi"})

    def test_nothing_is_overwritten_while_a_lease_is_held(self):
        phone, pi = self.make("phone"), self.make("Pi")
        pi.grant(1, 900, 1000)
        self.refused("holds_lease", lambda: pi.import_state(phone.export_state()))

    def test_damaged_or_foreign_copies_are_refused_whole(self):
        g = self.make()
        good = self.make("phone", arp=9).export_state()
        self.refused("damaged_copy", lambda: g.import_state(good[:-40]))

        def archive(files):
            out = io.BytesIO()
            with tarfile.open(fileobj=out, mode="w:gz") as tar:
                for name, data in files.items():
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    tar.addfile(info, io.BytesIO(data))
            return out.getvalue()
        self.refused("unexpected_file", lambda: g.import_state(archive({"A/../../x": b"1"})))
        self.refused("unexpected_file", lambda: g.import_state(archive({"A/worker.py": b"1"})))
        base = {"A/cookies.txt": b"PHPSESSID", "A/state.json": b'{"account": "A"}',
                "B/cookies.txt": b"PHPSESSID", "B/state.json": b'{"account": "B"}'}
        self.refused("incomplete_copy", lambda: g.import_state(archive({k: v for k, v in base.items() if k != "B/state.json"})))
        self.refused("wrong_account", lambda: g.import_state(archive({**base, "B/state.json": b'{"account": "A"}'})))
        self.refused("damaged_copy", lambda: g.import_state(archive({**base, "A/twitch.json": b"{"})))
        self.assertEqual(json.loads((g.base / "state.json").read_text())["arp"], 1)

    def test_the_stamp_follows_the_files(self):
        g = self.make()
        first = g.stamp()
        self.assertEqual(first, g.stamp())
        (g.base / "accounts/B/history.jsonl").write_text("x")
        self.assertNotEqual(first, g.stamp())

    def test_settings_cannot_point_outside_or_name_one_account_twice(self):
        g = self.make()
        for rows in ([{"account": "A", "directory": "../x"}],
                     [{"account": "A", "directory": "."}, {"account": "A", "directory": "accounts/B"}],
                     [{"account": "A", "directory": "."}, {"account": "B", "directory": "."}]):
            (g.home / "config.json").write_text(json.dumps({"device": "Pi", "accounts": rows}))
            self.refused("bad_config", g.config)


class BatteryTest(unittest.TestCase):
    make = GuardTest.make

    def tool(self, body):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "battery-tool"
        path.write_text(f"#!{sys.executable}\n{body}")
        path.chmod(0o700)
        return path

    def test_what_the_tool_says(self):
        say = "print('{\"percentage\": 28, \"plugged\": \"%s\"}')"
        self.assertEqual(guard.read_battery(str(self.tool(say % "UNPLUGGED"))), {"percent": 28, "plugged": False})
        self.assertEqual(guard.read_battery(str(self.tool(say % "PLUGGED_AC"))), {"percent": 28, "plugged": True})

    def test_no_tool_means_no_battery_and_a_bad_answer_is_reported(self):
        self.assertIsNone(guard.read_battery("no-such-battery-tool"))
        for body in ("print('')", "print('[]')", "print('{}')", "print('{\"percentage\": null, \"plugged\": \"X\"}')", "raise SystemExit(1)"):
            self.assertEqual(guard.read_battery(str(self.tool(body))), {"error": "unreadable"}, body)

    def test_a_stuck_tool_is_ended_together_with_its_helper(self):
        tool = self.tool("import pathlib, subprocess, time\n"
                         "p = subprocess.Popen(['sleep', '60'])\n"
                         "pathlib.Path(__file__).with_name('pid').write_text(str(p.pid))\n")  # it ends, the helper keeps the pipe
        started = time.monotonic()
        self.assertEqual(guard.read_battery(str(tool), timeout=2), {"error": "unreadable"})
        self.assertLess(time.monotonic() - started, 10)
        helper = int(tool.with_name("pid").read_text())
        for _ in range(30):
            try:
                os.kill(helper, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)
        self.fail("the helper is still there")

    def test_it_is_read_every_ten_minutes_and_after_a_restart(self):
        g, reads = self.make(), []

        def read():
            reads.append(1)
            return {"percent": len(reads), "plugged": False}

        self.assertEqual([g.battery(read)["percent"] for _ in range(3)], [1, 1, 1])
        self.clock += 601
        self.assertEqual(g.battery(read)["percent"], 2)
        self.boot = "boot-2"
        self.assertEqual(g.battery(read)["percent"], 3)

    def test_a_device_without_a_battery_writes_nothing(self):
        g = self.make()
        self.assertIsNone(g.battery(lambda: None))
        self.assertFalse((g.home / "battery.json").exists())


@unittest.skipUnless(LINUX, "needs Linux process control")
class LiveGuardTest(unittest.TestCase):
    """The real service with stand-in jobs."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        (self.base / "guard").mkdir()
        (self.base / "guard.py").write_text(Path(guard.__file__).read_text().replace("LOOP_SECONDS = 5", "LOOP_SECONDS = 0.3"))
        (self.base / "guard/config.json").write_text(json.dumps(
            {"device": "test", "spend": False, "accounts": [{"account": "A", "directory": "."}]}))
        (self.base / "cookies.txt").write_text("PHPSESSID x")
        (self.base / "state.json").write_text('{"account": "A"}')
        job = ("import fcntl,os,subprocess,sys,time\nlock=open(%r,'w')\nfcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)\n"
               "p=subprocess.Popen(['sleep','300'])\nopen(%r,'a').write(f\"{os.getpid()} {p.pid} {os.environ['ALIENWARE_SPEND']}\\n\")\ntime.sleep(300)\n")
        (self.base / "worker.py").write_text(job % ("worker.lock", "worker.pids"))
        (self.base / "phone_reporter.py").write_text(job % ("reporter.lock", "reporter.pids"))
        self.service = subprocess.Popen([sys.executable, "guard.py", "run"], cwd=self.base,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.close)

    def close(self):
        with contextlib.suppress(ProcessLookupError):
            self.service.kill()
        self.service.wait()
        for path in self.base.glob("*.pids"):  # a killed guard cannot tidy up the stand-in decoders
            for pid in path.read_text().split():
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    if int(pid) > 1:
                        os.kill(int(pid), 9)

    def call(self, *args):
        out = subprocess.run([sys.executable, "guard.py", *args], cwd=self.base, capture_output=True, text=True)
        return json.loads(out.stdout)

    def until(self, check, seconds=12):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if check():
                return True
            time.sleep(0.2)
        return False

    def pids(self):
        rows = (self.base / "worker.pids").read_text().split("\n")[-2].split()
        return int(rows[0]), int(rows[1]), rows[2]

    @staticmethod
    def alive(pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False

    def grant(self, epoch, ttl=60):
        return self.call("grant", "--epoch", str(epoch), "--ttl", str(ttl), "--sent", str(time.time()))

    def test_permission_starts_and_stops_the_jobs(self):
        time.sleep(1)
        self.assertEqual(self.call("status")["accounts"][0]["worker"], False)
        self.assertIn("battery", self.call("status"))
        self.assertNotIn("battery", self.grant(1), "a grant does not wait for the battery")
        self.assertTrue(self.until(lambda: self.call("status")["accounts"][0]["worker"]))
        worker, decoder, spend = self.pids()
        self.assertEqual(spend, "0")
        self.assertTrue(self.call("revoke", "--epoch", "1")["stopped"])
        self.assertTrue(self.until(lambda: not self.alive(decoder), 3), "the job's own child is gone too")
        self.assertEqual(self.call("grant", "--epoch", "1", "--ttl", "60", "--sent", str(time.time()))["error"], "old_epoch")
        self.grant(2, ttl=3)  # and one that simply runs out
        self.assertTrue(self.until(lambda: self.call("status")["accounts"][0]["worker"]))
        self.assertTrue(self.until(lambda: self.call("status")["stopped"], 20))

    def test_jobs_die_with_a_killed_guard(self):
        self.grant(1)
        self.assertTrue(self.until(lambda: self.call("status")["accounts"][0]["worker"]))
        worker = self.pids()[0]
        self.service.kill()
        self.service.wait()
        self.assertTrue(self.until(lambda: not self.alive(worker), 3))


class SpendTest(unittest.TestCase):
    def test_a_fail_safe_never_spends(self):
        import reward_actions
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {"ALIENWARE_SPEND": "0"}):
            (Path(folder) / "reward-actions.json").write_text('{"account": "A", "redeemTokens": true, "storeOpensAt": "2020-01-01T00:00:00+00:00"}')
            self.assertEqual(reward_actions.run(Path(folder), None, "A"), {"status": "disabled"})
            self.assertEqual(reward_actions.next_check(Path(folder), "default", None), "default")


if __name__ == "__main__":
    unittest.main()
