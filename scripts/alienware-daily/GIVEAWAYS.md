# Phone giveaway claims

Contract: use only the two existing personal Alienware accounts and their phone cookie jars. Claim only native zero-ARP giveaways with eligible country/tier stock. Never spend ARP, alter account links, create accounts, enter sweepstakes, or publish marketplace stock. Verify assignments in `/giveaways/keys`, preserve their private archive, and publish through the existing encrypted dashboard sync.

Use the existing funded solver account through its provider API. Persist task IDs and assignment intent before external writes; reconcile interrupted tasks and queued claims instead of repeating submissions. Limit solver tasks per UTC day and per run. Do not log session tokens, solver keys, assigned codes, request URLs with private queries, or raw provider errors. Keep credentials in phone-only mode0600 configuration.

First prove one free claim on AvishkaREX1 before enabling recurring discovery or the second account. Preserve the daily ARP jobs, their state and transaction journals. Report verified claim metadata or a bounded failure through the existing phone Telegram helper. No claim is successful merely because a solver returned a token or the claim endpoint returned HTTP200.

Run `python -m unittest discover -p 'test_*.py' -q` in this directory. Live phone source also requires the existing `worker.py`, `phone_reporter.py`, and `server_sync.py`; it does not modify their files. Start with `python giveaway_claims.py --once`, then use the same command without `--once` for the daemon. Serialize instances with the built-in giveaway lock.

Private `giveaway-config.json` in the existing phone directory:

```json
{
  "enabled": true,
  "provider": "2captcha",
  "apiKey": "CONFIGURE_PRIVATELY",
  "accounts": ["AvishkaREX1", "AvishkaStudio"],
  "giveawayIds": ["2176886", "2176972"],
  "discover": true,
  "maxTasksPerDay": 8,
  "maxTasksPerRun": 2
}
```

`yescaptcha` is also supported. Providers receive the public giveaway URL and site key; the phone retains Alienware cookies, claim authorization and assigned keys. No automatic top-up. The legacy 2Captcha route must be proven live for the configured account; its current public task catalog does not advertise hCaptcha. Solver acceptance alone is not compatibility evidence.

The daemon checks the native homepage once per account each hour and also reconciles its journal. Pending solutions/assignments are checked again after one minute. It skips an account while its daily worker is running. A confirmed CAPTCHA rejection may obtain a fresh solution on the next UTC day, within the daily task limit. An uncertain solver creation or submitted claim is reconciled without creating another request. Inspect `giveaway-status.json` and the journal for attention states. Never clear a submitting/queued marker merely to force another attempt.

Verified assignments are refreshed into the existing private archive and server dashboard. Source rules and campaign review in the code shop remain authoritative; a newly saved code is not automatically approved for sale. Stop/delete only the giveaway PM2 job to roll back; retain its journal, archive, configuration, and all ARP jobs.
