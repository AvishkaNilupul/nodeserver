#!/usr/bin/env python3
"""Run the saved-session TikTok worker in Termux, without an emulator."""
import argparse
import base64
import fcntl
import gzip
import hashlib
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import resource
import signal
import sys
import subprocess
import threading
import time
import uuid
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from api_client import ApiClient, CurlSession, FarmError, DETAIL, POLL, ENTER, CLAIM, public_query
from api_control import Control, LeaseLost, process
from native_socket import NativeSocketProbe, proto_fields, frame_summary
from reward_metadata import read as read_reward_metadata


PROCESS_STARTED = time.monotonic()
PROCESS_INSTANCE = uuid.uuid4().hex
PROCESS_SLOTS = 1


def peak_rss_kib():
    """Darwin reports ru_maxrss in bytes; Linux/Android report KiB."""
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(peak // 1024 if sys.platform == "darwin" else peak)


def host_role():
    """The backup computer only works while the server says the main one is away."""
    return 'backup' if os.environ.get('TIKTOK_HOST_ROLE') == 'backup' else 'main'


def api_route():
    return "mac" if sys.platform == "darwin" else "phone"


def runtime_snapshot():
    peak = peak_rss_kib()
    try:
        status = Path('/proc/self/status').read_text()
        rss = int(re.search(r'^VmRSS:\s+(\d+)', status, re.M)[1])
    except (OSError, TypeError, ValueError):
        rss = peak
    return {'kind': 'android-api', 'instance': PROCESS_INSTANCE,
            'uptimeSeconds': int(time.monotonic() - PROCESS_STARTED),
            'rssKiB': rss, 'peakRssKiB': peak, 'slots': PROCESS_SLOTS,
            'supervised': os.environ.get('TIKTOK_SUPERVISED') == '1'}


def load_config(state):
    for name in ('session.enc', 'session.key'):
        if (state / name).stat().st_mode & 0o077:
            raise ValueError('Session files must be private')
    result = subprocess.run(['node', str(Path(__file__).with_name('session-config.cjs')),
                             str(state / 'session.enc'), str(state / 'session.key')],
                            capture_output=True, timeout=15, check=True)
    packet = json.loads(result.stdout)
    if not re.fullmatch(r'tiktok-[0-9]{2}', packet.get('account', '')):
        raise ValueError('Invalid account slot')
    return packet


def unpack(value):
    return value['host'], [tuple(row) for row in value['headers']], base64.b64decode(value['body'], validate=True)


def build_entry(seed, seed_room, seed_anchor, job):
    host, headers, raw = seed
    compressed = raw.startswith(b'\x1f\x8b')
    body = gzip.decompress(raw) if compressed else raw
    fields = parse_qsl(body.decode(), keep_blank_values=True)
    if not fields:
        raise FarmError('worker-error')
    sub = {'room_id': job['room'], 'room_id_str': job['room'],
           'anchor_id': job['anchor'], 'anchor_id_str': job['anchor']}
    updated = urlencode([(key, sub.get(key, job['room'] if value == seed_room else
                         job['anchor'] if seed_anchor not in ('', '0') and value == seed_anchor else value))
                         for key, value in fields]).encode()
    payload = gzip.compress(updated, mtime=0) if compressed else updated
    result = []
    for key, value in headers:
        if key == 'content-length':
            continue
        if key == 'x-ss-stub':
            if value.lower() == hashlib.md5(body).hexdigest():
                value = hashlib.md5(updated).hexdigest().upper()
            elif value.lower() == hashlib.md5(raw).hexdigest():
                value = hashlib.md5(payload).hexdigest().upper()
            else:
                continue
        if key == ':path':
            path = urlsplit(value)
            query = '&'.join(part if part.partition('=')[0] not in sub else
                             part.partition('=')[0]+'='+sub[part.partition('=')[0]] for part in path.query.split('&'))
            value = urlunsplit(path._replace(query=query))
        result.append((key, value))
    return host, result, payload


def entry_matches(raw, expected):
    if raw.startswith(b'\x1f\x8b'):
        raw = gzip.decompress(raw)
    try:
        value = json.loads(raw)
        data = value.get('data') or {}
        room = data.get('room') or data
        return value.get('status_code') == 0 and str(room.get('id_str') or room.get('id')) == expected
    except (ValueError, AttributeError, TypeError):
        pass
    try:
        outer = next(value for key, kind, value in proto_fields(raw) if key == 2 and kind == 2)
        room = next(value for key, kind, value in proto_fields(outer) if key == 1 and kind == 2)
        fields = proto_fields(room)
        ids = {key: str(value) if kind == 0 else value.decode('ascii', 'ignore')
               for key, kind, value in fields if key in (1, 2)}
        return ids.get(1) == expected and ids.get(2) == expected
    except (ValueError, StopIteration, AttributeError):
        return False


def build_claim(read, job):
    host, headers, _ = read
    fields = dict(headers)
    ids = public_query(fields)
    if ids != {'room_id': job['room'], 'drops_id': job['campaign'], 'anchor_id': job['anchor']}:
        raise FarmError('worker-error')
    query = '&'.join(part for part in urlsplit(fields[':path']).query.split('&')
                     if part.partition('=')[0] not in {'drops_id', 'room_id', 'anchor_id', 'user_type'})
    form = urlencode({**ids, 'task_id': job['task'], 'input': '{}'}).encode()
    headers = [(key, value) for key, value in headers
               if key not in {':path', ':method', 'content-type', 'content-length', 'x-ss-stub'}]
    headers.extend([(':path', CLAIM+'?'+query), (':method', 'POST'),
                    ('content-type', 'application/x-www-form-urlencoded; charset=UTF-8')])
    return host, headers, form


class Worker:
    def __init__(self, packet, state, stopping):
        self.packet, self.state, self.stopping = packet, state, stopping
        self.api = ApiClient()
        self.seed = unpack(packet['seed'])
        history = state / 'known-rooms.json'
        self.known_rooms = json.loads(history.read_text()) if history.exists() else {}
        if (not isinstance(self.known_rooms, dict) or len(self.known_rooms) > 100
                or any(not re.fullmatch(r'[0-9]{1,22}', campaign)
                       or not isinstance(room, dict)
                       or any(not re.fullmatch(r'[0-9]{1,22}', room.get(key) or '') for key in ('room', 'anchor'))
                       for campaign, room in self.known_rooms.items())):
            raise ValueError('Invalid known-room history')
        self.handshakes = []
        for source in packet['wire']:
            row = {**source, 'frames': [base64.b64decode(value, validate=True) for value in source['frames']]}
            if any(frame_summary(frame) == 'im_enter_room' for frame in row['frames']):
                self.handshakes.append(row)
        if not self.handshakes:
            raise ValueError('Native session is incomplete')

    def status(self, phase, **fields):
        value = {'phase': phase, 'account': self.packet['account'], 'pid': os.getpid(),
                 'updatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                 'maxRssKiB': peak_rss_kib(), **fields}
        temporary = self.state / 'status.tmp'
        temporary.write_text(json.dumps(value))
        temporary.replace(self.state / 'status.json')
        if phase not in ('idle', 'standby'):
            logging.info(json.dumps(value))

    def catalog(self):
        self.status('scanning')
        deadline = time.monotonic() + 170
        result = self.api.catalog_from_entry(self.seed, include_upcoming=True, deadline=deadline)
        seen = {(event['campaign'], event['task']) for event in result['events']}
        # Completed countdowns can remain claimable after the final live room ends.
        # Historical rooms are used only to recover finished tasks, never to start watches.
        for campaign in result['campaigns']:
            if time.monotonic() >= deadline:
                result['partial'] = True
                break
            known = self.known_rooms.get(campaign['campaign'])
            if not known:
                continue
            read = self.api.get_from_entry(self.seed, DETAIL, drops_id=campaign['campaign'],
                                            room_id=known['room'], anchor_id=known['anchor'], user_type=0)
            response = self.api.mac(CurlSession(), read, include_payload=True, json_format=True)
            if response.get('business') != 0:
                result['partial'] = True
                continue
            data = response['_payload'].get('data') or {}
            if data.get('can_join') is False:
                continue
            for task in data.get('tasks') or (data.get('detail') or {}).get('tasks') or []:
                task_id = str(task.get('id') or '')
                duration = task.get('view_duration')
                if (task.get('type') != 5 or task.get('user_status') != 3
                        or (task.get('gift') or {}).get('need_auth')
                        or type(duration) is not int or not 1 <= duration <= 3600
                        or not re.fullmatch(r'[0-9]{1,22}', task_id)
                        or (campaign['campaign'], task_id) in seen):
                    continue
                result['events'].append({'campaign': campaign['campaign'], 'name': campaign['name'],
                                         **known, 'task': task_id, 'duration': duration,
                                         'remaining': 0, 'endsAt': campaign.get('endsAt')})
                seen.add((campaign['campaign'], task_id))
                campaign['status'] = 'eligible'
        result['partial'] |= len(result['events']) > 100
        result['events'] = sorted(result['events'], key=lambda event: event['remaining'])[:100]
        return result

    def remember(self, job):
        self.known_rooms.pop(job['campaign'], None)
        self.known_rooms[job['campaign']] = {'room': job['room'], 'anchor': job['anchor']}
        self.known_rooms = dict(list(self.known_rooms.items())[-100:])
        temporary = self.state / 'known-rooms.tmp'
        temporary.write_text(json.dumps(self.known_rooms))
        temporary.replace(self.state / 'known-rooms.json')

    def run(self, _device, job, update, preserve):
        if job.get('account') != self.packet['account']:
            raise FarmError('worker-error')
        if not all(re.fullmatch(r'[0-9]{1,22}', job.get(key) or '')
                   for key in ('campaign', 'room', 'anchor', 'task')):
            raise FarmError('worker-error')
        client = CurlSession()
        read = self.api.get_from_entry(self.seed, DETAIL, drops_id=job['campaign'],
                                      room_id=job['room'], anchor_id=job['anchor'], user_type=0)
        poll = self.api.get_from_entry(read, POLL, drops_id=job['campaign'],
                                      room_id=job['room'], anchor_id=job['anchor'])
        task = self.api.read_task(client, read, job)
        duration = task.get('view_duration')
        if type(duration) is not int or not 1 <= duration <= 3600 or task.get('user_status') not in (1, 3):
            raise FarmError('ineligible')
        self.remember(job)
        seconds = min(duration, max(0, int(task.get('countdown_passed') or 0)))
        update('watching', seconds)
        self.status('watching', run=job['id'], seconds=seconds, duration=duration, initialSeconds=seconds)
        socket = None
        try:
            if task['user_status'] == 1:
                entry = build_entry(self.seed, self.packet['seedRoom'], self.packet['seedAnchor'], job)
                response = self.api.mac(client, entry, refresh=False, unsigned=False,
                                        json_format=False, include_payload=True)
                if response.get('http') != 200 or not entry_matches(response.get('_raw', b''), job['room']):
                    raise FarmError('room-ended')
                socket = NativeSocketProbe(self.handshakes[0], job['room'])
                socket.start()
                started = changed = time.monotonic()
                deadline = started + max(0, duration-seconds) + 120
                reconnects = 0
                while task.get('user_status') == 1:
                    if self.stopping.wait(12):
                        raise FarmError('worker-error')
                    task = self.api.read_task(client, poll, job)
                    current = min(duration, max(0, int(task.get('countdown_passed') or 0)))
                    if current > seconds:
                        changed = time.monotonic()
                    seconds = current
                    update('watching', seconds)
                    self.status('watching', run=job['id'], seconds=seconds, duration=duration,
                                socketOpen=socket.info.get('opened'), socketError=socket.info.get('error'),
                                roomConfirmed=job['room'] in socket.info.get('observedRooms', []))
                    if task.get('user_status') == 3:
                        break
                    if time.monotonic() >= deadline or time.monotonic()-changed >= 120:
                        raise FarmError('room-ended')
                    if socket.info.get('error'):
                        if reconnects >= 2:
                            raise FarmError('room-ended')
                        socket.close()
                        socket = NativeSocketProbe(self.handshakes[0], job['room'])
                        socket.start()
                        reconnects += 1
            if task.get('user_status') != 3:
                raise FarmError('ineligible')
            claim = build_claim(read, job)
            update('claiming', seconds)
            self.status('claiming', run=job['id'], seconds=seconds)
            result = self.api.mac(client, claim, include_payload=True, json_format=True)
            code = (result.get('_payload', {}).get('data') or {}).get('cdkey')
            if not isinstance(code, str) or not re.fullmatch(r'[\x21-\x7e]{1,512}', code):
                raise FarmError('claim-uncertain')
            return preserve(code)
        finally:
            if socket:
                socket.close()


def run_loop(worker, stopping):
    packet, state = worker.packet, worker.state
    role = host_role()
    # Its own address: a server that cannot tell the two computers apart answers
    # 404 there and never hands the same login to both.
    poll_route = 'backup-poll' if role == 'backup' else 'poll'
    # The backup is a laptop too: ask less often while there is nothing to do.
    idle_wait = 15 if role == 'backup' else 6
    control = Control(packet['server'], packet['workerKey'], runtime=runtime_snapshot, host=role)
    pending = state / 'pending-result.json'
    failures = 0
    try:
        while not stopping.is_set():
            try:
                if pending.exists():
                    if control.post('update', json.loads(pending.read_text())).get('ok') is not True:
                        raise OSError('Result storage is not acknowledged')
                    pending.unlink()
                reply = control.post(poll_route, {'account': packet['account'], 'scanCapable': True, 'stockCapable': True, 'apiRoute': api_route()})
                if job := reply.get('job'):
                    if job.get('account') != packet['account']:
                        raise ValueError('Account mismatch')
                    process(control, job, worker.run, None, pending)
                    worker.status('job-reported', run=job['id'])
                elif scan := reply.get('scan'):
                    result = {'account': packet['account'], 'id': scan['id'], 'events': [], 'apiRoute': api_route()}
                    try:
                        result.update(worker.catalog())
                    except (OSError, ValueError, FarmError) as error:
                        result['error'] = 'session-required' if getattr(error, 'phase', '') == 'session-required' else 'scan-failed'
                        worker.status(result['error'])
                    control.post('catalog', result)
                elif stock := reply.get('stock'):
                    if stock.get('account') != packet['account']:
                        raise ValueError('Account mismatch')
                    payload = {'id': stock['id'], 'account': packet['account'], 'codeHash': stock['codeHash']}
                    try:
                        payload['reward'] = read_reward_metadata(worker.api, worker.seed, stock)
                    except (OSError, ValueError, FarmError):
                        payload['error'] = 'Reward details could not be verified'
                    control.post('stock', payload)
                    worker.status('idle')
                else:
                    worker.status('standby' if reply.get('standby') else 'idle')
                failures = 0
                # A backup standing by asks once a minute; the main computer keeps
                # asking so the server can see it is steadily awake again.
                stopping.wait(60 if role == 'backup' and reply.get('standby') else idle_wait)
            except (OSError, ValueError, LeaseLost) as error:
                failures += 1
                worker.status('storage-pending' if pending.exists() else 'control-unavailable', error=type(error).__name__)
                stopping.wait(min(60, 5*failures))
    finally:
        worker.status('stopped')


def prepare_state(state):
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    if state.stat().st_mode & 0o077:
        raise ValueError('State directory must be private')


def account_loop(state, stopping, startup_lock):
    # Each slot keeps its own lock, credentials, room history and durable outbox.
    # A broken/expired slot cannot take down another account's live watch.
    prepare_state(state)
    with (state / 'worker.lock').open('a') as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while not stopping.is_set():
            try:
                # Node decryptors run one at a time to bound startup memory.
                with startup_lock:
                    packet = load_config(state)
                    if packet['account'] != state.name:
                        raise ValueError('Account directory mismatch')
                    worker = Worker(packet, state, stopping)
                (state / 'worker.pid').write_text(str(os.getpid()))
                run_loop(worker, stopping)
            except Exception as error:
                value = {'phase': 'account-error', 'account': state.name, 'pid': os.getpid(),
                         'updatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                         'error': type(error).__name__}
                temporary = state / 'status.tmp'
                temporary.write_text(json.dumps(value))
                temporary.replace(state / 'status.json')
                logging.error(json.dumps(value))
                stopping.wait(30)


def enrollment_loop(root, stopping, startup_lock):
    from api_enrollment import run as enroll
    while not stopping.is_set():
        template = None
        for state in sorted(root.iterdir()):
            if not state.is_dir() or not re.fullmatch(r'tiktok-[0-9]{2}', state.name):
                continue
            try:
                with startup_lock:
                    template = load_config(state)
                if template.get('account') == state.name and template.get('server') and template.get('workerKey'):
                    break
            except Exception:
                template = None
        if not template:
            stopping.wait(30)
            continue

        def verify(packet, state):
            worker = Worker(packet, state, stopping)
            worker.catalog()

        try:
            enroll(root, stopping, template, Control(template['server'], template['workerKey']), verify)
        except Exception:
            # Enrollment must never take existing account workers down.
            logging.warning('Enrollment service unavailable')
            stopping.wait(30)


def run_fleet(root, stopping):
    global PROCESS_SLOTS
    prepare_state(root)
    states = sorted(path for path in root.iterdir()
                    if path.is_dir() and re.fullmatch(r"tiktok-[0-9]{2}", path.name))
    if not states:
        raise ValueError("No enrolled accounts")
    PROCESS_SLOTS = len(states)
    with (root / 'fleet.lock').open('a') as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        startup_lock = threading.Lock()
        # New accounts are installed on the main computer and copied from there.
        enrollment = None
        if host_role() == 'main':
            enrollment = threading.Thread(target=enrollment_loop,
                args=(root, stopping, startup_lock), name='enrollment')
            enrollment.start()
        threads = {}
        try:
            while not stopping.is_set():
                for state in sorted(root.iterdir()):
                    if not state.is_dir() or not re.fullmatch(r'tiktok-[0-9]{2}', state.name):
                        continue
                    if (state / 'enrollment.json').exists() and not (state / 'activated.json').exists():
                        continue
                    if state.name not in threads:
                        thread = threading.Thread(target=account_loop, args=(state, stopping, startup_lock), name=state.name)
                        threads[state.name] = thread
                        PROCESS_SLOTS = len(threads)
                        thread.start()
                PROCESS_SLOTS = len(threads)
                value = {'pid': os.getpid(), 'accounts': [name for name, thread in threads.items() if thread.is_alive()],
                         'updatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                         'maxRssKiB': peak_rss_kib()}
                temporary = root / 'status.tmp'
                temporary.write_text(json.dumps(value))
                temporary.replace(root / 'status.json')
                if not stopping.is_set() and threads and not any(thread.is_alive() for thread in threads.values()):
                    raise RuntimeError("All account workers exited")
                stopping.wait(6)
        finally:
            stopping.set()
            for thread in [*threads.values(), *([enrollment] if enrollment else [])]:
                thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--state', type=Path)
    target.add_argument('--fleet', type=Path)
    parser.add_argument('--scan', action='store_true')
    args = parser.parse_args()
    if args.fleet and args.scan:
        parser.error('--scan requires one --state')
    os.umask(0o077)
    root = args.fleet or args.state
    prepare_state(root)
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    handler = RotatingFileHandler(root / 'worker.log', maxBytes=2_000_000, backupCount=2)
    logging.basicConfig(level=logging.INFO, handlers=[handler])
    if args.fleet:
        run_fleet(root, stopping)
        return
    with (root / 'worker.lock').open('a') as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        worker = Worker(load_config(root), root, stopping)
        (root / 'worker.pid').write_text(str(os.getpid()))
        if args.scan:
            print(json.dumps(worker.catalog()), flush=True)
            return
        run_loop(worker, stopping)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Never print request values, session contents, codes or exception messages.
        print('TikTok worker stopped: '+type(error).__name__, flush=True)
        raise SystemExit(1)
