"""Pi-only native-browser clicks for free ARP promotional calendar rewards.

Called only by the existing lease-owned, account-locked worker. No CAPTCHA token
handling, purchases, opt-ins or browser-cookie writes to the authoritative jar.
"""
from contextlib import contextmanager
import ctypes
from datetime import datetime, timezone
import fcntl
import http.cookiejar
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import urlopen

import promo_calendar

ORIGIN = 'https://www.alienwarearena.com'
BUDGET = 180
MAX_CLAIMS = 6
TERMINAL = {'claimed_verified', 'claimed_pending_credit', 'needs_review', 'requires_interaction', 'rejected', 'solver_blocked'}


class Refused(Exception):
    pass


def stamp():
    return datetime.now(timezone.utc).isoformat()


def write_state(path, state):
    from worker import private_json
    private_json(path, state)


def read_state(path):
    if not path.exists():
        return {'version': 1, 'claims': {}}
    state = json.loads(path.read_text())
    if state.get('version') != 1 or not isinstance(state.get('claims'), dict):
        raise Refused('journal_invalid')
    return state


def calendar_id(html):
    ids = set(re.findall(r'/promotional-calendar/claim/([0-9]+)/', html))
    if len(ids) != 1:
        raise Refused('calendar_layout_changed')
    return ids.pop()


def arp_amount(day):
    match = re.fullmatch(r'([1-9][0-9]{0,4}) ARP', day.get('title', ''))
    return int(match[1]) if match else None


def browser_cookies(jar):
    result = []
    for cookie in jar:
        if cookie.is_expired() or cookie.domain.lstrip('.') not in ('alienwarearena.com', 'www.alienwarearena.com'):
            continue
        if cookie.name not in ('PHPSESSID', 'home_site'):
            continue
        result.append({'name': cookie.name, 'value': cookie.value, 'domain': '.alienwarearena.com' if cookie.name == 'PHPSESSID' else cookie.domain,
                       'path': cookie.path, 'secure': True, 'httpOnly': cookie.has_nonstandard_attr('HttpOnly')})
    if sum(c['name'] == 'PHPSESSID' for c in result) != 1:
        raise Refused('session_cookie_ambiguous')
    return result


def reconcile(state, identity, days, balance):
    """Server-claimed rewards are never clicked again, even while credit is delayed."""
    for day in days:
        key = identity + ':' + day.get('rewardId', '')
        record = state['claims'].get(key)
        if record and record.get('status') != 'claimed_verified' and day['state'] == 'claimed':
            expected = record.get('arp', 0)
            credited = balance - record.get('beforeBalance', balance)
            record['status'] = ('claimed_verified' if credited >= expected else 'claimed_pending_credit')
            record['checkedAt'] = stamp()


def eligible(state, identity, days, solve_captcha=False):
    return [d for d in days if d['state'] == 'ready' and arp_amount(d) is not None
            and re.fullmatch(r'[0-9]+', d.get('rewardId', ''))
            and (identity + ':' + d['rewardId'] not in state['claims'] or (
                solve_captcha and state['claims'][identity + ':' + d['rewardId']].get('status') == 'requires_interaction'
                and state['claims'][identity + ':' + d['rewardId']].get('requestSent') is False
                and state['claims'][identity + ':' + d['rewardId']].get('solverAttempted') is not True))]


@contextmanager
def chromium(directory, executable, headless=False):
    """Keep Chromium in the worker's group so the lease guard kills it too."""
    parent = os.getpid()

    def die_with_parent():
        if ctypes.CDLL(None).prctl(1, signal.SIGKILL) != 0:
            os._exit(1)
        if os.getppid() != parent:
            os._exit(1)

    display = None
    environment = dict(os.environ)
    try:
        if not headless:
            read_fd, write_fd = os.pipe()
            try:
                display = subprocess.Popen(
                    ['/usr/bin/Xvfb', '-displayfd', str(write_fd), '-screen', '0', '1280x800x24', '-nolisten', 'tcp'],
                    pass_fds=(write_fd,), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, preexec_fn=die_with_parent)
                os.close(write_fd)
                write_fd = None
                if not select.select([read_fd], [], [], 10)[0]:
                    raise Refused('display_unavailable')
                number = os.read(read_fd, 32).decode().strip()
                if not number.isdigit() or os.getpgid(display.pid) != os.getpgrp():
                    raise Refused('display_unavailable')
                environment['DISPLAY'] = ':' + number
            finally:
                os.close(read_fd)
                if write_fd is not None:
                    os.close(write_fd)
        with tempfile.TemporaryDirectory(prefix='.promo-browser-', dir=directory, ignore_cleanup_errors=True) as temporary:
            with browser_process(directory, executable, temporary, environment, die_with_parent, headless) as endpoint:
                yield endpoint
    finally:
        stop_process(display)


def stop_process(process):
    if process is not None and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


@contextmanager
def browser_process(directory, executable, temporary, environment, die_with_parent, headless):
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        debug_port = reservation.getsockname()[1]
    process = subprocess.Popen(
        [executable, *(['--headless=new'] if headless else []), '--remote-debugging-address=127.0.0.1',
         '--remote-debugging-port=' + str(debug_port), '--user-data-dir=' + temporary,
         '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', 'about:blank'],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        preexec_fn=die_with_parent, env=environment)
    try:
        deadline = time.monotonic() + 20
        endpoint = 'http://127.0.0.1:' + str(debug_port)
        while True:
            if process.poll() is not None or time.monotonic() > deadline:
                raise Refused('browser_unavailable')
            try:
                with urlopen(endpoint + '/json/version', timeout=1) as response:
                    version = json.load(response)
                if not version.get('webSocketDebuggerUrl', '').startswith('ws://127.0.0.1:' + str(debug_port) + '/'):
                    raise Refused('browser_supervision_failed')
                break
            except Refused:
                raise
            except Exception:
                time.sleep(.2)
        if os.getpgid(process.pid) != os.getpgrp():
            raise Refused('browser_supervision_failed')
        yield endpoint
    finally:
        stop_process(process)


def native_snapshot(page, account):
    from worker import parse_account
    if urlsplit(page.url).netloc != 'www.alienwarearena.com':
        raise Refused('unexpected_browser_origin')
    html = page.content()
    parsed = parse_account(html, account)
    return html, parsed, promo_calendar.describe(html)['days']


def claim_button(page, reward):
    selector = '.promotional-calendar__day-claim[data-id="' + reward + '"]'
    buttons = page.locator(selector)
    for button in buttons.all():
        if button.is_visible() and button.is_enabled():
            return button
    # The ordinary icon opens the site's own modal (no synthetic callback).
    for icon in page.locator('.nav-item-promo').all():
        if icon.is_visible():
            icon.click(timeout=5000)
            for button in buttons.all():
                if button.is_visible() and button.is_enabled():
                    return button
            break
    raise Refused('native_button_unavailable')


def visible_challenge(page):
    for frame in page.locator('iframe').all():
        if 'hcaptcha' not in (frame.get_attribute('src') or ''):
            continue
        box = frame.bounding_box()
        if box and box['width'] > 100 and box['height'] > 100 and box['x'] >= 0 and box['y'] >= 0:
            return True
    return False


def browser_run(directory, jar, account, config, state, path, solve=None):
    from playwright.sync_api import sync_playwright, TimeoutError as BrowserTimeout
    from promo_captcha import SolverError
    started = time.monotonic()
    def remaining(cap):
        value = min(cap, int((BUDGET - (time.monotonic() - started)) * 1000))
        if value < 1000:
            raise Refused('browser_budget_reached')
        return value
    result = {'status': 'checked', 'claimed': [], 'arpCredited': 0}
    with chromium(directory, config['browser']) as endpoint, sync_playwright() as playwright:
        browser = playwright.chromium.connect_over_cdp(endpoint, timeout=remaining(15000))
        context = browser.new_context(accept_downloads=False)
        try:
            context.add_cookies(browser_cookies(jar))
            page = context.new_page()
            page.set_default_timeout(10000)
            result['browserAutomationFlag'] = page.evaluate('navigator.webdriver')
            page.goto(ORIGIN + '/control-center', wait_until='load', timeout=remaining(45000))
            html, before, days = native_snapshot(page, account)
            identity = calendar_id(html)
            reconcile(state, identity, days, before['redeemableArp'])
            write_state(path, state)
            for unused in range(MAX_CLAIMS):
                if time.monotonic() - started > BUDGET - 50:
                    result['status'] = 'budget_reached'
                    break
                html, before, days = native_snapshot(page, account)
                if calendar_id(html) != identity:
                    raise Refused('calendar_changed')
                available = eligible(state, identity, days, solve_captcha=solve is not None)
                if not available:
                    break
                day = available[0]
                button = claim_button(page, day['rewardId'])
                record = {'status': 'submitting', 'at': stamp(), 'arp': arp_amount(day),
                          'beforeBalance': before['redeemableArp'], 'rewardId': day['rewardId'], 'requestSent': False, 'solverAttempted': solve is not None}
                key = identity + ':' + day['rewardId']
                previous = state['claims'].get(key)
                if previous is not None:
                    record['previousAttempts'] = previous.get('previousAttempts', []) + [{k:v for k,v in previous.items() if k != 'previousAttempts'}]
                state['claims'][key] = record
                write_state(path, state)
                endpoint_path = '/promotional-calendar/claim/' + identity + '/' + day['rewardId']
                def observed(request):
                    if urlsplit(request.url).netloc == 'www.alienwarearena.com' and urlsplit(request.url).path == endpoint_path:
                        record['requestSent'] = True
                        record['requestMethod'] = request.method
                        try:
                            token = json.loads(request.post_data or '{}').get('token')
                            record['tokenType'] = type(token).__name__
                            record['tokenLength'] = len(token) if isinstance(token, str) else 0
                        except Exception:
                            record['tokenUnreadable'] = True
                        write_state(path, state)
                def received(response):
                    if urlsplit(response.url).netloc == 'www.alienwarearena.com' and urlsplit(response.url).path == endpoint_path:
                        info = {'httpStatus': response.status}
                        try:
                            value = response.json()
                            info['success'] = value.get('success') is True
                            error_text = str(value.get('errors', value.get('error', ''))).lower()
                            info['captchaRejected'] = 'captcha' in error_text
                            info['alreadyClaimed'] = 'already' in error_text
                        except Exception:
                            info['responseUnreadable'] = True
                        record['nativeResponse'] = info
                        write_state(path, state)
                page.on('request', observed)
                page.on('response', received)
                try:
                    with page.expect_response(lambda r: urlsplit(r.url).netloc == 'www.alienwarearena.com'
                                              and urlsplit(r.url).path == endpoint_path, timeout=remaining(160000 if solve else 40000)) as response:
                        button.click(timeout=10000)
                        if solve is not None:
                            try:
                                result['captcha'] = solve(page, lambda: record['requestSent'], started + BUDGET)
                            except (BrowserTimeout, SolverError):
                                # Widget teardown can race its final native click. Once a
                                # claim left the browser, wait for the site acknowledgement.
                                if not record['requestSent']:
                                    raise
                                result['captcha'] = {'status': 'submitted_waiting_native_result'}
                    acknowledged = response.value.json().get('success') is True
                except SolverError as error:
                    record['status'] = result['status'] = 'needs_review' if record['requestSent'] else 'solver_blocked'
                    record['error'] = result['error'] = str(error)
                    write_state(path, state)
                    break
                except BrowserTimeout:
                    record['status'] = 'requires_interaction' if visible_challenge(page) else 'needs_review'
                    write_state(path, state)
                    result['status'] = record['status']
                    break
                finally:
                    page.remove_listener('request', observed)
                    page.remove_listener('response', received)
                if not acknowledged:
                    record['status'] = result['status'] = 'rejected'
                    write_state(path, state)
                    break
                page.reload(wait_until='load', timeout=remaining(45000))
                html, after, updated = native_snapshot(page, account)
                reconcile(state, identity, updated, after['redeemableArp'])
                if record['status'] == 'claimed_verified':
                    result['claimed'].append({'rewardId': day['rewardId'], 'arp': record['arp']})
                    result['arpCredited'] += record['arp']
                else:
                    # A success response alone never counts as verified credit.
                    record['status'] = ('claimed_pending_credit' if record['status'] == 'claimed_pending_credit'
                                        else 'needs_review')
                    result['status'] = record['status']
                write_state(path, state)
                if record['status'] != 'claimed_verified':
                    break
            if result['claimed'] and result['status'] == 'checked':
                result['status'] = 'claimed_verified'
            if result['status'] == 'checked':
                pending = [r['status'] for k, r in state['claims'].items()
                           if k.startswith(identity + ':') and r['status'] != 'claimed_verified']
                if pending:
                    result['status'] = pending[0] if pending[0] in TERMINAL else 'needs_review'
            return result
        finally:
            context.close()
            browser.close()


def run(directory, jar, account, html):
    """Unsupported devices/configs leave the established collector fully functional."""
    result = {'status': 'disabled', 'claimed': [], 'arpCredited': 0}
    config_path = directory / 'promo-claims.json'
    if os.environ.get('ALIENWARE_DEVICE', '').lower() != 'pi' or not config_path.exists():
        return result
    try:
        config = json.loads(config_path.read_text())
        if config.get('enabled') is not True:
            return result
        if config.get('account') != account:
            raise Refused('policy_identity_mismatch')
        executable = config.get('browser')
        if not isinstance(executable, str) or not executable.startswith('/') or not os.access(executable, os.X_OK):
            raise Refused('browser_unavailable')
        from worker import parse_account
        before = parse_account(html, account)
        calendar = promo_calendar.describe(html)
        if calendar['status'] == 'not_running':
            return {**result, 'status': 'not_running'}
        identity = calendar_id(html)
        path = directory / 'promo-claims-state.json'
        state = read_state(path)
        if state.get('account', account) != account:
            raise Refused('journal_identity_mismatch')
        state['account'] = account
        reconcile(state, identity, calendar['days'], before['redeemableArp'])
        write_state(path, state)
        if not eligible(state, identity, calendar['days'], solve_captcha=config.get('solveCaptcha') is True):
            ready = [d for d in calendar['days'] if d['state'] == 'ready']
            blocked = [state['claims'].get(identity + ':' + d.get('rewardId', ''), {}).get('status') for d in ready]
            status = next((s for s in blocked if s in TERMINAL), 'attention_required') if ready else 'checked'
            return {**result, 'status': status}
        # Shared by the two Pi account workers, with no additional daemon.
        with (Path(__file__).resolve().parent / 'promo-browser.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {**result, 'status': 'browser_busy'}
            solve = None
            if config.get('solveCaptcha') is True:
                from promo_captcha import solve_native
                base = Path(__file__).resolve().parent
                solve = lambda page, submitted, deadline: solve_native(page, base, account, submitted, deadline)
            return browser_run(directory, jar, account, config, state, path, solve=solve)
    except Exception as error:
        code = str(error) if isinstance(error, Refused) else 'browser_or_storage_error'
        # Never include network exceptions, HTML, CAPTCHA tokens or cookies.
        return {**result, 'status': 'attention_required', 'error': code}
