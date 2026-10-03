# Farm brain — live pilot on a few games (contract, 2026-10-03)

Owner ask, 2026-10-03: "I want the new system to carry the old sets as well and settle, cause otherwise it
will break … pick some games you think are good and turn off the old system for those games and sync with this
and test live — maybe Albion."

So, for a short list of **pilot games**, the farm brain (`docs/DEMAND-BRAIN-PLAN.md`) decides how many accounts
the auto-farm (claim farm) holds, instead of the old demand rule. Everything else in the farm stays exactly as it
is. The accounts, bots, tasks and listings the old system already built for those games are **carried over**: the
brain counts them as stock, and they **settle** by finishing their campaigns normally. Nothing is torn down,
released or restarted because a game joined or left the pilot.

## 1. The switch
`autoFarm.brainPilot` (settings.json, read on every use — no restart):

| key | default | meaning |
|---|---|---|
| `enabled` | `false` | off = every game uses the old rule (ships dark) |
| `games` | `[]` | pilot games, matched by the brain's game key (`priceTracker/setIdentity.normGame`) |
| `maxAgeMin` | `150` | a brain verdict older than this is stale (the brain runs hourly) |
| `since` | `null` | when the pilot was switched on (for the page's before/after) |

No-claim games (Overwatch, Rainbow Six, Call of Duty) can never be pilot games: they are a different system.
Kill switch: `enabled: false` (or remove a game) — the next decision and the next backfill pass use the old rule.

## 2. The brain's number for a pilot game
- The newest `DemandBrainRow {k: key, f: "claim"}` (indexed `{k, f, at}`), read per use. It is **usable** when it is
  at most `maxAgeMin` old, its class is `farm`, `probe` or `skip`, and its run's own-sales evidence was complete (a
  run with no sale ledger, a capped read or no shelf floor says so in `counts.degradedClaim`; such a run under-reads
  demand, and a farm game it flipped to "skip" would be skipped for good).
- The brain logs a row for **every listed pilot game on every run**, campaign or not (`demandBrain/inputs.js`), so a
  quiet game between campaigns still has a fresh verdict.
- **A campaign decision also needs a verdict that answers a live campaign.** A `farm` holds whatever is live; a `skip`
  or a `probe` does not — the brain reads a quiet game as "skip" and the same game with a campaign live as "returning
  probe". The brain runs hourly and a lane decides a new campaign within minutes, so a campaign younger than `maxAgeMin`
  whose newest verdict was made before it (or with none live, or is missing) **waits**: `skip_brain_pending`, a new
  retryable decision, re-decided every cycle until the brain has run. One the brain still has not answered by then
  goes to the old rule.
- Otherwise (no row, stale, `unknown`, a degraded run, unreadable stock) that use **falls back to the old rule** — the
  row says so (`decisionInputs.brain.fallback`), one audit event per game per 6 h, and the health check warns.
- `T` = the brain's target (`br.t`): for a farm, 4 weeks of forecast sales + 6 safety, never under the engine's
  shelf floor (12); for a probe, the brain's small batch; for a skip, 0.

## 3. Stock — what "carry the old sets" counts
For a pilot game, at the moment of use — accounts that can still be SOLD for the game, as the auto-lister would sell
them, plus what is on its way to becoming that:
- **unsold holders**, decided per login (lower-cased) across every drop row of the game, in one database grouping:
  something still for sale — an unsold row, or one reserved by a live **listing** (a marketplace claim tag,
  `utils/marketClaimTags.js`: shelf stock, not a sale) — and nothing gone — no row redeemed by a buyer, none reserved
  for a real buyer (the account went to someone for this game; twins under two records are one login). Then only what
  the lister can deliver: owned by the auto-farm (ever on an auto task), not on a manual bot, with a password, a
  usable token (not suspended, not `token_invalid`), not leased to a renter;
- **farming now**: accounts on the game's active or planned tasks with **no** drop row of the game at all yet
  (case-insensitive), not suspended and not dead;
- **on the way**: accounts already granted to the game that have not landed on a task yet — a lane execute job still
  queued or running (its plan, or a reuse's top-up grant), or a planned row's `plannedAccounts` beyond what it holds
  (per campaign the larger of the two, since the job writes that row as it runs). This makes the gap a reservation,
  not a read: a second campaign, the next cycle or the backfill pass cannot hand out the same gap again, and a job that
  gives up hands it back. (No per-cycle ledger: the legacy engine executes inside its decision, so its next campaign
  already reads the plan landed.)

`stock = holders + farming now + on the way`, `gap = max(0, T − stock)`. Selling an account, or a buyer redeeming it,
takes it out of stock and opens the gap; an account that claims its first drop moves from "farming now" to "holders"
and is counted once. A **reuse** also counts the warm accounts it is about to restart that are not stock yet (on a
finished task, no drop of the game claimed): they are about to farm it, so the top-up asks only for what they leave.

This is deliberately NOT the old coverage gate's count (any login with one unsold row): that one misses everything on
the shelf (a listing reserves its set at publish) and counts accounts already sold for another set of the game,
suspended ones and ones with no password.

## 4. What changes for a pilot game (both engines — the lane and the legacy fallback — the same way)
1. **Sellability**: the brain's class replaces `demandAllocation`'s. A young campaign the brain has not answered
   yet waits (`skip_brain_pending`, retryable — §2). `skip` → `skip_low_demand` (terminal, as today), or
   `skip_probe_budget` (retryable) when the brain held a probe for the budget. No reuse after a skip.
   `probe` → a probe of `T` (probe rules unchanged: no shelf floor, stop-loss, cooldown, budget) — and the engine's
   own probe gate, read now, must allow it too: a full budget queues it (`skip_probe_budget`), the post-failure
   cooldown refuses it (`skip_low_demand`). `farm` → a farm.
2. **Reuse-first** (warm bots restarted, accounts re-armed) is unchanged; the **top-up** asks for `gap` (warm accounts
   included, §3) instead of `old target − reused accounts`. With nothing free to reuse (every warm account on another
   live campaign) and no gap, the decision is the brain's retryable `skip_already_covered` — in both engines, never a
   reuse verdict with nothing in it (the lane would neither run nor record it) or an ACTIVE row with 0 accounts (which
   backfill would fill the moment the pilot stopped deciding the game).
3. **Fresh farm/probe** plans `min(gap, budget, free seats)` instead of `old wanted − holders`. The row's
   `targetAccounts` is this campaign's own share — the gap it is meant to fill — never the game-wide `T` (that is in
   `decisionInputs.brain.t`): per-task readers (backfill on a fallback, the allocation forecast) would otherwise count
   the game's target once per campaign. `gap < 1` → `skip_already_covered` (retryable) with the brain's numbers.
4. **Backfill** (every 10 min) tops a pilot game up only by its `gap`, shared across its active tasks, instead of
   each task toward its stored target, and never above the game's own ceiling (`capForGame`, which `executeTask`
   re-checks on every other path). Brain `skip` → no top-ups. Stock above `T` is never removed.
4a. **The legacy tick's fair share** asks the pool for a pilot game's `T` (0 on the brain's skip) instead of the old
   rule's number, so a campaign the brain farms and the old rule skips is not starved to "pool has no spendable
   accounts" when the legacy engine decides it (a paused or missing lane).
5. The **+3 refill ratchet** never raises a pilot game's `targetAccounts`.
6. Every pilot decision records `decisionInputs.brain = { pilot: true, c, t, b, held, w, at, holders, inFlight, pending,
   warm?, stock, gap }`
   (or `{ pilot: true, fallback }`), and its reason starts "Farm brain (pilot)". The farm2 replay reports brain-led
   rows as `brain_led` and does not score them against the old economics.

## 5. What does not change (for pilot games too)
Gate order (host → reuse-first → time → coverage → pool → capacity → reuse-only → plan), reuse-first and re-arm,
the time gate and forced games, reuse-only games (recycled accounts only), the pool reserve and the pristine reserve,
container capacity and the RAM gate, the probe budget / stop-loss / cooldown, the execution ceiling (`capForGame`
re-check in `executeTask`), the lane budget, listing and delivery, the Plati block, the GGSel delist route, manual
listings, dry-run, every no-claim path. The brain's own computation is unchanged (it still only reads).

## 6. Pilot games (picked 2026-10-03 from live data)
| game | why | brain vs old (live) | stock | old engine, last 30 days |
|---|---|---|---|---|
| Albion Online | owner's pick; steady ~2 sales/wk; reuse-only (never fresh accounts) | farm 15 vs 60 | 57 + 8 | 53 reuses, 0 fresh |
| Marvel Rivals | clearest overspend | farm 13 vs 60 | 135 + 57 | +107 fresh accounts for 10 sales in 45 d |
| NBA 2K27 | overspend on a small seller | farm 12 vs 44 | 4 + 46 | +60 fresh for 7 sales in 45 d |
| Plants on Fire | a game that does not sell (brain skip) | skip vs 16 | 10 + 34 | +17 fresh for 1 sale in 135 d |
| Predecessor | ratchet growth on a non-seller (brain skip) | skip vs 16 | 9 + 32 | targets ratcheted 3 → 32, +58 topped up, 1 sale in 135 d |

Not picked: Active Matter (14 sales in the last 14 days — the 45-day average lags a fast-rising game, the brain's
known weak spot), Fortnite (top seller, market-led verdict; wait for the forward scores), Black Desert (held by the
probe budget), World of Tanks (same shape as Albion).

## 7. Observability
- `GET /auto-farm/brain-pilot` (superadmin + 2FA): the switch and the list (always — they are settings; a failing
  query marks its own row, never the answer), and per game the verdict, its age, the stock counted the engines' way,
  the gap (only while the brain really decides the game; "would add" while the pilot is off), the last decision with
  the numbers the ENGINE recorded for it, and accounts added per week since the game joined against the 30 days before.
- `POST /auto-farm/brain-pilot` `{enabled?, games?, maxAgeMin?}`: games one per line (never split on commas), stored
  under the brain's own label, at most 20, no no-claim game, a new name must be one the brain logged in the last 24 h;
  applied to the CURRENT block under the settings lock (`settings.setBrainPilot`), so a switch and a list save landing
  together both hold; audited (`settings_changed`, the admin's id).
- Page (Price tracker → Farm brain → Live pilot): the same read-out; the switch is drawn first and works even when
  the read-out cannot load.
- Health `farm.brainPilot`: warns while the pilot is on and a pilot game has no usable verdict, or its newest decision
  (last 6 h) was made by the old rule — a fresh verdict alone does not prove the brain decided (the stock read can
  fail too) — or the list is empty.
- The Auto-farm tab shows `skip_brain_pending` as "BRAIN · waiting for its verdict".

## 7a. Known limits (reviewed 2026-10-03)
- Backfill runs inside the legacy tick, which skips its manual-bot stash sweep when it decides nothing (main mode), so
  backfill is told the stash is unknown and can count an owned holder that sits on a manual bot; the lane, which sweeps
  the stash, does not. Backfill therefore sees the same or MORE stock — it can only add less, never more. The page's
  read-out counts the same way as backfill.
- Stock is read by the game's exact label, as the engine's coverage gate reads it. Each of the five pilot games has
  exactly one spelling in tasks, drop logs, campaigns and lanes (checked on production 2026-10-03).
- A pilot game's skips at the engine's own gates (host offline, ends soon, no capacity, reuse-only) are made after the
  brain said farm, so replay reports them `brain_led` too: the old economics would score a game the brain farms and the
  old rule skips as a false disagreement.
- The brain holds a cold or returning probe against ITS OWN share-out of the probe budget across all games; a pilot
  probe can wait there (`skip_probe_budget`) while the engine's real budget has room. It is retried every cycle and
  takes the next brain run's answer. None of the five pilot games is a probe today.
- The brain's demand counts hand sales and bulk-pack sales; stock does not count the manual stash. The mismatch only
  ever makes the pilot farm more, never less.

## 8. Rollback
`setAutoFarm({brainPilot: {enabled: false, …}})` or the page's switch: no restart, nothing to undo — rows written
during the pilot are ordinary rows (their `targetAccounts` is the brain's number, which is lower; the old backfill
reads it as a floor-clamped target). A campaign the brain skipped (`skip_low_demand`, terminal) stays skipped until it
ends, as any terminal skip does; the Auto-farm tab's Rescan re-decides it under the old rule. Full code rollback:
restore the backup's files and restart.

## 9. Staged on production (2026-10-03, real data, every write blocked, the pilot on in memory only)
- Verdicts 15 min old, all five brain-led: Albion farm 15 · Marvel Rivals farm 13 · NBA 2K27 farm 12 · Plants on Fire
  and Predecessor skip (a returning probe held by the full probe budget → `skip_probe_budget`, retryable).
- Stock (unsold holders + farming now): Albion 270 + 0, Marvel Rivals 198 + 0, NBA 2K27 43 + 27, Plants on Fire 42,
  Predecessor 88 — every gap is 0. (The price tracker's "on hand" reads the engine's last recorded coverage, a stale
  snapshot; the pilot counts live with the coverage gate's own definition.)
- Every live campaign of the five is already settled (active rows), so nothing is re-decided on switch-on. What a new
  campaign would get: Albion reuse 8, top-up 52 → 0 (and 60 → 0 for a second campaign whose warm accounts are taken);
  Marvel Rivals reuse 57, top-up 3 → 0; NBA 2K27 unchanged (0); Plants on Fire and Predecessor reuse 34 / 32 → queued.
- Backfill: Albion's per-task targets would add up to 8 (recycled accounts only) → 0; the others 0 either way. The +3
  ratchet is held for all five. Health check ok (5 of 5 brain-led). GET route ok; a misspelt game is refused.
- 0 data writes, 0 bot-host writes (49 read commands); only Mongoose's collection-exists probes were blocked.
