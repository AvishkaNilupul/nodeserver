# Saved-session API worker

Runs enrolled accounts in one shared Python process inside Termux using curl for
authenticated HTTP and a native-format WebSocket for LIVE presence. It does not launch TikTok, an emulator, Frida, or video
playback. Initial session enrollment and expired-session renewal remain external.

## Contract

- Reuse the existing dashboard worker authentication, automatic discovery schedule,
  exact job leases, duplicate guards and encrypted code store.
- Only supported type-5 countdown rewards, up to one hour; skip share/link/gift tasks.
- Remember verified campaign rooms so already-finished rewards can still be claimed
  after the live-room feed empties. Historical rooms never start unfinished watches.
- Confirm the requested room in the native entry response before watching.
- Renew the job lease before claiming. Send a claim once. Uncertain claims enter
  review; a returned code is fsynced locally before delivery and recovered before
  accepting another job. The server's completion acknowledgment is idempotent.
- Session-required responses appear in the dashboard. Never loop through login,
  CAPTCHA, or new account creation. Network errors back off and watches have bounded
  socket reconnects and a two-minute no-progress deadline.
- The source contains no session or worker credentials. `session.enc` is
  AES-256-GCM encrypted using a separate phone-local `session.key`, both mode 0600
  inside each slot’s 0700 directory. The production master key stays on production.

## Runtime

Python 3.14 with `compression.zstd`, curl, Node (startup decryption only), and the
existing isolated websocket-client package. Copy this directory's API worker,
client, control, native socket, phone bridge, dictionary and config reader into
`~/tiktok-api-worker`. Keep each account in a separate `accounts/tiktok-NN/`
directory. Its encrypted packet must name the same slot as its directory. Run:

```sh
python api_worker.py --state "$HOME/tiktok-api-worker/accounts/tiktok-01" --scan
python api_worker.py --fleet "$HOME/tiktok-api-worker/accounts"
```

The managed Termux task `watch-api-worker.sh` restarts an exited worker and holds a
singleton lock. Each slot has an independent worker thread, request context, job
lease, known-room history and pending-result file. A stalled or expired account
cannot block the other accounts. Startup decryptors run serially to limit memory.
The root status file reports the shared process peak RSS and active account threads;
per-slot status files report their individual activity. The dashboard receives a
validated shared-process identifier, current/peak memory, uptime and supervisor
status on worker requests. No session values are included in health reports. Adding a saved session
requires an idle fleet restart. Install `30-tiktok-api.sh` in Termux:Boot. It uses its own service
task and does not change SOOP or Epic scripts. Android still requires the owner's
normal unlock after reboot. Phone power and connectivity remain prerequisites.

Disable the enrolled accounts' dashboard automation, create `~/tiktok-api-worker/disabled`,
then terminate the verified shared worker PID while every slot is idle to stop. The supervisor exits
and the boot hook respects that marker. Preserve state and pending results.
Remove the marker and invoke the boot hook to resume. Never start a second worker
for the same account elsewhere. To pause a single slot, disable only its dashboard
automation; leave the shared worker running for the other slots.

Rollback: stop this worker as above and remove its dedicated boot hook; restore
only any files backed up for this deployment. No production runtime restart or
SOOP configuration rollback is required. Keep the code inventory and session.

Enabled dashboard schedules discover current and upcoming campaigns every ten
minutes per idle account, select eligible supported countdowns across game names,
and retry discovery after transient failures. Campaign IDs are discovered, not
hard-coded. New task types requiring sharing, account linking or gifts remain
unsupported. Account session expiry still requires renewed enrollment.

Validation must include phone campaign reads for every enrolled account, one fresh watch and stored claim,
restart recovery while idle, a duplicate-launch check, and continued SOOP health.
Unit tests cover room binding, exact claim scope, lease failure, uncertain claims,
durable recovery after a storage outage, concurrent account execution and wrong-slot rejection. A short test does not establish
indefinite uptime or future compatibility with changed reward protocols.


## Temporary macOS host

The existing API worker also runs on macOS. Use a private Python environment with
websocket-client, zstandard and certifi, plus Node and curl. The curl bridge uses
macOS inherited /dev/fd descriptors; request headers remain off command arguments.
The worker normalizes Darwin peak-memory bytes to KiB and reports the mac API route.
The existing android-api telemetry discriminator is retained for compatibility
with the deployed dashboard parser; it identifies the legacy wire schema.

Before moving, pause the existing dashboard schedules and verify there is no active
run, pending-result outbox or enrollment acknowledgment. Stop/disable the old phone
worker with its dedicated disabled marker. Copy the complete accounts directory,
including encrypted sessions, matching keys and known-room history, over a private
channel. Verify every copied session/key hash. Renew expired sessions separately;
copying state cannot restore an invalidated login. Never run both hosts together.

After read-only per-account scans pass (or explicitly identify existing expired
sessions), install the staged runtime using install-mac.py from the user's Terminal.
It refuses an existing destination or service, takes the source fleet lock while
copying, installs dependencies from a supplied wheel directory and bootstraps a
user launchd service. run-mac.sh holds the Mac awake on mains power and uses certifi.
The Mac must be on, online and logged in for farming. All secrets remain outside Git.
The service uses the worker's existing fleet and per-account singleton locks.

Verify fresh controller heartbeats, API route, a safe idle restart and a supported
fresh reward when available before declaring the migration complete. Preserve
inventory and pending/uncertain claim records through any rollback. Do not resume
the old phone until the Mac worker is stopped and state changes are reconciled.

## Backup computer

A second Mac can stand by with the same sessions. It runs the same files with
`TIKTOK_HOST_ROLE=backup` in its LaunchAgent and polls `worker/backup-poll`.
The server (`utils/tiktokHosts.js`) gives work for an account to one computer at
a time: the backup starts after 4 quiet minutes of the main computer, and the
main computer gets the account back after 10 steady minutes, between jobs.

- Never start a backup without that variable: it would poll as the main computer.
- New accounts are enrolled on the main computer only. Copy the new
  `accounts/tiktok-NN/` (session.enc, session.key, known-rooms.json) to the
  backup afterwards; Telegram says so when one is missing.
- Never point a backup at a server older than this change. It answers 404 and
  the backup stays idle, which is safe, but there is no takeover.
- `sync-backup.sh` on the main computer (hourly LaunchAgent) copies new or changed
  sign-ins to the backup. Settings: `backup-host.env` next to it, private, not in Git.
