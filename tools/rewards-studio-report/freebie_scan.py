"""Read native Rewards offer cards without activating, claiming or spending."""
import fcntl
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urljoin, urlparse

ROOT_URL = 'https://rewards.bing.com'
CLAIM_STATES = {'awaiting_tasks', 'needs_app', 'requires_mobile', 'requires_activation', 'held_for_gold', 'needs_review', 'claim_unverified', 'claimed', 'stored', 'ready'}

def clean_offers(rows):
    result, seen = [], set()
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        raw = row.get('url')
        title = row.get('title')
        if not isinstance(raw, str) or not isinstance(title, str):
            continue
        url = urlparse(urljoin(ROOT_URL, raw))
        if (url.scheme != 'https' or url.netloc != 'rewards.bing.com' or
            not re.fullmatch(r'/(?:earn/quest|redeem/sku)/[A-Za-z0-9_-]{1,150}/?', url.path)):
            continue
        # Discard tracking queries/fragments. Never serialize account labels,
        # email addresses, code-looking values or arbitrary surrounding DOM.
        title = ' '.join(title.split())[:240]
        if not title or re.search(r'@|https?://|[A-Za-z0-9_-]{48,}|(?:token|password|cookie|secret)\s*[:=]', title, re.I):
            continue
        is_quest = url.path.startswith('/earn/quest/')
        if not is_quest and not re.search(r'\b(?:free|complimentary|0\s+points?)\b', title, re.I):
            continue
        costs = [int(x.replace(',', '')) for x in re.findall(r'([\d,]+)\s*(?:pts|points)\b', title, re.I)]
        if costs and any(cost > 0 for cost in costs):
            continue
        if re.search(r'\b(?:sweepstakes?|raffle|donat(?:e|ion))\b', title, re.I):
            continue
        canonical = ROOT_URL + url.path.rstrip('/')
        if canonical in seen:
            continue
        seen.add(canonical)
        value = {'title': title, 'url': canonical,
                 'kind': 'trial' if re.search(r'\btrial\b|nitro', title, re.I) else 'quest' if is_quest else 'free_offer'}
        if row.get('claimStatus') in CLAIM_STATES:
            value['claimStatus'] = row['claimStatus']
        result.append(value)
        if len(result) == 12:
            break
    return result

def main():
    from core import ROOT, settings, load_session, read_json, write_json, stamp, now, private_dir
    from worker import visit, identity, open_section, SessionRequired
    from playwright.sync_api import sync_playwright
    private_dir()
    file = ROOT/'free-offers.json'
    previous = read_json(file, {})
    interval = 6 if previous.get('status') == 'checked' else 1
    import sys
    if '--force' not in sys.argv and previous.get('checkedAt') and now() < datetime.fromisoformat(previous['checkedAt']) + timedelta(hours=interval):
        return 0
    with open(ROOT/'worker.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        config = settings()
        result = {'checkedAt': stamp(), 'lastSuccessAt': previous.get('lastSuccessAt'),
                  'status': 'unavailable', 'items': clean_offers(previous.get('items', []))}
        try:
            record = load_session()
            if record['identity'].lower() != config['email'].lower():
                raise SessionRequired('Identity mismatch')
            with sync_playwright() as pw:
                browser = pw.chromium.launch(headless=True)
                try:
                    context = browser.new_context(locale='en-US', timezone_id='Asia/Tokyo')
                    context.add_cookies(record['cookies'])
                    page = context.new_page()
                    rows = []
                    for suffix in ('dashboard', 'earn', 'redeem'):
                        visit(page, ROOT_URL+'/'+suffix)
                        identity(page, config)
                        if suffix == 'earn':
                            open_section(page, 'Quests')
                        for link in page.get_by_role('link').all():
                            href = link.get_attribute('href') or ''
                            if '/earn/quest/' in href or '/redeem/sku/' in href:
                                rows.append({'url': href, 'title': link.inner_text()})
                    items = clean_offers(rows)
                    from reward_claims import inspect_and_claim
                    for item in items:
                        if '/earn/quest/' in item['url']:
                            try:
                                item['claimStatus'] = inspect_and_claim(page, config, item, enabled=config.get('enabled') is True)
                            except SessionRequired:
                                raise
                            except Exception:
                                item['claimStatus'] = 'claim_unverified'
                    result.update(status='checked', items=items, lastSuccessAt=stamp())
                finally:
                    browser.close()
        except SessionRequired:
            result['status'] = 'needs_session'
        except Exception:
            pass  # No raw exceptions, page dumps or credentials in logs/state.
        write_json(file, result)
        return 0 if result['status'] == 'checked' else 1

if __name__ == '__main__':
    raise SystemExit(main())
