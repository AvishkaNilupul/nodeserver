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
- The newest `DemandBrainRow {k: key, f: "claim"}` (indexed `{k, f, at}`), read per use. It is **valid** when it is
  at most `maxAgeMin` old and its class is `farm`, `probe` or `skip`.
- Otherwise (no row, stale, `unknown`, unreadable) that use **falls back to the old rule** — the decision says so
  ("farm brain: fallback — verdict 3.1 h old"), and the health page warns while any pilot game is on fallback.
- `T` = the brain's target (`br.t`): for a farm, 4 weeks of forecast sales + 6 safety, never under the engine's
  shelf floor (12); for a probe, the brain's small batch; for a skip, 0.

## 3. Stock — what "carry the old sets" counts
For a pilot game, at the moment of use:
- **unsold holders**: accounts holding any of the game's drops, unsold and not connected, that belong to the
  auto-farm (ever on an auto task) and are not on a manual bot — exactly the coverage gate's `holders`;
- **farming now**: usable accounts on the game's active or planned tasks that have **no** drop of the game yet
  (no `DropLog` row for it), suspended accounts excluded;
- **on the way**: accounts already granted to the game that have not landed on a task yet — a lane execute job still
  queued or running (its plan, or a reuse's top-up grant), or a planned row's `plannedAccounts` beyond what it holds
  (per campaign the larger of the two, since the job writes that row as it runs). This makes the gap a reservation,
  not a read: a second campaign, the next cycle or the backfill pass cannot hand out the same gap again, and a job that
  gives up hands it back. (No per-cycle ledger: the legacy engine executes inside its decision, so its next campaign
  already reads the plan landed.)

`stock = holders + farming now + on the way`, `gap = max(0, T − stock)`. A sold account is none of these (its row is
sold), so selling opens the gap; an account that claims its first drop moves from "farming now" to "holders" and is
counted once. A **reuse** also counts the warm accounts it is about to restart that are not stock yet (on a finished
task, no drop of the game claimed): they are about to farm it, so the top-up asks only for what they leave.

## 4. What changes for a pilot game (both engines — the lane and the legacy fallback — the same way)
1. **Sellability**: the brain's class replaces `demandAllocation`'s. `skip` → `skip_low_demand` (terminal, as
   today), or `skip_probe_budget` (retryable) when the brain held a probe for the budget. No reuse after a skip.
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
- Brain status API: `pilot` — config, and per game the verdict, its age, stock, gap, brain-led or fallback (why).
- Page (Price tracker → Farm brain): a "Live pilot" card with the same, the latest decision, and the accounts the
  farm took for each game since the pilot started against the 30 days before; on/off and the game list (superadmin).
- Health: a warning while the pilot is on and any pilot game is on fallback.
- Settings changes are audited (`settings_changed`).

## 7a. Known limits (reviewed 2026-10-03)
- Backfill runs inside the legacy tick, which skips its manual-bot stash sweep when it decides nothing (main mode), so
  backfill's stock can include an owned holder that sits on a manual bot; the lane, which sweeps the stash, does not
  count it. Backfill therefore sees the same or MORE stock — it can only add less, never more.
- Stock is read by the game's exact label, as the engine's coverage gate reads it. Each of the five pilot games has
  exactly one spelling in tasks, drop logs, campaigns and lanes (checked on production 2026-10-03).
- A pilot game's skips at the engine's own gates (host offline, ends soon, no capacity, reuse-only) are made after the
  brain said farm, so replay reports them `brain_led` too: the old economics would score a game the brain farms and the
  old rule skips as a false disagreement.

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
