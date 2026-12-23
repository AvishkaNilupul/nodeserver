from datetime import datetime, timezone
import unittest

import opportunities
import worker


class OpportunityTests(unittest.TestCase):
    def test_refreshed_daily_list_replaces_expired_quests_and_uses_current_completion(self):
        html = '''<table><tr><td><a class="quest-title" data-quest-id="2" href="/quests/2">New</a></td>
        <td><span class="quest-item-progress">Complete</span></td><td>7 ARP</td></tr></table>'''
        result = worker.refresh_quest_results(html, [{'id': '1', 'status': 'needs_interaction'},
            {'id': '2', 'status': 'needs_interaction'}])
        self.assertEqual([q['id'] for q in result], ['2'])
        self.assertEqual(result[0]['status'], 'already_complete')
        self.assertEqual(result[0]['rewardArp'], 7)

    def test_refreshed_incomplete_server_state_does_not_reuse_old_success(self):
        html = '''<table><tr><td><a class="quest-title" data-quest-id="2" href="/quests/2">Read</a></td>
        <td><span class="quest-item-progress">Incomplete</span></td></tr></table>'''
        item, = worker.refresh_quest_results(html, [{'id': '2', 'status': 'completed_verified'}])
        self.assertEqual(item['status'], 'not_credited')
    def test_native_steam_status_does_not_confuse_incomplete_with_complete(self):
        html = '''<table><tr><td><a href="/steam/quests/choose-own-1" aria-label="View Choose Your Own Game quest">Quest</a></td>
        <td id="control-center__steam-quest-status-1">Incomplete</td><td style="visibility:hidden">15 ARP</td></tr>
        <tr><td><a href="/steam/quests/aimlabs" aria-label="View Aimlabs quest">Aimlabs</a></td>
        <td id="control-center__steam-quest-status-2">Complete</td><td>25 ARP</td></tr></table>'''
        result = opportunities.describe(html, [])['items']
        self.assertEqual([(r['status'], r['rewardArp']) for r in result], [('requires_playtime', 15), ('complete', 25)])
        self.assertEqual(result[0]['title'], 'Choose Your Own Game')

    def test_game_quests_remain_interactive_and_verified_claims_remain_complete(self):
        quests = [dict(id='1', title='Gift', href='/quests/1', awardOnClick=False, complete=False),
                  dict(id='2', title='Read', href='/ucf/show/2/boards/news/title', awardOnClick=True, complete=False, status='completed_verified')]
        result = opportunities.describe('', quests)['items']
        self.assertEqual([r['status'] for r in result], ['needs_interaction', 'complete'])
        self.assertIsNone(result[0]['rewardArp'])

    def test_purchase_external_and_credential_links_are_never_opportunities(self):
        for path in ['https://evil.test/quests/1', '//evil.test/quests/1', '/logout', '/marketplace/buy/1',
                     '/quests/1?token=private', '/quests/1#private', '/account/oauth/disconnect/twitch', '/steam/quests/x/../../logout']:
            self.assertIsNone(opportunities.safe_path(path), path)
        html = '<a href="https://evil.test/steam/community-event/free">Free</a><a href="/logout">Leave</a>'
        self.assertEqual(opportunities.describe(html, [])['items'], [])

    def test_event_links_deduplicate_and_never_imply_earned_rewards(self):
        html = '<a href="/steam/community-event/hotline-miami">Hotline Miami</a>' * 2
        item, = opportunities.describe(html, [])['items']
        self.assertEqual(item['status'], 'check_eligibility')
        self.assertIsNone(item['rewardArp'])

    def test_existing_approved_automatic_sources_have_separate_states(self):
        now = datetime(2026, 12, 23, tzinfo=timezone.utc)
        result = opportunities.describe('', [], {'store': {'status': 'waiting_open', 'opensAt': '2027-01-17T20:00:00Z'}},
                                        {'path': '/control-center/battle-pass/3'}, now=now)
        self.assertEqual(result['checkedAt'], now.isoformat())
        self.assertEqual([r['status'] for r in result['items']], ['automatic', 'scheduled'])


if __name__ == '__main__':
    unittest.main()
