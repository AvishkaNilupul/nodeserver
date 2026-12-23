"""Free-pass enrollment and server-issued birthday gifts for an approved account."""
import json
import re
from datetime import datetime, timezone
from html.parser import HTMLParser
from urllib.parse import urlencode
from urllib.request import Request
from urllib.error import HTTPError

UTC = timezone.utc
NOTIFICATIONS = '/ajax/user/notifications/user-notifications-data'
GIFT_PREFIX = '/rewards/birthday-gift/claim/'


class EnrollmentPage(HTMLParser):
    def __init__(self, html, action):
        super().__init__()
        self.action = action
        self.forms = []
        self.form = None
        self.text = []
        self.skip = 0
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ('script', 'style'):
            self.skip += 1
        if tag == 'form':
            self.form = {'action': a.get('action'), 'method': a.get('method', '').lower(),
                         'fields': {}, 'interactive': False}
        if self.form is not None:
            if tag == 'input' and a.get('name'):
                self.form['fields'][a['name']] = a.get('value', '')
                self.form['interactive'] |= a.get('type') != 'hidden'
            if tag in ('select', 'textarea') or (tag == 'button' and 'disabled' in a):
                self.form['interactive'] = True

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.skip = max(0, self.skip - 1)
        if tag == 'form' and self.form is not None:
            f = self.form
            self.form = None
            if (f['action'] == self.action and f['method'] == 'post' and not f['interactive']
                    and set(f['fields']) == {'_csrf_token'} and f['fields']['_csrf_token']):
                self.forms.append(f)

    def handle_data(self, data):
        if not self.skip:
            self.text.append(data)

    @property
    def explicitly_free(self):
        text = ' '.join(' '.join(self.text).lower().split())
        return 'everything on awa will always be free' in text


class BonusActions:
    def __init__(self, directory, opener, account):
        import worker
        self.worker = worker
        self.directory, self.opener, self.account = directory, opener, account
        path = directory / 'bonus-actions.json'
        self.config = json.loads(path.read_text()) if path.exists() else {}
        self.state_path = directory / 'bonus-actions-state.json'
        self.state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {}
        if self.config and self.config.get('account') != account:
            raise worker.VisitError('bonus_configuration_mismatch')
        if self.state.get('account', account) != account:
            raise worker.VisitError('bonus_state_mismatch')
        self.state.update(account=account)

    def save(self):
        self.worker.private_json(self.state_path, self.state)

    def read(self, path):
        html = self.worker.request_html(self.opener, path)
        snapshot = self.worker.parse_account(html, self.account)
        return html, snapshot

    def post(self, path, fields=None, *, json_response=False, referer='/control-center'):
        req = Request(self.worker.ORIGIN + path, method='POST', data=urlencode(fields or {}).encode(), headers={
            'User-Agent': 'AlienwareDailyVisit/1.0', 'Content-Type': 'application/x-www-form-urlencoded',
            'Origin': self.worker.ORIGIN, 'Referer': self.worker.ORIGIN + referer,
            'X-Requested-With': 'XMLHttpRequest'})
        with self.opener.open(req, timeout=25) as response:
            raw = response.read(200000)
        return json.loads(raw) if json_response else None

    def enroll(self, control_html):
        if not self.config.get('autoStartFreePass'):
            return {'status': 'disabled'}
        result = {'status': 'not_available'}
        try:
            self.worker.parse_account(control_html, self.account)
            paths = re.findall(r'href=["\'](/control-center/battle-pass/(\d+))["\']', control_html)
            if not paths:
                return result
            path, pass_id = paths[0]
            result['path'] = path
            html, before = self.read(path)
            records = self.state.setdefault('passes', {})
            record = records.get(path, {})
            if 'Your Battle Pass Has Started!' in html:
                result['status'] = 'started_verified' if record.get('status') == 'pending' else 'already_active'
                records[path] = {'status': 'active', 'verifiedAt': datetime.now(UTC).isoformat()}
                self.save()
                return result
            action = '/battle-pass/' + pass_id + '/start'
            page = EnrollmentPage(html, action)
            if not page.explicitly_free or not page.forms:
                result['status'] = 'requires_interaction'
                return result
            if record.get('status') == 'pending':
                result['status'] = 'enrollment_unverified'
                return result
            records[path] = {'status': 'pending', 'beforeArp': before['redeemableArp']}
            self.save()
            self.post(action, page.forms[0]['fields'], referer=path)
            html, after = self.read(path)
            if 'Your Battle Pass Has Started!' in html and after['redeemableArp'] >= before['redeemableArp']:
                records[path] = {'status': 'active', 'verifiedAt': datetime.now(UTC).isoformat()}
                self.save()
                result['status'] = 'started_verified'
            else:
                result['status'] = 'enrollment_unverified'
        except Exception:
            result['status'] = 'unavailable'
        finally:
            self.state['lastEnrollment'] = result
            self.save()
        return result

    def birthday(self, control_html):
        if not self.config.get('claimBirthdayGift'):
            return {'status': 'disabled'}
        result = {'status': 'not_available', 'arpCredited': 0, 'fragmentsCredited': 0}
        gifts = self.state.setdefault('gifts', {})
        try:
            self.worker.parse_account(control_html, self.account)
            if NOTIFICATIONS not in control_html or GIFT_PREFIX + '0' not in control_html:
                result['status'] = 'requires_interaction'
                return result
            payload = json.loads(self.worker.request_html(self.opener, NOTIFICATIONS))
            if payload.get('success') is not True or not isinstance(payload.get('notifications'), list):
                raise ValueError()
            ids = []
            for notification in payload['notifications']:
                gift_id = str(notification.get('notificationId', ''))
                if (notification.get('type') == 'birthday_gift' and re.fullmatch(r'[1-9]\d{0,19}', gift_id)
                        and gift_id not in ids):
                    ids.append(gift_id)
            # Retry only previously observed own gift IDs. The native endpoint
            # explicitly returns already_awarded, so a lost response is recoverable.
            ids += [key for key, record in gifts.items() if record.get('status') == 'pending' and key not in ids]
            for gift_id in ids[:3]:
                record = gifts.get(gift_id, {})
                if record.get('status') in ('claimed_verified', 'already_awarded', 'expired'):
                    continue
                if record.get('blocked'):
                    result['status'] = 'requires_verification'
                    continue
                was_pending = record.get('status') == 'pending'
                if not was_pending:
                    html, before = self.read('/control-center')
                    fragments = self.worker.js_value(html, 'fragment_balance')
                    if type(fragments) is not int or fragments < 0:
                        raise ValueError()
                    record = {'status': 'pending', 'beforeArp': before['redeemableArp'], 'beforeFragments': fragments}
                    gifts[gift_id] = record
                    self.save()
                try:
                    reply = self.post(GIFT_PREFIX + gift_id, json_response=True)
                except HTTPError as error:
                    if error.code in (401, 403):
                        record['blocked'] = True
                        self.save()
                        result['status'] = 'requires_verification'
                        continue
                    raise
                status = reply.get('status')
                if status == 'expired':
                    gifts[gift_id] = {'status': 'expired'}
                    self.save()
                    if not result['arpCredited']:
                        result['status'] = 'expired'
                    continue
                if status not in ('awarded', 'already_awarded') or (status == 'awarded' and reply.get('success') is not True):
                    record['blocked'] = True
                    self.save()
                    result['status'] = 'requires_verification'
                    continue
                html, after = self.read('/control-center')
                fragments = self.worker.js_value(html, 'fragment_balance')
                if after['redeemableArp'] >= record['beforeArp'] + 50 and type(fragments) is int and fragments >= record['beforeFragments'] + 5:
                    gifts[gift_id] = {'status': 'claimed_verified', 'arpCredited': 50, 'fragmentsCredited': 5,
                                      'verifiedAt': datetime.now(UTC).isoformat()}
                    self.save()
                    result.update(status='claimed_verified', arpCredited=result['arpCredited'] + 50,
                                  fragmentsCredited=result['fragmentsCredited'] + 5)
                elif status == 'already_awarded' and was_pending:
                    result['status'] = 'credit_unverified'
                elif status == 'already_awarded':
                    gifts[gift_id] = {'status': 'already_awarded'}
                    self.save()
                    if not result['arpCredited']:
                        result['status'] = 'already_awarded'
                else:
                    result['status'] = 'credit_unverified'
        except Exception:
            result['status'] = 'unavailable'
        finally:
            result['totalArpCredited'] = sum(g.get('arpCredited', 0) for g in gifts.values() if g.get('status') == 'claimed_verified')
            result['totalFreeFragments'] = sum(g.get('fragmentsCredited', 0) for g in gifts.values() if g.get('status') == 'claimed_verified')
            self.state['lastBirthday'] = result
            self.save()
        return result
