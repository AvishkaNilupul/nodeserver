"""Publish approved account status and saved codes from phone to the private dashboard."""
import hashlib
from html.parser import HTMLParser
import json
import re
from datetime import datetime, timezone
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener
from urllib.error import HTTPError

ROOT_FIELDS = set('account checkedAt lastSuccessAt startedAt nextAttemptAt phase phaseUpdatedAt status error loginId streakDay calendarDay calendarReward redeemableArp lifetimeArp timeOnSiteArp timeOnSiteCap twitchArp twitchMinutes twitchUnderCap twitchUpdatedAt dailyLoginArp dailyQuestArp earnedSinceTracking netBalanceChangeSinceTracking battlePass rewardActions bonusActions dailyQuests twitchPlayback timeOnSite opportunities steamAutomation'.split())
NESTED_FIELDS = set('status path tokens arpCredited claimed milestone title scion store opensAt fragments verifiedFreeFragments fragmentsSpent totalArpConverted purchases tokensSpent arp reconciled enrollment birthday fragmentsCredited totalArpCredited totalFreeFragments id complete rewardArp error channel creditedDuringRun cap elapsedSeconds polls checkedAt items kind note steamID phase lastError verifiedArp playingApps requiredMinutes playedMinutes appId'.split())


class DashboardRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlsplit(req.full_url)[:2] != urlsplit(newurl)[:2]:
            raise ValueError('unexpected_dashboard_redirect')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def secure_open(request, timeout):
    return build_opener(DashboardRedirect()).open(request, timeout=timeout)


def clean(value, depth=0):
    if depth > 5:
        return None
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value[:300]
    if isinstance(value, list):
        return [clean(v, depth+1) for v in value[:100]]
    if isinstance(value, dict):
        return {k:clean(v, depth+1) for k,v in value.items() if k in NESTED_FIELDS}
    return None


class EmailInput(HTMLParser):
    def __init__(self, html):
        super().__init__(); self.email = None; self.feed(html)
    def handle_starttag(self, tag, attrs):
        a=dict(attrs)
        # Arena shows the current email in an unnamed disabled text input.
        # Pending change-email fields are not the account's current address.
        current_text = not a.get('name') and 'disabled' in a and a.get('type')=='text'
        email_field = ('email' in a.get('name','').lower() or a.get('type')=='email') and not a.get('name','').startswith('change_email[')
        if tag=='input' and (current_text or email_field):
            value=a.get('value','')
            if re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+',value) and len(value)<=254:
                self.email=value


def refresh_inventory(directory, opener, account):
    import worker
    html=worker.request_html(opener,'/control-center');worker.parse_account(html,account)
    keys=json.loads(worker.request_html(opener,'/giveaways/keys'))
    if not isinstance(keys,list):raise ValueError('key_inventory_changed')
    records=[]
    for item in keys:
        if isinstance(item,dict) and item.get('value'):
            records.append({'giveawayId':item.get('giveaway_id'),'title':item.get('giveaway_name'),
                            'code':item['value'],'assignedAt':item.get('assigned_at'),'url':item.get('giveaway_url')})
    archive_path=directory/'giveaway-keys.json'
    if archive_path.exists():
        previous_archive=json.loads(archive_path.read_text())
        if previous_archive.get('account')!=account:raise ValueError('key_archive_account_mismatch')
        merged={str(k['giveawayId']):k for k in previous_archive.get('keys',[])}
        merged.update({str(k['giveawayId']):k for k in records});records=list(merged.values())
    worker.private_json(archive_path,{'account':account,'retrievedAt':datetime.now(timezone.utc).isoformat(),'keys':records})
    # Do not read credentials or date-of-birth fields from the account form.
    html=worker.request_html(opener,'/account');worker.parse_account(html,account)
    email=EmailInput(html).email
    previous={}
    path=directory/'account-metadata.json'
    if path.exists():previous=json.loads(path.read_text())
    if previous.get('account',account)!=account:raise ValueError('metadata_account_mismatch')
    worker.private_json(path,{'account':account,'email':email or previous.get('email','')})
    return {'status':'refreshed','keys':len(records)}


def build_payload(directory, account):
    snapshot=json.loads((directory/'state.json').read_text())
    archive=json.loads((directory/'giveaway-keys.json').read_text())
    if snapshot.get('account')!=account or archive.get('account')!=account:
        raise ValueError('account_mismatch')
    profile={}
    meta=directory/'account-metadata.json'
    if meta.exists():
        record=json.loads(meta.read_text())
        if record.get('account')!=account:raise ValueError('profile_account_mismatch')
        if record.get('email'):profile['email']=record['email']
    twitch=directory/'twitch.json'
    if twitch.exists():
        login=json.loads(twitch.read_text()).get('login')
        if login:profile['twitchLogin']=login
    keys=[{k:v for k,v in record.items() if k in ('giveawayId','title','code','assignedAt')} for record in archive.get('keys',[])]
    return {'version':1,'account':account,'profile':profile,
            'snapshot':{k:clean(v) for k,v in snapshot.items() if k in ROOT_FIELDS},'keys':keys}


def publish(directory, account, *, open_url=secure_open, now=None):
    import worker
    config_path=directory/'server-sync.json'
    if not config_path.exists():return {'status':'disabled'}
    state_path=directory/'server-sync-state.json'
    try:
        state=json.loads(state_path.read_text()) if state_path.exists() else {}
    except (ValueError, OSError):
        state={}
    now=now or datetime.now(timezone.utc)
    try:
        config=json.loads(config_path.read_text());url=urlsplit(config['endpoint'])
        if (config.get('account')!=account or url.scheme!='https' or url.username or url.password
                or url.query or url.fragment or url.path!='/api/alienware/phone-sync' or len(config.get('secret',''))<40):
            raise ValueError('configuration_invalid')
        payload=build_payload(directory,account)
        digest=hashlib.sha256(json.dumps(payload,sort_keys=True,separators=(',',':')).encode()).hexdigest()
        heartbeat=state.get('fingerprint')==digest
        body={'version':1,'account':account,'heartbeatOnly':True} if heartbeat else payload
        body={**body,'phoneReportedAt':now.isoformat()}
        for attempt in range(2):
            req=Request(config['endpoint'],data=json.dumps(body).encode(),method='POST',headers={
                'Content-Type':'application/json','Authorization':'Bearer '+config['secret']})
            try:
                with open_url(req,timeout=20) as response:reply=json.loads(response.read(10000))
                break
            except HTTPError as error:
                if error.code==409 and heartbeat and attempt==0:
                    heartbeat=False;body={**payload,'phoneReportedAt':now.isoformat()};continue
                raise
        if reply.get('success') is not True or reply.get('account')!=account:raise ValueError('sync_unverified')
        state.update(fingerprint=digest,lastSuccessAt=now.isoformat(),failureCount=0)
        result={'status':'heartbeat' if heartbeat else 'synced','at':now.isoformat()}
    except Exception:
        state['failureCount']=state.get('failureCount',0)+1
        result={'status':'unavailable','at':now.isoformat(),'failureCount':state['failureCount']}
    state['lastResult']=result
    worker.private_json(state_path,state)
    return result
