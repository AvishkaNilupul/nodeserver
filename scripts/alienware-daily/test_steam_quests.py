from collections import Counter
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import steam_quests as sq
from test_worker import account_page

NOW = datetime(2026, 12, 23, 11, tzinfo=timezone.utc)
SID = '76561198000000000'
PATH = '/steam/quests/fixture-1'
CONTROL = account_page('Owner') + f'var steamId = "{SID}";' + f'<table><tr><td><a href="{PATH}">Quest</a></td></tr></table>'

def page(app=730, enrolled=False, complete=False, start=True, sync=False, options=''):
    return '<main><h1 id="quest-title">Fixture Quest</h1>Play this game for 1 hour. Complete this quest and you will receive 15 ARP.' + (
        f'<a href="steam://run/{app}">Launch Game</a>' if enrolled else f'<a href="https://store.steampowered.com/app/{app}/">Visit Steam</a>' if app else '') + (
        '<div>You have completed this quest.</div><div role="progressbar" aria-valuenow="101"></div>' if complete else '') + (
        '<a class="btn-start-quest">Start Quest</a>' if start else '') + (
        '<a class="btn-check-owned-games">Check Games</a>' if sync else '') + options + '</main><script>' + (
        '/ajax/user/steam/quests/start-select-own/fixture-1' if options else '/ajax/user/steam/quests/start/fixture-1') + ' /ajax/user/steam/quests/check-owned-games/fixture-1</script>'

def log_group(rewards, kind='Steam Quest', total=None, day='2026-12-23'):
    # Layout of the site's ARP log on 2026-12-23.
    cell=lambda arrow,amount,date:(f'<div class="col-lg-1"><span>{arrow}</span></div><div class="col-lg-1"><i class="fa-check"></i></div>'
        f'<div class="col-lg-5">{kind}</div><div class="col-lg-3">{amount}</div><div class="col-lg-2">{date}</div></div>')
    return ('<div class="row card-table-row mx-0">'+cell('&#9660;',sum(rewards) if total is None else total,day)+'<div class="card-table-row-details" style="display: none;">'
        +''.join('<div class="row details-row-item mx-0">'+cell('',amount,'') for amount in rewards)+'</div>')

class Bridge:
    def __init__(self, games=None):
        self.status = dict(steamID=SID, enabled=True, phase='idle', inventoryAt=NOW.isoformat(), inventory=games or [], recent=[], command=None)
        self.calls = []
    def call(self, action, body=None):
        if action == 'command':
            self.calls.append(body.copy())
            self.status.update(phase='queued', command={**body, 'id':'job-' + str(len(self.calls))})
        return {**self.status}

class SteamTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root/'steam-automation.json').write_text(json.dumps(dict(account='Owner', enabled=True)))
        self.bridge = Bridge([dict(appId=730, name='Counter-Strike 2', minutes=100, licensed=True)])
        self.planner = sq.SteamQuests(self.root, None, 'Owner', now=NOW, bridge=self.bridge)
        self.html = page()
        self.logs = ''
        self.planner.get = lambda path: CONTROL
        self.planner.source = lambda path: sq.parse_source(self.html, path)
        self.actions = []
        def native(source, action, value=None):
            self.actions.append((action,value))
            self.html = page(enrolled=True, start=False)
            return True
        self.planner.native = native
        self.request = patch('steam_quests.worker.request_html', side_effect=lambda _op, path: self.logs)
        self.request.start(); self.addCleanup(self.request.stop)

    def test_parses_native_raw_progress_over_100_and_exact_internal_selection(self):
        source = sq.parse_source(page(complete=True, options='<select><option value="20278">Counter-Strike: 2</option></select>'), PATH)
        self.assertTrue(source['complete']); self.assertEqual(source['requiredMinutes'],60)
        self.assertEqual(source['options'][0]['value'],'20278')
        self.assertIn('start-select-own',source['actions'])
        self.assertNotIn('start-early',source['actions'])

    def test_event_targets_require_personal_and_community_hours(self):
        source = sq.parse_source('<main><div role="progressbar" aria-valuenow="33071"></div>This event is LIVE! Your Total Hours: 2 6,000 of 15,000 hour(s) 20 ARP Community: 5000 hour(s) Personal: 1 hour(s) 20 ARP Community: 10000 hour(s) Personal: 2 hour(s)</main>', '/steam/community-event/fixture')
        self.assertFalse(source['complete'])
        self.assertEqual(source['requiredMinutes'],120)
        self.assertEqual(sq.eligible_event_arp(source),20)

    def test_enrolls_before_play_and_repeated_planning_does_not_duplicate_command(self):
        result = self.planner.run(CONTROL)
        self.assertEqual(self.actions,[('start',None)])
        self.assertEqual(self.bridge.calls[0]['minutes'],61)
        self.assertEqual(result['items'][0]['status'],'queued')
        self.planner.run(CONTROL)
        self.assertEqual(len(self.bridge.calls),1)

    def test_identity_mismatch_cannot_enroll_or_submit(self):
        self.bridge.status['steamID']='76561198000000001'
        self.assertEqual(self.planner.run(CONTROL)['status'],'linked_account_mismatch')
        self.assertFalse(self.actions); self.assertFalse(self.bridge.calls)

    def test_paid_game_refused_and_free_game_uses_only_license_command(self):
        self.html=page(app=219150)
        with patch.object(self.planner,'is_free',return_value=False):
            result=self.planner.run(CONTROL)
        self.assertEqual(result['items'][0]['status'],'requires_ownership')
        self.assertFalse(self.bridge.calls); self.assertFalse(self.actions)
        with patch.object(self.planner,'is_free',return_value=True):
            self.planner.run(CONTROL)
        self.assertEqual(self.bridge.calls[0]['kind'],'license')
        self.assertFalse(self.actions)

    def test_choose_own_uses_native_internal_id_and_matches_punctuation(self):
        self.html=page(app=None, options='<select><option value="20278">Counter-Strike: 2</option></select>')
        self.planner.run(CONTROL)
        self.assertEqual(self.actions,[('start-select-own','20278')])
        self.assertEqual(self.bridge.calls[0]['apps'],[730])

    def test_recorded_minutes_are_applied_once_and_finished_session_is_not_replayed(self):
        self.planner.run(CONTROL)
        before=[dict(appId=730,minutes=100)];after=[dict(appId=730,minutes=161)]
        self.bridge.status.update(phase='completed',result=dict(before=before,after=after))
        result=self.planner.run(CONTROL)
        self.assertEqual(result['items'][0]['playedMinutes'],61)
        self.assertEqual(result['items'][0]['status'],'awaiting_credit')
        self.planner.run(CONTROL)
        self.assertEqual(len(self.bridge.calls),1)
        self.assertEqual(self.planner.state['campaigns']['quests:fixture-1']['playedMinutes'],61)

    def test_lost_command_response_reconciles_same_key(self):
        self.planner.run(CONTROL)
        pending=self.planner.state['pending'].copy()
        self.bridge.status.update(phase='idle',command=None)
        self.planner.reconcile_command(self.bridge.status)
        self.assertEqual(self.bridge.calls[-1]['key'],pending['key'])

    def test_credit_needs_native_complete_new_log_and_lifetime_then_is_consumed_once(self):
        self.planner.run(CONTROL)
        record=self.planner.state['campaigns']['quests:fixture-1']
        source=sq.parse_source(page(complete=True),PATH)
        row='Steam Quest 15 2026-12-23'
        self.planner.verify_credit(source, record, dict(lifetimeArp=456), [row])
        self.assertEqual(record['verifiedArp'],0)
        self.planner.verify_credit(source, record, dict(lifetimeArp=471), [row])
        self.assertEqual(record['verifiedArp'],15)
        self.planner.verify_credit(source, record, dict(lifetimeArp=471), [row])
        self.assertEqual(self.planner.state['usedRows'],{row:1})
        other={**record,'verifiedArp':0}
        self.planner.verify_credit(source, other, dict(lifetimeArp=471), [row])
        self.assertEqual(other['verifiedArp'],0)

    def test_unrelated_larger_reward_cannot_be_claimed_for_smaller_quest(self):
        self.planner.run(CONTROL);record=self.planner.state['campaigns']['quests:fixture-1']
        self.planner.verify_credit(sq.parse_source(page(complete=True),PATH),record,dict(lifetimeArp=481),['Steam Quest 25 2026-12-23'])
        self.assertEqual(record['verifiedArp'],0)

    def finish(self, record, rewards, lifetime, reward=25, **journal):
        self.planner.state['usedRows']=journal.pop('used',{})
        record.update(verifiedArp=0,baselineLifetime=journal.pop('before'),usedAtBaseline={},baselineRows=journal.pop('baseline',{}))
        source=sq.parse_source(page(complete=True).replace('15 ARP',f'{reward} ARP'),PATH)
        self.planner.verify_credit(source,record,dict(lifetimeArp=lifetime),sq.log_rows(log_group(rewards)))
        return record

    def test_two_rewards_added_into_one_daily_total_are_both_verified(self):
        self.planner.run(CONTROL);base=self.planner.state['campaigns']['quests:fixture-1']
        # The other reward was there before this quest started.
        record=self.finish({**base},[25,15],119,before=94,baseline={'\u25bc Steam Quest 15 2026-12-23':1})
        self.assertEqual((record['status'],record['verifiedArp']),('completed',25))
        # The other reward was credited meanwhile and belongs to another quest.
        record=self.finish({**base},[25,15],244,before=204,used={'\u25bc Steam Quest 15 2026-12-23':1})
        self.assertEqual((record['status'],record['verifiedArp']),('completed',25))
        self.assertEqual(self.planner.state['usedRows'],{'Steam Quest 15 2026-12-23':1,'Steam Quest 25 2026-12-23':1})

    def test_old_reward_in_the_total_is_never_counted_again(self):
        self.planner.run(CONTROL);base=self.planner.state['campaigns']['quests:fixture-1']
        old={'\u25bc Steam Quest 15 2026-12-23':1}
        record=self.finish({**base},[15],300,reward=15,before=204,used=old)
        self.assertEqual((record['status'],record['verifiedArp']),('credit_unverified',0))
        record=self.finish({**base},[25,15],300,reward=15,before=204,baseline=old)
        self.assertEqual((record['status'],record['verifiedArp']),('credit_unverified',0))

    def test_log_parts_are_used_only_when_they_add_up(self):
        self.assertEqual(sq.log_rows(log_group([25,15])),['Steam Quest 25 2026-12-23','Steam Quest 15 2026-12-23'])
        self.assertEqual(sq.log_rows(log_group([25,15],total=50)),['\u25bc Steam Quest 50 2026-12-23'])
        self.assertEqual(sq.log_rows(log_group([],total=40)),['\u25bc Steam Quest 40 2026-12-23'])
        self.assertEqual(sq.log_rows(log_group([16],kind='Twitch Passive')),['\u25bc Twitch Passive 16 2026-12-23'])

    def test_event_and_quest_rewards_stay_apart(self):
        rows=sq.log_rows(log_group([25])+log_group([30,20],kind='Steam Community Event Reward'))
        self.assertEqual(dict(sq.credit_rows(rows)),{'Steam Quest 25 2026-12-23':1})
        self.assertEqual(dict(sq.credit_rows(rows,True)),{'Steam Community Event Reward 30 2026-12-23':1,'Steam Community Event Reward 20 2026-12-23':1})

    def test_warmup_is_bounded_and_not_repeated_when_library_still_missing(self):
        self.html=page(start=False,sync=True)
        self.planner.native=lambda *_args: True
        self.planner.run(CONTROL)
        self.assertEqual(self.bridge.calls[0]['minutes'],20)
        self.bridge.status.update(phase='completed',result=dict(before=[dict(appId=730,minutes=100)],after=[dict(appId=730,minutes=120)]))
        self.planner.run(CONTROL)
        self.assertEqual(len(self.bridge.calls),1)

    def test_two_failed_attempts_need_review(self):
        self.planner.state['campaigns']['quests:fixture-1']=dict(failedAttempts=2,playedMinutes=0,verifiedArp=0)
        self.assertEqual(self.planner.run(CONTROL)['items'][0]['status'],'needs_review')
        self.assertFalse(self.bridge.calls)

    def test_changed_markup_is_explicit_and_other_tasks_can_continue(self):
        self.html='changed'
        self.assertEqual(self.planner.run(CONTROL)['items'][0]['status'],'source_unavailable')
        self.assertFalse(self.bridge.calls)

    def test_enrolled_quest_runs_before_optional_library_warmup(self):
        other='/steam/quests/aimlabs'
        control=CONTROL+f'<table><tr><td><a href="{other}">Aimlabs</a></td></tr></table>'
        self.bridge.status['inventory'].append(dict(appId=714010,name='Aimlabs',minutes=0,licensed=True))
        self.planner.source=lambda path:sq.parse_source(page(enrolled=True) if path==PATH else page(app=714010,start=False,sync=True),path)
        self.planner.sync=lambda source:source
        self.planner.run(control)
        self.assertEqual(self.bridge.calls[0]['kind'],'play')
        self.assertEqual(self.bridge.calls[0]['apps'],[730])

    def test_failed_warmup_before_playing_can_retry_after_inventory(self):
        self.html=page(start=False,sync=True)
        self.planner.sync=lambda source:source
        self.planner.run(CONTROL)
        self.bridge.status.update(phase='failed',result={})
        self.planner.run(CONTROL)
        self.assertEqual(self.bridge.calls[-1]['kind'],'inventory')
        record=self.planner.state['campaigns']['quests:fixture-1']
        self.assertNotIn('warmupAt',record)
        self.bridge.status.update(phase='completed',result=dict(after=[dict(appId=730,minutes=100)]))
        self.planner.run(CONTROL)
        self.assertEqual(self.bridge.calls[-1]['kind'],'play')
        self.assertNotEqual(self.bridge.calls[0]['key'],self.bridge.calls[-1]['key'])

    def test_interrupted_play_requires_inventory_and_recovers_only_new_recorded_minutes(self):
        self.planner.run(CONTROL)
        self.bridge.status.update(phase='failed',result=dict(before=[dict(appId=730,minutes=100)]))
        self.planner.run(CONTROL)
        self.assertEqual(self.bridge.calls[-1]['kind'],'inventory')
        self.bridge.status.update(phase='completed',result=dict(after=[dict(appId=730,minutes=120)]))
        self.planner.run(CONTROL)
        record=self.planner.state['campaigns']['quests:fixture-1']
        self.assertEqual(record['playedMinutes'],20)
        self.assertEqual(self.bridge.calls[-1]['kind'],'play')
        self.assertEqual(self.bridge.calls[-1]['minutes'],41)

    def test_failed_inventory_uses_a_new_retry_key_and_stops_after_three(self):
        self.bridge.status['inventoryAt']=None
        self.planner.run(CONTROL)
        for number in range(3):
            self.bridge.status.update(phase='failed',result={})
            self.planner.run(CONTROL)
        self.assertEqual(len(self.bridge.calls),3)
        self.assertEqual(len({c['key'] for c in self.bridge.calls}),3)
        self.assertEqual(self.planner.state['inventoryFailures'],3)

    def test_active_commands_check_soon_without_changing_idle_schedule(self):
        scheduled=NOW+timedelta(minutes=30)
        self.assertEqual(sq.next_check({'status':'checked','phase':'queued'},scheduled,NOW),NOW+timedelta(minutes=2))
        self.assertEqual(sq.next_check({'status':'checked','phase':'playing'},scheduled,NOW),NOW+timedelta(minutes=10))
        self.assertEqual(sq.next_check({'status':'checked','phase':'completed'},scheduled,NOW),scheduled)
        self.assertEqual(sq.next_check({'status':'unavailable'},scheduled,NOW),scheduled)

    def test_journal_account_and_unsafe_source_are_rejected(self):
        with self.assertRaises(ValueError):sq.parse_source(page(),'/logout')
        (self.root/'steam-automation-state.json').write_text(json.dumps({'account':'Other'}))
        with self.assertRaisesRegex(ValueError,'account_mismatch'):sq.SteamQuests(self.root,None,'Owner')

if __name__=='__main__':unittest.main()
