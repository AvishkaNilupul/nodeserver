from contextlib import contextmanager
import http.cookiejar
import json
import os
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import promo_claims as claims
import promo_calendar
from test_promo_calendar import day, page, button, marker


def markup(*days):
    return page(*days) + "<script>const claim='/promotional-calendar/claim/150/__REWARD__';</script>"


def cookie(name='PHPSESSID', domain='www.alienwarearena.com', expires=None):
    return http.cookiejar.Cookie(0, name, 'fixture-only', None, False, domain, domain.startswith('.'),
                                 domain.startswith('.'), '/', True, True, expires, False, None, None,
                                 {'HttpOnly': None}, False)


class ClaimTests(unittest.TestCase):
    def test_only_native_numeric_free_arp_days_are_eligible(self):
        days=promo_calendar.describe(markup(day(1,'10 ARP',button(1384)+marker(1384)),
            day(2,'100 Dell Reward Points',button(1385)),day(3,'Spend 10 ARP',button(1386)),
            day(4,'20 ARP',marker(1387,False))))['days']
        self.assertEqual([d['rewardId'] for d in claims.eligible({'claims':{}},'150',days)],['1384'])
        self.assertEqual(claims.eligible({'claims':{'150:1384':{'status':'submitting'}}},'150',days),[])

    def test_pending_submissions_and_rejections_are_not_blindly_replayed(self):
        ready=promo_calendar.describe(markup(day(1,'10 ARP',button(1384))))['days']
        for status in ('submitting','requires_interaction','needs_review','rejected','claimed_verified'):
            self.assertEqual(claims.eligible({'claims':{'150:1384':{'status':status}}},'150',ready),[])

    def test_reconcile_requires_native_claim_and_credit_before_counting(self):
        state={'claims':{'150:1384':{'status':'submitting','beforeBalance':100,'arp':10}}}
        ready=promo_calendar.describe(markup(day(1,'10 ARP',button(1384))))['days']
        claims.reconcile(state,'150',ready,110)
        self.assertEqual(state['claims']['150:1384']['status'],'submitting')
        done=promo_calendar.describe(markup(day(1,'10 ARP',marker(1384,False))))['days']
        claims.reconcile(state,'150',done,100)
        self.assertEqual(state['claims']['150:1384']['status'],'claimed_pending_credit')
        claims.reconcile(state,'150',done,110)
        self.assertEqual(state['claims']['150:1384']['status'],'claimed_verified')
        self.assertEqual(claims.eligible(state,'150',done),[])

    def test_calendar_and_reward_ids_are_scoped(self):
        self.assertEqual(claims.calendar_id(markup()),'150')
        with self.assertRaises(claims.Refused):claims.calendar_id(markup()+"'/promotional-calendar/claim/151/1'")
        self.assertEqual(promo_calendar.describe(markup(day(1,'10 ARP',marker(1384,False))))['days'][0]['rewardId'],'1384')

    def test_only_exact_site_cookies_are_loaded_in_memory(self):
        jar=http.cookiejar.CookieJar()
        for c in (cookie(),cookie('home_site','.alienwarearena.com'),cookie('PHPSESSID','evil.test'),cookie('tracking')):
            jar.set_cookie(c)
        self.assertEqual([c['name'] for c in claims.browser_cookies(jar)],['PHPSESSID','home_site'])
        jar.set_cookie(cookie('PHPSESSID','.alienwarearena.com'))
        with self.assertRaises(claims.Refused):claims.browser_cookies(jar)

    def test_phone_and_absent_policy_do_not_import_browser_or_start_it(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ,{'ALIENWARE_DEVICE':'phone'}):
            root=Path(d);(root/'promo-claims.json').write_text('{"enabled":true}')
            with patch.object(claims,'browser_run',side_effect=AssertionError):
                self.assertEqual(claims.run(root,None,'Owner','')['status'],'disabled')
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ,{'ALIENWARE_DEVICE':'Pi'}):
            self.assertEqual(claims.run(Path(d),None,'Owner','')['status'],'disabled')

    def test_identity_mismatch_and_damaged_journal_stop_before_browser(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ,{'ALIENWARE_DEVICE':'Pi'}):
            root=Path(d);(root/'promo-claims.json').write_text(json.dumps({'enabled':True,'account':'Other','browser':sys.executable}))
            self.assertEqual(claims.run(root,None,'Owner','')['error'],'policy_identity_mismatch')
            (root/'promo-claims.json').write_text(json.dumps({'enabled':True,'account':'Owner','browser':sys.executable}))
            (root/'promo-claims-state.json').write_text('{"version":2,"claims":{}}')
            with patch('worker.parse_account',return_value={'redeemableArp':100}):
                result=claims.run(root,None,'Owner',markup(day(1,'10 ARP',button(1384))))
            self.assertEqual(result['error'],'journal_invalid')

    def test_already_claimed_skips_browser_and_reconciles_uncertain_result(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ,{'ALIENWARE_DEVICE':'Pi'}):
            root=Path(d);(root/'promo-claims.json').write_text(json.dumps({'enabled':True,'account':'Owner','browser':sys.executable}))
            claims.write_state(root/'promo-claims-state.json',{'version':1,'claims':{'150:1384':{'status':'submitting','arp':10,'beforeBalance':100}}})
            with patch('worker.parse_account',return_value={'redeemableArp':110}),patch.object(claims,'browser_run',side_effect=AssertionError):
                result=claims.run(root,None,'Owner',markup(day(1,'10 ARP',marker(1384,False))))
            self.assertEqual(result['status'],'checked')
            self.assertEqual(claims.read_state(root/'promo-claims-state.json')['claims']['150:1384']['status'],'claimed_verified')
            self.assertEqual((root/'promo-claims-state.json').stat().st_mode&0o777,0o600)

    def test_raw_browser_errors_are_redacted_and_claim_journal_survives(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ,{'ALIENWARE_DEVICE':'Pi'}):
            root=Path(d);(root/'promo-claims.json').write_text(json.dumps({'enabled':True,'account':'Owner','browser':sys.executable}))
            def fail(*args, **kwargs):
                state=args[-2];state['claims']['150:1384']={'status':'submitting','arp':10,'beforeBalance':100}
                claims.write_state(args[-1],state)
                raise RuntimeError('secret-cookie-and-token')
            with patch('worker.parse_account',return_value={'redeemableArp':100}),patch.object(claims,'browser_run',side_effect=fail):
                result=claims.run(root,None,'Owner',markup(day(1,'10 ARP',button(1384))))
            self.assertNotIn('secret',json.dumps(result))
            self.assertEqual(claims.read_state(root/'promo-claims-state.json')['claims']['150:1384']['status'],'submitting')


class JournalDurabilityTests(unittest.TestCase):
    def test_verified_credit_never_downgrades_after_later_spending(self):
        state={'claims':{'150:1384':{'status':'claimed_verified','beforeBalance':100,'arp':10}}}
        done=promo_calendar.describe(markup(day(1,'10 ARP',marker(1384,False))))['days']
        claims.reconcile(state,'150',done,20)
        self.assertEqual(state['claims']['150:1384']['status'],'claimed_verified')

class BrowserOutcomeTests(unittest.TestCase):
    def scenario(self, outcome='success', credit=True, widget_timeout=False):
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        class Timeout(Exception): pass
        root=Path(self.temp.name);path=root/'promo-claims-state.json'
        state={'version':1,'claims':{}}
        ready=markup(day(1,'10 ARP',button(1384)+marker(1384)))
        done=markup(day(1,'10 ARP',marker(1384,False)))
        snapshots=[(ready,{'redeemableArp':100},promo_calendar.describe(ready)['days'])]*2
        snapshots.append((done,{'redeemableArp':110 if credit else 100},promo_calendar.describe(done)['days']))
        index=iter(snapshots)
        page=MagicMock();page.evaluate.return_value=False;page.expect_response.return_value.__enter__.return_value.value.json.return_value={'success':outcome!='rejected'}
        if outcome=='timeout':page.expect_response.return_value.__exit__.side_effect=Timeout()
        button_mock=MagicMock()
        def clicked(**kwargs):
            on_disk=claims.read_state(path)
            self.assertEqual(on_disk['claims']['150:1384']['status'],'submitting')
        button_mock.click.side_effect=clicked
        context=MagicMock();context.new_page.return_value=page
        browser=MagicMock();browser.new_context.return_value=context
        p=MagicMock();p.chromium.connect_over_cdp.return_value=browser
        @contextmanager
        def session():yield p
        @contextmanager
        def launch(*args, **kwargs):yield 'http://127.0.0.1:12345'
        api=SimpleNamespace(sync_playwright=session,TimeoutError=Timeout)
        listeners={}
        page.on.side_effect=lambda event,callback:listeners.update({event:callback})
        solve=None
        if widget_timeout:
            def solve(page,submitted,deadline):
                listeners['request'](SimpleNamespace(url='https://www.alienwarearena.com/promotional-calendar/claim/150/1384',method='POST',post_data='{"token":"fixture-only-pass"}'))
                self.assertTrue(submitted())
                raise Timeout()
        with patch.dict(sys.modules,{'playwright.sync_api':api}),patch.object(claims,'chromium',launch),patch.object(claims,'browser_cookies',return_value=[]),patch.object(claims,'native_snapshot',side_effect=lambda *args:next(index,snapshots[-1])),patch.object(claims,'claim_button',return_value=button_mock),patch.object(claims,'visible_challenge',return_value=True):
            result=claims.browser_run(root,None,'Owner',{'browser':sys.executable},state,path,solve=solve)
        self.assertEqual(button_mock.click.call_count,1)
        context.close.assert_called_once()
        browser.close.assert_called_once()
        return result,state

    def setUp(self):self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)

    def test_native_success_counts_exact_arp_after_server_marker_and_credit(self):
        result,state=self.scenario()
        self.assertEqual(result['status'],'claimed_verified')
        self.assertEqual(result['arpCredited'],10)
        self.assertEqual(state['claims']['150:1384']['status'],'claimed_verified')

    def test_native_success_without_balance_credit_stays_pending(self):
        result,state=self.scenario(credit=False)
        self.assertEqual(result['arpCredited'],0)
        self.assertEqual(result['status'],'claimed_pending_credit')

    def test_interactive_challenge_pauses_without_second_click(self):
        result,state=self.scenario('timeout')
        self.assertEqual(result['status'],'requires_interaction')
        self.assertEqual(state['claims']['150:1384']['status'],'requires_interaction')
        self.assertEqual(result['arpCredited'],0)

    def test_widget_teardown_timeout_waits_for_native_result_after_submission(self):
        result,state=self.scenario(widget_timeout=True)
        self.assertEqual(result['status'],'claimed_verified')
        self.assertEqual(result['arpCredited'],10)
        record=state['claims']['150:1384']
        self.assertEqual(record['requestMethod'],'POST')
        self.assertEqual(record['tokenLength'],17)
        self.assertNotIn('fixture-only-pass',json.dumps(record))

    def test_native_rejection_is_not_treated_as_credit(self):
        result,state=self.scenario('rejected')
        self.assertEqual(result['status'],'rejected')
        self.assertEqual(result['arpCredited'],0)

if __name__=='__main__':unittest.main()
