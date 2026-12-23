"""Plan native Steam quests; remote Steam sessions and native ARP are separate evidence."""
from collections import Counter
from datetime import datetime, timedelta, timezone
import hashlib
from html.parser import HTMLParser
import json
import math
import re
from urllib.parse import urlencode, urlsplit
from urllib.request import Request

import opportunities
import server_sync
import worker

AGENT = 'AlienwareDailySteam/1.0'
ACTIVE = {'queued', 'connecting', 'playing', 'settling'}
SOURCE = re.compile(r'^/steam/(quests|community-event)/([a-z0-9-]+)$')


class Page(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.hidden = 0
        self.text = []
        self.links = []
        self.classes = set()
        self.options = []
        self.option = None
        self.progress = None
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ('script', 'style'):
            self.hidden += 1
        if 'disabled' not in a:
            self.classes.update(a.get('class', '').split())
        if tag == 'a' and a.get('href'):
            self.links.append(a['href'])
        if tag == 'option':
            self.option = {'value': a.get('value', ''), 'title': ''}
        if a.get('role') == 'progressbar':
            try:
                self.progress = float(a['aria-valuenow'])
            except (ValueError, KeyError):
                pass

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.hidden = max(0, self.hidden-1)
        if tag == 'option' and self.option is not None:
            self.options.append(self.option)
            self.option = None

    def handle_data(self, text):
        if self.option is not None:
            self.option['title'] += text
        if not self.hidden and text.strip():
            self.text.append(text.strip())


def parse_source(html, path):
    match = SOURCE.fullmatch(path)
    if not match:
        raise ValueError('unsupported_steam_source')
    kind, slug = match.groups()
    main = re.search(r'<main\b[^>]*>(.*?)</main>', html, re.S)
    if not main:
        raise ValueError('steam_source_markup_changed')
    page = Page(main[1])
    text = ' '.join(page.text)
    complete = bool(re.search(r'You have completed this quest\.', text, re.I))
    complete = kind == 'quests' and (complete or page.progress is not None and page.progress >= 100)
    app_id = None
    enrolled = False
    for href in page.links:
        run = re.fullmatch(r'steam://run/(\d+)', href)
        store = re.fullmatch(r'https://store\.steampowered\.com/app/(\d+)/?', href)
        if run:
            app_id = int(run[1])
            enrolled = True
        elif store and app_id is None:
            app_id = int(store[1])
    if app_id is None:
        image = re.search(r'https://cdn\.(?:cloudflare\.)?steamstatic\.com/steam/apps/(\d+)/header\.jpg', main[1])
        if image:
            app_id = int(image[1])
    title = re.search(r'<h[1-6][^>]*\bid="quest-title"[^>]*>(.*?)</h[1-6]>', main[1], re.S)
    name = ' '.join(Page(title[1]).text) if title else slug.replace('-', ' ').title()
    raw = html.replace('\\/', '/')
    prefix = '/ajax/user/steam/' + kind + '/'
    actions = {action: prefix + action + '/' + slug for action in
               ('start', 'start-select-own', 'check-owned-games', 'sync-owned-games')
               if prefix + action + '/' + slug in raw}
    reward = re.search(r'Complete this quest and you will receive\s+(\d+)\s+ARP', text, re.I)
    duration = re.search(r'play(?:\s+.*?\s+for|\s+for)\s+(\d+)\s+(hour|minute)', text, re.I)
    hours = re.search(r'Your Total Hours:\s*([\d.]+)', text, re.I)
    milestones = []
    community = re.search(r'([\d,]+)\s+of\s+[\d,]+\s+hour\(s\)', text, re.I)
    for amount, shared, personal in re.findall(
            r'(\d+)\s+ARP\s+Community:\s*([\d,]+)\s+hour\(s\).*?Personal:\s*(\d+)\s+hour\(s\)', text, re.I):
        item = {'arp': int(amount), 'sharedHours': int(shared.replace(',', '')), 'minutes': int(personal)*60}
        if item not in milestones:
            milestones.append(item)
    if kind == 'community-event':
        required = max((m['minutes'] for m in milestones), default=None)
    else:
        required = int(duration[1]) * (60 if duration[2].lower() == 'hour' else 1) if duration else None
    return {'id': kind + ':' + slug, 'kind': kind, 'slug': slug, 'path': path, 'title': name[:200],
            'appId': app_id, 'complete': complete, 'enrolled': enrolled,
            'canStart': ('btn-start-quest' if kind == 'quests' else 'enter-event-btn') in page.classes,
            'canSync': bool(page.classes & {'btn-sync-games', 'btn-check-owned-games'}),
            'progress': page.progress,
            'options': [dict(value=o['value'], title=' '.join(o['title'].split())) for o in page.options
                        if re.fullmatch(r'\d+', o['value']) and o['title'].strip()],
            'actions': actions, 'rewardArp': int(reward[1]) if reward else None, 'requiredMinutes': required,
            'personalMinutes': math.floor(float(hours[1])*60) if hours else 0,
            'sharedHours': int(community[1].replace(',', '')) if community else 0, 'milestones': milestones,
            'live': 'This event is LIVE!' in text}


CREDIT = re.compile(r'Steam\s+(Quest|Community\s+Event(?:\s+Reward)?)\s+(\d+)\s+(20\d\d-\d\d-\d\d)', re.I)
CREDIT_PART = re.compile(r'Steam\s+(Quest|Community\s+Event(?:\s+Reward)?)\s+(\d+)\s*$', re.I)


class LogGroups(HTMLParser):
    """The site's log shows one total per day and type; its parts sit in hidden detail rows."""
    def __init__(self, html):
        super().__init__()
        self.groups = []
        self.depth = 0
        self.detail = False
        self.parts = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        if tag != 'div':
            return
        if self.depth:
            self.depth += 1
            return
        classes = (dict(attrs).get('class') or '').split()
        if 'card-table-row' in classes or 'details-row-item' in classes:
            self.depth, self.detail, self.parts = 1, 'details-row-item' in classes, []

    def handle_endtag(self, tag):
        if tag != 'div' or not self.depth:
            return
        self.depth -= 1
        if self.depth:
            return
        text = ' '.join(' '.join(self.parts).split())
        if not self.detail:
            self.groups.append((text, []))
        elif self.groups:
            self.groups[-1][1].append(text)

    def handle_data(self, data):
        if self.depth:
            self.parts.append(data)


def log_rows(html):
    """One row per Steam reward. A total whose parts do not add up stays a total."""
    rows = []
    for total, details in LogGroups(html).groups:
        match = CREDIT.search(total)
        parts = [CREDIT_PART.search(text) for text in details]
        if (match and parts and all(parts) and {' '.join(p[1].lower().split()) for p in parts} == {' '.join(match[1].lower().split())}
                and sum(int(p[2]) for p in parts) == int(match[2])):
            rows += [f'Steam {p[1]} {p[2]} {match[3]}' for p in parts]
        else:
            rows.append(total)
    return rows


def clean_rows(rows):
    """Saved journals still hold the site's arrow in front of a row; compare without it."""
    result = Counter()
    for row, count in Counter(rows).items():
        match = CREDIT.search(row)
        if match:
            result[' '.join(match[0].split())] += count
    return result


def credit_rows(rows, event=False):
    return Counter({row: count for row, count in clean_rows(rows).items()
                    if (CREDIT.search(row)[1].lower() != 'quest') == event})


def eligible_event_arp(source):
    return sum(m['arp'] for m in source['milestones']
               if m['minutes'] <= source['personalMinutes'] and m['sharedHours'] <= source['sharedHours'])


class Bridge:
    def __init__(self, directory, account, open_url=server_sync.secure_open):
        config = json.loads((directory/'server-sync.json').read_text())
        endpoint = urlsplit(config['endpoint'])
        if (config.get('account') != account or endpoint.scheme != 'https' or endpoint.username or endpoint.password
                or endpoint.query or endpoint.fragment or endpoint.path != '/api/alienware/phone-sync'
                or len(config.get('secret', '')) < 40):
            raise ValueError('steam_bridge_configuration_invalid')
        self.origin = endpoint.scheme + '://' + endpoint.netloc
        self.secret, self.account, self.open_url = config['secret'], account, open_url

    def call(self, action, data=None):
        path = '/api/alienware/steam/' + action
        if data is None:
            path += '?' + urlencode({'account': self.account})
        else:
            data = json.dumps({**data, 'account': self.account}).encode()
        request = Request(self.origin + path, data=data, method='GET' if data is None else 'POST',
                          headers={'Authorization': 'Bearer ' + self.secret, 'Content-Type': 'application/json'})
        with self.open_url(request, timeout=25) as response:
            raw = response.read(2_000_001)
        if len(raw) > 2_000_000:
            raise ValueError('steam_bridge_response_too_large')
        result = json.loads(raw)
        if result.get('success') is not True or result.get('account') != self.account:
            raise ValueError('steam_bridge_identity_invalid')
        return result


class SteamQuests:
    def __init__(self, directory, opener, account, *, now=None, bridge=None, store_open=server_sync.secure_open):
        self.directory, self.opener, self.account = directory, opener, account
        self.now = now or datetime.now(timezone.utc)
        self.bridge, self.store_open = bridge, store_open
        self.path = directory/'steam-automation-state.json'
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {}
        if self.state.get('account', account) != account:
            raise ValueError('steam_journal_account_mismatch')
        self.state.update(account=account)
        self.state.setdefault('campaigns', {})
        self.state.setdefault('usedRows', {})
        self.state.setdefault('processedCommands', [])
        self.state.setdefault('syncs', {})
        self.state.setdefault('store', {})

    def save(self):
        worker.private_json(self.path, self.state)

    def get(self, path):
        html = worker.request_html(self.opener, path)
        worker.parse_account(html, self.account)
        return html

    def source(self, path):
        return parse_source(self.get(path), path)

    def native(self, source, action, value=None):
        path = source['actions'].get(action)
        if not path:
            raise ValueError('native_steam_action_unavailable')
        headers = {'User-Agent': AGENT, 'Referer': worker.ORIGIN + source['path']}
        data = None
        if action == 'start-select-own':
            if not any(o['value'] == value for o in source['options']):
                raise ValueError('invalid_native_game_selection')
            data = value.encode()
            headers['Content-Type'] = 'application/x-www-form-urlencoded'
        request = Request(worker.ORIGIN + path, data=data, headers=headers)
        with self.opener.open(request, timeout=25) as response:
            result = json.loads(response.read(100000))
        return result.get('success') is True

    def sync(self, source):
        action = 'check-owned-games' if 'check-owned-games' in source['actions'] else 'sync-owned-games'
        key = source['id'] + ':' + action
        previous = self.state['syncs'].get(key)
        if previous and (self.now-datetime.fromisoformat(previous)).total_seconds() < 3600:
            return source
        self.state['syncs'][key] = self.now.isoformat()
        self.save()
        self.native(source, action)
        return self.source(source['path'])

    def is_free(self, app_id):
        cached = self.state['store'].get(str(app_id))
        if cached and (self.now-datetime.fromisoformat(cached['at'])).total_seconds() < 86400:
            return cached['free']
        request = Request('https://store.steampowered.com/api/appdetails?' + urlencode({'appids': app_id}),
                          headers={'User-Agent': AGENT})
        try:
            with self.store_open(request, timeout=20) as response:
                result = json.loads(response.read(500000)).get(str(app_id), {})
            free = result.get('success') is True and result.get('data', {}).get('is_free') is True and result.get('data', {}).get('type') == 'game'
        except Exception:
            return None
        self.state['store'][str(app_id)] = {'at': self.now.isoformat(), 'free': free}
        self.save()
        return free

    def command(self, kind, apps, key, records=(), minutes=0, journal_kind=None):
        pending = {'key': key, 'kind': journal_kind or kind, 'commandKind': kind, 'minutes': minutes,
                   'apps': apps, 'records': list(records), 'at': self.now.isoformat()}
        self.state['pending'] = pending
        self.save()
        response = self.bridge.call('command', {'steamID': self.steam_id, 'kind': kind, 'apps': apps,
                                               'key': key, 'minutes': minutes})
        pending['id'] = response['command']['id']
        self.save()
        return response

    def reconcile_command(self, status):
        pending = self.state.get('pending')
        if not pending:
            return False
        commands = list(status.get('recent', []))
        if status.get('command'):
            commands.append({**status['command'], 'phase': status['phase'], 'result': status.get('result')})
        hit = next((c for c in commands if c.get('key') == pending['key']), None)
        if not hit:
            if status['phase'] in ACTIVE:
                return True
            # Retrying the SAME key reconciles either side of a lost response.
            response = self.bridge.call('command', {'steamID': self.steam_id,
                'kind': pending['commandKind'], 'apps': pending['apps'], 'minutes': pending['minutes'], 'key': pending['key']})
            hit = {**response['command'], 'phase': response['phase'], 'result': response.get('result')}
            if hit.get('key') != pending['key']:
                return True
        if hit.get('phase') in ACTIVE:
            return True
        if hit['id'] not in self.state['processedCommands']:
            result = hit.get('result') or {}
            before = {g['appId']: g['minutes'] for g in result.get('before', [])}
            after = {g['appId']: g['minutes'] for g in result.get('after', [])}
            if hit['phase'] == 'failed' and pending['commandKind'] == 'play':
                self.state['requireInventory'] = hit['id']
            for identity in pending['records']:
                record = self.state['campaigns'].get(identity)
                if not record:
                    continue
                app = record.get('appId')
                delta = max(0, after.get(app, 0)-before.get(app, after.get(app, 0)))
                if pending['kind'] == 'play':
                    record['playedMinutes'] = record.get('playedMinutes', 0) + delta
                    record['lastPlayedAt'] = self.now.isoformat()
                    record['status'] = 'awaiting_credit' if delta else 'playtime_unverified'
                elif pending['kind'] == 'warmup':
                    if hit['phase'] == 'completed' or result.get('startedAt'):
                        record['warmupAt'] = self.now.isoformat()
                    record['warmupMinutes'] = record.get('warmupMinutes', 0) + delta
                    if not delta and (hit['phase'] == 'completed' or result.get('startedAt')):
                        record['failedAttempts'] = max(2, record.get('failedAttempts', 0))
                if pending['kind'] == 'license' and record.get('appId') not in result.get('licensed', []):
                    record['failedAttempts'] = max(2, record.get('failedAttempts', 0))
                if hit['phase'] == 'failed':
                    if pending['commandKind'] == 'play' and app in before:
                        record['recoveryBefore'] = before[app]
                        record['recoveryApplied'] = delta if pending['kind'] == 'play' else 0
                        record['recoveryKind'] = pending['kind']
                    record['failedAttempts'] = record.get('failedAttempts', 0)+1
            if pending['commandKind'] == 'inventory' and hit['phase'] == 'failed':
                self.state['inventoryFailures'] = self.state.get('inventoryFailures', 0)+1
            if pending['commandKind'] == 'inventory' and hit['phase'] == 'completed':
                self.state['inventoryFailures'] = 0
                for record in self.state['campaigns'].values():
                    if 'recoveryBefore' not in record:
                        continue
                    app = record.get('appId')
                    if app in after and record.get('recoveryKind') == 'play':
                        recovered = max(0, after[app]-record['recoveryBefore']-record.get('recoveryApplied', 0))
                        record['playedMinutes'] = record.get('playedMinutes', 0)+recovered
                    record.pop('recoveryBefore', None)
                self.state.pop('requireInventory', None)
            self.state['processedCommands'].append(hit['id'])
            self.state['processedCommands'] = self.state['processedCommands'][-200:]
        self.state.pop('pending', None)
        self.save()
        return False

    def verify_credit(self, source, record, snapshot, rows):
        if not record.get('enrolledAt'):
            if source['complete']:
                record['status'] = 'already_complete'
            return
        if source['kind'] == 'quests' and not source['complete']:
            return
        target = source['rewardArp'] if source['kind'] == 'quests' else eligible_event_arp(source)-record.get('baselineEligibleArp', 0)
        due = (target or 0)-record.get('verifiedArp', 0)
        if due <= 0:
            return
        available = credit_rows(rows, source['kind'] != 'quests')-clean_rows(record.get('baselineRows', {}))
        used = clean_rows(self.state['usedRows'])-clean_rows(record.get('usedAtBaseline', {}))
        available -= used
        combinations = {0: []}
        for row, count in available.items():
            amount = int(re.search(r'(\d+)\s+20\d\d-', row)[1])
            if amount <= 0:
                continue
            for _ in range(min(count, 100)):
                for total, selected in list(combinations.items()):
                    if total+amount <= due and total+amount not in combinations:
                        combinations[total+amount] = selected+[row]
        chosen = combinations.get(due, [])
        total = due if chosen else 0
        earned = snapshot['lifetimeArp']-record['baselineLifetime']-record.get('verifiedArp', 0)
        if total < due or earned < total:
            record['status'] = 'credit_unverified'
            return
        self.state['usedRows'] = dict(clean_rows(self.state['usedRows'])+Counter(chosen))
        record['verifiedArp'] = record.get('verifiedArp', 0)+total
        record['verifiedAt'] = self.now.isoformat()
        record['status'] = 'completed' if source['kind'] == 'quests' else 'waiting_community'

    def run(self, control_html):
        config_path = self.directory/'steam-automation.json'
        if not config_path.exists():
            return {'status': 'disabled', 'items': []}
        config = json.loads(config_path.read_text())
        if config.get('account') != self.account:
            raise ValueError('steam_policy_account_mismatch')
        if config.get('enabled') is not True:
            return {'status': 'disabled', 'items': []}
        self.bridge = self.bridge or Bridge(self.directory, self.account)
        status = self.bridge.call('status')
        native_id = worker.js_value(control_html, 'steamId')
        self.steam_id = str(native_id)
        if self.steam_id != status['steamID']:
            return {'status': 'linked_account_mismatch', 'items': [], 'steamID': status['steamID']}
        if status.get('enabled') is not True:
            return {'status': 'paused', 'items': [], 'steamID': status['steamID']}
        busy = self.reconcile_command(status) or status['phase'] in ACTIVE
        paths = [row['path'] for row in opportunities.Sources(control_html).rows]
        paths += [row['path'] for row in opportunities.Sources(control_html).events]
        sources = []
        for path in list(dict.fromkeys(paths))[:12]:
            try:
                sources.append(self.source(path))
            except worker.VisitError:
                raise
            except Exception:
                match = SOURCE.fullmatch(path)
                sources.append({'id': match[1]+':'+match[2], 'path': path, 'title': match[2].replace('-', ' ').title(),
                                'kind': match[1], 'unavailable': True, 'appId': None})
        inventory = {g['appId']: g for g in status.get('inventory', [])}
        self.sources = sources
        snapshot = worker.parse_account(self.get('/control-center'), self.account)
        since = (self.now.date()-timedelta(days=1)).isoformat()
        until = (self.now.date()+timedelta(days=1)).isoformat()
        html = self.get('/account/arp-log?' + urlencode({'from': since, 'to': until, 'max': 100}))
        rows = log_rows(html)
        license_request = None
        warmup = []
        playable = []
        for source in sources:
            identity = source['id']
            record = self.state['campaigns'].setdefault(identity, {'status': 'found', 'playedMinutes': 0, 'verifiedArp': 0})
            if source.get('unavailable'):
                record.update(status='source_unavailable', path=source['path'], title=source['title'])
                continue
            record.update(path=source['path'], title=source['title'], rewardArp=source['rewardArp'],
                          requiredMinutes=source['requiredMinutes'], kind=source['kind'])
            if source['appId']:
                record['appId'] = source['appId']
            self.verify_credit(source, record, snapshot, rows)
            if source['complete']:
                if record.get('status') not in ('completed', 'already_complete'):
                    record['status'] = 'credit_unverified'
                continue
            if source['kind'] != 'quests' and not source['live']:
                record['status'] = 'not_live'
                continue
            if not source['appId'] and source['options']:
                # Prefer a game that also has an eligible fixed quest.
                normalize = lambda name: re.sub(r'[^a-z0-9]', '', name.casefold())
                names = {normalize(g['name']): g['appId'] for g in inventory.values() if g['licensed']}
                fixed = {s['appId'] for s in sources if s['kind'] == 'quests' and s['appId'] in inventory and inventory[s['appId']]['licensed']}
                choices = [(o, names.get(normalize(o['title']))) for o in source['options']]
                choices = [(o, app) for o, app in choices if app]
                choices.sort(key=lambda x: (x[1] not in fixed, x[1] != 730))
                if choices:
                    option, app = choices[0]
                    source['appId'] = app
                    source['selection'] = option['value']
                    record['appId'] = app
            app = source['appId']
            game = inventory.get(app)
            if record.get('failedAttempts', 0) >= 2:
                record['status'] = 'needs_review'
                continue
            if not app:
                if source['canSync']:
                    self.sync(source)
                record['status'] = 'waiting_library'
                continue
            if not game or not game['licensed']:
                free = self.is_free(app)
                record['status'] = 'free_license_pending' if free else ('store_unavailable' if free is None else 'requires_ownership')
                if free and not license_request:
                    license_request = (app, identity)
                continue
            if not source['enrolled']:
                if not source['canStart'] and source['canSync']:
                    source = self.sync(source)
                if not source['canStart'] and not source['enrolled']:
                    record['status'] = 'waiting_library'
                    if not record.get('warmupAt') and record.get('warmupMinutes', 0) < 20:
                        warmup.append(identity)
                    continue
                if source['canStart']:
                    if not record.get('enrolledAt'):
                        record.update(baselineRows=dict(credit_rows(rows, source['kind'] != 'quests')),
                                      usedAtBaseline=dict(self.state['usedRows']), baselineLifetime=snapshot['lifetimeArp'],
                                      baselineEligibleArp=eligible_event_arp(source), baselinePersonalMinutes=source['personalMinutes'],
                                      enrolledAt=self.now.isoformat(), status='enrolling')
                        self.save()
                    action = 'start-select-own' if 'selection' in source else 'start'
                    self.native(source, action, source.get('selection'))
                    source = self.source(source['path'])
                if not source['enrolled'] and not source['complete']:
                    record['status'] = 'enrollment_unverified'
                    continue
            if not record.get('enrolledAt'):
                record.update(enrolledAt=self.now.isoformat(), baselineRows=dict(credit_rows(rows, source['kind'] != 'quests')),
                              usedAtBaseline=dict(self.state['usedRows']), baselineLifetime=snapshot['lifetimeArp'],
                              baselineEligibleArp=eligible_event_arp(source), baselinePersonalMinutes=source['personalMinutes'])
            if not source['requiredMinutes'] or not 1 <= source['requiredMinutes'] <= 2880:
                record['status'] = 'duration_unrecognized'
                continue
            done = max(source['personalMinutes'], record.get('baselinePersonalMinutes', 0)+record['playedMinutes']) if source['kind'] != 'quests' else max(record['playedMinutes'], math.floor(source['requiredMinutes']*max(0, min(100, source.get('progress') or 0))/100))
            remaining = source['requiredMinutes']-done
            if remaining <= 0:
                record['status'] = 'awaiting_credit' if source['kind'] == 'quests' else 'waiting_community'
                if record.get('lastPlayedAt') and (self.now-datetime.fromisoformat(record['lastPlayedAt'])).total_seconds() > 86400:
                    record['status'] = 'credit_delayed'
                continue
            if record.get('lastPlayedAt') and source['kind'] == 'quests' and record['playedMinutes'] >= source['requiredMinutes']-1:
                record['status'] = 'awaiting_credit'
                continue
            if record.get('failedAttempts', 0) >= 2:
                record['status'] = 'needs_review'
                continue
            record['status'] = 'ready'
            playable.append((identity, app, remaining))
        self.save()
        if not busy:
            stamp = self.now.strftime('%Y%m%d%H')
            if self.state.get('requireInventory') or not status.get('inventoryAt') or (self.now-datetime.fromisoformat(str(status['inventoryAt']).replace('Z', '+00:00'))).total_seconds() > 21600:
                if self.state.get('inventoryFailures', 0) < 3:
                    key = 'recovery:' + self.state['requireInventory'] if self.state.get('requireInventory') else 'inventory:' + stamp
                    self.command('inventory', sorted({s['appId'] for s in sources if s['appId']}), key + ':r' + str(self.state.get('inventoryFailures', 0)))
            elif license_request:
                app, identity = license_request
                self.command('license', [app], 'license:' + str(app) + ':' + self.now.strftime('%Y%m%d'), [identity])
            elif playable:
                apps = sorted({app for _, app, _ in playable})
                target = min(121, max(remaining for _, _, remaining in playable)+1)
                identities = [i for i, _, _ in playable]
                key = 'play:' + hashlib.sha256(json.dumps([(i, self.state['campaigns'][i]['playedMinutes'],
                    self.state['campaigns'][i].get('failedAttempts', 0)) for i in identities]).encode()).hexdigest()[:40]
                self.command('play', apps, key, identities, target)
            elif warmup:
                apps = sorted({self.state['campaigns'][i]['appId'] for i in warmup})
                key = 'warmup:' + hashlib.sha256(json.dumps([(i, self.state['campaigns'][i].get('failedAttempts', 0)) for i in warmup]).encode()).hexdigest()[:20] + ':' + self.now.strftime('%Y%m%d')
                self.command('play', apps, key, warmup, 20, journal_kind='warmup')
        current = self.bridge.call('status')
        pending = self.state.get('pending')
        if pending and current['phase'] in ACTIVE:
            for identity in pending['records']:
                record = self.state['campaigns'].get(identity)
                if record:
                    record['status'] = 'warming_up' if pending['kind'] == 'warmup' else ('licensing' if pending['kind'] == 'license' else current['phase'])
        self.save()
        items = [{k:r.get(k) for k in ('path', 'title', 'status', 'rewardArp', 'verifiedArp', 'requiredMinutes', 'playedMinutes', 'appId')}
                 for s in sources for r in [self.state['campaigns'][s['id']]]]
        return {'status': 'checked', 'checkedAt': self.now.isoformat(), 'steamID': self.steam_id,
                'phase': current['phase'], 'lastError': current.get('lastError', ''),
                'verifiedArp': sum(r.get('verifiedArp', 0) for r in self.state['campaigns'].values()),
                'playingApps': current['command']['apps'] if current.get('command') and current['phase'] == 'playing' else [],
                'items': items}


def next_check(summary, scheduled, now):
    if summary.get('status') != 'checked':
        return scheduled
    phase = summary.get('phase')
    if phase in ('queued', 'connecting', 'settling'):
        return min(scheduled, now+timedelta(minutes=2))
    if phase == 'playing':
        return min(scheduled, now+timedelta(minutes=10))
    return scheduled


def run(directory, opener, account, control_html):
    try:
        return SteamQuests(directory, opener, account).run(control_html)
    except Exception:
        return {'status': 'unavailable', 'items': []}
