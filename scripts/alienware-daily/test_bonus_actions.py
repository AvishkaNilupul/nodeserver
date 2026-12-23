import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs

import bonus_actions as bonus
import worker
from test_worker import account_page

PATH='/control-center/battle-pass/4'


class Response:
    def __init__(self,value): self.value=value
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def read(self,limit): return self.value


class Site:
    def __init__(self):
        self.started=False;self.free=True;self.extra='';self.ids=['77'];self.gift_awarded=False
        self.arp=123;self.fragments=0;self.requests=[];self.timeout=None;self.expired=False;self.block=False
        self.owner='Owner';self.api_success=True

    def control(self):
        return (account_page(self.owner).replace('arp_balance = 123;',f'arp_balance = {self.arp};')
                + f'var fragment_balance = {self.fragments};<a href="{PATH}">Battle Pass</a>'
                + bonus.NOTIFICATIONS + bonus.GIFT_PREFIX+'0')

    def read(self,opener,path):
        if path=='/control-center': return self.control()
        if path==bonus.NOTIFICATIONS:
            return json.dumps({'success':self.api_success,'notifications':[
                {'type':'birthday_gift','notificationId':gift_id} for gift_id in self.ids]})
        if path==PATH:
            text=self.control()
            if self.started: return text+'Your Battle Pass Has Started!'
            if self.free: text+='Everything on AWA will always be free!'
            return (text+'<form method="post" action="/battle-pass/4/start">'
                    +'<input type="hidden" name="_csrf_token" value="private-test-token">'+self.extra+'</form>')
        raise AssertionError(path)

    def open(self,request,timeout):
        self.requests.append(request)
        if self.block:raise HTTPError(request.full_url,403,'blocked',{},None)
        if self.timeout=='before':raise TimeoutError('private-test-token')
        if request.full_url.endswith('/battle-pass/4/start'):
            assert parse_qs(request.data.decode())=={'_csrf_token':['private-test-token']}
            self.started=True;value=b'ok'
        else:
            assert request.full_url==worker.ORIGIN+bonus.GIFT_PREFIX+'77'
            assert request.data==b''
            if self.expired: reply={'status':'expired','success':False}
            elif self.gift_awarded: reply={'status':'already_awarded','success':False}
            else:
                self.gift_awarded=True;self.arp+=50;self.fragments+=5
                reply={'status':'awarded','success':True}
            value=json.dumps(reply).encode()
        if self.timeout=='after':raise TimeoutError('private-test-token')
        return Response(value)


class BonusActionTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.directory=Path(self.temp.name);self.site=Site()
        self.config={'account':'Owner','autoStartFreePass':True,'claimBirthdayGift':True}
        (self.directory/'bonus-actions.json').write_text(json.dumps(self.config))

    def tearDown(self):self.temp.cleanup()
    def action(self,method):
        with patch('worker.request_html',side_effect=self.site.read):
            obj=bonus.BonusActions(self.directory,self.site,'Owner')
            return getattr(obj,method)(self.site.control())

    def test_future_free_pass_starts_once_from_its_native_form(self):
        result=self.action('enroll')
        self.assertEqual(result['status'],'started_verified')
        self.assertEqual(result['path'],PATH)
        self.assertEqual(self.action('enroll')['status'],'already_active')
        self.assertEqual(len(self.site.requests),1)

    def test_already_active_pass_needs_no_mutation(self):
        self.site.started=True
        self.assertEqual(self.action('enroll')['status'],'already_active')
        self.assertEqual(self.site.requests,[])

    def test_paid_or_consent_or_unadvertised_free_pass_is_not_submitted(self):
        for extra,free in [('<input type="hidden" name="price" value="10">',True),
                           ('<input type="checkbox" name="agree">',True),('',False)]:
            self.site.extra=extra;self.site.free=free
            self.assertEqual(self.action('enroll')['status'],'requires_interaction')
        self.assertEqual(self.site.requests,[])

    def test_enrollment_lost_response_recovers_from_started_page(self):
        self.site.timeout='after';self.action('enroll');self.site.timeout=None
        self.assertEqual(self.action('enroll')['status'],'started_verified')
        self.assertEqual(len(self.site.requests),1)

    def test_uncommitted_uncertain_enrollment_does_not_blindly_repeat(self):
        self.site.timeout='before';self.action('enroll');self.site.timeout=None
        self.assertEqual(self.action('enroll')['status'],'enrollment_unverified')
        self.assertEqual(len(self.site.requests),1)

    def test_birthday_uses_issued_id_and_confirms_both_balances_once(self):
        result=self.action('birthday')
        self.assertEqual((result['status'],result['arpCredited'],result['fragmentsCredited']),('claimed_verified',50,5))
        self.action('birthday')
        self.assertEqual(len(self.site.requests),1)
        self.assertEqual((self.site.arp,self.site.fragments),(173,5))

    def test_no_birthday_or_invalid_id_does_not_claim_or_change_dates(self):
        for ids in [[],['../account/password'],['0'],['https://other.example/1']]:
            self.site.ids=ids
            self.assertEqual(self.action('birthday')['status'],'not_available')
        self.assertEqual(self.site.requests,[])

    def test_expired_and_previously_awarded_gifts_are_not_counted_as_new_credit(self):
        self.site.expired=True
        self.assertEqual(self.action('birthday')['status'],'expired')
        self.action('birthday');self.assertEqual(len(self.site.requests),1)
        # A separate account-state fixture for a gift awarded before tracking.
        (self.directory/'bonus-actions-state.json').unlink()
        self.site.expired=False;self.site.gift_awarded=True
        result=self.action('birthday')
        self.assertEqual(result['status'],'already_awarded')
        self.assertEqual(result['totalFreeFragments'],0)

    def test_gift_lost_response_uses_native_already_awarded_without_duplicate_credit(self):
        self.site.timeout='after';self.action('birthday');self.site.timeout=None
        self.site.ids=[] # Pending ID came from a previous own notification read.
        result=self.action('birthday')
        self.assertEqual(result['status'],'claimed_verified')
        self.assertEqual(result['totalArpCredited'],50)
        self.assertEqual((self.site.arp,self.site.fragments),(173,5))
        self.assertEqual(len(self.site.requests),2)

    def test_verification_gate_pauses_without_repeated_attempts(self):
        self.site.block=True
        self.assertEqual(self.action('birthday')['status'],'requires_verification')
        self.site.block=False
        self.assertEqual(self.action('birthday')['status'],'requires_verification')
        self.assertEqual(len(self.site.requests),1)

    def test_failed_notification_read_and_wrong_account_stop_before_post(self):
        self.site.api_success=False
        self.assertEqual(self.action('birthday')['status'],'unavailable')
        self.site.api_success=True;self.site.owner='Other'
        self.assertEqual(self.action('birthday')['status'],'unavailable')
        self.assertEqual(self.site.requests,[])

    def test_journal_and_result_exclude_csrf_and_raw_notification_messages(self):
        result=self.action('enroll')
        self.assertNotIn('private-test-token',json.dumps(result))
        self.assertNotIn('private-test-token',(self.directory/'bonus-actions-state.json').read_text())

    def test_configuration_is_bound_to_its_account(self):
        self.config['account']='Other'
        (self.directory/'bonus-actions.json').write_text(json.dumps(self.config))
        with self.assertRaises(worker.VisitError):bonus.BonusActions(self.directory,self.site,'Owner')
