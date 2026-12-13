# Account proxy routes

Enable `EPIC_CLAIM_ACCOUNT_ROUTES=1` on the server only after installing the
matching phone bridge, proxy controller and Android helper. The default remains
the legacy single-route behavior. `EPIC_CLAIM_ROUTE_NAMESPACE` defaults to
`epic-account-v1`; keep it stable. Account IDs deterministically select a sticky
session and must not be reassigned after a refusal.

The singleton queue still executes one checkout at a time. The helper clears
Epic cookies, requests a route for its authenticated job lease, and opens the
exchange link only after the phone verifies the Japanese exit. Existing free
price, account identity, ownership, sold state and country checks remain.

The controller uses a filesystem-private Unix socket, not a browser-accessible
admin URL. Switching closes old proxy connections. It persists exit fingerprints
and cooldowns without storing account logins or proxy credentials in route state.
A 429 blocks the affected exit, including another session that resolves to that
same IP. Known blocked routes do not reach Epic. The controller does not replace
their session IDs. Unverified routes and failed state writes stop claims.

Before an account's first verified route, a provider country mismatch can try
at most two deterministic alternatives. The first Japanese assignment is saved
and reused after restarts. Existing verified sessions never use this fallback,
and a blocked exit ends selection immediately, including on an alternative.
Transport failures still stop selection.

Server backoffs live in private `_epic_claim_routes/` files. The legacy fleet
cooldown file remains untouched. The queue defers route-limited jobs and works
through other accounts; when only cooling routes remain it pauses until the
earliest deadline. Security prompts, worker outages, daily caps and manual stops
continue to pause the queue. The completion supervisor separately verifies every
remaining unsold account's saved ownership or genuine country refusal.

The proxy traffic meter continues across route switches; process restarts change
its run ID. Compare counters only within one run. These are transport estimates,
not provider invoice totals. Credentials, route state, cooldowns and measurements
belong outside Git.
