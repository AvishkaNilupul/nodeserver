# Twitch Capture

Load this folder as an unpacked Chrome extension in the dedicated **Twitch Capture**
profile. Pair it with a one-time key from **Twitch sessions & reuse → Capture**.
The key grants access only to queued capture jobs, not admin APIs. It is stored in
this profile's extension storage; Twitch passwords stay in memory during the job.

The dashboard queues at most ten logins per request. Start/pause there. Each job
checks custody, holds the pool account, performs ordinary Twitch sign-in, validates
and encrypts the resulting jar on the server, and closes its private window.
Rejected usernames, unsupported-browser sign-in responses, login timeouts,
closed login tabs and CAPTCHA/email challenges skip that account after its tab
and cookies are cleared. The reason stays in
history for review and the remaining queue continues. No automatic challenge solving, farm-token replacement or marketplace action occurs.
The separately selected sold-Overwatch batch can disconnect Blizzard locally, as described below.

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

Version 0.3.2 uses a new Incognito window for every account. Enable **Allow in
Incognito** for both Twitch Capture and the existing Nord bridge in this dedicated
profile. Close other private windows in this profile before starting. Chrome
shares private cookies across private windows; the companion refuses to borrow
another window's session or close an operator-added tab.

Before credentials are submitted, the companion checks Nord country/connection,
the existing server exit checkpoint, and an independent IP read from the actual
private window through the existing scoped server endpoint. The pairing key is
used transiently in an isolated extension script, never in page storage or URLs. It repeats these checks while a login is
active and before saving. A mismatch or lost VPN stops the run. Cookies are read
only from that private tab's exact cookie store. Closing the final owned private
window removes its cookies/cache/storage; remaining private windows prevent a
successful cleanup result. Regular-profile Twitch cookies are untouched by new
captures. Historical interrupted regular jobs retain their original cleanup path.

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

## Sold Overwatch local disconnect (0.3.0)

An eligible batch job keeps its signed-in tab and current VPN exit after cookies
are saved. The companion reads grants and claimed inventory through that Twitch
tab, prepares the exact Blizzard grant, and requests a one-use server permit.
The server repeats seven-day, sale/claim identity and custody checks, acquires
its exact hold and durably records the attempt before granting permission.
Only then does this Mac send the single DELETE. Verification also runs through
the same tab/exit, with paced reads and bounded waits. No DELETE is retried.

The device slot stays pinned until verification releases the lab hold and the
companion proves tab/cookie cleanup. Only then can the next VPN rotation start.
A changed exit, uncertain response, interrupted worker or unresolved verification
stops for review. Eligibility failures before a permit can be skipped after
cleanup. Existing capture-only jobs keep their previous behavior. No new Chrome
permission or publisher relink/recycler integration is introduced.
