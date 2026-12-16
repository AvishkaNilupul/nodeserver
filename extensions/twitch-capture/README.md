# Twitch Capture

Load this folder as an unpacked Chrome extension in the dedicated **Twitch Capture**
profile. Pair it with a one-time key from **Twitch sessions & reuse → Capture**.
The key grants access only to queued capture jobs, not admin APIs. It is stored in
this profile's extension storage; Twitch passwords stay in memory during the job.

The dashboard queues at most ten logins per request. Start/pause there. Each job
checks custody, holds the pool account, performs ordinary Twitch sign-in, validates
and encrypts the resulting jar on the server, and clears Twitch browser cookies.
CAPTCHA/email challenges stop the queue for operator review. No automatic challenge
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
