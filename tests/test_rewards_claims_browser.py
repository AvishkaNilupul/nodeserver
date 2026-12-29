"""Offline native-control fixtures: no Microsoft traffic or real claims."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools/rewards-studio-report'))
sys.path.insert(0,str(Path.home()/'projects/rewards-studio'))
import reward_claims as claims
import worker

class BrowserClaimsTests(unittest.TestCase):
    def test_onboarding_contextual_link_names_and_daily_journal(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as name, sync_playwright() as pw:
            root=Path(name);browser=pw.chromium.launch(headless=True)
            try:
                page=browser.new_page();url='https://rewards.bing.com/earn/quest/newuser_onboarding_fixture'
                html='<main><a aria-label="Earn now, Browse the Earn page" href="/earn">Earn now</a><a aria-label="Learn more, Learn your level" href="/about?section=benefits">Learn more</a><a aria-label="Explore now, Explore the dashboard" href="/dashboard/">Explore now</a></main>'
                page.route('**/*',lambda route:route.fulfill(status=200,content_type='text/html',body=html));page.goto(url)
                visited=[]
                page.on('request',lambda request:visited.append(request.url))
                with patch.object(claims,'ROOT',root),patch.object(worker,'visit',side_effect=lambda p,u:p.goto(u)),patch.object(worker,'identity'):
                    claims.complete_known_web_tasks(page,{},url)
                    self.assertIn('https://rewards.bing.com/about?section=benefits',visited)
                    before=len(visited);claims.complete_known_web_tasks(page,{},url);self.assertEqual(len(visited),before)
                import json
                self.assertEqual(set(json.loads((root/'quest-web-visits.json').read_text())),set(claims.ONBOARDING_TARGETS))
            finally:browser.close()

    def test_native_claim_capture_and_ambiguous_attempt_are_not_replayed(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as name, sync_playwright() as pw:
            root=Path(name);browser=pw.chromium.launch(headless=True)
            try:
                page=browser.new_page();code='ABCDE-FGHIJ-KLMNO-PQRST-UVWXY';claims_clicked=[]
                page.on('console',lambda message:claims_clicked.append(message.text) if message.text=='fixture-claim' else None)
                for success in (True,False):
                    script="document.querySelector('main').innerHTML='<p>Your reward code: "+code+"</p>'" if success else "document.querySelector('main').innerHTML='<p>Processing reward</p>'"
                    html='<main>Free reward Status: 3/4 tasks <a href="#" onclick="console.log(\'fixture-claim\');'+script+';return false">Claim now</a></main>'
                    page.route('**/*',lambda route:route.fulfill(status=200,content_type='text/html',body=html))
                    url='https://rewards.bing.com/earn/quest/'+('success' if success else 'ambiguous')
                    offer={'url':url,'title':'Fixture reward'};clicks=[]
                    def visit(p,u):clicks.append(u);p.goto(u)
                    original_save=claims.save_reward;original_load=claims.load_rewards
                    with patch.object(claims,'ROOT',root),patch.object(claims,'load_rewards',side_effect=lambda location=root:original_load(location)),patch.object(claims,'save_reward',side_effect=lambda row:original_save(row,root)),patch.object(worker,'visit',side_effect=visit),patch.object(worker,'identity'):
                        result=claims.inspect_and_claim(page,{},offer)
                        self.assertEqual(result,'stored' if success else 'claim_unverified')
                        self.assertTrue((root/'claim-journal.json').exists())
                        if not success:
                            self.assertEqual(claims.inspect_and_claim(page,{},offer),'claim_unverified')
                    page.unroute('**/*')
                self.assertEqual(len(claims.load_rewards(root)),1)
                self.assertEqual(len(claims_clicked),2)
                self.assertNotIn(code,(root/'claimed-rewards.enc').read_text())
            finally:browser.close()

if __name__=='__main__':unittest.main()
