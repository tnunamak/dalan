# W1 build plan: worker activation and claim credit

Status: design gates, not executed. The [W1 target section](target-architecture-v3.md#w1-worker-activation-and-claim-credit) was composed at `2d1fe4abb4b04e6f14bf4e162c9cd31f3e9a084b`. Name an accountable W1 implementer for each slice before it starts. Node ≥24 fixture examples use one disposable Store, inert synthetic executors, trusted fake time and denied outbound I/O. All test/module names below are proposed where marked **new**. Only those checks and existing compatibility guards apply before a separate route qualification. Mutation controls run on the same fixtures and must fail at the named assertion, not because they cannot compile or start.

## 1. Domain, selection, guard and held work: current main alone

**Owner:** W1 allocation/Store maintainer. **Files:** `src/w1-allocation.mjs` and `scripts/w1-allocation-test.mjs` (**new**), `src/store.mjs` (additive private transaction/fixture adapter only), `src/workers.mjs` (derive existing compatibility labels if needed; preserve behavior). Build the reference transactional chooser, bounded scan cursor and config witness behind a disabled-by-default mode on current main. Fixtures use current approval/eligibility fact shapes through a closed adapter; no PR #750 API, new W4 state, W6 enrollment, host command, or network side effect. Current main's existing claims and held controls continue to work unchanged until independently qualified integration.

**Invariant:** At most one current charge per eligible reserved tenant seat; all new acquisitions use one authorization + fairness operation. A same-current-epoch held resume never reallocates or moves the pointer; config is protected by the same exact-witness discipline. Ordered discovery advances across authorized windows despite empty results or churn.

**Command:** `node --test scripts/w1-allocation-test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `TenantPartitionAndServiceOrder` | K=2, C1=C2=1, both tenants queued and tenant 2 full. Tenant 1 finish or ordinary pull cannot acquire tenant 2. Exact ID, batch, poll and synthetic exchange share the same chooser. b=0/1 are served within 4/8 compatible committed new grants after discovery. Denial previews and another domain consume no position; successful safe retry takes new tail and retains original age. |
| `PointerAdvancesOnlyAfterServedIndex` | With empty H, serve L at index 3 then index 0 next; with empty L and next index 3, serve H at index 0 then index 1. Emptiness, contention, active holds or refusal advances nothing unless a real grant commits; reopening a class preserves the 4-opportunity bound. |
| `ScanPassIncludesTargetBeyondFirstWindow` | Use N > M and a target beyond both first window and, once, current high-water. Persist cursor on empty/mostly ineligible pages and across restart; complete current pass before next high-water, then observe target within stated two-pass bound. Churn/retries only join the tail. No false no-work receipt while a needed search is partial; unproved bound means no timed fairness claim. |
| `ConfigWritesRequireScopedWitness` | Replay actual allowed safe change and inert unauthorized proposals to raise K/C_t, steal seat, change profile or retirement config; reject stale/missing generation/authority. A cap cut holds admission, retains charged seats, and cannot reassign an occupied/debted seat. Guards cover protected insert/update/delete/backdating and audit. |
| `HeldResumeDoesNotReenterFullChooser` | Full domain and both priorities waiting: current original resume uses its exact held seat once with no debit/pointer or queue comparison, and held control remains available. Stale/uncertain/unauthorized continuity issues no effect-capable grant. On proved release only a new authorized attempt can append its fresh tail; no old terminal/result is reissued. |

Falsifiers: `ExchangeCrossesPartition`, `ExactIdJumpsOldest`, `ExchangeSkipsOpportunityCounter`, `RetryRestoresConsumedHead`, `UnauthorizedGuardBypass`, `ConfigWritesBypassWitness`, `ResumeConsumesSharedPointer`, `ScanRestartsAtFirstWindow`, `EmptyClassAdvancesPointerWithoutGrant`.

## 2. Exposure and bounded debt retirement

**Owner:** W1 grant/credit maintainer. **Files:** `src/store.mjs`, `src/server.mjs`, `src/w1-disclosure-fence.mjs`, `src/w1-debt-retirement.mjs`, `scripts/w1-disclosure-fence-test.mjs`, `scripts/w1-debt-retirement-test.mjs` (**new** for two W1 modules and tests). Depends on Slice 1 writer, caps and identity. W4 owns held/terminal settlement and due decisions at its published contract; W6 qualifies dual role/route, W2 owns notices. Until those seams are accepted, keep fixture adapters inert and retirement disabled.

**Invariant:** No effect-capable disclosure before durable exposure marker. An uncertain charge stays counted/fenced after a terminal job or failed stop. A wholly scoped individually approved accounting exception releases at most one seat, never authorizes old-lineage replay or proves physical capacity. Decisions are bounded even if allowance or consent is absent.

**Command:** `node --test scripts/w1-disclosure-fence-test.mjs scripts/w1-debt-retirement-test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `ExposureMarkerPrecedesEveryEffectCapableEdge` | Synthetic crash before and after marker and partial batch response; prove release only when unpublished/unexposed or when qualified exact no-start/stop and effects reconcile. Blank trace, expired lease, alias rotation and ACK retain unknown. Qualify a separate slow-route pending start rather than treating fast defaults as global. |
| `RetirementIsOneNamedNonProofException` | Opaque K=1; missing/declined/stale roles, premature cooling, overlapping lineage or nonwaivable physical ceiling retain. Under fixture policy with both current roles and satisfied fences, retire one credit, preserve old immutable receipt and stop-unknown, no repeat. Duplicate/restart/race exact disposition once; never clear old lineage. |
| `LateConsentCanStartLinkedReview` | Initial due cutoff records retained. Test late exact consent and independently matured cooling (including last observation near initial cutoff) with same charge, new linked ID, current properly bound decisions and risk constraints. Apply only in fresh eligible review before its own cutoff, never extend initial decision. Reject stale approvals and automatic re-review. |
| `ConcurrentDebtsGetDistinctBoundedDecisions` | Two already fenced debts in one pool/tenant, distinct roles/IDs and one remaining risk allowance. Acquire allowance atomically for at most one; the other settles retained/allowance-exhausted by its own cutoff. Replay no double refund, expiry alone does nothing. A separately approved later review applies the same cap. |

Falsifiers: `AutoExpireUnknownDebt`, `RetirementClaimsStopped`, `ReissueRetiredLineage`, `RotateClearsDebt`, `LateConsentRewritesOriginalDecision`, `CompetingDebtDoubleSpendsAllowance`.

## 3. Same-slot finish exchange, time and holds

**Owner:** W1 continuity/clock maintainer; W5 owns committed finish and W2 owns its return independently. **Files:** `src/store.mjs`, `src/server.mjs`, `src/pull-pacing.mjs`, `src/w1-exchange.mjs`, `src/w1-time-hold.mjs`, `scripts/w1-finish-exchange-test.mjs`, `scripts/w1-clock-hold-test.mjs` (**new** for two W1 modules and tests). Depends on Slices 1–2. Integrate real W5/W2/W4 effects only against accepted named contracts; no sibling release or history upgrades hidden here.

**Invariant:** One exact accepted finish can open one bounded exchange on a normally released seat, never before independent release or without a valid local runnable executor. Holds and uncertainty are reconciled against their own records, no clock extension or credit release by guess. Held resume never turns into exchange and new work cannot evict held authority merely because capacity is full.

**Command:** `node --test scripts/w1-finish-exchange-test.mjs scripts/w1-clock-hold-test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `ExchangeKeepsOneExactSeatAndOpportunity` | Replay/simulated lost receipt; +30 s delayed-attempt lower edge and +120 s cutoff, missing executor and waiter, stale claim and safe normal release. Same exact tenant/profile seat uses selector once only; no timer acquisition. |
| `ExchangeCannotReallocateHeldWork` | With domain full and new waiters, held answer/resume returns original authority with no new pointer/debit and result/stop control still possible. An unknown exposed attempt cannot exchange; only proved release plus newly authorized intent can grant in normal order. |
| `ProviderHoldOutlivesExchange` | Typed 300 s hold in one realm still denies ordinary +130 s poll after 120 s exchange; unrelated bucket unaffected. Exact hold expiry or independently verified authorized clearing still requires fresh selection, neither grants work itself. |
| `TrustedTimeReconcileDoesNotRenewOrRelease` | Fake restart, rollback, forward step and uncertain interval across start, hold, lease, offer and debt cutoff. No fresh rights beyond latest possible cutoff or expiry release before earliest trusted now; resume observation and preserve original absolute deadlines. |

Falsifiers: `TimerMintsGrantWithoutExecutor`, `HoldEndsWithExchange`, `ClockRestartRenewsLease`, `WallStepFreesUnprovenCredit`.

## 4. Pickup evidence and qualified notices

**Owner:** W1 pickup monitor maintainer; W2 owns recipient/ledger and W4 owns settlement; W6 owns qualification. **Files:** `src/store.mjs`, `src/server.mjs`, `src/pull-pacing.mjs`, `docs/pull-workers.md`, `src/w1-pickup-observation.mjs`, `scripts/w1-pickup-observation-test.mjs` (**new** for last two). Depends on prior slices. Keep W2 receiver use and externally observed actuator state separate. No outbound receipt fiction under fixtures.

**Invariant:** Eligible wait, confirmed positive capacity, transport wake, grant and substantive start are distinct. An independently healthy Store can create one restricted due intent when a monitor is absent; transport ACK cannot establish use, stop, or another send.

**Command:** `node --test scripts/w1-pickup-observation-test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `PollOnlySeparatesWaitCapacityAndStarted` | No inbound endpoint; cycle authenticated pulls, zero/stale/held capacity, blocked-only queue, absence and qualified start. Keep A, B and exact stage clocks separate; no fake SLA miss or cross-tenant signal. |
| `NoticeFallbackAndRestallPreserveOneIntentPerEpisode` | Monitor absent, due scan/read/collision create one intent; untrusted flaps don't rearm. Exact healthy cause closure then actual new stall re-arms only the exact live attempt. W4 earlier terminal cutoff fences further stage work. Remote ACK/loss never grants a send, alternate destination or use. |

Falsifiers: `MonitorDownDropsDueNotice`, `RestallNeverRearms`, `FlapForgesNewEpisode`, `TransportAckStartsWork`.

## 5. Bounded model and release gate

**Owner:** W1 model maintainer with independent test-artefact review. **Files:** `spec/tla/Commitment.tla`, existing model configurations referenced by `spec/tla/check-commitment.py`, `spec/tla/check-commitment.py`, `docs/design/target-architecture-v3.md` (receipt crosswalk only after observed execution). Depends on exact frozen Slice 1–4 contracts, not an installed worker.

**Invariant:** In the bounded model, two tenants/domains, an alias, two seats/epochs, exposure/unknown/retired state, held resumption, current/stale config, repeated discovery windows, late oversight decisions, cap contention, stale/replayed operations and uncertain clocks may interleave without wrong authority or double release. Progress is conditional on bounded authorized scans and fair maintenance/opportunities, never guaranteed during Store/routing outage or for an unavailable worker.

**Command:** `python3 spec/tla/check-commitment.py "$EVERYSTATE_BIN" --receipts "$W1_RECEIPTS_DIR"` using the independently verified interpreter/model digest and a disposable output directory.

**Exact model gates:** `W1NoUnchargedOrCrossTenantGrant`, `W1ExposedEarlierEpochNeverReissuesEffect`, `W1OneRetirementAndImmutableDecision`, `W1ScopedHeldResumePreservesOrder`, `W1BoundedScanProgressGivenFairMaintenance`. Checker receipts must bind names and scopes, require intended counterexamples for all listed mutants within the bounded assumptions, and distinguish unrun gates from code proofs and separately qualified real push/pull routes. No separate live workload is authorized by this plan.
