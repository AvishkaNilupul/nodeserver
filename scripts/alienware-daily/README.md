# Alienware daily login worker

A standalone Python 3 worker for an existing personal Alienware Arena account.
It visits Control Center at 01:00 UTC daily and retries failures or unfinished
daily time/Twitch caps after one hour. Healthy capped accounts recheck within
30 minutes so newly published quests and changed balances are not missed.
On its first start it visits immediately.
PM2 keeps it running on a Termux phone independently of other computers.

The worker accepts a Cookie-Editor JSON export through `--import-cookies` and
keeps only `PHPSESSID`, scoped to HTTPS on `www.alienwarearena.com`. Its private
directory is mode 0700; its cookie jar and state are mode 0600. Put the export
outside the repository, transfer it privately, and remove the temporary export
after importing. Cookie rotations from ordinary responses are saved atomically.
Never commit cookie exports, jars, account state, or response HTML.

```sh
python worker.py --account YOUR_USERNAME --import-cookies /private/path/export.json --once
pm2 start worker.py --name alienware-daily --interpreter python -- --account YOUR_USERNAME
pm2 save
```

Run both commands from the private worker directory, or supply `--directory` to
choose its state location. Stop the PM2 job before importing a replacement cookie;
the process lock prevents concurrent requests or cookie-jar writes. Restore the
same PM2 job and save the process list after renewal. A full phone reboot still
depends on the existing Termux recovery setup and first device unlock.

Each visit requires a signed-in page for the exact expected username and valid
server-provided login ID, streak, calendar day, and ARP totals. A read-only ARP-log
request records today's Calendar and Streak entries. `daily_rewards_recorded`
means both entries are visible; it does not claim this particular request earned
them. Other visits report `visit_verified_reward_unverified`. A network block,
expired session, changed page schema, or wrong account is a failure even with
HTTP 200. Failures retain the last successful timestamp and retry hourly; the
worker does not renew credentials by signing in. No browser is needed during
normal operation. Inspect `state.json` and `pm2 logs alienware-daily` for status.

The worker maintains the site's ordinary time-on-site connection at its actual
one-minute cadence, for up to 30 minutes, and checks the server-provided counter.
It stops when the daily cap is met and skips this work if already capped. No
elapsed-time claims are submitted or timers accelerated. A successful heartbeat
response alone is not proof of newly credited ARP.

Optional Twitch playback uses `twitch_playback.py`, the official Termux `ffmpeg`
package, and `yt-dlp` (live-tested version `2026.12.12`). Install these on the phone:

```sh
pkg install ffmpeg
python -m pip install yt-dlp==2026.12.12
```

Privately configure `twitch.json` with `login` and the matching existing website
session `token`. The account must already be linked to Alienware and have granted
the Arena Rewards Tracker its normal permissions. The worker validates that
identity, selects live channels advertised by Control Center, gets Twitch-issued
extension credentials, and decodes the lowest available video quality at actual
playback speed. Only after decoded frames advance does it make the official
widget request, at one-minute intervals. It stops at the daily cap, a stall, or
the playback budget. Each channel attempt is bounded to one hour, with at most
three advertised channels attempted. No chat messages or invented watch-time
values are sent. Partial earning is reported and retried hourly. A `running`
state covers the bounded session and is resumed after a worker restart.

`history.jsonl` keeps each check, balance change, lifetime ARP earned since the
tracking baseline, login ARP and quest/game ARP recorded for that UTC day. Net
balance changes can include spending; lifetime changes measure earned ARP.
The site's ARP-log upper date bound is exclusive, so queries use the following
day as their upper bound and then select entries matching the current day.
Above 8 MB it is trimmed: the last 14 days stay complete (fewer when they are
very large) and each older day keeps its last good visit.

Simple daily quests run during the visit. A quest is eligible only when Control
Center explicitly advertises `data-award-on-click="true"` (the same GET used by
its click handler), or links to an allowed ordinary content page. The worker
reloads Control Center to verify completion. Already completed quests are left
alone. Games, CAPTCHA gates, surveys, profile changes and other interactions
are reported as requiring attention; it never manufactures game results. The
currently displayed quests can already be complete, so that live state alone
does not prove a future simple quest will be credited.

`phone_reporter.py` sends reports directly from the phone. Put the existing
Telegram bot `token` and recipient `chatIds` array in private `telegram.json`
(mode 0600), in the same private directory. It reports balances and each ARP
source, unfinished quests, visit failures and recovery. Delivery stamps advance
only after every configured recipient has a confirmed Telegram delivery;
unsent reports are retried every five minutes. Healthy timestamp-only rechecks
refresh the dashboard quietly; changed balances, tasks and verified rewards
produce a new summary. Reports are deduplicated and
unresolved alerts repeat after six hours. A phone-local reporter cannot report
the entire phone losing power or network access until it reconnects.

The phone publishes private `playback-status.json` on each real video/tracker
pulse, including the current ARP, watched minutes, channel and update time.
This is the live view while `state.json` still holds a run's starting balances.
Reports only use progress from the matching account and run. Missing updates
for ten minutes trigger an alert while playback is in progress. Permission loss
stops playback after the next real pulse; fifteen minutes without new ARP below
the daily cap stops playback and raises an earning alert. New points or a daily
counter reset restart that grace period. The phone retries incomplete earning
hourly. Cookie expiry, a rejected Twitch session and permission loss have
specific Telegram messages; successful subsequent runs report recovery.

```sh
pm2 start phone_reporter.py --name alienware-arp-reporter --interpreter python -- --account YOUR_USERNAME
pm2 save
```

The earlier `telegram-monitor.cjs` server implementation is retained for
reference/rollback. It is not needed in the phone-only setup; disable any
previous server monitor when switching to the phone reporter to avoid duplicates.

```sh
python -m unittest discover -s scripts/alienware-daily -p 'test_*.py'
node --test scripts/alienware-daily/test_telegram_monitor.cjs
```

To remove this integration, delete only `alienware-daily` and
`alienware-arp-reporter` from PM2 and save the remaining process list. Keep
other phone jobs and recovery configuration intact.

An already-started Battle Pass is checked after the daily earning sources. Only
explicit unlocked free milestone claim forms are submitted; each reward must be
marked `claimed` by a fresh server page before it is reported. Duplicate desktop
and mobile forms are deduplicated. The milestone collector never enrolls a new season or
spends ARP/tokens. Optional free enrollment is handled separately below. Results include token balance, claimed reward names and actual
ARP balance change, separately from daily login and game rewards, in Telegram.
The optional bonus policy can start future free seasons before the daily earning sources run.

A few times a year the site shows a promotional calendar with one free reward
per day (`Promotional Calendar` in the ARP log). `promo_calendar.py` reads it from
the page each visit already loads. Collecting a day needs the site's CAPTCHA
check, so it is never claimed by this code: the reporter sends one Telegram
message per claimable day with the link, and one reminder in the last four hours
of the UTC day. Old pages never trigger an alert. Reports also link the daily
quests that need hand play.

`daily_summary.py` sends one Telegram message per UTC day with every account:
balance, ARP earned yesterday and so far today, Steam quests, and what needs hand
play. It waits until all accounts finished site time and Twitch, at the latest
until 04:00 UTC. Only the first account's reporter sends it (the one whose folder
holds `accounts/`). Reports for single changes still go out; a routine Steam
library check no longer counts as a change.

Optional private `reward-actions.json` enables the owner's one-time upgrade and
current-season exchange policy. It binds the account, owned Scion instance ID,
pass path, store label and opening time. `upgradeScion` uses at most two fragments
credited by verified claimed free pass milestones or the server's day-28 free
fragment calendar reward. It never buys fragments or upgrades another card.
The owned upgraded card and equipped slot are re-read before reporting success.

`redeemTokens` waits for the approved opening time AND actual enabled purchase
forms. It considers only the six approved ARP bundle titles at their known token
prices, maximizes total ARP with each product used at most once, and refreshes
forms after every purchase. It verifies both token debit and ARP credit. No game,
cosmetic, cash or ARP purchases are part of this policy. The worker wakes at the
store opening and retries hourly until conversion completes. A new season needs
its own configuration. The private write-ahead journal prevents blind duplicate
spending after uncertain network outcomes; unresolved outcomes are reported on
Telegram for attention. Current waiting conditions can be live-tested, but actual
future upgrades and store purchases remain unverified until eligible.

The worker publishes its current phase without changing the playback run ID.
The reporter detects stalled short phases after 10 minutes, gives native site
tracking its full 40-minute allowance, and uses actual playback progress during
Twitch. An uncertain upgrade/exchange raises a deduplicated alert and retains its
journal; transient action failures are checked again hourly. Scion and store
checks have independent error boundaries, so an unavailable old pass/inventory
cannot block an eligible token conversion. Previously verified free fragment
milestones stay in the private journal for recovery.

Native cosmetic/fragment calendar days are shown separately from ARP. A
registered login plus its native non-ARP calendar reward and recorded streak is
valid without a Calendar ARP log row. Missing ARP logs and unknown calendar
markup are still reported as unverified.

An optional primary-account-only `phone-health.json` enables battery, temperature
and free-storage alerts. Defaults warn at <=20% battery while unplugged, >=45 C,
or <1024 MB free. Termux's existing battery-status API is read locally; no system
settings are changed. Device alerts retry failed deliveries, deduplicate for six
hours, and send a recovery message once healthy. Missing/corrupt optional health
configuration cannot break normal ARP reporting.

That file only works while the phone is the active device. While it waits as the
fail-safe, `guard.py status` adds its battery (really read every ten minutes) and
`scripts/alienware-failover.js` on the server sends the alert: at <=30% and not
charging, again every six hours, once it is back at 40%, and when the battery
could not be read for an hour. `options.lowBattery` in its config.json changes 30.


Private `bonus-actions.json` binds `account`, `autoStartFreePass` and
`claimBirthdayGift`. Free enrollment discovers the current Control Center pass
link and submits only its exact native start form with a hidden CSRF field and
an explicit free-pass disclosure. Paid, extra-consent and changed forms require
attention. Enrollment runs before the daily quests/Twitch sources; a fresh
started banner verifies completion. It does not alter the separately approved
current-season token-spending policy.

Birthday claiming reads only the account's native birthday_gift notifications.
It never reads or changes the birthday setting, guesses notification IDs, or
marks unrelated messages seen. The native endpoint returns awarded,
already_awarded or expired. A journal plus confirmed +50 ARP/+5 fragments
prevents duplicate credit after a lost response; verification gates pause the
claim. Verified birthday fragments are eligible for the existing one-time Scion
upgrade. Both bonus results appear in Telegram, with uncertain outcomes alerted.
Actual future eligibility and future-season page compatibility remain dependent
on the site's normal flows; current already-active passes need no new request.
