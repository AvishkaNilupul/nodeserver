import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

folder = Path(__file__).resolve().parents[1]/'tools/rewards-studio-report'
sys.path.insert(0, str(folder))
from reward_claims import decision, extract_code, save_reward, load_rewards, onboarding_target

class ClaimsTests(unittest.TestCase):
    def test_native_onboarding_targets_require_exact_origin_and_destination(self):
        quest='https://rewards.bing.com/earn/quest/example'
        self.assertTrue(onboarding_target('Learn more','/about?section=benefits',quest))
        self.assertTrue(onboarding_target('Explore now','/dashboard/',quest))
        for href in ['/level','/about?section=other','https://evil.example/about?section=benefits','//evil.example/about?section=benefits','/about?section=benefits&redirect=https://evil.example']:
            self.assertFalse(onboarding_target('Learn more',href,quest))

    def test_claim_decisions_fail_closed_on_requirements(self):
        url='https://rewards.bing.com/earn/quest/example'
        self.assertEqual(decision('Free reward Status: 3/4 tasks Claim now',url),'ready')
        self.assertEqual(decision('Status: 3/4 tasks Claim now',url),'needs_review')
        self.assertEqual(decision('Free reward Status: 3/4 tasks Redeem for 500 points',url),'needs_review')
        for text,status in [('Status: 0/4 tasks','awaiting_tasks'),('No counter','needs_review'),('Status: 3/4 tasks trial','needs_review'),('Status: 3/4 tasks sweepstakes','needs_review'),('Status: 3/4 tasks mobile','requires_mobile'),('Status: 3/4 tasks Rewards App','needs_app'),('Status: 3/4 tasks Activate','requires_activation')]:
            self.assertEqual(decision(text,url),status)
        self.assertEqual(decision('Status: 3/4 tasks',url+'DiscordNitro'),'held_for_gold')

    def test_only_labelled_unambiguous_codes_and_encrypted_archive(self):
        code='ABCDE-FGHIJ-KLMNO-PQRST-UVWXY'
        self.assertIsNone(extract_code(code));self.assertEqual(extract_code('Your reward code: '+code),code)
        with tempfile.TemporaryDirectory() as name:
            root=Path(name);row={'id':'fixture','kind':'code','code':code,'title':'Example','url':'https://rewards.bing.com/earn/quest/fixture'}
            save_reward(row,root);save_reward(row,root);self.assertEqual(len(load_rewards(root)),1)
            self.assertEqual(load_rewards(root)[0]['code'],code);self.assertNotIn(code,(root/'claimed-rewards.enc').read_text())
            self.assertEqual((root/'claimed-rewards.enc').stat().st_mode&0o777,0o600)
            with self.assertRaises(ValueError):save_reward(dict(row,code='changed'),root)
            sealed=root/'claimed-rewards.enc';data=bytearray(sealed.read_bytes());data[-8]^=1;sealed.write_bytes(data)
            with self.assertRaises(Exception):load_rewards(root)

if __name__=='__main__':unittest.main()
