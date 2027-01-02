"""Rewards that only go to a linked game account (Marvel Rivals, Arena Breakout)."""
import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools/tiktok-farm'))
from api_client import ApiClient, FarmError, DETAIL

ROOMS = {"room_list": [{"room_id": str(n), "anchor_id": "100"} for n in range(81, 101)], "has_more": True}


def task(tid, seconds, *, kind=5, link=False, status=1):
    return {"id": tid, "type": kind, "view_duration": seconds, "user_status": status, "countdown_passed": 0,
            "gift": {"need_auth": link, "auth_param": {"auth_link": "https://example.test/link"}}}


def check(advertised, *details, rooms=ROOMS):
    fetch = Mock(side_effect=[rooms, *details])
    return ApiClient.campaign_events(fetch, "1", "Fixture", advertised), fetch.call_count


class LinkRequiredTest(unittest.TestCase):
    # As read live on 2027-01-02: the list says no link, every room detail says link.
    LIST = [task("11", 180, kind=2), task("12", 900, kind=2), task("13", 3600, kind=2)]
    LINKED = [task("11", 180, link=True), task("12", 900, link=True), task("13", 3600, link=True)]

    def test_link_only_campaign_is_checked_after_one_room(self):
        result, calls = check(self.LIST, {"detail": {"tasks": self.LINKED}})
        self.assertEqual(result, ("link-required", [], True))
        self.assertEqual(calls, 2)

    def test_list_that_already_says_link(self):
        result, calls = check(self.LINKED, {"tasks": self.LINKED})
        self.assertEqual(result, ("link-required", [], True))
        self.assertEqual(calls, 2)

    def test_code_reward_beside_a_linked_one_is_still_farmed(self):
        (status, events, other), calls = check([task("11", 180, kind=2), task("12", 60, kind=2)],
                                               {"tasks": [task("11", 180, link=True), task("12", 60)]})
        self.assertEqual((status, [e["task"] for e in events], other, calls), ("eligible", ["12"], True, 2))

    def test_claimed_code_reward_beside_a_linked_one_is_not_link_required(self):
        (status, events, _), _ = check([task("11", 180, kind=2), task("12", 60, kind=2)],
                                       {"tasks": [task("11", 180, link=True), task("12", 60, status=4)]})
        self.assertEqual((status, events), ("no-eligible-task", []))

    def test_a_real_gap_still_says_incomplete(self):
        two = {**ROOMS, "room_list": ROOMS["room_list"][:2]}
        part = {"tasks": [task("11", 180, link=True)]}
        self.assertEqual(check(self.LIST, part, part, rooms=two)[0][0], "incomplete")
        self.assertEqual(check(self.LIST, {}, {}, rooms=two)[0][0], "incomplete")
        failed = Mock(side_effect=[two, FarmError("reward-read-failed"), FarmError("reward-read-failed")])
        self.assertEqual(ApiClient.campaign_events(failed, "1", "Fixture", self.LIST)[0], "incomplete")

    def test_link_only_campaign_does_not_make_the_scan_partial(self):
        api = ApiClient()
        api.http_session = lambda **_: nullcontext(None)
        api.get_from_entry = lambda _entry, route, **params: route
        row = {"id": "1", "name": "Fixture", "game_name": "Linked game", "tasks": self.LIST}
        replies = {"/webcast/partnership/reward/drops_list/v2/": {"ongoing_drops_list": [row]},
                   "/webcast/partnership/reward/drops_page_feed/": ROOMS, DETAIL: {"tasks": self.LINKED}}
        api.mac = lambda _client, route, **_: {"business": 0, "_payload": {"data": replies[route]}}
        result = api.catalog_from_entry(None, include_upcoming=True)
        self.assertFalse(result["partial"])
        self.assertEqual(result["events"], [])
        self.assertEqual([(c["status"], c["watchSeconds"]) for c in result["campaigns"]],
                         [("link-required", [180, 900, 3600])])


if __name__ == "__main__":
    unittest.main()
