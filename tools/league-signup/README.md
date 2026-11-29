# League account creator

Run `node tools/league-signup/install-local.cjs` on the Mac to install its login service. Open <http://127.0.0.1:4112/> in **Steam Testing**, load `extension/league-signup` through Chrome’s Extensions page and enable **Allow in Incognito**. Connect it from the local page. The service starts idle. For a foreground run, use `node tools/league-signup/local-app.cjs`.

Choose an intended League server and signup country. The country initially follows that server’s suggested proxy target. Every signup checks the residential exit in the server and private browser before reserving an entirely unused Riot-exclusive cloud Outlook inbox. The existing cloud Outlook tunnel on loopback3999 supplies both mail and proxy configuration.

Automatic mode fills and submits the native Riot email, verification-code, birthdate, username, password and required-agreement steps. Optional marketing stays off. Complete a visual challenge in its private window when shown. Manual mode fills each step for direct submission. A rejected step pauses automatic submission. Resume keeps the identity and inbox, verifies a fresh matching country exit and uses the selected submission mode. Close an interrupted private window before resuming or setting it aside. Set aside retains its exclusive inbox for later restoration.

The regional queue creates the requested number per selected server sequentially. Each server uses its suggested signup country. Stop after current clears the waiting entries and lets the active signup finish. A failed proxy, interrupted signup, rejected submission or pending mail finalization stops the queue. Reloading or closing the local page discards the queue. Creation success requires a matching successful Riot signup response, and the encrypted vault saves it before finalizing mail. Pending finalization can be retried without another account or inbox.

## Game setup and stock

This creates a Riot login through League’s official signup entry. League’s current onboarding selects the actual game server when first entering the game. The intended server and checked proxy country are retained as separate fields. Actual game server, initialization and level await game verification. The server stock page at `/league-accounts.html` records that evidence separately.

Current supported intended-server codes are NA1, EUW1, EUN1, JP1, BR1, LA1, LA2, OC1, TR1, RU, SG2, TW2, VN2 and ME1. SEA uses SG2 after the Thailand/Philippines/Singapore merger. Korea and Public Beta have separate onboarding requirements.

Official sources checked 2026-11-29 include [League signup](https://signup.leagueoflegends.com/en-us/signup/index), [League regional servers](https://support.riotgames.com/en-us/league-of-legends/account/league-of-legends-regional-servers) and [the SEA server merge](https://www.leagueoflegends.com/en-ph/news/announcements/the-sea-server-merge-is-coming/).

## Storage and upload

The Mac vault lives in `~/Library/Application Support/LeagueAccountGenerator/`. Back up `accounts.vault` with `vault.key`. The existing LocalVault encrypts credentials using AES-256-GCM. Reveal clears after one minute and when the page is hidden. The local service checks its per-process token, Host and Origin on account operations.

Put the established private upload target in that directory’s `cloud.json`, using the same `host` and `remoteRoot` fields as the other creators. Credentials travel on SSH stdin to `tools/league-signup/cloud-import.cjs`. A pending signup and its completed upload share a localId. The importer promotes only its own pending record and preserves subsequent account edits and listed or sold state. Upload failure retries durably. The local page provides Retry server upload.

The cloud mail pool remains the authoritative reservation ledger. All these accounts use its `riot` exclusive purpose. The existing Epic, Steam and Valorant records remain in their own vaults and collections.

## Verification

Run `node --test tests/leagueSignup.test.js tests/leagueSignupFlow.test.js tests/leagueAccountRoutes.test.js`.

Focused checks cover signup identity preservation, private proxy proof before inbox allocation, local request authentication, exact completion receipts, mail failure recovery, importer idempotency, account-state protection, form submission pacing and credentials isolation. Report a real browser-created account separately from these fixtures.
