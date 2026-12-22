import json
import tempfile
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs

import reward_actions as actions
from test_worker import account_page

NOW = datetime(2027, 1, 17, 20, tzinfo=timezone.utc)


class Response:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self): return b'ok'


class Site:
    def __init__(self):
        self.fragments = 0; self.free = False; self.upgraded = False
        self.tokens = 60; self.arp = 123; self.requests = []
        self.purchased = set(); self.preview = False; self.timeout = None
        self.cost = '2'; self.card_id = '42'; self.equipped = True

    def account(self):
        return account_page().replace('arp_balance = 123;', f'arp_balance = {self.arp};')

    def read(self, opener, path):
        base = self.account()
        if path == '/control-center': return base
        if path == '/control-center/battle-pass/3':
            return base + ('<div class="bp-marker" data-milestone-id="82" data-state="claimed" title="Fragments x5"></div>' if self.free else '')
        if path.endswith('/artifacts'):
            title = 'Scion of the Light: 2nd Sighting' if self.upgraded else 'Scion of the Light'
            slots = title if self.equipped else 'No artifact equipped'
            return (base + f'var fragment_balance = {self.fragments};<div class="slots">{slots}</div><div class="perks"></div>'
                    + f'<a class="change-artifact-modal" data-id="{self.card_id}" data-title="{title}" data-upgrade-cost="{self.cost}" data-max-level=""></a>')
        if path == '/battle-store':
            html = base + f'Devolver - Season of Peace<div class="bp-store__balance">Your Battle Tokens: <strong>{self.tokens}</strong></div>'
            for title, (cost, arp) in actions.BUNDLES.items():
                html += (f'<form method="post" action="/battle-store/buy/{arp}" data-buy-form data-product-title="{title}" data-product-cost="{cost}" '
                         + ('data-purchased="1" ' if title in self.purchased else '')
                         + ('data-preview-only="true" ' if self.preview else '')
                         + '><input type="hidden" name="_csrf_token" value="private-test-only"><button type="submit">Buy</button></form>')
            return html
        raise AssertionError(path)

    def open(self, req, timeout):
        self.requests.append(req)
        if self.timeout == 'before': raise TimeoutError('private-test-only')
        if req.full_url.endswith('/upgrade-user-artifact'):
            assert json.loads(req.data) == {'artifactId': 42}
            self.upgraded = True; self.fragments -= 2
        else:
            assert parse_qs(req.data.decode()) == {'_csrf_token': ['private-test-only']}
            arp = int(req.full_url.rsplit('/', 1)[-1])
            title = next(t for t, (cost, value) in actions.BUNDLES.items() if value == arp)
            assert title not in self.purchased
            self.purchased.add(title); self.tokens -= actions.BUNDLES[title][0]; self.arp += arp
        if self.timeout == 'after': raise TimeoutError('private-test-only')
        return Response()


class RewardActionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.directory = Path(self.temp.name)
        self.site = Site()
        self.config = {'account': 'Owner', 'upgradeScion': True, 'scionId': 42,
                       'redeemTokens': True, 'passPath': '/control-center/battle-pass/3',
                       'storeLabel': 'Devolver - Season of Peace', 'storeOpensAt': NOW.isoformat()}
        self.write_config()

    def tearDown(self): self.temp.cleanup()
    def write_config(self): (self.directory/'reward-actions.json').write_text(json.dumps(self.config))
    def run_actions(self, now=NOW):
        with patch('worker.request_html', side_effect=self.site.read):
            return actions.run(self.directory, self.site, 'Owner', now=now)

    def test_current_waiting_conditions_do_not_submit_anything(self):
        result = self.run_actions(NOW-timedelta(days=20))
        self.assertEqual(self.site.requests, [])
        self.assertEqual(result['scion']['status'], 'waiting_free_fragments')
        self.assertEqual(result['store']['status'], 'waiting_open')

    def test_paid_or_unexplained_fragments_are_not_spent(self):
        self.site.fragments = 5
        self.run_actions(NOW-timedelta(days=1))
        self.assertEqual(self.site.requests, [])

    def test_verified_free_fragments_upgrade_once_and_preserve_remainder(self):
        self.site.fragments = 5; self.site.free = True
        result = self.run_actions(NOW-timedelta(days=1))
        self.assertEqual(result['scion']['status'], 'upgraded_verified')
        self.assertEqual(self.site.fragments, 3)
        self.run_actions(NOW-timedelta(days=1))
        self.assertEqual(len(self.site.requests), 1)

    def test_wrong_card_or_changed_cost_never_spends(self):
        for field, value in [('cost', '5'), ('card_id', '999'), ('equipped', False)]:
            with self.subTest(field=field):
                site = Site(); site.free=True; site.fragments=5; setattr(site,field,value)
                self.site=site; result=self.run_actions(NOW-timedelta(days=1))
                self.assertEqual(site.requests, [])
                self.assertEqual(result['status'], 'unavailable')

    def test_store_chooses_optimal_bounded_combination_and_verifies_balances(self):
        result = self.run_actions()
        self.assertEqual(result['store']['status'], 'converted_verified')
        self.assertEqual(self.site.purchased, {'200 ARP Bundle', '50 ARP Bundle'})
        self.assertEqual((self.site.tokens, self.site.arp), (0,373))
        self.assertEqual(result['store']['arpCredited'], 250)
        self.assertEqual(result['store']['totalArpConverted'], 250)
        self.run_actions()
        self.assertEqual(len(self.site.requests), 2)

    def test_preview_store_never_submits_even_after_expected_opening(self):
        self.site.preview = True
        result = self.run_actions()
        self.assertEqual(self.site.requests, [])
        self.assertEqual(result['store']['arpCredited'], 0)

    def test_current_clock_cannot_spend_ahead_of_opening(self):
        self.run_actions(NOW-timedelta(seconds=1))
        self.assertEqual(self.site.requests, [])

    def test_unacknowledged_purchase_is_not_blindly_retried(self):
        self.site.timeout = 'before'
        result = self.run_actions()
        self.assertEqual(result['store']['status'], 'needs_review')
        self.site.timeout = None
        result = self.run_actions()
        self.assertEqual(len(self.site.requests), 1)
        self.assertEqual(result['store']['status'], 'needs_review')
        self.assertNotIn('private-test-only', json.dumps(result))

    def test_timeout_after_commit_is_reconciled_without_duplicate_purchase(self):
        self.site.timeout = 'after'
        self.run_actions()
        self.site.timeout = None
        result = self.run_actions()
        self.assertEqual(len(self.site.requests), 2)
        self.assertEqual(self.site.purchased, {'200 ARP Bundle','50 ARP Bundle'})
        self.assertEqual(self.site.arp, 373)
        self.assertTrue(result['store']['purchases'][0]['reconciled'])

    def test_uncertain_upgrade_is_reconciled_once(self):
        self.site.free = True; self.site.fragments = 5; self.site.timeout = 'after'
        self.run_actions(NOW-timedelta(days=1))
        self.site.timeout = None
        result = self.run_actions(NOW-timedelta(days=1))
        self.assertEqual(result['scion']['status'], 'upgraded_verified')
        self.assertEqual(len(self.site.requests), 1)

    def test_wrong_configuration_account_stops_before_reads(self):
        self.config['account'] = 'Other'; self.write_config()
        result = self.run_actions()
        self.assertEqual(result['status'], 'configuration_mismatch')
        self.assertEqual(self.site.requests, [])

    def test_opening_wake_is_exact_and_hourly_retry_does_not_lose_daily_deadline(self):
        now=NOW-timedelta(minutes=1)
        self.assertEqual(actions.next_check(self.directory,NOW+timedelta(hours=5),now),NOW)
        self.assertEqual(actions.next_check(self.directory,NOW+timedelta(hours=5),NOW),NOW+timedelta(hours=1))

    def test_new_tokens_after_a_completed_exchange_are_not_ignored(self):
        self.run_actions()
        self.site.tokens = 10
        result = self.run_actions(NOW+timedelta(days=1))
        self.assertEqual(self.site.tokens, 0)
        self.assertEqual(result['store']['arpCredited'], 25)
        self.assertEqual(result['store']['totalArpConverted'], 275)

    def test_offer_parser_rejects_new_products_costs_and_external_actions(self):
        html=self.site.read(None,'/battle-store')
        for edited in [html.replace('data-product-cost="90"','data-product-cost="1"'),
                       html.replace('/battle-store/buy/500','https://other.example/buy/500'),
                       html.replace('500 ARP Bundle','Game Bundle')]:
            forms=actions.Store(edited,NOW).forms
            self.assertNotIn('500 ARP Bundle',[f['title'] for f in forms])

    def test_optimizer_matches_brute_force_for_every_possible_season_balance(self):
        offers=[{'title': title} for title in actions.BUNDLES]
        from itertools import combinations
        subsets=[list(c) for n in range(7) for c in combinations(offers,n)]
        for balance in range(171):
            plan=actions.optimal_bundles(balance,offers)
            actual=sum(actions.BUNDLES[x['title']][1] for x in plan)
            expected=max(sum(actions.BUNDLES[x['title']][1] for x in c) for c in subsets
                         if sum(actions.BUNDLES[x['title']][0] for x in c)<=balance)
            self.assertEqual(actual,expected)

    def test_server_calendar_fragment_reward_is_a_free_source(self):
        self.site.fragments = 5
        original = self.site.read
        def read(opener, path):
            value = original(opener, path)
            if path == '/control-center':
                value += '<div id="monthly-days-4"><img src="https://media.alienwarearena.com/images/artifacts/calendar_fragment.png" alt="Day 28 reward: 5 fragments"></div>'
            return value
        with patch('worker.request_html', side_effect=read):
            result = actions.run(self.directory, self.site, 'Owner', now=NOW-timedelta(days=1))
        self.assertEqual(result['scion']['status'], 'upgraded_verified')

    def test_finished_exchange_returns_to_normal_daily_schedule(self):
        self.run_actions()
        deadline=NOW+timedelta(hours=5)
        self.assertEqual(actions.next_check(self.directory, deadline, NOW), deadline)

    def test_missing_scion_source_does_not_block_eligible_store_exchange(self):
        original=self.site.read
        def read(opener,path):
            if path=='/control-center/battle-pass/3':raise TimeoutError('private-error')
            return original(opener,path)
        with patch('worker.request_html',side_effect=read):
            result=actions.run(self.directory,self.site,'Owner',now=NOW)
        self.assertEqual(result['scion']['status'],'unavailable')
        self.assertEqual(result['store']['status'],'converted_verified')
        self.assertEqual(result['store']['totalArpConverted'],250)
        self.assertNotIn('private-error',json.dumps(result))

    def test_calendar_free_fragments_can_upgrade_when_old_pass_is_unavailable(self):
        self.site.fragments=5
        original=self.site.read
        def read(opener,path):
            if path=='/control-center/battle-pass/3':raise TimeoutError()
            value=original(opener,path)
            if path=='/control-center':
                value += '<div id="monthly-days-4"><img src="https://media.alienwarearena.com/images/artifacts/calendar_fragment.png" alt="Day 28 reward: 5 fragments"></div>'
            return value
        with patch('worker.request_html',side_effect=read):
            result=actions.run(self.directory,self.site,'Owner',now=NOW-timedelta(days=1))
        self.assertEqual(result['scion']['status'],'upgraded_verified')

    def test_completed_upgrade_does_not_require_retired_pass_page(self):
        state={'account':'Owner','upgradeDone':True}
        (self.directory/'reward-actions-state.json').write_text(json.dumps(state))
        original=self.site.read
        def read(opener,path):
            if path=='/control-center/battle-pass/3':self.fail('Retired pass should not be read')
            return original(opener,path)
        with patch('worker.request_html',side_effect=read):
            result=actions.run(self.directory,self.site,'Owner',now=NOW)
        self.assertEqual(result['scion']['status'],'upgraded_verified')
        self.assertEqual(result['store']['status'],'converted_verified')

    def test_verified_birthday_fragments_can_fund_the_single_scion_upgrade(self):
        self.site.fragments=5
        data={'account':'Owner','gifts':{'77':{'status':'claimed_verified','arpCredited':50,'fragmentsCredited':5}}}
        (self.directory/'bonus-actions-state.json').write_text(json.dumps(data))
        result=self.run_actions(NOW-timedelta(days=1))
        self.assertEqual(result['scion']['status'],'upgraded_verified')
        self.assertEqual(self.site.fragments,3)

    def test_new_season_retires_old_spending_policy_without_spending_new_tokens(self):
        original=self.site.read
        def read(opener,path):
            value=original(opener,path)
            if path=='/battle-store':value=value.replace('Devolver - Season of Peace','Next Season')
            if path=='/control-center':value += '<a href="/control-center/battle-pass/4">New Pass</a>'
            return value
        with patch('worker.request_html',side_effect=read):
            result=actions.run(self.directory,self.site,'Owner',now=NOW)
        self.assertEqual(result['store']['status'],'season_closed')
        self.assertEqual(self.site.requests,[])
        self.assertTrue(json.loads((self.directory/'reward-actions-state.json').read_text())['storeClosed'])

    def test_free_fragments_from_a_future_active_pass_can_upgrade_scion(self):
        self.site.fragments=5
        original=self.site.read
        def read(opener,path):
            if path=='/control-center/battle-pass/4':
                return self.site.account()+'<div class="bp-marker" data-milestone-id="88" data-state="claimed" title="Fragments x5"></div>'
            value=original(opener,path)
            if path=='/control-center':value += '<a href="/control-center/battle-pass/4">New Pass</a>'
            return value
        with patch('worker.request_html',side_effect=read):
            result=actions.run(self.directory,self.site,'Owner',now=NOW-timedelta(days=1))
        self.assertEqual(result['scion']['status'],'upgraded_verified')
        state=json.loads((self.directory/'reward-actions-state.json').read_text())
        self.assertEqual(state['freePassAwards'],{'/control-center/battle-pass/4#88':5})

    def test_output_and_journal_do_not_contain_csrf(self):
        result=self.run_actions()
        self.assertNotIn('private-test-only',json.dumps(result))
        self.assertNotIn('private-test-only',(self.directory/'reward-actions-state.json').read_text())
