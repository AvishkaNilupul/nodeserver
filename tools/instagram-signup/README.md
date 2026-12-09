# Instagram Studio

Local dashboard: `http://127.0.0.1:4114/`. Open it in the **Steam Testing** Chrome profile.

Run `node tools/instagram-signup/install-local.cjs` on macOS for login startup and automatic process recovery, or `node tools/instagram-signup/local-app.cjs` directly. Uses the repository's existing dependencies.

Load `extension/instagram-signup/` through Chrome's Extensions → Developer mode → Load unpacked. Enable **Allow in Incognito**, then reload the local dashboard. The helper requests local service, Instagram and IP-check access, plus private proxy control and authentication. No third-party CAPTCHA solver or private Instagram API is used.

Save the account password, birthday, display name, username prefix and signup country. **Start signup** opens one private window, verifies the country and IP against the prepared cloud residential exit, reserves an Instagram-purpose Outlook inbox, fills the native signup, reads a fresh confirmation code through cloud Outlook, then checks the matching signed-in profile. Automatic mode submits the required signup terms; visual, phone, identity or unsupported form checks pause for the operator. There is no batch queue. A valid current flow does not guarantee Instagram will accept every signup.

Close other private windows before starting. Normal windows keep their original proxy. The helper closes its completed private window and clears the private-session proxy. An interrupted signup keeps its email and credentials; Resume reuses that identity after verifying the new connection. Set aside preserves it in history. Unknown mailbox-allocation outcomes block further allocation for reconciliation rather than silently taking another inbox. Never clear the cloud usage ledger to retry a signup.

Each new inbox is read through cloud Outlook before its address is submitted to Instagram. An explicitly expired Microsoft mail grant is retained as a failed Instagram-purpose reservation and skipped, with at most three candidates per Start. Other read/transport errors stop allocation for reconciliation; they do not sweep the pool. A grant that expires during an already-submitted signup is recorded as a mail issue and leaves that attempt available in History.

**Account History** includes completed and interrupted work: username, email, password (explicit reveal), birthday, display name, requested country, browser-observed IP/country/city/region/time, connection history, creation/completion times, stage events, browser user agent/language/timezone/viewport where observed, verification evidence and mail-finalization state. JSON download includes credentials when explicitly selected. Imported historical fields identify their source; unavailable data stays unknown. Proxy country is not proof of the Instagram account's registered country. Signup creation and later fresh-login verification are separate facts.

Storage: `~/Library/Application Support/InstagramAccountGenerator/accounts.vault`, AES-256-GCM; `vault.key` in the same protected directory. Settings and passwords are encrypted. Back up both files together. There is no plaintext credential log, no cookie values in dashboard responses, no copying of Outlook tokens or proxy passwords to account history, and no marketplace publishing or cloud account upload. Downloaded JSON files contain the account password and are ordinary plaintext exports.

Local APIs require a random per-process token. Host and Origin checks reject cross-site requests and DNS rebinding. Only the assigned Instagram tab receives its identity; proxy credentials only answer its configured proxy's authentication challenges. Signup drivers preserve uncertainty and never manufacture a success record from a filled form or a username availability result.

Tests: `node --test tests/instagramSignup.test.js`.

Native Chromium driver checks: run `node tests/fixtures/instagram-signup-driver-server.cjs` and open `http://127.0.0.1:4194/`. These use dummy identities and local fixtures, without external requests or mail reservations.


### Signer completion and recovery

The Puppeteer signer saves its chosen username and display name before filling the form. After submitting the email confirmation, it recognizes the matching account on the signed-in home feed or its own editable profile. Generic feed wording or a home URL alone does not count as completion.

If an older signer timed out after a successful confirmation, open the active attempt in Account History and choose **Check saved completion**. Recovery checks that identity's private post-confirmation captures for matching account evidence, retains the original observed completion time, saves the account and credentials in the encrypted vault, then finalizes the existing cloud mailbox reservation. A cloud outage leaves the completed account saved with a retryable mail-pending flag. Recovery neither creates another account nor proves a fresh sign-in. If matching evidence is unavailable, it preserves the attempt for inspection.


### Automatic login-cookie capture

**Save login cookies after signup** is enabled by default and can be switched off in settings. Each new signup retains its selected preference. After matching-account completion, the maker captures the browser storage state before closing its window and saves Instagram cookies/local storage through the existing API session vault at `~/Library/Application Support/InstagramApiTest/accounts/<account-id>/saved-session/`. Cookies and their HttpOnly, Secure, SameSite and expiry fields stay encrypted; cookies from other sites are excluded. Dashboard/reveal responses contain only cookie-save status and counts, never raw cookie values.

An account is saved before cookie persistence or cloud-mail finalization. Cookie-save failure is shown explicitly and retains the signup browser/profile. A checkpoint is not completion and does not create a saved authenticated session. Cookie capture does not perform posts, follows or other account actions.

A newly captured session can exist before that account has an API service. The UI says **Login cookies saved** and does not enable API controls until a service is configured; it never invents an API port. Existing configured sessions keep their port. Installing the account's HTTP API later can use the saved session without copying the browser profile or submitting a password. The extension helper's source also supports capture from its assigned private cookie store; after updating an existing installation, reload it and approve its added Cookies permission before using that mode. The Puppeteer signer needs no extension permission change.


### One-time confirmation-code resend

A diagnostic signup can opt in with `POST /api/signer/start` body `{"resendCodeOnce":true}`. This keeps one account identity, profile and reserved mailbox: wait up to30 seconds for the initial code, use the visible “I didn’t get the code” control once, confirm a resend only inside its visible dialog/menu when present, then wait up to120 seconds for a code. An uncertain click is not retried. A changed/checkpoint page is not clicked. `resendEvidence` records the attempted/clicked state; a click alone is not evidence of email delivery. Failure retains the account and browser for inspection. Normal starts omit this flag and keep their existing behavior.


### Explicit direct-network diagnostic signup

`POST /api/signer/start` with `{"network":"direct"}` uses the normal local connection for that one signup. It never prepares a proxy or falls back to one. Chrome receives `--no-proxy-server`, and a real browser navigation to the IP-check endpoint must match the independent direct backend check before Instagram navigation. Failure stops the attempt. Global saved settings and ordinary proxy starts are unchanged.

The session records `networkMode`, verified direct location and browser verification. For a direct run, `requestedCountry` follows the observed connection so subsequent account tools remain consistent; the UI's selected country is retained separately as `configuredCountry`. Display name, birthday, password, mailbox authority and completion/cookie checks are unchanged. `resendCodeOnce:true` may be combined with this diagnostic option. This does not change OS VPN/routing settings or make the cloud mail reader local.

## Requests-only signup (experimental, 2026-12-09)

Select **Requests only (experimental)** under Signer and save settings. New signups
use HTTP throughout: page bootstrap, read-only username availability, one signup
submission, Outlook code polling, confirmation and authenticated viewer checking.
No browser profile/window is created, and errors never invoke a browser fallback.
The generated account and verified cookies use the existing encrypted storage.

The authenticated local start route also accepts `signupBackend:"http"` while the
saved signer is Puppeteer. A saved `signerMode:"http"` selects this backend when no
per-run override is supplied. Automatic signup must be enabled. Network defaults
to the saved country proxy; explicit per-run direct mode is still available.

This uses observed private web GraphQL operations, not Meta's public Graph API.
Fresh form tokens, machine cookies and public password-encryption keys come from
each run's page responses. Document IDs are versioned in `http-signer.cjs` and may
need updating when Instagram changes its web flow. A code-confirmation response
alone is not success: authenticated viewer username, created user ID and session
cookies must match. Checkpoints, phone checks, rate limits and uncertain writes
stop the run. There is no attempt to solve or bypass a challenge. A username
rejected by the read-only check gets up to two alternatives before any signup
submission; a submitted mutation is never automatically replayed.

HTTP mode currently waits up to120 seconds for the initial code and does not
perform the optional browser-mode resend. Incomplete HTTP attempts are retained
and can be set aside; automatic resume is not available. Response/upload byte
counters describe the observed HTTP payloads (compressed Content-Length when
available, otherwise decoded size), not exact billed proxy/TLS usage. Bootstrap
HTML still transfers; scripts, stylesheets, images, fonts and video are not fetched.

Explicit development flag `traceSignup:true` stores request/response evidence in
an account-bound AES-GCM vault under the private maker data directory's
`signup-traces/`. Default starts do not record raw HTTP material. Never copy these
vaults, their keys, cookies or captured payloads into the public repository.

### Account controls for newly saved cookies

Every created account with saved HTTP cookies can use **Manage account**, including
accounts which have no dedicated API service/port. Studio starts an authenticated
loopback HTTP endpoint in its existing process for that single action, verifies the
selected account using its saved cookies over the direct connection, then closes the
endpoint. Refreshed cookies are retained and the temporary port is cleared. No
browser, separate account daemon or extra signup is required. Accounts with existing
configured API services continue using those services. Concurrent actions for the
same account are rejected, and operation journals retain the existing duplicate-write
and uncertain-outcome protections. Batch-follow eligibility is unchanged.

## Local authenticator

Open `/authenticator` from the Studio sidebar. Each enabled account can show its
current TOTP login code and its saved recovery codes. Both displays clear after
expiry; keys never appear in the history API, batch ledger or operation journal.

Enable on all live accounts enrolls only created accounts using saved HTTP
sessions. Instagram's actual Accounts Center flow may require password or email
verification first. The existing Outlook reader handles a fresh Instagram code or
Meta's eight-digit `Authenticate your profile` message, bound to the saved account.
No phone number or browser fallback is added. Unsupported checks stop that account.

The separate future-account setting checks every minute after created-account
cookies exist. Pending requests and keys are persisted before submission. An
interrupted activation is uncertain and is not automatically submitted again.
Already-enabled remote authenticators without a known local key are preserved.

Each account's `InstagramApiTest/accounts/<id>/authenticator/` directory contains
its encrypted vault and vault key. Preserve BOTH with the latest saved sessions
and operation journals when backing up. Older full snapshots predate these keys;
do not restore one over the latest authenticator directories after enabling 2FA.
# Public profile visibility checks

Account History has **Check public profiles** for all completed and suspended accounts, plus a per-account check. These checks use the Mac's normal connection to fetch public profile HTML: no proxy, browser, account login, saved cookies, or cookie reuse. Nothing is posted or changed on Instagram.

Results are **Public profile visible**, **Public profile unavailable**, or **Public check inconclusive**, with the check time. An unavailable public profile automatically moves a live account into Suspended, per the configured local visibility rule, excluding it from live actions and future automatic posting. Both saved account/session records retain their credentials, cookies, 2FA and history. This is a local classification: public unavailability alone does not independently prove an Instagram suspension. Visible or inconclusive results never restore an account automatically. Login redirects, connection errors and access limits remain inconclusive. Checks are sequential, spaced 1.5 seconds apart, stop on access limits, and have a one-minute start cooldown. Results persist in `public-profile-checks.json` in the local Studio data directory. Interrupted batches are not replayed automatically. Page visits only read saved local results; Instagram requests start when a check button is clicked.
