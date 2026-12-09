# Instagram Local API

The five saved accounts on ports4116–4120 use **direct HTTP**, with no Chrome,
Playwright page, browser process or automatic browser fallback. Instagram Studio
remains on127.0.0.1:4114. The first account's unresolved4115 experiment is separate
and closed; it has no working saved HTTP session.

| Account | Local API port |
| --- | --- |
| noahart.32 | 4116 |
| emi624wre | 4117 |
| renchen.15 | 4118 |
| rina135hal | 4119 |
| theo626hol | 4120 |

Open Studio → Account History → View details → **Use saved API session**.
For an HTTP account this restores its encrypted cookies, prepares its recorded
country's sticky proxy, fetches current authenticated form tokens and verifies
both the returned viewer username and user ID. The site selects sessions; actions
are available through the local API/CLI. `GET /v1/account` reports `backend:http`.

This is an authenticated client for Instagram's observed private web endpoints,
not Meta's public Graph API. Public document IDs and schemas live in
`http-queries.cjs`; cookies, tokens, numeric actor identities and proxy credentials
are derived at runtime and never embedded in source. Endpoint changes can require
an adapter update. A revoked session returns an error; it does not launch Chrome.

Each persistent LaunchAgent reads private `backend.json` (`{"backend":"http"}`)
from its account directory. Install/restart one selected account:

```sh
node tools/instagram-api/install-local.cjs noahart.32 4116
```

Accounts without that selection retain the older browser backend. The HTTP runner
does not copy or open a Chrome profile. Keep original maker profiles intact.

## Client commands

Run from the repository root:

```sh
export INSTAGRAM_API_PORT=4116
export INSTAGRAM_API_DATA_DIR="$HOME/Library/Application Support/InstagramApiTest/accounts/9db2f2f1-d473-409f-9203-99de581768ac"
node tools/instagram-api/client.cjs account
node tools/instagram-api/client.cjs capabilities
```

After opening the saved session through Studio:

```sh
node tools/instagram-api/client.cjs upload /absolute/photo.jpg 'Caption' upload-example-001
node tools/instagram-api/client.cjs photo /absolute/avatar.jpg photo-example-001
node tools/instagram-api/client.cjs remove-photo photo-remove-example-001
node tools/instagram-api/client.cjs profile
node tools/instagram-api/client.cjs bio 'Everyday moments.' bio-example-001
node tools/instagram-api/client.cjs bio '' bio-clear-example-001
node tools/instagram-api/client.cjs name
node tools/instagram-api/client.cjs set-name 'Display Name' name-example-001
node tools/instagram-api/client.cjs follow target_username follow-example-001
node tools/instagram-api/client.cjs unfollow target_username unfollow-example-001
node tools/instagram-api/client.cjs like target_username like-user-example-001
node tools/instagram-api/client.cjs like https://www.instagram.com/p/SHORTCODE/ like-example-001
node tools/instagram-api/client.cjs unlike https://www.instagram.com/p/SHORTCODE/ unlike-example-001
node tools/instagram-api/client.cjs comment https://www.instagram.com/p/SHORTCODE/ 'Comment text' comment-example-001
node tools/instagram-api/client.cjs save-session
node tools/instagram-api/client.cjs close
```

Use a different operation key for each distinct intended change. An exact retry
with the same key replays its recorded result and never submits it again.

## HTTP contract

All routes except `/health` require `Authorization: Bearer <token>`. Read the token
from the account data directory's `api-token` file internally; do not print it or
commit it. The server binds to127.0.0.1 and rejects unexpected Host, browser Origin
and cross-site requests. Studio's own authenticated account bridge opens the
session without exposing the API token.

| Method | Route | Body / result |
| --- | --- | --- |
| GET | `/health` | Service health; no authentication |
| GET | `/v1/account` | Selected identity, state, busy flag |
| GET | `/v1/capabilities` | Implemented features, live-test evidence and restrictions |
| POST | `/v1/login`, `/v1/verify` | `{}`; verify the selected saved session |
| GET | `/v1/profile` | Bio, photo presence, editor availability |
| PATCH | `/v1/profile` | `{"bio":"..."}`; at most150 characters; empty clears |
| GET | `/v1/name` | Actual display name from Meta Account |
| PATCH | `/v1/name` | `{"name":"..."}`;1–64 characters |
| POST | `/v1/profile-photo` | `{"imageBase64":"..."}` |
| DELETE | `/v1/profile-photo` | `{}`; restore the default photo |
| POST | `/v1/upload` | `{"imageBase64":"...","caption":"..."}` |
| POST | `/v1/like` | Exactly one of `{"username":"target"}` or `{"url":"https://www.instagram.com/p/.../"}` |
| POST | `/v1/unlike` | `{"url":"https://www.instagram.com/p/.../"}` |
| POST | `/v1/follow`, `/v1/unfollow` | `{"username":"target"}` |
| POST | `/v1/comment` | `{"url":"https://www.instagram.com/p/.../","text":"..."}` |
| GET | `/v1/operations/:key` | Recorded operation outcome |
| POST | `/v1/save-session` | Refresh encrypted storage-state backup |
| POST | `/v1/diagnostic` | Redacted HTTP state (browser backend: private page diagnostics) |
| POST | `/v1/close` | Save ready session and close only this account connection |

Mutation requests require `Idempotency-Key`:8–100 letters, digits, underscores or
hyphens. JPEG/PNG inputs must be canonical base64, at most8MB decoded and40MP.
Post images normalize within1080×1080; profile images center-crop to512×512.
Captions and comments are limited to2200 characters.

Only one account operation runs at once; competing requests return409. Changed
input under an existing key returns409. Interrupted or submitted-but-unconfirmed
operations remain **uncertain**. Check the operation and Instagram before creating
a new key. There is no automatic mutation retry or platform-wide exactly-once
promise. A read-only reconciliation or subsequent no-op verification can establish
the eventual result without rewriting the original uncertainty record.

## Explicit direct Wi-Fi connection

HTTP accounts default to the saved country proxy. For a specifically requested
proxy-free session, close any current connection and call:

```sh
node tools/instagram-api/client.cjs login direct
```

The HTTP request is `POST /v1/login` with `{"network":"direct"}`. This verifies the
Mac's ordinary internet exit, creates no proxy agent and sets Axios `proxy:false`
so environment proxy variables are ignored. It does not change OS VPN/routing
settings. Saved signup country/history stay unchanged; a direct connection's
actual country may differ. Diagnostics report `network:direct, proxyUsed:false`.
There is no fallback to paid proxies if direct access fails. Close resets the
next session's default to the country proxy; other accounts are unaffected.
Switching an already-open connection requires an explicit close first.

## HTTP implementation and verification

- `http-transport.cjs`: HTTPS through the verified country proxy, scoped cookie jar,
  Set-Cookie updates, current CSRF/fetch headers, strict Instagram/CDN allowlist,
  bounded requests and no redirects/retries. CDN downloads never receive cookies.
- `http-bootstrap.cjs`: parses JSON script payloads as data without executing page
  scripts, extracts the authenticated viewer and fresh form tokens.
- `http.cjs`: follows/unfollows use the observed GraphQL mutations and an independent
  fresh friendship query. Pending private-account requests are reported separately.
- Likes/unlikes read post metadata, send the media mutation and read metadata again.
  Username likes inspect up to12 returned photo/carousel posts, verify author and
  dates, and choose the newest by publication time, including when an older post
  is pinned. They do not scroll history, select the next unliked post or pick reels.
- Comments verify the new server comment ID, exact text and own author in a fresh
  comments response. They do not count an earlier identical comment as success.
- Photo publishing uploads JPEG bytes then configures the post. A fresh media read
  must confirm the new post's identity, owner and caption.
- Profile photos upload bytes then send the observed save mutation. A fresh profile
  and downloaded image must pass pixel comparison. Removal verifies the default.
- Bio edits preserve existing name, username and external URL, then read the stored
  bio again. Display names use Accounts Center's observed identity-name mutation,
  bound to the own canonical identity, and verify a fresh name-editor query.
- Accounts Center's name read has one observed unrelated text-resource exception
  (`revert_name_confirmation`). Only that exact path is ignored on the read; own
  identity, full name and cooldown fields are still required. Mutation errors are
  never ignored.

Name changes remain subject to Instagram's **two changes within14days** allowance.
Temporary name tests plus restoration consume changes. Do not repeatedly test them.
Noahart's owner-selected lasting profile picture must be preserved.

The implemented scope is single-photo posts, profile-photo upload/removal, bio,
display name, follow/unfollow, like/unlike and comments. Stories, video/reel posting,
carousel publishing, website-link writes, username/password/email changes and
messages are outside this API. Liking an existing carousel is supported.

A session check returns `NEEDS_ACTION`/`IDENTITY_UNVERIFIED`; HTTP does not solve it
or open a browser. Proxy preparation failure and rate limits stop the operation.
After the25-minute verified proxy window expires, explicitly close/reconnect (the
Studio session bridge handles expiry). Matching the saved country does not retain
the original signup IP or guarantee connectivity. Failed reads are not mutations;
submitted but unconfirmed writes remain uncertain and are never blindly retried.

## Storage and evidence

Account state stays under
`~/Library/Application Support/InstagramApiTest/accounts/<account-id>/`, outside Git.
Tokens/journals/configuration use0600 files; directories0700. Cookies and origins
use AES-256-GCM in `saved-session/accounts.vault` with its local `vault.key`.
Verified HTTP actions refresh the same encrypted session. Maker credentials and
original browser profiles are not overwritten. Studio/API responses expose metadata,
not cookie values or API/proxy secrets.

An explicit owner-supplied proxy override lives encrypted under the account's
`proxy-settings/`. Missing/invalid keys fail closed; no silent credential fallback.
The country-targeting helper verifies the sticky exit before use. Connection
metadata identifies the backend and source without credentials.

`GET /v1/capabilities` separates backend and live evidence. HTTP evidence is read
from account-bound `http-readiness.json`; browser evidence remains in
`readiness.json` and cannot count as HTTP verification. Empty evidence means an
implemented operation has not been live-tested on that account.

`request-trace.cjs` is an explicit development-only native-request recorder. It is
never invoked by an HTTP action. Captured requests/responses are encrypted in the
account's private `http-trace/` vault, not logged or committed as plaintext.

HTTP dependencies are the repository's Express, Sharp, Axios and
https-proxy-agent. The original browser backend additionally requires installed
Chrome and rebrowser-playwright. Focused verification:

```sh
node --test tests/instagramHttp.test.js tests/instagramApi.test.js tests/instagramSignup.test.js
```

Live operation keys, exact outcomes and source backup location are retained in the
private project notes. Failed and uncertain journal entries stay truthful; a later
successful independent operation does not rewrite them.

Local Studio: Account History → Created → Manage account exposes single-image
publishing with a caption, profile-picture changes, and bio updates for the
selected saved HTTP account. These controls and Check direct API session always
close the old connection, explicitly log in with `network: direct`, verify HTTP
identity plus `proxyUsed: false`, and close afterward. They never fall back to a
proxy or account browser. Signup's existing proxy settings are separate.

Studio keeps only pending operation keys in browser session storage. Lost or
uncertain responses expose Check operation result and block another submission;
checking reads the durable local journal without connecting to Instagram. JPEG
and PNG files up to 8 MB and captions up to 2,200 characters are supported. No
image is published until Publish image is clicked. Follow/like batch controls are
not part of this Studio interface.


### Sessions captured by the signup maker

New verified signups can automatically write this same encrypted `saved-session` format. An unconfigured account has `port: null`, metadata `serviceConfigured: false` and `apiUrl: null`; this means cookies are retained, not that an API process is running. Configure its account-scoped service before API actions. The marker for a newly captured signup selects the HTTP backend, and the first verified HTTP save records the actual service port. Existing service ports and existing accounts are preserved.


## Persistent follow history

HTTP accounts keep private follow-history.json alongside the operation journal.
Verified following/pending states are tracked per account and normalized target,
with resolved target ID when available. Duplicate follows under new operation keys
or after restarts return changed:false/skipped:true and verification:saved-follow-history
with the original verification time, rather than claiming a fresh relationship read.
Confirmed unfollows update the record. An uncertain mutation is recorded BEFORE
submission and blocks blind retries with a different key.

GET /v1/follows reads local history. POST /v1/follows/check {"username":"target"}
on a verified HTTP session refreshes the actual relationship without following.
Studio Manage account → Follow history exposes saved states/last verified times
and Check live. Outside changes remain unknown until this explicit check. A live
check can clear a matching new UI pending follow lock, but does not invent success
for the original uncertain operation journal entry.

Existing completed, verified account-bound follow/unfollow journal entries are
imported automatically. Legacy uncertain operations without a target cannot be
reconstructed. Preserve the latest history and operation ledger across backups;
do not replace them with an older snapshot after new actions. Migration performs
no follow or unfollow.

## Authenticator enrollment

`POST /v1/authenticator-enable` accepts an empty object and requires an operation
key. HTTP mode only. It follows the Accounts Center requests observed on
2026-12-09, verifies the selected account and mutation actor, completes only an
available password/email/local-TOTP challenge, encrypts the setup key BEFORE
activation, and verifies fresh authenticator status afterward. Recovery codes are
fetched without rotating existing codes because a page query failed.

Responses and journals contain status/counts only. The local Studio authenticator
page separately exposes codes/recovery codes through authenticated local routes.
Secrets stay in each account's separately encrypted `authenticator/` vault. TOTP
uses RFC4226/RFC6238 SHA1, six digits and 30-second periods. Existing authenticator
keys are never silently replaced. Unknown activation results require reconciliation.
