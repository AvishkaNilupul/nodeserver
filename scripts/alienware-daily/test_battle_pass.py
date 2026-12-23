import json
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs

import worker
from test_worker import account_page

PATH = '/control-center/battle-pass/3'
CONTROL = f'<a href="{PATH}">Battle Pass</a>'


def page(state='claimable', balance=123, fields='', action='/battle-pass/claim/99', started=True):
    html = account_page().replace('arp_balance = 123;', f'arp_balance = {balance};')
    html += 'Your Battle Pass Has Started!' if started else 'Start Battle Pass'
    html += f'<strong data-token-count>20</strong><div class="bp-marker" data-milestone-id="72" data-state="{state}" title="25 ARP">'
    if state != 'claimed':
        html += f'<form method="post" action="{action}" data-claim-form data-milestone-id="72"><input name="_csrf_token" value="private-test-token">{fields}</form>'
    return html + '</div>'


class Response:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self): return b'ok'


class Opener:
    def __init__(self): self.requests = []
    def open(self, request, timeout):
        self.requests.append(request)
        return Response()


class BattlePassTests(unittest.TestCase):
    def test_real_claim_form_and_server_marker_verify_reward_and_balance(self):
        opener = Opener()
        with patch.object(worker, 'request_html', side_effect=[page(), page('claimed', 148)]):
            result = worker.collect_battle_pass(opener, CONTROL, 'Owner')
        self.assertEqual(result['status'], 'claimed_verified')
        self.assertEqual(result['arpCredited'], 25)
        self.assertEqual(result['tokens'], 20)
        self.assertEqual(result['claimed'], [{'milestone': '72', 'title': '25 ARP'}])
        self.assertEqual(parse_qs(opener.requests[0].data.decode()), {'_csrf_token': ['private-test-token']})
        self.assertNotIn('private-test-token', json.dumps(result))

    def test_successful_http_without_claimed_marker_is_not_a_verified_reward(self):
        opener = Opener()
        with patch.object(worker, 'request_html', side_effect=[page(), page()]):
            result = worker.collect_battle_pass(opener, CONTROL, 'Owner')
        self.assertEqual(result['status'], 'claim_unverified')
        self.assertEqual(result['claimed'], [])
        self.assertEqual(len(opener.requests), 1)

    def test_never_enrolls_spends_or_submits_external_forms(self):
        for html in [page(started=False), page(fields='<input name="price" value="100">'),
                     page(action='https://other.example/battle-pass/claim/99'),
                     page(action='/battle-pass/3/start')]:
            opener = Opener()
            with patch.object(worker, 'request_html', return_value=html):
                worker.collect_battle_pass(opener, CONTROL, 'Owner')
            self.assertEqual(opener.requests, [])

    def test_wrong_account_or_login_challenge_stops_before_mutation(self):
        for html in [page().replace('user_username = "Owner"', 'user_username = "Other"'), '<title>Log in to your account</title>']:
            opener = Opener()
            with patch.object(worker, 'request_html', return_value=html):
                result = worker.collect_battle_pass(opener, CONTROL, 'Owner')
            self.assertEqual(opener.requests, [])
            self.assertEqual(result['status'], 'unavailable')

    def test_claimed_rewards_are_not_submitted_again(self):
        opener = Opener()
        with patch.object(worker, 'request_html', return_value=page('claimed')):
            result = worker.collect_battle_pass(opener, CONTROL, 'Owner')
        self.assertEqual(opener.requests, [])
        self.assertEqual(result['status'], 'checked')

    def test_no_pass_link_makes_no_requests(self):
        with patch.object(worker, 'request_html') as read:
            result = worker.collect_battle_pass(Opener(), '', 'Owner')
        read.assert_not_called()
        self.assertEqual(result['status'], 'not_available')

    def test_failure_message_cannot_disclose_csrf(self):
        with patch.object(worker, 'request_html', side_effect=Exception('private-test-token')):
            result = worker.collect_battle_pass(Opener(), CONTROL, 'Owner')
        self.assertNotIn('private-test-token', json.dumps(result))
