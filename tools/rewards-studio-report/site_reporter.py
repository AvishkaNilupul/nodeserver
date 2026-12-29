"""Publish bounded progress metadata; never read or transmit the session vault."""
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener
from freebie_scan import clean_offers

ROOT = Path(os.environ.get('REWARDS_STUDIO_DATA', Path.home()/'.local/share/rewards-studio'))
STREAKS = ('Bing Search Streak', 'Daily Set Streak', 'Bing App Streak')
STATUSES = {'waiting_for_session', 'idle', 'checking', 'checked', 'running', 'completed', 'needs_attention'}

def number(value, limit=10**9):
    return value if type(value) is int and 0 <= value <= limit else None

def date(value):
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return parsed.astimezone(timezone.utc).isoformat() if parsed.tzinfo else None
    except ValueError:
        return None

def read(path, default):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default

def build_report(config, settings, state, session, history, power, next_after, when=None, offers=None):
    observed = state.get('observed') or {}
    dashboard, earn, nitro = [observed.get(key) or {} for key in ('dashboard', 'earn', 'nitro')]
    streaks = {}
    for name in STREAKS:
        item = (earn.get('streaks') or {}).get(name)
        streaks[name] = {key: number(item.get(key), 10000 if key.startswith('today') else 366)
                         for key in ('days', 'target', 'todayDone', 'todayTarget')} if isinstance(item, dict) else None
    runner = {key: date(state.get(key)) for key in ('lastStartedAt', 'lastCheckedAt', 'lastAttemptAt', 'lastSearchAt')}
    runner.update(enabled=settings.get('enabled') is True, hour=number(settings.get('hour'), 23) or 0,
                  timezone='Asia/Tokyo', status=state.get('status') if state.get('status') in STATUSES else 'waiting_for_session',
                  nextRunAfter=date(next_after), needsSession=state.get('needsSession') is True, needsBingSession=state.get('needsBingSession') is True)
    rows = []
    for item in history[-14:]:
        values = item.get('observed') or {}
        s = (values.get('earn') or {}).get('streaks') or {}
        rows.append({'status': item.get('status') if item.get('status') in STATUSES else 'needs_attention',
                     'checkedAt': date(item.get('lastCheckedAt')), 'points': number((values.get('dashboard') or {}).get('availablePoints')),
                     'bingDays': number((s.get(STREAKS[0]) or {}).get('days'), 366), 'dailySetDays': number((s.get(STREAKS[1]) or {}).get('days'), 366)})
    report = {'version': 1, 'account': config['account'], 'reportedAt': (when or datetime.now(timezone.utc)).isoformat(),
            'runner': runner, 'session': {'saved': bool(session), 'cookieCount': number((session or {}).get('cookieCount'), 250),
                'restoreVerified': (session or {}).get('restoreVerified') is True, 'refreshedAt': date((session or {}).get('refreshedAt') or (session or {}).get('capturedAt'))},
            'progress': {'level': dashboard.get('level') if dashboard.get('level') in ('Member', 'Silver', 'Gold') else None,
                'availablePoints': number(dashboard.get('availablePoints')), 'qualifyingPoints': number(dashboard.get('qualifyingPoints')),
                'levelUpCompleted': number(earn.get('levelUpCompleted'), 6), 'streaks': streaks,
                'nitro': {'months': nitro.get('months') if nitro.get('months') in (1, 3) else None,
                    'searchDays': number(nitro.get('searchDays'), 5), 'completedTasks': number(nitro.get('completedTasks'), 16), 'taskCount': number(nitro.get('taskCount'), 16)}},
            'history': rows, 'device': {'name': 'MacBook Air 1', 'powerSource': power.get('powerSource', 'unknown'), 'batteryPercent': number(power.get('batteryPercent'), 100)}}
    if isinstance(offers, dict):
        report['offers'] = {'status': offers.get('status') if offers.get('status') in ('checked', 'needs_session', 'unavailable') else 'unavailable',
                            'checkedAt': date(offers.get('checkedAt')), 'lastSuccessAt': date(offers.get('lastSuccessAt')),
                            'items': clean_offers(offers.get('items', []))}
    return report

def battery():
    result = {'powerSource': 'unknown', 'batteryPercent': None}
    try:
        text = subprocess.check_output(['/usr/bin/pmset', '-g', 'batt'], text=True, timeout=5)
        result['powerSource'] = 'battery' if 'Battery Power' in text else 'ac' if 'AC Power' in text else 'unknown'
        match = re.search(r'(\d+)%;', text)
        if match:
            result['batteryPercent'] = number(int(match[1]), 100)
    except (OSError, subprocess.SubprocessError):
        pass
    return result

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def main():
    config = read(ROOT/'site-publisher.json', None)
    if not config:
        return 0
    url = urlparse(config.get('url', ''))
    if (url.scheme != 'https' or url.hostname != 'redeemhub.lets.game' or url.path != '/api/rewards-studio/report'
        or url.username or url.password or url.query or url.fragment or url.port not in (None, 443)
        or not isinstance(config.get('secret'), str) or len(config['secret']) < 40):
        return 1
    from core import next_due, write_json
    settings, state = read(ROOT/'settings.json', {}), read(ROOT/'state.json', {})
    report = build_report(config, settings, state, read(ROOT/'session-info.json', None), read(ROOT/'history.json', []), battery(), next_due(settings, state), offers=read(ROOT/'free-offers.json', None))
    status = read(ROOT/'site-report-status.json', {})
    status['lastAttemptAt'] = datetime.now(timezone.utc).isoformat()
    try:
        request = Request(config['url'], data=json.dumps(report).encode(), headers={
            'Authorization': 'Bearer '+config['secret'], 'Content-Type': 'application/json', 'User-Agent': 'RewardsStudioReporter/1.0'}, method='POST')
        with build_opener(NoRedirect()).open(request, timeout=20) as response:
            if not 200 <= response.status < 300:
                raise ValueError('Rejected report')
            if json.loads(response.read(4096)).get('success') is not True:
                raise ValueError('Invalid acknowledgement')
        status.update(lastSuccessAt=status['lastAttemptAt'], errorCode=None)
        write_json(ROOT/'site-report-status.json', status)
        from reward_claims import sync_rewards
        try:
            sync_rewards(config)
        except Exception:
            # Codes stay encrypted on M1 until the next acknowledged upload.
            write_json(ROOT/'reward-sync-status.json', {'lastAttemptAt': status['lastAttemptAt'], 'errorCode': 'upload_pending'})
            return 1
        return 0
    except HTTPError as error:
        status['errorCode'] = 'http_'+str(error.code)
    except Exception:
        status['errorCode'] = 'report_failed'
    write_json(ROOT/'site-report-status.json', status)
    return 1

if __name__ == '__main__':
    sys.exit(main())
