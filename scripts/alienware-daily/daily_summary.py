"""One Telegram message per day that shows every account together.

Only the reporter of the first account sends it: its folder holds the others in
`accounts/`. The day sent is kept in that reporter's journal, which travels with
the accounts, so a move to the other device does not send it twice.
"""
from datetime import datetime, timedelta, timezone
import json
import re

import promo_calendar

UTC = timezone.utc
ORIGIN = 'https://www.alienwarearena.com'
# Site time and Twitch are normally done about 02:15 UTC. Do not wait forever for them.
EARLIEST = timedelta(minutes=20)
LATEST = timedelta(hours=4)
TAIL = 3 * 1024 * 1024
DONE = {'completed', 'already_complete'}
WAITING = {'awaiting_credit', 'credit_unverified', 'credit_delayed'}
PLAYING = {'ready', 'queued', 'connecting', 'playing', 'settling', 'warming_up', 'enrolling'}


def folders(directory):
    others = sorted(p for p in (directory/'accounts').iterdir() if (p/'state.json').exists()) if (directory/'accounts').is_dir() else []
    return [directory, *others]


def ready(state, today):
    """Today's ordinary collecting is finished, by a visit that also started today."""
    return (state.get('status') not in ('running', 'failed') and str(state.get('startedAt', ''))[:10] == today
            and (state.get('dailyLoginArp') or 0) > 0 and state.get('twitchUnderCap') is not True
            and (state.get('timeOnSiteArp') or 0) >= (state.get('timeOnSiteCap') or 0))


def visits(directory):
    with (directory/'history.jsonl').open('rb') as history:
        size = history.seek(0, 2)
        history.seek(max(0, size-TAIL))
        lines = history.read().splitlines()[1 if size > TAIL else 0:]
    rows = []
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row.get('lifetimeArp'), int) and row.get('checkedAt'):
            rows.append(row)
    return rows


def last_of(rows, day):
    return next((r for r in reversed(rows) if r['checkedAt'][:10] == day and r.get('status') != 'failed'), None)


def plain(status):
    return ('done' if status in DONE else 'played, waiting for its ARP' if status in WAITING
            else 'playing' if status in PLAYING else str(status).replace('_', ' '))


def account_lines(name, rows, now, reasons):
    day = lambda back: (now.date()-timedelta(days=back)).isoformat()
    today, yesterday, older = (last_of(rows, day(n)) for n in range(3))
    current = today or next((r for r in reversed(rows) if r.get('status') != 'failed'), None)
    if not current:
        return [f'{name}: no data'], None, None, False
    gained = yesterday['lifetimeArp']-older['lifetimeArp'] if yesterday and older else None
    lines = [f"{name}: {current['redeemableArp']} ARP"]
    earned = [] if gained is None else [f'yesterday {gained:+}']
    if today and yesterday:
        earned.append(f"today so far {today['lifetimeArp']-yesterday['lifetimeArp']:+}")
    if earned:
        lines.append('Earned: ' + ', '.join(earned))
    healthy = True
    if today:
        lines.append(f"Today: login {today.get('dailyLoginArp', 0)}, site time {today.get('timeOnSiteArp', '?')}/{today.get('timeOnSiteCap', '?')}, "
                     f"Twitch {today.get('twitchArp', '?')}{' (full)' if today.get('twitchUnderCap') is False else ''}, quests {today.get('dailyQuestArp', 0)}")
    else:
        healthy = False
        lines.append('Needs attention: no finished visit yet today.')
    steam = [i for i in current.get('steamAutomation', {}).get('items', []) if i.get('status') not in ('requires_ownership', 'not_live')]
    if steam:
        lines.append('Steam: ' + '; '.join(f"{i['title']} {plain(i['status'])}" for i in steam[:5]))
    calendar = promo_calendar.summary(current.get('promoCalendar'))
    if calendar:
        lines.append(calendar)
    if today:
        lines.extend(f"By hand: {q['title']} {ORIGIN}/quests/{q['id']}" for q in today.get('dailyQuests', [])[:10]
                     if q.get('status') == 'needs_interaction' and re.fullmatch(r'\d+', str(q.get('id', '')))
                     and str(q.get('href', '')).endswith(f"/quests/{q['id']}"))
    if rows[-1].get('status') == 'failed':
        healthy = False
        code = str(rows[-1].get('error', 'visit_failed'))
        lines.append('Needs attention: ' + reasons.get(code, 'the last visit failed; it will try again.'))
    return lines, current['redeemableArp'], gained, healthy


def text(accounts, now, reasons):
    blocks, balances, gains, healthy = [], [], [], True
    for name, rows in accounts:
        lines, balance, gained, ok = account_lines(name, rows, now, reasons)
        blocks.append('\n'.join(lines))
        balances.append(balance)
        gains.append(gained)
        healthy = healthy and ok
    total = ''
    if len(accounts) > 1 and None not in balances:
        total = f'All accounts: {sum(balances)} ARP' + (f', {sum(gains):+} yesterday' if None not in gains else '')
    title = f'Alienware daily summary — {now.day} {now:%B}'
    return '\n\n'.join(filter(None, [title, *blocks, total, 'Everything is working.' if healthy else '']))[:4000]


def run(state, directory, send, now, reasons):
    now = datetime.fromtimestamp(now, UTC)
    today = now.date().isoformat()
    since = now-now.replace(hour=0, minute=0, second=0, microsecond=0)
    if not (directory/'accounts').is_dir() or state.get('dailySummaryDay', '') >= today or since < EARLIEST:
        return state
    places = folders(directory)
    states = [json.loads((p/'state.json').read_text()) for p in places]
    if since < LATEST and not all(ready(s, today) for s in states):
        return state
    accounts = [(s['account'], visits(p)) for s, p in zip(states, places)]
    if send(text(accounts, now, reasons)):
        state['dailySummaryDay'] = today
    return state
