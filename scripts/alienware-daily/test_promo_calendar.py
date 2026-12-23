from datetime import datetime, timezone
from pathlib import Path
import unittest

import phone_reporter as reporter
import promo_calendar as promo


def day(number, title, inner=''):
    # Markup of the site's calendar as archived on 2025-12-20; the claim button and
    # the claimed marker use the class names and ids from the page's own script.
    return (f'<div class="promotional-calendar__day" data-day={number}><div class="promotional-calendar__day-image">'
            f'<img src="https://media.alienwarearena.com/media/a.png"/></div><div class="promotional-calendar__day-info">'
            f'<h1>{title}</h1><h2 class="promotional-calendar__day-date">Day {number}</h2>{inner}</div></div>')


def button(identity, extra=''):
    return f'<button class="btn promotional-calendar__day-claim" data-id="{identity}" {extra}>GET ITEM</button>'


def marker(identity, hidden=True):
    style = ' style="display: none;"' if hidden else ''
    return f'<div class="promotional-calendar__day-claimed" id="claimed-{identity}"{style}>Claimed</div>'


def page(*days):
    return ('<body><h1>Control Center</h1><div class="overlay-content"></div><div id="promotional-calendar-container">'
            '<div class="promotional-calendar"><div class="promotional-calendar__box"><img class="x" src="t.png">'
            '<div class="promotional-calendar__days">' + ''.join(days) + '</div></div></div></div>'
            '<h1>After</h1><script>$("body").on("click", ".promotional-calendar__day-claim", f)</script></body>')


def at(text):
    return datetime.fromisoformat(text).replace(tzinfo=timezone.utc)


class CalendarTests(unittest.TestCase):
    def states(self, html):
        return [(d['day'], d['title'], d['state']) for d in promo.describe(html)['days']]

    def test_no_calendar_even_when_the_script_mentions_it(self):
        html = '<script>var c = $("#promotional-calendar-container"); ".promotional-calendar__day-claim"</script>'
        self.assertEqual(promo.describe(html)['status'], 'not_running')
        self.assertIsNone(promo.summary(promo.describe(html)))

    def test_claimed_ready_and_closed_days(self):
        html = page(day(1, '25 ARP', marker(501, hidden=False)), day(2, '25 ARP', button(502) + marker(502)), day(3, '100 Dell Reward Points'))
        self.assertEqual(self.states(html), [('1', '25 ARP', 'claimed'), ('2', '25 ARP', 'ready'), ('3', '100 Dell Reward Points', 'closed')])
        self.assertEqual(promo.summary(promo.describe(html)), 'Holiday calendar: 1/3 claimed; ready now: day 2 (25 ARP)')

    def test_hidden_or_disabled_button_is_not_ready(self):
        html = page(day(1, 'A', button(1, 'style="display:none"')), day(2, 'B', button(2, 'disabled')))
        self.assertEqual([d[2] for d in self.states(html)], ['closed', 'closed'])

    def test_browser_copy_is_not_counted_twice(self):
        one = page(day(1, '25 ARP', button(1)))
        self.assertEqual(len(self.states(one + one)), 1)

    def test_empty_container_is_reported_not_hidden(self):
        result = promo.describe(page())
        self.assertEqual(result['status'], 'layout_changed')
        self.assertIn('check it by hand', promo.summary(result))

    def test_module_cannot_send_anything(self):
        source = Path(promo.__file__).read_text()
        for word in ('urllib', 'urlopen', 'Request(', 'http.client', 'socket', '/claim'):
            self.assertNotIn(word, source)


class AlertTests(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self.state = {}

    def run_at(self, when, html, checked=None, ok=True):
        calendar = promo.describe(html, now=at(checked or when))
        send = lambda text: (self.sent.append(text) or True) if ok else False
        promo.alerts(self.state, calendar, 'Owner', send, at(when).timestamp())

    def test_one_message_per_day_then_one_late_reminder(self):
        html = page(day(1, '25 ARP', button(1)), day(2, '25 ARP'))
        for when in ('2027-01-01T01:10:00', '2027-01-01T01:15:00', '2027-01-01T12:00:00', '2027-01-01T19:59:00'):
            self.run_at(when, html)
        self.assertEqual(len(self.sent), 1)
        self.assertIn('Day 1: 25 ARP', self.sent[0])
        self.assertIn('signed in as Owner', self.sent[0])
        self.assertIn(promo.LINK, self.sent[0])
        for when in ('2027-01-01T20:05:00', '2027-01-01T22:00:00', '2027-01-01T23:55:00'):
            self.run_at(when, html)
        self.assertEqual(len(self.sent), 2)
        self.assertTrue(self.sent[1].startswith('Reminder'))
        self.run_at('2027-01-02T01:10:00', page(day(1, '25 ARP', marker(1, False)), day(2, '25 ARP', button(2))))
        self.assertEqual(len(self.sent), 3)
        self.assertIn('Day 2', self.sent[2])

    def test_claimed_day_gets_no_reminder(self):
        self.run_at('2027-01-01T01:10:00', page(day(1, '25 ARP', button(1))))
        self.run_at('2027-01-01T21:00:00', page(day(1, '25 ARP', marker(1, False))))
        self.assertEqual(len(self.sent), 1)

    def test_first_seen_late_does_not_remind_at_once(self):
        html = page(day(1, '25 ARP', button(1)))
        self.run_at('2027-01-01T21:00:00', html)
        self.run_at('2027-01-01T21:05:00', html)
        self.assertEqual(len(self.sent), 1)

    def test_failed_delivery_is_retried(self):
        html = page(day(1, '25 ARP', button(1)))
        self.run_at('2027-01-01T01:10:00', html, ok=False)
        self.run_at('2027-01-01T01:15:00', html)
        self.run_at('2027-01-01T01:20:00', html)
        self.assertEqual(len(self.sent), 1)

    def test_old_page_never_alerts(self):
        html = page(day(1, '25 ARP', button(1)))
        self.run_at('2027-01-02T00:10:00', html, checked='2027-01-01T23:50:00')
        self.run_at('2027-01-01T12:00:00', html, checked='2027-01-01T09:30:00')
        self.assertEqual(self.sent, [])

    def test_running_calendar_without_button_is_mentioned_once(self):
        html = page(day(1, '25 ARP'), day(2, '25 ARP'))
        for when in ('2027-01-01T01:10:00', '2027-01-01T05:00:00', '2027-01-02T05:00:00'):
            self.run_at(when, html)
        self.assertEqual(len(self.sent), 1)
        self.assertIn('no claim button yet', self.sent[0])

    def test_missing_calendar_data_is_ignored(self):
        for value in (None, {}, {'status': 'unavailable', 'days': []}, promo.describe('')):
            promo.alerts(self.state, value, 'Owner', self.fail, at('2027-01-01T01:00:00').timestamp())
        self.assertEqual(self.state, {})


class ReportTests(unittest.TestCase):
    snapshot = {'account': 'Owner', 'checkedAt': '2027-01-01T01:00:00Z', 'nextAttemptAt': '2027-01-01T01:30:00Z',
                'status': 'daily_rewards_recorded', 'redeemableArp': 1, 'lifetimeArp': 1, 'streakDay': 1, 'calendarDay': 1}

    def test_recheck_stays_quiet_and_claiming_reports(self):
        ready, done = page(day(1, '25 ARP', button(1))), page(day(1, '25 ARP', marker(1, False)))
        prints = [reporter.report_fingerprint({**self.snapshot, 'promoCalendar': promo.describe(html, now=at(when))})
                  for html, when in ((ready, '2027-01-01T01:00:00'), (ready, '2027-01-01T01:30:00'), (done, '2027-01-01T02:00:00'))]
        self.assertEqual(prints[0], prints[1])
        self.assertNotEqual(prints[1], prints[2])

    def test_no_calendar_keeps_the_old_fingerprint(self):
        self.assertEqual(reporter.report_fingerprint(self.snapshot),
                         reporter.report_fingerprint({**self.snapshot, 'promoCalendar': promo.describe('')}))

    def test_report_links_only_quests_played_by_hand(self):
        text = reporter.report({**self.snapshot, 'dailyQuests': [
            {'id': '6368', 'title': 'Gift', 'href': '/quests/6368', 'status': 'needs_interaction'},
            {'id': '6378', 'title': 'Video', 'href': '/ucf/show/1/x', 'status': 'needs_interaction'},
            {'id': '6379', 'title': 'Done', 'href': '/quests/6379', 'status': 'already_complete'}]})
        self.assertEqual(text.count('Play by hand:'), 1)
        self.assertIn('https://www.alienwarearena.com/quests/6368', text)


if __name__ == '__main__':
    unittest.main()
