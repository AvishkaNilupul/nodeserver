# Alienware accounts dashboard

The server is a private read-only account/key dashboard. Arena earning and
account access stay on the phone. The phone publishes a strict allowlist of
account metadata, status counters and assigned giveaway keys over HTTPS.
Cookies, passwords, Twitch/Discord sessions and Telegram tokens never enter the
payload. The publisher credential can only update its configured account names;
it cannot read the dashboard or reveal codes.

Page and data APIs require the existing superadmin session and 2FA guard. The
HTML shell lives outside public/. Codes are encrypted at rest with secretBox,
masked in listings and revealed through an authenticated same-origin POST.
Nothing automatically redeems codes, buys games, spends ARP or changes account
connections. Historical saved keys are explicitly unverified.

The server publisher policy lives outside the repository in the service user's
.local/share/redeemer/alienware-sync.json (0600); it contains a scoped secret and
allowed account names. Phone server-sync.json files are 0600. The existing phone
reporters publish every five minutes independently of Telegram delivery. A stale
phone heartbeat is displayed separately from the last successful Arena check.
