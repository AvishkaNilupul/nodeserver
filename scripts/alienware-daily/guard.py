#!/usr/bin/env python3
"""Runs the Alienware jobs on this device, only while the server allows it.

Two devices can run the same accounts (a main and a fail-safe). They must never
do it together: both would use one session and one spending journal. So a device
runs nothing by itself. scripts/alienware-failover.js on the server hands ONE of
them a short lease and keeps renewing it; without a valid lease this guard stops
the jobs. A device that is cut off therefore stops alone, before the other one
is started.

Rules that keep this safe:
1. The lease is counted on the boot clock and tied to this boot. A restarted
   device has no lease, even when its wall clock comes back wrong.
2. A revoked lease cannot come back: every revoke raises the lowest epoch that
   is accepted.
3. "Stopped" means that the jobs' own lock files are free, whoever started them.
4. Jobs die with the guard (parent-death signal), so none runs unwatched.

  guard.py run                                   the service
  guard.py status
  guard.py grant --epoch N --ttl S --sent T      T = the server's clock
  guard.py revoke --epoch N                      waits until the jobs are gone
  guard.py export > state.tgz
  guard.py import < state.tgz                    refused while anything runs

Settings: guard/config.json
  {"device": "Pi", "spend": true,
   "accounts": [{"account": "NAME", "directory": "accounts/NAME"}]}
"""
import argparse
import contextlib
import ctypes
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import time

BASE = Path(__file__).resolve().parent
LOOP_SECONDS = 5
STOP_SECONDS = 15
RESTART_SECONDS = 15
MAX_SKEW_SECONDS = 120
MAX_TTL_SECONDS = 3600
MAX_STATE_BYTES = 40 * 1024 * 1024
BATTERY_TOOL = "termux-battery-status"
BATTERY_SECONDS = 600
JOBS = {"worker": ("worker.py", "worker.lock"), "reporter": ("phone_reporter.py", "reporter.lock")}

# What the other device needs to carry on. Anything not listed stays local.
STATE_FILES = (
    "cookies.txt", "state.json", "history.jsonl", "account-metadata.json", "playback-status.json",
    "phone-telegram-state.json", "telegram.json", "twitch.json", "server-sync.json", "server-sync-state.json",
    "bonus-actions.json", "bonus-actions-state.json", "reward-actions.json", "reward-actions-state.json",
    "steam-automation.json", "steam-automation-state.json", "giveaway-config.json", "giveaway-journal.json",
    "giveaway-keys.json", "giveaway-status.json", "giveaway-candidates.json",
)
REQUIRED_FILES = ("cookies.txt", "state.json")
# The spending journal belongs to the device that may spend. A fail-safe that
# took over from an older copy must never hand that older journal back.
SPEND_FILES = ("reward-actions.json", "reward-actions-state.json")


class Refused(Exception):
    pass


def boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def boot_clock():
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def write_private(path, data):
    temporary = path.with_name(path.name + ".guard-new")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(temporary, 0o600)
    temporary.replace(path)


def read_json(path, default=None):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def read_battery(tool=BATTERY_TOOL, timeout=10):
    """None on a device without a battery. Never raises: the status must always answer."""
    if not shutil.which(tool):
        return None
    process = None
    try:
        process = subprocess.Popen([tool], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, start_new_session=True)
        row = json.loads(process.communicate(timeout=timeout)[0])
        return {"percent": int(row["percentage"]), "plugged": row["plugged"] != "UNPLUGGED"}
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        if process:
            # The tool starts helpers of its own; a stuck one must not stay behind.
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)
            process.stdout.close()
            process.wait()
        return {"error": "unreadable"}


class Guard:
    def __init__(self, base=BASE, *, boot=boot_id, clock=boot_clock, wall=time.time, pause=time.sleep):
        self.base = Path(base)
        self.home = self.base / "guard"
        self.home.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.boot, self.clock, self.wall, self.pause = boot, clock, wall, pause
        self.children = {}

    # ---- settings and files -------------------------------------------------
    def config(self):
        config = read_json(self.home / "config.json")
        if not isinstance(config, dict) or not config.get("device") or not isinstance(config.get("accounts"), list):
            raise Refused("bad_config")
        seen = set()
        for row in config["accounts"]:
            directory = (self.base / row["directory"]).resolve()
            if not directory.is_relative_to(self.base.resolve()) or row["account"] in seen or directory in seen:
                raise Refused("bad_config")
            seen |= {row["account"], directory}
        return config

    def accounts(self):
        return [(row["account"], self.base / row["directory"]) for row in self.config()["accounts"]]

    @contextlib.contextmanager
    def exclusive(self):
        """One grant, revoke or import at a time."""
        with (self.home / "guard.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    # ---- lease --------------------------------------------------------------
    def lease(self):
        row = read_json(self.home / "lease.json")
        try:
            left = row["expiresBoot"] - self.clock()
            if row["bootId"] != self.boot() or not 0 < left <= MAX_TTL_SECONDS or row["epoch"] < self.lowest_epoch():
                return None
            return {"epoch": row["epoch"], "secondsLeft": int(left)}
        except (TypeError, KeyError):
            return None

    def lowest_epoch(self):
        return (read_json(self.home / "fence.json") or {}).get("lowestEpoch", 0)

    def grant(self, epoch, ttl, sent):
        with self.exclusive():
            if epoch < self.lowest_epoch():
                raise Refused("old_epoch")
            # Also refuses a grant that was stuck on the way for too long.
            if abs(self.wall() - sent) > MAX_SKEW_SECONDS:
                raise Refused("clock_skew")
            ttl = min(ttl, MAX_TTL_SECONDS) - max(0, self.wall() - sent)
            write_private(self.home / "lease.json", json.dumps(
                {"epoch": epoch, "bootId": self.boot(), "expiresBoot": self.clock() + ttl}).encode())
        return self.status()

    def revoke(self, epoch, wait=45):
        with self.exclusive():
            fence = max(self.lowest_epoch(), epoch + 1)
            write_private(self.home / "fence.json", json.dumps({"lowestEpoch": fence}).encode())
            (self.home / "lease.json").unlink(missing_ok=True)
        deadline = self.clock() + wait
        while self.running() and self.clock() < deadline:
            self.pause(1)
        return self.status()

    # ---- what really runs ---------------------------------------------------
    @staticmethod
    def _held(path):
        if not path.exists():
            return False
        with path.open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
        return False

    def running(self):
        return [f"{account}:{job}" for account, directory in self.accounts()
                for job, (_, lock) in JOBS.items() if self._held(directory / lock)]

    def stamp(self):
        """Changes whenever a file the other device needs has changed."""
        digest = hashlib.sha256()
        for account, directory in self.accounts():
            for name in STATE_FILES:
                try:
                    info = (directory / name).stat()
                except OSError:
                    continue
                digest.update(f"{account}/{name}:{info.st_size}:{info.st_mtime_ns}\n".encode())
        return digest.hexdigest()[:16]

    def status(self):
        config = self.config()
        beat = read_json(self.home / "heartbeat.json") or {}
        alive = beat.get("bootId") == self.boot() and 0 <= self.clock() - beat.get("at", -1e9) <= 60
        rows = []
        for account, directory in self.accounts():
            state = read_json(directory / "state.json") or {}
            rows.append({"account": account, "worker": self._held(directory / "worker.lock"),
                         "reporter": self._held(directory / "reporter.lock"),
                         **{key: state.get(key) for key in
                            ("status", "error", "phase", "checkedAt", "lastSuccessAt", "nextAttemptAt")}})
        lease = self.lease()
        return {"ok": True, "device": config["device"], "guard": alive, "lease": lease,
                "lowestEpoch": self.lowest_epoch(), "stopped": lease is None and not self.running(),
                "accounts": rows, "stamp": self.stamp(), "clock": self.wall(),
                "freeMb": shutil.disk_usage(self.base).free // 1048576,
                "copy": read_json(self.home / "copy.json")}

    def battery(self, read=read_battery):
        """Asked for every minute, really read every ten."""
        path = self.home / "battery.json"
        saved = read_json(path) or {}
        if saved.get("bootId") == self.boot() and 0 <= self.clock() - saved.get("at", -1e9) < BATTERY_SECONDS:
            return saved.get("battery")
        battery = read()
        if battery:
            with contextlib.suppress(OSError):
                write_private(path, json.dumps({"at": self.clock(), "bootId": self.boot(), "battery": battery}).encode())
        return battery

    # ---- handing the accounts over -------------------------------------------
    def export_state(self):
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w:gz") as tar:
            for account, directory in self.accounts():
                for name in STATE_FILES:
                    try:
                        data = (directory / name).read_bytes()
                    except FileNotFoundError:
                        if name in REQUIRED_FILES:
                            raise Refused("state_missing")
                        continue
                    info = tarfile.TarInfo(f"{account}/{name}")
                    info.size, info.mode = len(data), 0o600
                    tar.addfile(info, io.BytesIO(data))
        return out.getvalue()

    def _read_archive(self, data):
        wanted, files, total = dict(self.accounts()), {}, 0
        try:
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
                for info in tar:
                    account, _, name = info.name.partition("/")
                    total += info.size
                    if (not info.isfile() or account not in wanted or name not in STATE_FILES
                            or (account, name) in files or total > MAX_STATE_BYTES):
                        raise Refused("unexpected_file")
                    files[account, name] = tar.extractfile(info).read()
        except (tarfile.TarError, EOFError, OSError):
            raise Refused("damaged_copy") from None
        for account in wanted:
            if any((account, name) not in files for name in REQUIRED_FILES):
                raise Refused("incomplete_copy")
            if b"PHPSESSID" not in files[account, "cookies.txt"]:
                raise Refused("copy_without_session")
        for (account, name), content in files.items():
            if name.endswith(".json"):
                try:
                    value = json.loads(content)
                except ValueError:
                    raise Refused("damaged_copy") from None
                if name == "state.json" and value.get("account") != account:
                    raise Refused("wrong_account")
        return wanted, files

    def import_state(self, data):
        spend = self.config().get("spend") is True
        wanted, files = self._read_archive(data)
        with self.exclusive(), contextlib.ExitStack() as held:
            if self.lease():
                raise Refused("holds_lease")
            for directory in wanted.values():
                directory.mkdir(parents=True, exist_ok=True, mode=0o700)
                for _, name in JOBS.values():
                    lock = held.enter_context((directory / name).open("a"))
                    os.chmod(directory / name, 0o600)
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        raise Refused("still_running") from None
            kept = []
            for (account, name), content in files.items():
                target = wanted[account] / name
                if spend and name in SPEND_FILES and target.exists():
                    kept.append(f"{account}/{name}")
                    continue
                write_private(target, content)
            write_private(self.home / "copy.json", json.dumps(
                {"at": self.wall(), "files": len(files) - len(kept), "kept": len(kept)}).encode())
        return self.status()

    # ---- the service --------------------------------------------------------
    def _start(self, key, script, account, directory, config):
        libc = ctypes.CDLL(None)
        parent = os.getpid()

        def die_with_guard():
            libc.prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
            if os.getppid() != parent:
                os._exit(1)

        environment = {**os.environ, "ALIENWARE_DEVICE": config["device"], "PYTHONUNBUFFERED": "1",
                       "ALIENWARE_SPEND": "1" if config.get("spend") is True else "0"}
        process = subprocess.Popen(
            [sys.executable, str(self.base / script), "--account", account, "--directory", str(directory)],
            cwd=self.base, env=environment, stdin=subprocess.DEVNULL, start_new_session=True,
            preexec_fn=die_with_guard)
        self.children[key] = {"process": process, "started": self.clock()}
        print(f"guard: started {key} pid {process.pid}", flush=True)

    def _stop(self, keys, why):
        rows = {key: self.children[key]["process"] for key in keys}
        for number in (signal.SIGTERM, signal.SIGKILL):
            for process in rows.values():
                # The whole group: a video decoder belongs to its worker.
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, number)
            deadline = self.clock() + STOP_SECONDS
            for process in rows.values():
                with contextlib.suppress(subprocess.TimeoutExpired):
                    process.wait(timeout=max(0.1, deadline - self.clock()))
        for key in rows:
            del self.children[key]
        if rows:
            print(f"guard: stopped {len(rows)} job(s): {why}", flush=True)

    def pass_once(self):
        try:
            config, lease = self.config(), self.lease()
        except (Refused, OSError, KeyError, TypeError):
            config, lease = None, None
        wanted = {}
        if lease:
            for row in config["accounts"]:
                for job, (script, _) in JOBS.items():
                    wanted[f"{row['account']}:{job}"] = (script, row["account"], self.base / row["directory"])
        self._stop([key for key in self.children if key not in wanted], "no permission to run")
        for key, (script, account, directory) in wanted.items():
            child = self.children.get(key)
            if child and child["process"].poll() is None:
                continue
            if child:
                if self.clock() - child["started"] < RESTART_SECONDS:
                    continue
                print(f"guard: {key} ended with code {child['process'].returncode}", flush=True)
            self._start(key, script, account, directory, config)
        write_private(self.home / "heartbeat.json", json.dumps({"at": self.clock(), "bootId": self.boot()}).encode())

    def run(self):
        with (self.home / "service.lock").open("w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                sys.exit("guard: already running")

            def leave(*_):
                raise SystemExit(0)

            signal.signal(signal.SIGTERM, leave)
            signal.signal(signal.SIGINT, leave)
            print("guard: ready, waiting for permission from the server", flush=True)
            try:
                while True:
                    try:
                        self.pass_once()
                    except OSError as error:
                        print(f"guard: pass failed ({type(error).__name__})", flush=True)
                    self.pause(LOOP_SECONDS)
            finally:
                self._stop(list(self.children), "guard is closing")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description="Alienware jobs, run only with the server's permission")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("run", "status", "export", "import"):
        commands.add_parser(name)
    grant = commands.add_parser("grant")
    grant.add_argument("--epoch", type=int, required=True)
    grant.add_argument("--ttl", type=int, required=True)
    grant.add_argument("--sent", type=float, required=True)
    commands.add_parser("revoke").add_argument("--epoch", type=int, required=True)
    args = parser.parse_args()
    guard = Guard()
    if args.command == "run":
        return guard.run()
    try:
        if args.command == "export":
            data = guard.export_state()
            sys.stdout.buffer.write(data)
            return None
        # Only here: a grant or a revoke must not wait for the battery tool.
        answer = {"status": lambda: {**guard.status(), "battery": guard.battery()},
                  "grant": lambda: guard.grant(args.epoch, args.ttl, args.sent),
                  "revoke": lambda: guard.revoke(args.epoch),
                  "import": lambda: guard.import_state(sys.stdin.buffer.read(MAX_STATE_BYTES))}[args.command]()
    except Refused as refusal:
        answer = {"ok": False, "error": str(refusal)}
    print(json.dumps(answer))
    return None if answer["ok"] else 3


if __name__ == "__main__":
    sys.exit(main())
