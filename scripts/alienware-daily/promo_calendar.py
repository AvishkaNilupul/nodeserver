"""Parse the native promotional calendar and report rewards still needing attention.

The optional Pi browser claim step lives in promo_claims; this parser never sends
requests. A CAPTCHA widget alone does not imply a visible challenge is required.
"""
from datetime import datetime, timedelta, timezone
import hashlib
from html.parser import HTMLParser
import re

UTC = timezone.utc
LINK = 'https://www.alienwarearena.com/control-center'
VOID = {'img', 'br', 'hr', 'input', 'link', 'meta', 'source', 'wbr'}
REMIND_BEFORE_END = 4 * 3600
REMIND_AFTER_FIRST = 2 * 3600
FRESH = 2 * 3600


def visible(attrs):
    style = re.sub(r'\s', '', attrs.get('style') or '').lower()
    return 'display:none' not in style and 'hidden' not in attrs and 'd-none' not in (attrs.get('class') or '').split()


class Calendar(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.found = False
        self.days = []
        self.stack = []
        self.day = None
        self.day_depth = 0
        self.title = False
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if not self.stack:
            # The first copy is the server's own; a browser clones it on opening.
            if self.found or a.get('id') != 'promotional-calendar-container':
                return
            self.found = True
        if tag not in VOID:
            self.stack.append(tag)
        classes = (a.get('class') or '').split()
        if 'promotional-calendar__day' in classes:
            self.day = {'day': a.get('data-day') or str(len(self.days) + 1), 'title': [], 'ready': False, 'claimed': False}
            self.day_depth = len(self.stack)
            self.days.append(self.day)
        if self.day is None:
            return
        if 'promotional-calendar__day-claim' in classes and re.fullmatch(r'[0-9]+', a.get('data-id', '')):
            self.day['rewardId'] = a['data-id']
        if 'promotional-calendar__day-claimed' in classes and re.fullmatch(r'claimed-[0-9]+', a.get('id', '')):
            self.day['rewardId'] = a['id'].split('-')[1]
        if 'promotional-calendar__day-claim' in classes and visible(a) and 'disabled' not in a:
            self.day['ready'] = True
        if 'promotional-calendar__day-claimed' in classes and visible(a):
            self.day['claimed'] = True
        if tag == 'h1':
            self.title = True

    def handle_endtag(self, tag):
        if tag not in self.stack:
            return
        while self.stack:
            last = self.stack.pop()
            if last == 'h1':
                self.title = False
            if self.day is not None and len(self.stack) < self.day_depth:
                self.day = None
            if last == tag:
                break

    def handle_data(self, data):
        if self.title and self.day is not None:
            self.day['title'].append(data)


def describe(html, *, now=None):
    calendar = Calendar(html)
    result = {'status': 'not_running', 'checkedAt': (now or datetime.now(UTC)).isoformat(), 'days': []}
    if not calendar.found:
        return result
    for item in calendar.days[:60]:
        title = ' '.join(' '.join(item['title']).split())[:120] or 'Reward'
        state = 'claimed' if item['claimed'] else ('ready' if item['ready'] else 'closed')
        result['days'].append({'day': str(item['day'])[:10], 'title': title, 'state': state,
                               **({'rewardId': item['rewardId']} if item.get('rewardId') else {})})
    result['status'] = 'running' if result['days'] else 'layout_changed'
    result['id'] = hashlib.sha256('|'.join(d['day'] + d['title'] for d in result['days']).encode()).hexdigest()[:12]
    return result


def summary(calendar):
    """One report line, or None while no calendar is running."""
    if not calendar or calendar.get('status') in (None, 'not_running'):
        return None
    if calendar['status'] != 'running':
        return 'Holiday calendar: could not be read; open the site and check it by hand.'
    days = calendar['days']
    ready = [f"day {d['day']} ({d['title']})" for d in days if d['state'] == 'ready']
    done = sum(d['state'] == 'claimed' for d in days)
    line = f"Holiday calendar: {done}/{len(days)} claimed" + ('; ready now: ' + ', '.join(ready) if ready else '')
    automation = calendar.get('automation', {})
    status = automation.get('status')
    if status not in (None, 'disabled', 'not_running', 'checked'):
        line += '; automatic claim: ' + status.replace('_', ' ')
    return line


def alerts(state, calendar, account, send, now):
    """Tell the owner about a new calendar, each claimable day, and one late reminder."""
    if not calendar or calendar.get('status') not in ('running', 'layout_changed'):
        return state
    checked = datetime.fromisoformat(calendar['checkedAt'].replace('Z', '+00:00'))
    today = datetime.fromtimestamp(now, UTC)
    # Never act on an old page: the reward day changes at 00:00 UTC.
    if checked.date() != today.date() or not -600 <= now - checked.timestamp() <= FRESH:
        return state
    sent = state.setdefault('promoAlerts', {})
    how = (f"Open {LINK} signed in as {account}, press the calendar icon at the top and press the claim button. "
           "Use the native button for rewards still needing attention.")
    ready = [d for d in calendar['days'] if d['state'] == 'ready']
    if not ready:
        key = 'calendar:' + calendar['id']
        if key not in sent and not any(d['state'] == 'claimed' for d in calendar['days']):
            rewards = '; '.join(f"day {d['day']}: {d['title']}" for d in calendar['days'][:14])
            if send(f"Alienware holiday calendar is running — {account}\n{rewards or 'Its layout is new, so I could not read the days.'}\n"
                    f"I see no claim button yet. Please look once by hand: {LINK}"):
                sent[key] = {'first': now}
    midnight = (today + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    for day in ready:
        key = f"{today.date()}:{calendar['id']}:{day['day']}"
        record = sent.get(key)
        if record is None:
            if send(f"Free Alienware reward ready — {account}\nDay {day['day']}: {day['title']}\n{how}\nClaim it before 00:00 UTC."):
                sent[key] = {'first': now}
        elif ('reminded' not in record and midnight - now <= REMIND_BEFORE_END
              and now - record['first'] >= REMIND_AFTER_FIRST):
            hours = max(1, round((midnight - now) / 3600))
            if send(f"Reminder: free Alienware reward still waiting — {account}\nDay {day['day']}: {day['title']}\n{how}\nAbout {hours} h left today."):
                record['reminded'] = now
    for old in sorted(sent, key=lambda k: sent[k]['first'])[:-60]:
        del sent[old]
    return state
