# Alienware daily login worker

A standalone Python 3 worker for an existing personal Alienware Arena account.
It visits Control Center at 01:00 UTC daily and retries failures after one hour.
On its first start it visits immediately. PM2 can keep it running on a Termux
phone independently of the development computer.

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

`history.jsonl` keeps each check, balance change, lifetime ARP earned since the
tracking baseline, login ARP and quest/game ARP recorded for that UTC day. Net
balance changes can include spending; lifetime changes measure earned ARP.
The site's ARP-log upper date bound is exclusive, so queries use the following
day as their upper bound and then select entries matching the current day.

Simple daily quests run during the visit. A quest is eligible only when Control
Center explicitly advertises `data-award-on-click="true"` (the same GET used by
its click handler), or links to an allowed ordinary content page. The worker
reloads Control Center to verify completion. Already completed quests are left
alone. Games, CAPTCHA gates, surveys, profile changes and other interactions
are reported as requiring attention; it never manufactures game results. The
currently displayed quests can already be complete, so that live state alone
does not prove a future simple quest will be credited.

The optional `telegram-monitor.cjs` runs on the existing application server. It
reads only `alienware-daily/state.json` over the phone's existing management SSH
connection every five minutes, and sends reports through that server's existing
Telegram recipients and retry transport. No bot token goes to the phone. Set
`ALIENWARE_ACCOUNT`, `ALIENWARE_APP_ROOT`, and optionally
`ALIENWARE_SSH_CONFIG`, `ALIENWARE_PHONE_HOST`, `ALIENWARE_MONITOR_DIRECTORY` in
private service configuration. It sends each successful check once, alerts on a
failed/overdue visit or three failed phone reads, repeats unresolved alerts
after six hours, and reports recovery. Delivery stamps advance only after
Telegram confirms delivery. The first report establishes the live baseline.

```sh
python -m unittest discover -s scripts/alienware-daily -p 'test_*.py'
node --test scripts/alienware-daily/test_telegram_monitor.cjs
```

To remove the job, delete only `alienware-daily` from PM2 and save the remaining
process list. Keep other phone jobs and recovery configuration intact.
