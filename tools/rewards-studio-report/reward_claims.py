"""Native zero-cost claim handling and encrypted, durable reward collection."""
import base64
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse, urljoin, parse_qs

ROOT = Path(os.environ.get('REWARDS_STUDIO_DATA', Path.home()/'.local/share/rewards-studio'))
STATES = {'awaiting_tasks', 'needs_app', 'requires_mobile', 'requires_activation', 'held_for_gold',
          'needs_review', 'claim_unverified', 'claimed', 'stored', 'ready'}

def decision(text, url):
    """A completed task count is necessary but never sufficient for a claim."""
    if 'DiscordNitro' in url:
        return 'held_for_gold'
    if re.search(r'\b(?:sweepstakes?|raffle|bonus entries)\b', text, re.I):
        return 'needs_review'
    if re.search(r'\b(?:trial|subscription|renew|payment|credit card|purchase|buy|spend|accept|agree|consent)\b|月額|利用規約', text, re.I):
        return 'needs_review'
    if re.search(r'[$£€¥]\s*[1-9]|\b(?:costs?|redeem for)\s+[1-9][\d,]*\s*(?:points?|pts)\b', text, re.I):
        return 'needs_review'
    if re.search(r'\bmobile\b', text, re.I):
        return 'requires_mobile'
    if re.search(r'\b(?:desktop app|Rewards App|install|download)\b', text, re.I):
        return 'needs_app'
    if re.search(r'\bactivate\b', text, re.I):
        return 'requires_activation'
    counter = re.search(r'Status:\s*(\d+)\s*/\s*(\d+)\s*tasks', text, re.I)
    if not counter:
        return 'needs_review'
    done, total = map(int, counter.groups())
    if total > 1 and done == total-1:
        return 'ready' if re.search(r'\b(?:free reward|free code|at no cost|zero cost|0\s*(?:points?|pts))\b', text, re.I) else 'needs_review'
    return 'awaiting_tasks'

def extract_code(text):
    # Only a labelled, unambiguous Xbox-format game code is currently supported.
    # Unknown layouts remain pending; arbitrary IDs/links are never guessed.
    matches = re.findall(r'(?:your\s+(?:reward\s+)?code|redemption code|reward code)\s*[:\n]?\s*([A-Z0-9]{5}(?:-[A-Z0-9]{5}){4})\b', text, re.I)
    values = list(dict.fromkeys(matches))
    return values[0] if len(values) == 1 else None

def _key(root):
    path = root/'reward-vault.key'
    if not path.exists():
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as out:
            out.write(os.urandom(32))
    return path.read_bytes()

def load_rewards(root=ROOT):
    file = root/'claimed-rewards.enc'
    if not file.exists():
        return []
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    raw = base64.b64decode(file.read_bytes())
    return json.loads(AESGCM(_key(root)).decrypt(raw[:12], raw[12:], b'rewards-studio-rewards-v1'))

def save_reward(row, root=ROOT):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    root.mkdir(parents=True, exist_ok=True, mode=0o700); root.chmod(0o700)
    rows = load_rewards(root)
    existing = next((r for r in rows if r['id'] == row['id']), None)
    if existing:
        if existing['code'] != row['code'] or existing['kind'] != row['kind']:
            raise ValueError('Reward assignment changed')
        return
    if len(rows) >= 500:
        raise ValueError('Reward archive requires review')
    rows.append(dict(row, claimedAt=row.get('claimedAt') or datetime.now(timezone.utc).isoformat()))
    nonce = os.urandom(12)
    sealed = nonce + AESGCM(_key(root)).encrypt(nonce, json.dumps(rows).encode(), b'rewards-studio-rewards-v1')
    file = root/'claimed-rewards.enc'
    temporary = file.with_name(file.name+'.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as out:
        out.write(base64.b64encode(sealed)); out.flush(); os.fsync(out.fileno())
    os.replace(temporary, file)

ONBOARDING_TARGETS = {'Earn now': ('/earn', {}), 'Learn more': ('/about', {'section': ['benefits']}),
                      'Explore now': ('/dashboard', {})}

def onboarding_target(label, href, quest_url):
    if label not in ONBOARDING_TARGETS or not isinstance(href, str) or not href:
        return False
    parsed = urlparse(urljoin(quest_url, href))
    path, query = ONBOARDING_TARGETS[label]
    return (parsed.scheme == 'https' and parsed.netloc == 'rewards.bing.com' and
            parsed.path.rstrip('/') == path and parse_qs(parsed.query, keep_blank_values=True) == query)

def complete_known_web_tasks(page, config, url):
    """Only the three reviewed onboarding information links; no searches."""
    from core import read_json, write_json, stamp, now
    from worker import visit, identity
    from datetime import datetime, timedelta
    from playwright.sync_api import TimeoutError as PlaywrightTimeout
    file = ROOT/'quest-web-visits.json'
    journal = read_json(file, {})
    for label in ONBOARDING_TARGETS:
        if journal.get(label) and now() < datetime.fromisoformat(journal[label]) + timedelta(hours=24):
            continue
        # Native aria-labels append task context, e.g. "Earn now, Browse the Earn page".
        target = page.locator('main').get_by_role('link', name=re.compile(r'^'+re.escape(label)+r'(?:\s*,|$)'))
        if target.count() != 1 or not target.is_enabled() or target.get_attribute('aria-disabled') == 'true' or target.get_attribute('data-disabled') is not None:
            continue
        if not onboarding_target(label, target.get_attribute('href'), url):
            continue
        journal[label] = stamp(); write_json(file, journal)
        try:
            with page.context.expect_page(timeout=5000) as event:
                target.click(timeout=10000)
            event.value.wait_for_load_state('domcontentloaded')
            event.value.close()
        except PlaywrightTimeout:
            pass
        visit(page, url); identity(page, config)

def inspect_and_claim(page, config, offer, enabled=True):
    from core import read_json, write_json, stamp
    from worker import visit, identity
    from playwright.sync_api import TimeoutError as PlaywrightTimeout
    url = offer['url']
    if not re.fullmatch(r'https://rewards\.bing\.com/earn/quest/[A-Za-z0-9_-]{1,150}', url):
        return 'needs_review'
    if any(row['id'] == url.rsplit('/', 1)[-1] for row in load_rewards()):
        return 'stored'
    visit(page, url)
    identity(page, config)
    if enabled and 'newuser_onboarding' in url:
        complete_known_web_tasks(page, config, url)
    main = page.locator('main')
    if main.count() != 1:
        return 'needs_review'
    text = main.inner_text()
    row = {'id': url.rsplit('/', 1)[-1], 'url': url, 'title': offer['title'], 'kind': 'code', 'code': ''}
    # Collect an already-issued code even if a repeat visit must not click again.
    code = extract_code(text)
    if code:
        row['code'] = code
        save_reward(row)
        return 'stored'
    status = decision(text, url)
    # Microsoft auto-credits these point quests; archive only a native full count.
    if any(x in url for x in ('newuser_onboarding', 'BingMonthlyPC')):
        m = re.search(r'Status:\s*(\d+)\s*/\s*(\d+)\s*tasks', text, re.I)
        if m and int(m[1]) > 0 and m[1] == m[2]:
            row.update(kind='account_credit', code='')
            save_reward(row)
            return 'stored'
    if status != 'ready' or not enabled:
        return status if enabled else 'needs_review'
    journal_file = ROOT/'claim-journal.json'
    journal = read_json(journal_file, {})
    if url in journal:
        return 'claim_unverified'  # Never replay an ambiguous claim request.
    target = main.get_by_role('link', name=re.compile(r'^Claim (?:now|your reward!?|reward!?)$', re.I))
    if target.count() != 1:
        target = main.get_by_role('button', name=re.compile(r'^Claim (?:now|your reward!?|reward!?)$', re.I))
    if target.count() != 1 or not target.is_enabled() or target.get_attribute('aria-disabled') == 'true' or target.get_attribute('data-disabled') is not None:
        return 'awaiting_tasks'
    # Stay on the native Rewards origin. Paid redemption and third-party account
    # activation are independent actions and are not followed by this worker.
    href = target.get_attribute('href')
    if href and (urlparse(urljoin(url, href)).hostname != 'rewards.bing.com' or urlparse(urljoin(url, href)).scheme != 'https'):
        return 'needs_review'
    journal[url] = {'attemptedAt': stamp(), 'status': 'pending_confirmation'}
    write_json(journal_file, journal)
    try:
        with page.context.expect_page(timeout=5000) as event:
            target.click(timeout=10000)
        result_page = event.value
        result_page.wait_for_load_state('domcontentloaded')
    except PlaywrightTimeout:
        result_page = page
    if urlparse(result_page.url).hostname != 'rewards.bing.com':
        return 'claim_unverified'
    try:
        result_page.get_by_text(re.compile(r'(?:your (?:reward )?code|redemption code|reward code)', re.I)).first.wait_for(timeout=10000)
        code = extract_code(result_page.locator('body').inner_text())
    except PlaywrightTimeout:
        code = None
    if not code:
        return 'claim_unverified'
    row['code'] = code
    save_reward(row)
    journal[url]['status'] = 'stored'
    write_json(journal_file, journal)
    return 'stored'

def sync_rewards(config):
    from core import stamp, write_json, read_json
    from site_reporter import NoRedirect
    from urllib.request import Request, build_opener
    if config.get('url') != 'https://redeemhub.lets.game/api/rewards-studio/report':
        raise ValueError('Unexpected reward destination')
    rows = load_rewards()
    state_file = ROOT/'reward-sync.json'
    state = read_json(state_file, {'storedIds': []})
    pending = [r for r in rows if r['id'] not in state.get('storedIds', [])]
    for start in range(0, len(pending), 40):
        batch = pending[start:start+40]
        payload = {'version': 1, 'account': config['account'], 'reportedAt': stamp(), 'rewards': batch}
        request = Request('https://redeemhub.lets.game/api/rewards-studio/rewards', data=json.dumps(payload).encode(),
                          headers={'Authorization': 'Bearer '+config['secret'], 'Content-Type': 'application/json'}, method='POST')
        with build_opener(NoRedirect()).open(request, timeout=20) as response:
            result = json.loads(response.read(16384))
        if result.get('success') is not True or not all(r['id'] in result.get('storedIds', []) for r in batch):
            raise ValueError('Reward archive not acknowledged')
        state['storedIds'] = list(dict.fromkeys(state.get('storedIds', []) + [r['id'] for r in batch]))
        state['lastSuccessAt'] = stamp()
        write_json(state_file, state)
