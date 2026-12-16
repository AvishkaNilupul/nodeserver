# Twitch Sessions and Reuse Lab

This is an independent operator workspace. The production spent-account recycler,
allocation guards, marketplace listings, soldGames and farm credentials do not change.
Every result reports reuseAllowed:false. Publisher relink and distinct new-reward
delivery remain a separate prerequisite before any production integration.

## Vault

Superadmins import Cookie-Editor arrays with an expected login, or the harvester's
login-keyed JSON export. Each jar is validated against Twitch's website token
identity and the pool's numeric Twitch identity before storage. Twitch domains
only; bounded input; the entire jar is AES-GCM encrypted with the existing server
credential key. API responses contain metadata only, never token values or jars.
The existing SOOP cookie collection and renewals are independent.

## Manual test lifecycle

1. Inspect current publisher grants and a selected game's exact claimed reward IDs.
2. Prepare a test: live identity and connection checks, custody exclusions and
   recorded bot assignments. No publisher mutation or pool hold yet.
3. Execute that saved test once: acquire an atomic pool hold; repeat exclusions;
   persist the fresh plan and attempt marker before the single DELETE. No retry,
   including after timeouts or process restarts. A second click cannot execute.
4. Recheck is read-only. Verification requires the selected grant absent, all
   other grants unchanged, the exact reward IDs explicitly disconnected, and the
   original farm token still usable. Successful verification restores only the
   original pool status/claim fields under an exact hold match.
5. Ambiguous/crashed attempts remain visible and held. After three minutes an
   operator can recheck or close the test and release its own hold. Closing
   records unresolved status; it cannot enable reuse or erase sale history.

Only idle accounts qualify: available/unlisted/reviewed; no duplicate pool login
or farm-token twin, active listing units, listed stock, reservation tags, pending
delivery, renter/reseller assignment, rent-farm order, or recorded bot config/container membership.
Sold accounts qualify only for the owner-confirmed Overwatch drop-access scope,
with every recorded sale at least seven full days old. Each sold reward needs live
claimed-inventory evidence matched by archived campaign benefit ID, quantity and
earning window; missing or ambiguous evidence blocks disconnect. Other sold scopes are blocked.
Jobs expire before execution after fifteen minutes. A new jar version invalidates
unexecuted jobs. One active test per login. The explicit sold-Overwatch batch described below can
run in the background. No automatic relist or production recycler hook. Browser
capture uses the separately paired queue described below.

## Deployment and rollback

New collections and indexes are additive. Deploy named files against fingerprinted
server/navigation baselines, back up originals and record absent paths. Load-test
before PM2 restart, probe authenticated APIs and anonymous denial, then monitor
health. Roll back on feature route failures, new crash loops or secret disclosure:
restore backed-up runtime files, remove newly added runtime paths, restart. Keep
encrypted collections and test evidence; release outstanding holds through the
lab before disabling it. Do not delete evidence or reset pool ownership fields.

## Capture dashboard and browser companion

A separate capture-only device key pairs one dedicated Twitch Capture browser
profile. Keys are hashed on the server and shown once to the operator; pairing
cannot replace a device while its capture is running. The companion stores its
scoped key, never Twitch passwords or jars. Admin queue/control routes retain the
normal superadmin and 2FA checks. Device routes authenticate the scoped bearer key
before handing out one queued account. Heartbeats bypass the request-body audit;
capture jobs retain the evidence, without values or credentials.

Start and pause controls govern a queue of at most ten new logins per request.
Each handoff repeats custody checks and holds the exact pool row before returning
credentials. Account-specific login failures and sign-in challenges skip that
account after verified cleanup, without solving the challenge. A successful
capture validates the same numeric identity, encrypts its jar, restores only the
original hold fields, and clears local Twitch cookies. Interrupted jobs remain
held and visible, with manual close/release after three minutes. A restart cannot
hand the same credential payload out a second time.

NordVPN controls browser egress in this profile. Manual mode preserves the
operator-switch/IP-checkpoint workflow. Automatic mode requires a private local
Nord build produced by `tools/nord-capture-bridge/build.py`. The builder verifies
the official CRX3 developer signature, extension ID, version and original worker
hash before injecting a companion-ID-only status/country bridge. It preserves
Nord's authentication and connection implementation; no Nord credentials leave
the extension. The vendor package is never committed or served by this project.

Automatic mode requires a confirmed rotation before the first login and each
subsequent login. A device-level atomic slot serializes rotation and account
handoff. Rotation commands have unique attempt IDs and are issued once. A lost
connection reply is reconciled through fresh country/exit reads without repeating
the command. Unverified or timed-out attempts pause the queue. Exit probes tolerate
brief proxy-transition failures within a bounded deadline.
The dashboard can request a rotation with the login queue paused. Country choices
are bounded to CA, FR, DE, JP, NL, SG, GB and US; configuration changes require a
paused queue with no active capture or rotation.

The companion checks connected country plus two stable, changed exit reads. The
server independently records its observed peer IP when issuing and completing
rotation; request-body/forwarded IP claims cannot override it. Account credentials
are withheld unless this proof still matches the current peer and country.
Capture still requires the same exit at start/end. Provider identity and location
are reported by Nord; the changed exit is independently verified. Raw IPs are
transient; only hashes are retained. The server's network route never changes.

## Local workflow custody

Owner decision, 2026-12-16: the isolated capture/reuse workflow runs independently
of Pi and all remote bot-host SSH. The server's account, listing, delivery, lease,
reservation and bot-assignment records govern eligibility. Both configFile and
container assignments block a login, even when the bot is recorded as disabled.
An atomic pool hold excludes concurrent allocation. Guards are checked again
under that exact hold and before any publisher mutation. Evidence explicitly
records `server_assignment_ledger` and `remoteHostReads:false`; it does not claim
a live scan of physical bot configurations. This rule affects only this isolated
session/capture lab. Production recycling integration remains off.

Busy companion heartbeats update presence only; they cannot receive credentials or
consume a rotation command. A capture persists its exit checkpoint before its
job becomes inactive; a stale device snapshot cannot advance the next handoff.

Each completed or failed login consumes its exit checkpoint. A retry requires a
changed exit. Capture-owned browser tabs close before final cookie cleanup; other
tabs are not touched. Unsupported-browser sign-in responses are recorded with an
explicit reason and skipped after verified cleanup.

The local companion resets Twitch local/session storage and reloads the page
before credential entry. It classifies username rejection as a failed sign-in,
without changing the pool account's existence/suspension state.

## Failure and retry expectations

| Operation                       | Limit and outcome                                                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Job checkpoint read             | Three attempts, 0.5/1-second backoff; stop immediately on authentication or rate limiting.                                                                                                                                                  |
| Cookie cleanup                  | Two removal passes and final empty-jar verification; failure blocks local dispatch and pauses the queue.                                                                                                                                    |
| Initial page load / reload      | 30-second event deadline; unsubscribe on success, failure or timeout.                                                                                                                                                                       |
| Browser API / storage operation | Explicit watchdog (5–15 seconds depending on operation).                                                                                                                                                                                    |
| Login result                    | 100-second deadline and 100-iteration cap; one form submission.                                                                                                                                                                             |
| Account-specific login failure  | Username rejection, failed login, unsupported-browser sign-in response, timeout, closed tab or challenge becomes inactive/skipped after verified cleanup and exact hold release. Continue to the next queued account; no automatic requeue. |
| Cookie upload                   | One 60-second request. A lost reply is reconciled through the read-only job checkpoint. An uncertain commit remains held for review.                                                                                                        |
| Failure/stop notification       | One request per outcome; a failed notification cannot become an automatic mutation retry loop.                                                                                                                                              |
| Interrupted worker              | No credential replay. Cleanup the recorded tab and cookies, pause, and require a closed server job before clearing local recovery state.                                                                                                    |
| Publisher disconnect            | One durable attempt marker and one mutation. Verification is read-only; uncertain state requires review.                                                                                                                                    |

Concurrent ticks take the local lock before any asynchronous storage read.
While local recovery is blocked, periodic ticks cannot claim credentials. The
explicit companion Check action can verify recovery after operator review; any
subsequent handoff uses a separate fresh tick. Server custody, nonce, exact hold,
country/exit and one-attempt publisher guards remain in force.

The paired-agent checkpoint exposes only job identity, state, cookie count and
hold-release status. It never returns passwords, nonce material, token hashes,
cookie values or the encrypted backup. The paired-agent stop can pause, without
resuming or releasing a hold. Existing scoped bearer authentication is required.

Skip-and-continue requires the current companion to confirm cleanup before its
failure report. An older companion without that confirmation still pauses. The
server consumes the failed exit before publishing a skipped job, keeps its device
slot until that checkpoint is saved and preserves concurrent operator pauses.
Unknown capture errors, VPN, cleanup, interrupted-worker,
uncertain-save and changed-hold failures retain their stop/review behavior.

## Sold Overwatch capture-to-disconnect test

The Capture tab has a separate **Test all sold Overwatch accounts** workflow.
It snapshots the union of sold Overwatch ledger entries, pool soldGames and
non-reservation drop-sale records. Missing sale history and sales under seven
days are recorded as skips. Every remaining account repeats custody and live
claim checks before browser capture and again before disconnect. All sold reward
IDs must resolve through the archived campaign, with enough claimed copies and
an award within that campaign's earning window. A matching unclaimed sold reward
blocks the action. Award time is never presented as claim time. These checks
establish Twitch claim evidence, not delivery inside Battle.net.

One account is processed at a time. Each new disconnect uses a fresh browser capture to retain the active Mac
session and VPN exit. After encrypted storage and capture-hold restoration, the
server saves the plan, rechecks eligibility and grants a single-use permit. The
Mac executes and verifies the publisher disconnect before cleanup and rotation. Existing attempted disconnects receive only
read-only verification, never another DELETE. Prior failed browser attempts are
not retried. Uncertain unlink verification pauses for review after twelve bounded
reads; the original lab hold and evidence remain visible.

The worker persists batch membership, per-account reasons, capture/test IDs and
a database lease. Restarts recover saved captures/plans without replaying
credentials or publisher attempts. Pause stops dispatch; resume is explicit.
The server worker is idle without an active operator-started batch. It performs
no remote bot-host/Pi reads and has no dependency on the production recycler.
Sale history, soldGames and original farm credentials stay intact; all results
continue to report productionLinked:false and reuseAllowed:false.

### Mac execution and device pinning

Owner decision, 2026-12-16: publisher grant reads, DELETE and verification use
the Twitch Capture Mac and the same exit as that login. The server enforces
eligibility, stores encrypted cookies and holds, records one attempt before the
permit, and validates the original farm token. No server-side publisher DELETE
is used by a Mac batch. A preliminary eligibility inventory may still be read
on the server to avoid unnecessary logins; final claim evidence is read locally
and checked against the server's archived sold campaign/benefit records.

Local endpoints require the existing paired key, original capture nonce, exact
server-observed exit, active batch membership, unchanged farm identity and the
current device slot. Only the Overwatch game and canonical Blizzard publisher
can receive a permit. A captured local job remains active and pins its slot
until successful proof/hold restoration followed by verified browser cleanup.
Local result proofs are recomputed from observed grants/reward IDs, rather than
trusting a submitted success flag. Partial claims, changed identities or rewards,
wrong nonce/exit, concurrent permits, lost responses and worker restarts fail
without replaying the publisher request. Closing a capture cannot release a
still-active publisher-test hold.
