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

NordVPN's separately installed extension controls browser egress. Select a new
country/server there between captures. This companion checks the browser exit
through the authenticated server endpoint and refuses the next login until it changes. Country switching is
manual: Nord's extension has no external connection API. Raw exit IPs are used only
in memory; the server retains hashes for the checkpoint, not an IP history.

A crashed/ambiguous capture remains visible in the dashboard. After three minutes
an operator can close it and release only its exact hold. Disconnect tests remain
independent and never enable same-game reuse.
