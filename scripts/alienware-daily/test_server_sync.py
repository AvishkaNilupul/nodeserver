import json
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request

import server_sync as sync


class Response:
    def __init__(self,body):self.body=body
    def __enter__(self):return self
    def __exit__(self,*args):pass
    def read(self,limit):return json.dumps(self.body).encode()


class ServerSyncTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.directory=Path(self.temp.name)
        def write(name,value):(self.directory/name).write_text(json.dumps(value))
        write('server-sync.json',{'account':'Owner','endpoint':'https://dashboard.example.test/api/alienware/phone-sync','secret':'fixture-secret-'*5})
        write('state.json',{'account':'Owner','status':'daily_rewards_recorded','redeemableArp':100,'cookie':'private-cookie',
                            'twitchPlayback':{'status':'credit_verified','token':'private-token','before':{'password':'private'}}})
        write('twitch.json',{'login':'owner_twitch','token':'private-twitch-token'})
        write('account-metadata.json',{'account':'Owner','email':'owner@example.test','password':'private-password'})
        write('giveaway-keys.json',{'account':'Owner','keys':[{'giveawayId':123,'title':'Fixture','code':'FAKE-GAME-CODE','assignedAt':None}]})

    def tearDown(self):self.temp.cleanup()

    def test_current_email_uses_native_disabled_field_not_pending_change(self):
        html='''<input type="text" disabled="disabled" value="current@example.test">
        <input name="change_email[pendingEmail][first]" type="email" value="pending@example.test">
        <input id="current_address" type="text" disabled value="Street address">
        <input type="password" value="private-password">'''
        self.assertEqual(sync.EmailInput(html).email,'current@example.test')

    def test_publish_omits_auth_sessions_and_uses_scoped_header(self):
        seen=[]
        def open_url(req,timeout):
            seen.append(req)
            return Response({'success':True,'account':'Owner'})
        result=sync.publish(self.directory,'Owner',open_url=open_url)
        payload=json.loads(seen[0].data)
        self.assertEqual(result['status'],'synced')
        self.assertNotIn('private-',json.dumps(payload))
        self.assertEqual(payload['keys'][0]['code'],'FAKE-GAME-CODE')
        self.assertTrue(seen[0].get_header('Authorization').startswith('Bearer fixture-secret-'))
        self.assertNotIn('fixture-secret',json.dumps(result))
        self.assertNotIn('FAKE-GAME-CODE',(self.directory/'server-sync-state.json').read_text())

    def test_unchanged_snapshot_sends_heartbeat_without_codes(self):
        seen=[]
        def open_url(req,timeout):seen.append(json.loads(req.data));return Response({'success':True,'account':'Owner'})
        sync.publish(self.directory,'Owner',open_url=open_url)
        result=sync.publish(self.directory,'Owner',open_url=open_url)
        self.assertEqual(result['status'],'heartbeat')
        self.assertEqual(set(seen[1]),{'version','account','heartbeatOnly','phoneReportedAt'})

    def test_opportunity_metadata_survives_without_session_fields(self):
        path = self.directory / 'state.json'
        state = json.loads(path.read_text())
        state['opportunities'] = {'status': 'checked', 'checkedAt': '2026-12-23T12:00:00Z',
            'token': 'private-session', 'items': [{'id': 'daily:1', 'kind': 'daily', 'path': '/quests/1',
            'title': 'Gift', 'status': 'needs_interaction', 'note': 'Normal game play required',
            'rewardArp': None, 'cookie': 'private-cookie'}]}
        path.write_text(json.dumps(state))
        result = sync.build_payload(self.directory, 'Owner')['snapshot']['opportunities']
        self.assertEqual(result['items'][0]['path'], '/quests/1')
        self.assertEqual(result['checkedAt'], '2026-12-23T12:00:00Z')
        self.assertNotIn('private-', json.dumps(result))

    def test_steam_summary_preserves_progress_but_drops_login_material(self):
        path=self.directory/'state.json';state=json.loads(path.read_text())
        state['steamAutomation']={'status':'checked','steamID':'76561198000000000','phase':'playing',
            'verifiedArp':15,'playingApps':[730],'refreshToken':'private-token',
            'items':[{'path':'/steam/quests/fixture','title':'CS2','status':'playing','requiredMinutes':60,
                      'playedMinutes':0,'appId':730,'verifiedArp':0,'password':'private-password'}]}
        path.write_text(json.dumps(state))
        out=sync.build_payload(self.directory,'Owner')['snapshot']['steamAutomation']
        self.assertEqual(out['items'][0]['requiredMinutes'],60)
        self.assertEqual(out['playingApps'],[730]);self.assertNotIn('private-',json.dumps(out))

    def test_server_missing_record_requests_a_full_resync(self):
        sync.publish(self.directory,'Owner',open_url=lambda r,timeout:Response({'success':True,'account':'Owner'}))
        seen=[]
        def open_url(req,timeout):
            body=json.loads(req.data);seen.append(body)
            if body.get('heartbeatOnly'):raise HTTPError(req.full_url,409,'Full sync required',{},None)
            return Response({'success':True,'account':'Owner'})
        self.assertEqual(sync.publish(self.directory,'Owner',open_url=open_url)['status'],'synced')
        self.assertEqual(len(seen),2)
        self.assertIn('keys',seen[1])

    def test_mismatched_archive_and_insecure_endpoint_make_no_request(self):
        def no_request(*a,**kw):self.fail('Unexpected outgoing request')
        archive=self.directory/'giveaway-keys.json';value=json.loads(archive.read_text());value['account']='Other';archive.write_text(json.dumps(value))
        self.assertEqual(sync.publish(self.directory,'Owner',open_url=no_request)['status'],'unavailable')
        value['account']='Owner';archive.write_text(json.dumps(value))
        config=self.directory/'server-sync.json';value=json.loads(config.read_text());value['endpoint']='http://dashboard.example.test/api/alienware/phone-sync';config.write_text(json.dumps(value))
        self.assertEqual(sync.publish(self.directory,'Owner',open_url=no_request)['status'],'unavailable')

    def test_redirect_cannot_send_publisher_secret_to_another_origin(self):
        request=Request('https://dashboard.example.test/api/alienware/phone-sync',data=b'{}',headers={'Authorization':'Bearer fixture'})
        with self.assertRaises(ValueError):sync.DashboardRedirect().redirect_request(request,None,302,'',{},'https://other.example/collect')

    def test_delivery_failures_are_redacted_and_counted_for_alerts(self):
        def bad(*a,**kw):raise RuntimeError('private-authorization-value')
        for count in range(1,4):
            result=sync.publish(self.directory,'Owner',open_url=bad)
            self.assertEqual(result['failureCount'],count)
            self.assertNotIn('private-',json.dumps(result))
