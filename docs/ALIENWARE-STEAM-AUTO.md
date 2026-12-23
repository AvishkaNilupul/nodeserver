# ADR: Alienware Steam earning automation

**Status:** Accepted and deployed, 2026-12-23.
**Decider:** Owner; both personal accounts and replacement of the old REX link were explicitly approved.

## Context

The owner requested the proven Steam-hour method for both existing Alienware
accounts, automatic discovery/enrollment of eligible games, and maximum available
ARP. Use free-on-demand licenses and already-owned games. Preserve the existing
save-ARP policy, paused Discord work, giveaway claim state and marketplace holds.

## Decision

The existing phone daily worker discovers native Steam quests/events on its
30-minute cycle, validates the exact linked Steam identity, performs ordinary
native enrollment/library sync, and submits bounded commands to the server.
Steam runs on a separate farm worker through the established authenticated
loopback SSH API. Mongo stores account bindings, commands, leases and results.
No Mac runtime dependency and no new public worker listener are introduced.

An explicitly reserved Steam account belongs to exactly one Alienware account.
Every worker lease rechecks the personal hold, sold/listed state, buyer-mail
access and conflicting boosts. The old sales booster must acknowledge logout
before a binding is enabled. Account holds are not released by normal completion.
REX already has another Steam link; replacement was explicitly approved by the owner on 2026-12-23.

## Options considered

| Runtime | Assessment |
| --- | --- |
| Existing farm plus private API | Selected. Reuses the tested Steam client, established tunnel and server custody records. |
| Phone runs Steam clients too | Adds a second long-running runtime and credentials to the phone; keeps no benefit over the existing farm. |
| Mac worker | Adds a Mac availability dependency to unattended earning. |

The phone retains native enrollment and credit checks. The farm runs bounded
sessions. Server leases join the two without waiting inside the daily visit.

## Contract

- Discover weekly quests and community events from authenticated native pages.
  Unknown markup becomes an explicit pending status, never an invented reward.
- Inspect owned games and licenses; acquire only verified free-on-demand games.
  Newly added games may require a bounded real warmup and hourly native sync.
- Enroll before playing. Prefer overlap between Choose Your Own and eligible
  fixed-game quests. Run eligible games together when Steam accepts them.
- Sessions use real elapsed time, close to settle minutes, and have hard bounds.
  Never replay a completed command after a process restart or API timeout.
  Interrupted play requires a fresh inventory; only newly recorded minutes are
  recovered. Failed inventories have three bounded attempts.
- A worker loses access before a replacement lease can become eligible. Missing
  assignments, changed custody or a competing Steam login stop play promptly.
- Steam minutes and ARP are separate evidence. ARP needs native quest completion
  and a matching new reward-log entry. Delayed credit is reconciled for 24 hours;
  the verified first test exceeded the site's stated one-hour update window.
- Preserve the existing phone login/Twitch/pass scheduler. Steam operations are
  short planning/checking phases; they do not block while a game runs remotely.
  Capped accounts check queued/connecting/settling work in two minutes and
  playing sessions in ten minutes; idle opportunity checks stay at thirty.
- Dashboard and Telegram show account-specific state, actual credit, playtime,
  pending games and blockers. Credentials stay encrypted/server-only. No refresh
  tokens, cookies, passwords or buyer details enter snapshots or logs.

## Consequences

Steam licenses can exist without appearing in the public playtime response.
Ownership comes from the current license cache; Steam minute deltas and native
ARP remain separate evidence. A brief API transport failure retries the same
payload once. Custody and lease failures revoke play.

## Validation and rollout

Meaningful checks cover competing leases, stale reports, custody changes,
idempotent commands, source parsing, free-license refusal, enrollment order,
late credit, weekly rollover and restart recovery. Canary on Studio, then REX
after its link is verified. Fingerprint every existing runtime file, make
timestamped source backups, deploy only intended files, verify unchanged jobs
and saved-code locks, and push source plus refresh Graphify after committing.

Rollback restores matching source bytes and stops only the new worker. It never
restores balances, commands, tokens, account ownership or other transaction data.
