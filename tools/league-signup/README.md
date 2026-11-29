# League account creator

Run `node tools/league-signup/install-local.cjs` on the Mac to install its login service. Open <http://127.0.0.1:4112/> in **Steam Testing**, load `extension/league-signup` through Chrome’s Extensions page and enable **Allow in Incognito**. Connect it from the local page. The service starts idle. For a foreground run, use `node tools/league-signup/local-app.cjs`.

Choose an intended League server and signup country. The country initially follows that server’s suggested proxy target. Every signup checks the residential exit in the server and private browser before reserving an entirely unused Riot-exclusive cloud Outlook inbox. The existing cloud Outlook tunnel on loopback3999 supplies both mail and proxy configuration.

Automatic mode fills and submits the native Riot email, verification-code, birthdate, username, password and required-agreement steps. Optional marketing stays off. Complete a visual challenge in its private window when shown. Manual mode fills each step for direct submission. A rejected step pauses automatic submission. Resume keeps the identity and inbox, verifies a fresh matching country exit and uses the selected submission mode. Close an interrupted private window before resuming or setting it aside. Set aside retains its exclusive inbox for later restoration.

The regional queue saves up to 20 targets in the encrypted local vault and creates them sequentially. Each server uses its suggested signup country. Scheduling belongs to the local service and extension background worker, so closing or reloading the control page preserves work. Chrome must remain running with the League extension enabled and private access allowed. Its one-minute alarm continues saved queued work without opening the control page.

Stop after current pauses future targets durably. Continue saved queue releases that pause. A failed proxy stops future work; an interrupted signup, visual challenge, required agreement or mail problem records waiting-for-user and retains the original identity. Interrupted work is never automatically resumed or replaced. Use Resume on the original signup. Queued automatic work leaves the required agreement and its final submission for direct action. Creation success still requires the exact matching Riot response and durable saved identity; pending mail finalization blocks the next target.

## Game setup and stock

This creates a Riot login through League’s official signup entry. League’s current onboarding selects the actual game server when first entering the game. The intended server and checked proxy country are retained as separate fields. Actual game server, initialization and level await game verification. The server stock page at `/league-accounts.html` records that evidence separately.

Current supported intended-server codes are NA1, EUW1, EUN1, JP1, BR1, LA1, LA2, OC1, TR1, RU, SG2, TW2, VN2 and ME1. SEA uses SG2 after the Thailand/Philippines/Singapore merger. Korea and Public Beta have separate onboarding requirements.

Official sources checked 2026-11-29 include [League signup](https://signup.leagueoflegends.com/en-us/signup/index), [League regional servers](https://support.riotgames.com/en-us/league-of-legends/account/league-of-legends-regional-servers) and [the SEA server merge](https://www.leagueoflegends.com/en-ph/news/announcements/the-sea-server-merge-is-coming/).

## Storage and upload

The Mac vault lives in `~/Library/Application Support/LeagueAccountGenerator/`. Back up `accounts.vault` with `vault.key`. The existing LocalVault encrypts credentials using AES-256-GCM. Reveal clears after one minute and when the page is hidden. The local service checks its per-process token, Host and Origin on account operations.

Put the established private upload target in that directory’s `cloud.json`, using the same `host` and `remoteRoot` fields as the other creators. Credentials travel on SSH stdin to `tools/league-signup/cloud-import.cjs`. A pending signup and its completed upload share a localId. The importer promotes only its own pending record and preserves subsequent account edits and listed or sold state. Upload failure retries durably. The local page provides Retry server upload.

The cloud mail pool remains the authoritative reservation ledger. All these accounts use its `riot` exclusive purpose. The existing Epic, Steam and Valorant records remain in their own vaults and collections.

## Server job control

When the private `cloud.json` upload target is configured, the service also uses the same SSH target for `tools/league-signup/cloud-jobs.cjs`. The remote script and LeagueSignupJob model must be deployed separately. Commands are version-1 JSON on SSH stdin, with one JSON acknowledgement on stdout. No unauthenticated network control port or credentials are added. The persistent Mac worker UUID claims at most one remote job; its private lease stays inside encrypted local state and SSH stdin.

Remote jobs are manual-mode targets. Their queued/running/waiting-for-user/failed/completed states do not promise unattended creation: required native actions block progress. A remote claim with an existing local identity or waiting status never allocates a replacement. Completed reports require the saved local account and the remote importer’s matching stock identity. If the server is unavailable, local state remains intact and reports retry later.

To update the Mac runtime, back up the existing source files, copy the intended creator and extension files, then run the existing `install-local.cjs` to restart the service without replacing `accounts.vault`, `vault.key` or the mail ledger. Reload extension version 0.2.0 and retain Allow in Incognito; its new alarms permission enables background scheduling. No test queue is started by installation.

## Verification

Run `node --test tests/leagueSignup.test.js tests/leagueSignupFlow.test.js tests/leagueSignupContent.test.js tests/leagueQueue.test.js tests/leagueQueueWorker.test.js tests/leagueAccountRoutes.test.js`.

Focused checks cover signup identity preservation, private proxy proof before inbox allocation, local request authentication, exact completion receipts, mail failure recovery, importer idempotency, account-state protection, form submission pacing and credentials isolation. Report a real browser-created account separately from these fixtures.
