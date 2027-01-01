# Native holiday CAPTCHA recognition

This is an experimental extension to the Pi holiday-claim browser. A recognized
image or a frontend CAPTCHA pass is not a verified reward. Count a claim only
after the native claim response, a fresh claimed marker, and the expected ARP
credit agree. As of 2027-01-01, the Pi can recognize challenge rounds, but an
unattended credited holiday claim has not yet been verified.

The account policy can opt into `solveCaptcha: true`. The shared private
`promo-solver.json` belongs beside the runtime scripts, outside source control:

```json
{
  "enabled": true,
  "provider": "yescaptcha",
  "apiKey": "PRIVATE_CLIENT_KEY",
  "accounts": ["EXACT_EXISTING_ACCOUNT_1", "EXACT_EXISTING_ACCOUNT_2"],
  "scope": "EXPLICIT_APPROVED_BUDGET_ID",
  "period": "once",
  "maxTasks": 8
}
```

Each HCaptchaClassification call reserves 8 points before transmission. All
accounts share the same atomic, locked `promo-solver-state.json`. An uncertain
response retains its reservation. `period: once` never resets automatically;
`period: daily` separates quotas by UTC date and finishes responses against the
date originally reserved. Changing scope/period fails closed unless the operator
explicitly migrates the budget, preserving its previous ledger. The API key is
never included in the ledger, worker result, screenshots or logs. There are no
automatic top-ups. Configure a daily budget only after that ongoing spending has
been approved, separately from a bounded test.

Supported native layouts: nine-image grids, point-selection canvases and drag
canvases. Native example images accompany sample-dependent questions. Coordinates
must stay inside the uploaded image and are scaled to its displayed bounds. The
browser applies normal clicks/drags and submits the native Verify button. Its
normal callback submits the real claim; the solver never manufactures tokens,
replays a pass, or calls the claim endpoint directly.

Challenge text and images go to YesCaptcha; Alienware cookies remain local.
Animated noise is distinguished from a genuinely changed image round with Pillow
image statistics and native challenge-response events. A changed challenge is
not given an old answer. A late widget teardown after a claim request does not
abort waiting for the site's acknowledgement. Unknown layouts, exhausted budgets,
uncertain native submissions and rejected passes stop with an attention state.
A previously blocked pre-submit reward can be retried once when enabling a solver,
while keeping its attempt history. Unknown submitted outcomes are never blindly
repeated.

Pi dependencies are pinned in requirements-browser.txt. The phone gate remains
disabled; it does not need the browser/recognition dependencies. Browser cookies
are loaded into a fresh context, with the native parent-domain PHP session scope;
the authoritative worker jar is unchanged. Chromium uses a temporary private
profile, a loopback debugging port, and the existing lease-owned process group.
No browser-identity JavaScript overrides or token-only solver callbacks are used.

Current verified test facts: native site rejection can still occur after image
recognition. A normal persistent-profile experiment stalled and was stopped;
production uses isolated contexts. Public tests exercise budget reservation,
uncertain responses, UTC rollover, coordinate validation, shared account limits,
image-round changes, native acknowledgements and delayed credit. Live backend
acceptance must be proven before deploying paid automatic retries.
