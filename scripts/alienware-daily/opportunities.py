"""Describe native earning opportunities without submitting reward claims."""
from datetime import datetime, timezone
from html.parser import HTMLParser
import re
from urllib.parse import urljoin, urlsplit

ORIGIN = 'https://www.alienwarearena.com'
PATH = re.compile(r'/(?:quests/\d+|steam/quests/[a-z0-9-]+|steam/community-event/[a-z0-9-]+|control-center/battle-pass/\d+|battle-store|member/[\w-]+/artifacts|ucf/show/\d+(?:/[\w-]+)*)')


def safe_path(value):
    parsed = urlsplit(urljoin(ORIGIN, value))
    if parsed.scheme != 'https' or parsed.netloc != 'www.alienwarearena.com' or parsed.query or parsed.fragment:
        return None
    return parsed.path if len(parsed.path) <= 300 and PATH.fullmatch(parsed.path) else None


class Sources(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.row = None
        self.status_cell = False
        self.event = None
        self.rows = []
        self.events = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'tr':
            self.row = {'text': [], 'status': []}
        if tag == 'td' and self.row is not None:
            self.status_cell = a.get('id', '').startswith('control-center__steam-quest-status-')
        if tag == 'a':
            path = safe_path(a.get('href', ''))
            if path and path.startswith('/steam/quests/') and self.row is not None:
                self.row['path'] = path
                title = a.get('aria-label', '')
                if title.startswith('View ') and title.endswith(' quest'):
                    self.row['title'] = title[5:-6]
            if path and path.startswith('/steam/community-event/'):
                self.event = {'path': path, 'text': [], 'title': a.get('title') or a.get('aria-label')}
        if tag == 'img' and self.event is not None and a.get('alt'):
            self.event['title'] = self.event['title'] or a['alt']

    def handle_data(self, data):
        if self.row is not None:
            self.row['text'].append(data)
            if self.status_cell:
                self.row['status'].append(data)
        if self.event is not None:
            self.event['text'].append(data)

    def handle_endtag(self, tag):
        if tag == 'td':
            self.status_cell = False
        if tag == 'tr' and self.row is not None:
            if self.row.get('path'):
                self.rows.append(self.row)
            self.row = None
        if tag == 'a' and self.event is not None:
            self.events.append(self.event)
            self.event = None


def describe(html, daily_quests, reward_actions=None, battle_pass=None, *, now=None):
    items = {}

    def add(kind, identity, title, path, status, note, arp=None):
        path = safe_path(path or '')
        if not path or not title:
            return
        identity = kind + ':' + str(identity)
        items[identity] = {'id': identity[:160], 'kind': kind, 'title': ' '.join(title.split())[:200],
                           'path': path, 'status': status, 'note': note[:300], 'rewardArp': arp}

    for quest in daily_quests:
        complete = quest.get('complete') or quest.get('status') in ('completed_verified', 'already_complete')
        simple = quest.get('awardOnClick') is True or bool(quest.get('href', '').startswith('/ucf/show/'))
        state = 'complete' if complete else ('ready' if simple else 'needs_interaction')
        add('daily', quest['id'], quest['title'], quest.get('href'), state,
            'Completed' if complete else ('Automatic simple quest check' if simple else 'Normal game play or interaction required'),
            quest.get('rewardArp'))

    sources = Sources(html)
    for row in sources.rows:
        slug = row['path'].rsplit('/', 1)[-1]
        title = row.get('title') or slug.replace('-', ' ').title()
        status = ' '.join(' '.join(row['status']).split())
        complete = bool(re.fullmatch(r'Complete(?:d)?', status, re.I))
        progress = bool(re.search(r'\d+\s*%', status))
        reward = re.search(r'\b(\d+)\s+ARP\b', ' '.join(row['text']))
        add('steam', slug, title, row['path'], 'complete' if complete else ('in_progress' if progress else 'requires_playtime'),
            'Completed' if complete else 'Requires an owned game, quest enrollment and Steam playtime',
            int(reward[1]) if reward else None)

    for event in sources.events:
        slug = event['path'].rsplit('/', 1)[-1]
        title = event['title'] or ' '.join(event['text']).strip() or slug.replace('-', ' ').title()
        if title.lower().endswith(' banner'):
            title = title[:-7]
        add('steam_event', slug, title, event['path'], 'check_eligibility',
            'Check game ownership, enrollment, personal hours and community milestones')

    battle_pass = battle_pass or {}
    if battle_pass.get('path'):
        add('battle_pass', battle_pass['path'].rsplit('/', 1)[-1], 'Battle Pass rewards', battle_pass['path'],
            'automatic', 'Free unlocked milestones are collected automatically')
    store = (reward_actions or {}).get('store', {})
    if store.get('opensAt') and store.get('status') == 'waiting_open':
        add('token_store', 'arp', 'Battle Store ARP exchange', '/battle-store', 'scheduled',
            'Approved token exchange opens ' + store['opensAt'])
    return {'status': 'checked', 'checkedAt': (now or datetime.now(timezone.utc)).isoformat(),
            'items': list(items.values())[:40]}
