# Twitch connection client

`utils/twitchConnections.js` implements Twitch Settings' authorized-app list and
publisher disconnect request. `scripts/twitch-connections.js` exposes one-account
list, preview, and execute commands. The module has no database dependencies or
background runner.

## Verified status: 2026-12-15

**Direct HTTP disconnect works with a website-session token.** After a normal
browser login on one idle test account, the client ran from the server and
received HTTP 204 for the Standoff 2 grant. The grant disappeared, while Twitch
for TV remained. The original farm token continued to authenticate and read
inventory. No browser Disconnect button was used for this successful removal.

The website token validated against Twitch's web client
`kimne78kx3ncx6brgo4mv6wki5h1ko`; the existing farm token belongs to the Android
client and is rejected by the DELETE endpoint with 403 `invalid access token`.
Adding Client-Id did not repair that rejection. The successful DELETE needed
only OAuth authorization plus Origin/Referer; no cookies or integrity token
were replayed. Normal browser login supplied the working website credential;
the direct password-login request had returned browser-integrity error 5025.

Link flags may lag behind grant removal. Immediately after HTTP 204, all 28
claimed rewards still reported connected, despite the app already being absent.
A website-token observation approximately 2.5 minutes later showed the same 28
reward IDs disconnected. Use a later read rather than repeating DELETE.

An additional one-account Overwatch test used a seller-owned Twitch account from
an old drop-access sale, with ownership explicitly retained. A normal browser
login and cookie capture supplied the website session. One API request returned
204; approximately one minute later the same 29 claimed reward IDs and an active
Overwatch campaign explicitly reported disconnected. The original farm token
remained valid. No second disconnect request was sent.

The client is **not enabled in the automatic recycler**. Same-game resale still
needs publisher-specific relink/delivery verification. The Overwatch test restored
the account's pool state and preserved sale history and its sold-game exclusion;
it did not make the account eligible for same-game resale.

## Command line

Supply the Twitch token through stdin from an existing credential loader. Do not
put it in command arguments. All commands require an expected account login.

```sh
# List the account's publisher app grants.
node scripts/twitch-connections.js --login ACCOUNT

# Preview one grant removal, using claimed inventory to check link state.
node scripts/twitch-connections.js --login ACCOUNT \
  --publisher-id PUBLISHER_APP_ID --game-id TWITCH_GAME_ID

# Execute one request and immediately verify the result.
node scripts/twitch-connections.js --login ACCOUNT \
  --publisher-id PUBLISHER_APP_ID --game-id TWITCH_GAME_ID --disconnect
```

Optional `--user-id` additionally pins numeric Twitch identity. `--client-id`
selects the querying client; it does not change the permissions of the token.
Optional `--campaign-id` verifies that exact campaign instead of claimed
inventory. App IDs are taken from the authenticated connection list, rather
than inferred from game names. A publisher app may cover several games.

Without `--disconnect`, no DELETE is sent. A denied, ambiguous, or unverified
execution exits with status 1. The client does not automatically retry writes.
Only symbolic errors and HTTP status codes are exposed; raw error responses and
credentials are withheld.

For separate read and write credentials, add `--credentials-json` and supply a
JSON object with `token` (farm token) and `sessionToken` (website credential)
through stdin. Neither value is accepted as a command argument. The session
credential is validated against the observed account's numeric ID and login
before any DELETE, including during preview. A mismatched or invalid session
blocks the write. Reads and post-write verification continue using the farm
token. The client does not persist or replace either credential.

## Application interface

```js
const { createClient } = require("./utils/twitchConnections");
const client = createClient({ token, sessionToken }); // sessionToken is optional
const target = { login, publisherClientId, gameId }; // campaignId is optional
const preview = await client.prepare(target);
const result = await client.disconnect(target, { execute: true });
// At a later observation, without another DELETE:
const recheck = await client.verify(result);
```

An optional `request({url, method, headers, body})` adapter may be supplied to
`createClient` for an existing network transport. It returns `{status, body}`.
Tokens and headers must stay inside the transport. The default transport uses
Node fetch with a 20-second timeout and refuses redirects.

Verification requires the selected app to disappear, every other app ID to
remain, and an explicit false link flag from the expected game. Inventory mode
also requires the exact same reward IDs before and after. Missing inventory,
mixed flags, missing booleans, and identity mismatches do not qualify. Twitch
may place the game under `benefit.game` while the reward's `game` is null.

An HTTP success is recorded separately from verified disconnect. A transport
failure during DELETE sets `attempted:true, accepted:null`; an HTTP rejection
sets `accepted:false`. A successful write with inconclusive verification sets
`accepted:true, verified:false`.

`authorizationRemoved`, `otherAppsUnchanged`, `linkDisconnected`, and
`inventoryStable` expose the individual observed facts. `verified` requires all
of them, so a removed app with a lagging inventory flag stays unverified until a
later read. HTTP acceptance alone is not full verification.

The client always returns `reuseAllowed:false` for executed/verified results:
Twitch link removal does not prove a publisher cleared its own link or that a
different game account can receive future items. It also does not reset already
fulfilled rewards. Sale history, pool eligibility and existing sold-game guards
are left intact. Integration needs its own claim/delivery and account-lease
checks before invoking this primitive.

## Tests

```sh
node --test tests/twitchConnections.test.js \
  tests/spentAccountEligibility.test.js tests/recycleEligibility.test.js \
  tests/operatorFarmSoldGames.test.js
```
