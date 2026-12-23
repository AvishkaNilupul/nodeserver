"""Owner-approved Scion upgrade and current-season token redemption."""
import json
import os
import re
from datetime import datetime, timezone
from html.parser import HTMLParser
from urllib.parse import urlencode
from urllib.request import Request

UTC = timezone.utc
BUNDLES = {'500 ARP Bundle': (90, 500), '200 ARP Bundle': (45, 200),
           '100 ARP Bundle': (25, 100), '50 ARP Bundle': (15, 50),
           '25 ARP Bundle': (10, 25), '15 ARP Bundle': (5, 15)}


class Inventory(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.scions = []
        start = html.find('class="slots"')
        end = html.find('class="perks"', start)
        self.equipped = html[start:end] if start >= 0 and end > start else ''
        match = re.search(r'\bvar\s+fragment_balance\s*=\s*(\d+)\s*;', html)
        self.fragments = int(match[1]) if match else None
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'a' and 'change-artifact-modal' in a.get('class', '').split() and a.get('data-title', '').startswith('Scion of the Light'):
            self.scions.append({'id': a.get('data-id'), 'title': a['data-title'],
                                'cost': a.get('data-upgrade-cost'), 'max': bool(a.get('data-max-level'))})


def optimal_bundles(balance, offers):
    """0/1 knapsack: native store marks an already-purchased product unavailable."""
    if type(balance) is not int or not 0 <= balance <= 10000:
        return []
    best = {0: (0, [])}
    for offer in offers:
        cost, arp = BUNDLES[offer['title']]
        for spent, (value, chosen) in list(best.items()):
            total = spent + cost
            if total <= balance and value + arp > best.get(total, (-1, []))[0]:
                best[total] = (value + arp, chosen + [offer])
    return max(best.items(), key=lambda item: (item[1][0], -item[0]))[1][1]


class Store(HTMLParser):
    def __init__(self, html, now):
        super().__init__()
        self.forms = []
        self.form = None
        self.balance_depth = 0
        self.read_balance = False
        self.tokens = None
        self.opens_at = None
        self.now = now
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'span' and a.get('id') == 'bp-store-timer':
            self.opens_at = a.get('data-countdown')
        if tag == 'div':
            if 'bp-store__balance' in a.get('class', '').split():
                self.balance_depth = 1
            elif self.balance_depth:
                self.balance_depth += 1
        if tag == 'strong' and self.balance_depth:
            self.read_balance = True
        if tag == 'form':
            self.form = {'action': a.get('action', ''), 'method': a.get('method', '').lower(),
                         'title': a.get('data-product-title'), 'cost': a.get('data-product-cost'),
                         'preview': bool(a.get('data-preview-only')), 'purchased': bool(a.get('data-purchased')),
                         'buy': 'data-buy-form' in a, 'fields': {}, 'disabled': False}
        if self.form is not None:
            if tag == 'input' and a.get('name'):
                self.form['fields'][a['name']] = a.get('value', '')
            if tag == 'button' and 'disabled' in a:
                self.form['disabled'] = True

    def handle_endtag(self, tag):
        if tag == 'div' and self.balance_depth:
            self.balance_depth -= 1
        if tag == 'strong':
            self.read_balance = False
        if tag == 'form' and self.form is not None:
            f = self.form
            self.form = None
            expected = BUNDLES.get(f['title'])
            # Use only an actual server-rendered enabled purchase form. Closed
            # preview cards have no action; never invent a future endpoint.
            if (expected and f['cost'] == str(expected[0]) and f['buy'] and f['method'] == 'post'
                    and not (f['preview'] or f['purchased'] or f['disabled'])
                    and re.fullmatch(r'/[a-zA-Z0-9/_-]+', f['action'])
                    and not f['action'].startswith('//')
                    and set(f['fields']) == {'_csrf_token'} and f['fields']['_csrf_token']):
                if not any(x['title'] == f['title'] for x in self.forms):
                    self.forms.append(f)

    def handle_data(self, data):
        if self.read_balance and data.strip().isdigit():
            self.tokens = int(data.strip())


def may_spend():
    """A fail-safe device may hold an older spending journal, so it never spends."""
    return os.environ.get('ALIENWARE_SPEND') != '0'


def run(directory, opener, account, *, now=None):
    # Import lazily because the daily worker calls this module while running.
    import worker
    now = now or datetime.now(UTC)
    config_path = directory / 'reward-actions.json'
    if not config_path.exists() or not may_spend():
        return {'status': 'disabled'}
    config = json.loads(config_path.read_text())
    if config.get('account') != account:
        return {'status': 'configuration_mismatch'}
    state_path = directory / 'reward-actions-state.json'
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    if state.get('account', account) != account:
        return {'status': 'configuration_mismatch'}
    state['account'] = account
    result = {'status': 'checked', 'scion': {'status': 'waiting_free_fragments'},
              'store': {'status': 'waiting_open', 'opensAt': config['storeOpensAt']}}

    def save():
        worker.private_json(state_path, state)

    def read(path):
        html = worker.request_html(opener, path)
        worker.parse_account(html, account)
        return html

    def post(path, fields, *, as_json=False, referer='/battle-store'):
        data = json.dumps(fields).encode() if as_json else urlencode(fields).encode()
        req = Request(worker.ORIGIN + path, data=data, method='POST', headers={
            'User-Agent': 'AlienwareDailyVisit/1.0', 'Origin': worker.ORIGIN,
            'Referer': worker.ORIGIN + referer,
            'Content-Type': 'application/json' if as_json else 'application/x-www-form-urlencoded'})
        with opener.open(req, timeout=25) as response:
            response.read()

    try:
        # Reconstruct earned free fragment credit from verified claimed pass
        # milestones, even after a crash between claim and local journal write.
        if state.get('upgradeDone'):
            result['scion'] = {'status': 'upgraded_verified'}
        elif config.get('upgradeScion'):
            calendar_html = read('/control-center')
            calendar = worker.parse_account(calendar_html, account)
            active_paths = re.findall(r'href=["\'](/control-center/battle-pass/\d+)["\']', calendar_html)
            source_paths = list(dict.fromkeys(active_paths[:1] + [config['passPath']]))
            old_awards = state.get('freePassAwards', {})
            awards = {key if '#' in key else config['passPath'] + '#' + key: value
                      for key, value in old_awards.items()}
            state['freePassAwards'] = awards
            source_unavailable = True
            for source_path in source_paths:
                try:
                    pass_html = read(source_path)
                    page = worker.BattlePassPage(pass_html)
                    for milestone, marker in page.markers.items():
                        if marker['state'] == 'claimed' and re.fullmatch(r'Fragments x\d+', marker['title']):
                            awards[source_path + '#' + milestone] = int(marker['title'].split('x')[-1])
                    source_unavailable = False
                    save()
                except Exception:
                    continue
            free = sum(awards.values())
            rewards = worker.CalendarRewards(calendar_html)
            if (calendar['calendarDay'] == 28 and rewards.kinds.get(28) == 'non_arp'
                    and rewards.rewards.get(28, '').lower() == '5 fragments'):
                state.setdefault('freeCalendarAwards', {})[now.strftime('%Y-%m')] = 5
                save()
            free += sum(state.get('freeCalendarAwards', {}).values())
            birthday_path = directory / 'bonus-actions-state.json'
            if birthday_path.exists():
                birthday_state = json.loads(birthday_path.read_text())
                if birthday_state.get('account') != account:
                    raise ValueError('birthday_account_mismatch')
                free += sum(g.get('fragmentsCredited', 0) for g in birthday_state.get('gifts', {}).values()
                            if g.get('status') == 'claimed_verified')
            inventory_path = '/member/' + account + '/artifacts'
            inv = Inventory(read(inventory_path))
            if inv.fragments is None or len(inv.scions) != 1:
                raise ValueError('inventory_schema')
            card = inv.scions[0]
            pending = state.get('upgradePending')
            upgraded = card['title'] == 'Scion of the Light: 2nd Sighting' and 'Scion of the Light: 2nd Sighting' in inv.equipped
            if pending:
                if upgraded and inv.fragments == pending['beforeFragments'] - 2:
                    state.update(upgradeDone=True, freeFragmentsSpent=2)
                    state.pop('upgradePending', None)
                    save()
                else:
                    result['scion'] = {'status': 'needs_review'}
            if state.get('upgradeDone') or upgraded:
                result['scion'] = {'status': 'upgraded_verified' if state.get('upgradeDone') else 'already_upgraded'}
            elif not pending:
                result['scion'].update(fragments=inv.fragments, verifiedFreeFragments=free)
                if source_unavailable and free - state.get('freeFragmentsSpent', 0) < 2:
                    raise ValueError('free_source_unavailable')
                if (free - state.get('freeFragmentsSpent', 0) >= 2 and inv.fragments >= 2):
                    if card['id'] != str(config['scionId']) or card['title'] != 'Scion of the Light' or card['cost'] != '2' or card['max'] or 'Scion of the Light' not in inv.equipped:
                        raise ValueError('unexpected_upgrade')
                    state['upgradePending'] = {'beforeFragments': inv.fragments, 'artifactId': card['id']}
                    save()  # Write-ahead journal: never blindly repeat an ambiguous spend.
                    post('/upgrade-user-artifact', {'artifactId': int(card['id'])}, as_json=True, referer=inventory_path)
                    after = Inventory(read(inventory_path))
                    if (len(after.scions) == 1 and after.scions[0]['title'] == 'Scion of the Light: 2nd Sighting'
                            and 'Scion of the Light: 2nd Sighting' in after.equipped and after.fragments == inv.fragments - 2):
                        state.update(upgradeDone=True, freeFragmentsSpent=2)
                        state.pop('upgradePending', None)
                        save()
                        result['scion'] = {'status': 'upgraded_verified', 'fragmentsSpent': 2}
                    else:
                        result['scion'] = {'status': 'needs_review'}
    except Exception:
        result['status'] = 'unavailable'
        result['scion'] = {'status': 'needs_review' if state.get('upgradePending') else 'unavailable'}
    try:
        if state.get('storeDone'):
            result['store'] = {'status': 'complete', 'tokens': state.get('remainingTokens', 0), 'arpCredited': 0}
        if state.get('storeClosed'):
            result['store'] = {'status': 'season_closed', 'arpCredited': 0}
        if config.get('redeemTokens') and not state.get('storeClosed') and now >= datetime.fromisoformat(config['storeOpensAt']):
            # Ensure this remains the approved pass, rather than another season.
            html = read('/battle-store')
            if config['storeLabel'] not in html:
                active_html = read('/control-center')
                active_paths = re.findall(r'href=["\'](/control-center/battle-pass/\d+)["\']', active_html)
                if active_paths and config['passPath'] not in active_paths and not state.get('storePending'):
                    state.update(storeClosed=True, storeDone=True)
                    save()
                    result['store'] = {'status': 'season_closed', 'arpCredited': 0}
                    return result
                raise ValueError('store_season_changed')
            store = Store(html, now)
            if store.tokens is not None and store.tokens > state.get('remainingTokens', 0):
                state['storeDone'] = False
                save()
            if store.opens_at and datetime.fromisoformat(store.opens_at) > now:
                return result
            result['store'] = {'status': 'checked', 'tokens': store.tokens, 'arpCredited': 0, 'purchases': []}
            pending = state.get('storePending')
            account_html = read('/control-center')
            current = worker.parse_account(account_html, account)
            if pending:
                if (store.tokens == pending['beforeTokens'] - pending['cost']
                        and current['redeemableArp'] >= pending['beforeArp'] + pending['arp']):
                    state.setdefault('purchased', []).append(pending['title'])
                    state['convertedArp'] = state.get('convertedArp', 0) + pending['arp']
                    state.pop('storePending', None)
                    save()
                    result['store']['purchases'].append({'title': pending['title'], 'reconciled': True})
                    result['store']['arpCredited'] += pending['arp']
                else:
                    result['store']['status'] = 'needs_review'
                    return result
            for unused in range(len(BUNDLES)):
                if store.tokens is None:
                    raise ValueError('store_balance_missing')
                offers = [f for f in store.forms if f['title'] not in state.get('purchased', [])]
                plan = optimal_bundles(store.tokens, offers)
                if not plan:
                    result['store']['status'] = 'converted_verified' if result['store']['purchases'] else ('complete' if store.tokens < 5 else 'waiting_available_bundles')
                    if store.tokens < 5 and (store.forms or result['store']['purchases']):
                        state.update(storeDone=True, remainingTokens=store.tokens)
                        save()
                    break
                form = plan[0]
                cost, arp = BUNDLES[form['title']]
                before = worker.parse_account(read('/control-center'), account)
                state['storePending'] = {'title': form['title'], 'cost': cost, 'arp': arp,
                                         'beforeTokens': store.tokens, 'beforeArp': before['redeemableArp']}
                save()
                post(form['action'], form['fields'])
                html = read('/battle-store')
                updated = Store(html, now)
                after = worker.parse_account(read('/control-center'), account)
                if (updated.tokens != store.tokens - cost or after['redeemableArp'] < before['redeemableArp'] + arp):
                    result['store']['status'] = 'needs_review'
                    break
                state.setdefault('purchased', []).append(form['title'])
                state['convertedArp'] = state.get('convertedArp', 0) + arp
                state.pop('storePending', None)
                save()
                result['store']['purchases'].append({'title': form['title'], 'tokensSpent': cost, 'arp': arp})
                result['store']['arpCredited'] += arp
                result['store']['tokens'] = updated.tokens
                store = updated
            if result['store']['purchases'] and result['store']['status'] == 'checked':
                result['store']['status'] = 'converted_verified'
    except Exception:
        result['status'] = 'unavailable'
        result['store'] = {'status': 'needs_review' if state.get('storePending') else 'unavailable'}
    finally:
        result['store']['totalArpConverted'] = state.get('convertedArp', 0)
        state['lastResult'] = result
        state['checkedAt'] = now.isoformat()
        save()
    return result


def next_check(directory, default, now):
    """Wake at the opening time as well as on the normal daily schedule."""
    path = directory / 'reward-actions.json'
    if not path.exists() or not may_spend():
        return default
    try:
        config = json.loads(path.read_text())
        if not config.get('redeemTokens'):
            return default
        opens = datetime.fromisoformat(config['storeOpensAt'])
        if opens > now:
            return min(default, opens)
        state_path = directory / 'reward-actions-state.json'
        if state_path.exists() and json.loads(state_path.read_text()).get('storeDone'):
            return default
        # Store remains checked hourly until the approved tokens are converted.
        from datetime import timedelta
        return min(default, now + timedelta(hours=1))
    except (KeyError, ValueError, TypeError):
        return default
