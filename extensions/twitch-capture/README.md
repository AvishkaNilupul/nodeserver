# Twitch Capture

Load this folder as an unpacked Chrome extension in the dedicated **Twitch Capture**
profile. Pair it with a one-time key from **Twitch sessions & reuse → Capture**.
The key grants access only to queued capture jobs, not admin APIs. It is stored in
this profile's extension storage; Twitch passwords stay in memory during the job.

The dashboard queues at most ten logins per request. Start/pause there. Each job
checks custody, holds the pool account, performs ordinary Twitch sign-in, validates
and encrypts the resulting jar on the server, and clears Twitch browser cookies.
Rejected usernames, unsupported-browser sign-in responses, login timeouts,
closed login tabs and CAPTCHA/email challenges skip that account after its tab
and cookies are cleared. The reason stays in
history for review and the remaining queue continues. No automatic challenge
solving, publisher disconnect, farm-token replacement, or marketplace action occurs.

NordVPN controls this browser profile's egress. Manual mode waits for an operator
to change location. Automatic mode requires the version-pinned local Nord bridge
in `tools/nord-capture-bridge`; the official store build does not expose the
connection API. Only this companion's extension ID may call the bridge. Nord's
credentials remain inside Nord's extension.

Choose automatic mode and a country order in the dashboard while the queue is
paused. “Rotate VPN now” tests a switch without starting a login. The server sends
one rotation command, verifies a changed server-observed exit, and permits account
credentials only on the verified country/exit. A lost connection reply is checked
through fresh country/exit reads without sending another connection command. An
unverified rotation pauses the queue. Automatic mode verifies a rotation before the first
login. Raw exit IPs are transient; the server retains only hashes.

A crashed/ambiguous capture remains visible in the dashboard. After three minutes
an operator can close it and release only its exact hold. Disconnect tests remain
independent and never enable same-game reuse.

Browser sign-in, cookie collection and VPN switching run on the local Mac. The
server provides queued credentials, checks its ownership/assignment records,
holds the account and stores the encrypted jar. The capture/reuse lab has no Pi
or remote bot-host SSH dependency.

Before each sign-in the companion resets Twitch local/session storage and reloads
the login page. Use this dedicated profile for capture; its Twitch preferences
and sign-in state are deliberately temporary.

Failures have bounded outcomes. Cookie removal has two attempts followed by an
empty-jar check. Cleanup failure stops local dispatch and pauses the server queue.
Read-only save-checkpoint requests can retry three times with short backoff;
authentication and rate-limit responses stop immediately. Login submissions,
credential handoffs, cookie uploads, VPN connection commands and publisher
disconnects are never automatically replayed.

If a save reply is lost, the companion reads the durable job result. An uncertain
upload stays held for review; it is not cancelled while it might still commit.
After a worker interruption, the companion closes only its recorded tab, verifies
cookie cleanup and pauses if the server job is still active. Review/close that job
in the dashboard, then click **Check queue & VPN** to clear the local stop. This
does not resume a paused server queue; resume it from the dashboard when ready.

Account failures are finalized only after verified cleanup. Skipping releases
only that account's hold, consumes its exit checkpoint and never requeues it.
The next account still requires a verified new VPN exit. Your manual pause is
preserved. VPN, cleanup, unknown capture, changed-hold and uncertain-save
problems stop the run for review. Older companions without cleanup confirmation
retain pause-on-failure behavior; use the current companion for automatic skipping.
