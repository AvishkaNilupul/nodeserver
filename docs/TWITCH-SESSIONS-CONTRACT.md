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
   batched live fleet reads. No publisher mutation or pool hold yet.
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
delivery, renter/reseller assignment, rent-farm order, or live bot membership.
Sold accounts qualify only for the owner-confirmed Overwatch drop-access scope,
with recorded sales older than fourteen days. Other sold scopes are blocked.
Jobs expire before execution after fifteen minutes. A new jar version invalidates
unexecuted jobs. One active test per login; no background unlink, scheduled sweep,
browser credential collection, automatic relist, or production recycler hook.

## Deployment and rollback

New collections and indexes are additive. Deploy named files against fingerprinted
server/navigation baselines, back up originals and record absent paths. Load-test
before PM2 restart, probe authenticated APIs and anonymous denial, then monitor
health. Roll back on feature route failures, new crash loops or secret disclosure:
restore backed-up runtime files, remove newly added runtime paths, restart. Keep
encrypted collections and test evidence; release outstanding holds through the
lab before disabling it. Do not delete evidence or reset pool ownership fields.
