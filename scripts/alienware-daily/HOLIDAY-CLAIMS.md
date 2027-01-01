# Automatic promotional ARP claims on the Pi

`promo_claims.run` is part of the existing daily worker. Both accounts use their
own private `promo-claims.json` and `promo-claims-state.json`. It runs only when
`ALIENWARE_DEVICE=Pi`, set by the existing lease guard, and this policy is enabled:

```json
{"enabled": true, "account": "EXACT_EXISTING_USERNAME", "browser": "/usr/bin/chromium"}
```

Install `playwright==1.66.1` in the Pi worker venv. Use the Pi's existing Chromium;
Chromium runs with the Pi's existing Xvfb virtual display. There is no downloaded
Playwright browser or extra recurring service. The phone
backup retains normal earning and manual calendar alerts; its native-browser
claims are deliberately disabled and require no Playwright dependency.

The worker reads the current cookie jar into an isolated browser context, checks
the exact account, then clicks only a native, visible claim button for an exact
positive ARP reward. It allows the site's invisible CAPTCHA to run normally.
Visible challenges, consent, non-ARP rewards and changed layouts need attention;
there are no token solvers, purchases, opt-ins, profile edits or synthetic claims.

Before every click, a private atomic journal records the exact calendar/reward
and starting balance. A fresh page must show the native claimed marker and the
expected ARP increase before the result counts as verified. Already-claimed days
are skipped. Uncertain submissions stay paused and are reconciled on later
visits; never delete the journal to force another try. The journal and policy
stay local to the Pi (not copied back from a potentially older phone backup).
The native server claim state is checked even when a journal is absent.

One browser runs at a time under the existing account worker lock and guard
lease. Chromium and Xvfb inherit the worker's process group and have parent-death SIGKILL,
so the existing guard can stop its entire group on lease loss. Ephemeral profiles
are private and removed on normal exit. The worker does not overwrite its cookie
jar with browser cookies, export page HTML or log raw browser/network exceptions.
Run budget is bounded, with at most six native claims per visit and fixed browser,
navigation and response deadlines. Normal worker rechecks run every 30 minutes.

Deployment: fingerprint overwritten runtime files, save a timestamped backup,
turn failover mode off and confirm both devices stopped, deploy the modules to
both devices, enable exact-account policies on Pi only, restore the prior mode.
Do not run `worker.py` manually while the lease-owned jobs are active.
Rollback by restoring backed-up worker/parser/reporter modules; retain the
current transaction journals and authoritative cookie jars. No main-app restart.

Both headless and display-backed Pi canaries on 2027-01-01 required an interactive
challenge for REX. No native claim request was sent in the display-backed attempt,
and no REX ARP was credited. Studio's native server state was already claimed
from the verified Mac claim and was skipped without a second click. The earlier
pre-submit headless trial was retained under `previousAttempts` when authorizing
one display-backed diagnostic retry. Production does not retry paused rewards
automatically. The native browser path is enabled for future rewards, but fully
unattended credit on the Pi is not proven.
