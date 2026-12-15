# W4 build plan: admission truth and finite settlement

Status: adopted design from the W4 R5 review, not implementation or execution evidence. The [architecture amendment](target-architecture-v3.md#w4-admission-truth-and-finite-settlement) defines the contract. An accountable Store maintainer owns each slice until its tests and dependency evidence are reviewed. Freeze the actual base and test command before changes; use a temporary Store, deterministic fictional principals, injected clocks and local fault points. All new files below are proposed. No customer data, runtime route, external sender, credentials, actual claimant or provider API. Each mutant must fail its named invariant on executable fixtures, not just trigger a syntax or setup error.

[PR #750](https://github.com/tnunamak/dalan/pull/750) supplies the sibling design references, not runtime availability: W1 worker activation and claim credit, W2 requester result return, W3 checked publication, W5 durable finish intake and offline checks, and W6 independent onboarding. Where code/interfaces are not present on the actual build pin, test the closed contract with an inert double and leave that production path unavailable. Do not add multiple authorities, ledgers, or route-selection fallbacks. Keep all bounds in this plan illustrative until measured and reviewed.

## What runs on the bridge now

Gates 1 and 2 run in production for the single tenant of v3 Amendment 2 (one owner per bridge, N_1 = N). Test: `node --test scripts/w4-settlement-live.test.mjs` against a real temporary Store.

- **Reservation (Gate 1).** `src/w4-settlement.mjs` adds `settlement_envelopes`, `settlement_faults` and `settlement_service` (additive tables, no schema version change). `Store.submitInTransaction` reserves one `job` envelope in the transaction that admits the job: due = submit time + `settlement_horizon_ms` (default 8 days, above the 7-day maximum lease). The other v3 kinds (`clarification`, `proposal`, `effect_reconcile`, `batch_slot`) reserve through `reserveObligationInTransaction` in their owner's transaction; a kind's deadline is clamped to its job's, and an already-due obligation is refused, not inserted behind the cursor. Occupancy counts open and isolated envelopes of every kind; settled ones release their charge (the reference index at `src/w4-settlement-index.mjs` counted them, fixed here). Full refuses `settlement_capacity_full`, typed, before any row exists. Jobs open at upgrade are backfilled; jobs written by an older binary register at claim.
- **Settlement (Gate 1).** A trigger on `assignments` settles a job envelope with the job's terminal outcome (completed, failed, blocked, finished, cancelled, expired), including writes by an older binary. The server maintenance tick drains due envelopes in (due, seq) order, budget 16 per round, each row in its own savepoint: a queued job → `capacity_timeout`, a claimed job → `execution_unknown`, unless a registered job-deadline hook ends it its own way; a non-job kind → its registered handler. A bad row, or a kind with no handler, is isolated as `settlement_fault`, keeps its charge, raises one owner alert, and the round continues. A storage error rolls back the whole round and is not blamed on a row.
- **Service health (Gate 2).** `createW4ServiceReference` from `src/w4-service-health.mjs` is fed by each committed round and an independent due-index witness. Once the drain has started, submit and every claim path (claim, protocol claim, idle rotation, pull-queue acquire, finish-reply refill) refuse `settlement_service_unverified` while the service is not qualified. A claim within the clock uncertainty of its deadline gets `deadline_unverified`, an early refusal, not expiry. `dalan status --json` shows `settlement`.

**Not built yet (mandatory under Amendment 2):** the authority-clock interval with a persisted high-water (v3:232), operator acknowledgement and escalation (v3:226), the returning-poll scan in its v1 form (v3:235-236), the input manifest and retention horizon (v3:241-243), the `restore_unverified` refusal of an in-place restore (v3:233), the handlers for the non-job kinds, atomic batch reservation (v3:222) and the one whole-route predicate (v3:213).

**Deferred by Amendment 2:** the sum rule, aggregate requalification and `settlement_tenant_unenrolled` (until a second tenant), and the external writer incarnation, pending witness and managed writable restore (v3:233-234, until W6 enrollment).

## 1. Durable reservation, fair deadline rounds and poison isolation on main alone

**Files:** existing `src/store.mjs` and `src/dispatch-deadlines.mjs` for an additive private Store migration/adapter; new `src/w4-settlement-index.mjs`, `scripts/w4-r5-settlement-drain.test.mjs`. Use existing SQLite transaction, terminal evidence and scoped identity shapes. Implement the reference settlement index and cursor behind a disabled flag, with stable inert placeholders for existing credit fences and a single local intent record. No PR #750 API, W1 slot mutation, new W2 sender, verified W6 enrollment, host command or external effect is needed. Existing scheduling/admission stays unchanged when disabled; do not wire production consumers before qualification.

**Invariant:** reserve a trusted bounded envelope and its independent fault path before acknowledging an open operation. One broken business row cannot hold a qualified healthy tenant's other due rows; every committed isolation is exact-original, unknown, charged and non-actionable. Hard partitions and aggregate reserved service are verified before intake; a tenant can keep only its own reserved capacity, and a rejected whole batch has no residual reservation. Only a serialized actual due removal or a proved empty due set counts toward service.

**Exact command:** `node --test scripts/w4-r5-settlement-drain.test.mjs`.

**CI commands:** `node --test scripts/w4-r5-settlement-drain.test.mjs`.

| Exact test | Deciding fixture facts |
| --- | --- |
| `PoisonDeadlineRowBlocksDrain` | Inject trusted-envelope/invalid-business and ordinary notice collision in the oldest row followed by more than B_i rows. Crash before/after savepoint and outer commit, lose reply, replay. Fault acknowledgement and one stable intent commit together, no ordinary effect survives; no released fence, no cross-tenant disclosure. A genuinely unreadable envelope or failed fault commit cannot be reported as proved. |
| `SettlementCapacityMonopolized` | Two partitions with fixed caps and qualified distinct turns; A fills/renews, B survives dirty and ordinary ingress, no idle borrowing or backwards insertion, due order and bound cover charged isolated predecessor. |
| `DuplicateOpportunityConsumesTurn` | Two workers and an exact lazy settlement contend for one tenant opportunity. A dedup/stale loser does not consume a turn. Require B_i distinct removals or a bounded proof of an empty due set for that committed cutoff. |
| `AggregateQualificationAtMaximumEnrollment` | Use the maximum modeled enrolled partition count, simultaneous heartbeat/dirty/abort pressure and explicit per-tenant committed budget. Reject a change that fits row caps but misses any T_i; preserve other accepted reservations. |
| `RejectedBatchLeavesNoReservations` | Request more slots than remain in either enclosing cap; typed whole-batch refusal, no partially opened rows, credits or authority. Concurrent valid batch sees an actual committed reservation only. |
| `RelationshipPeersHaveNoImplicitSubshare` | A principal fills its own relationship cap without implicitly consuming a different tenant's reserve or acquiring a new relationship/principal subshare. Show accepted within-relationship peer denial. |
| `MassVersionSkewPausesOnlyAffectedProfile` | Bounded injected wave of unsupported synthetic kinds/generations pauses verified affected profile after threshold; keep confirmed fault receipts, charge/fences and healthy independent domain. A storage-level fault has no automatic business classification. |
| `UnenrolledTenantRefusalIsScoped` | Typed unenrolled only to verified entitled requester; unknown and foreign requests get indistinguishable generic refusal and no presence or quota. |

## 2. Verified progress, incident service and conservative deadline time

**Files:** `src/dispatch-deadlines.mjs`, `src/store.mjs`, disabled gate seam in `src/server.mjs`, new `src/w4-service-health.mjs` and `scripts/w4-r5-clock-watchdog.test.mjs`. Depends on Gate 1 round evidence, not live worker or notification transport. Exercise a fake independent monotonic elapsed observer and a separate authority clock. W2 owns actual notice dispatch; this slice produces at most the restricted modeled intent.

**Invariant:** checked sequence freshness and actual due-index progress are separate. A healthy heartbeat cannot hide due work. A missed, unverified or hung service does not allow new authority. At `L < d <= U` deny new rights without claiming expiry; only `L >= d` records expiry. No invalid timer causes release, renewal or stop proof.

**Exact command:** `node --test scripts/w4-r5-clock-watchdog.test.mjs`.

**CI commands:** `node --test scripts/w4-r5-clock-watchdog.test.mjs`.

- `DrainLoopSilentDeath`: no loop, blocked transaction, lost independent watchdog or unverified cancellation, then oldest-first recovery. Verify typed refusal, original clock/fence, no claim of an alert or externally stopped effect without evidence.
- `HeartbeatWithoutDrain`: commit heartbeat counters with an outstanding due row. Independently observed oldest-due age/no distinct removals must fail closed; a truly empty, scoped committed round is healthy.
- `ClockCreepExpiresEarly`: successive small drift, equality, forward jump, rollback and ambiguous reboot. No early expiry, no acceptance after possible cutoff, no moving original bound. Simulated elapsed monitor cannot supply authority time.
- `UnacknowledgedRepairEscalatesWithoutRelease`: independent elapsed ack/backup escalation for exact original fault, missing monitor given an unverified posture. Keep the quarantined charge and effect fences; a correctly acknowledged issue is not repair, and later repair cannot execute the old effect.

## 3. Returning-worker lookup without admission by discovery

**Files:** `src/store.mjs`, `src/workers.mjs`, disabled seam in `src/server.mjs`, new `src/w4-returning-poll.mjs` and `scripts/w4-r5-returning-poll.test.mjs`. Depends on Gates 1–2. Use synthetic W6 continuity/current-generation receipts and a passive W1 offer sink until those contracts qualify; never let generic legacy pull bypass it.

**Invariant:** scan only entitled logical tenant/relationship/qualified class, bounded by the published K*R and P limits. Same binding and fresh scope may reopen the exact original before its deadline to ordinary W1 eligibility, not to execution authority. Changed or unverified bound actors get a typed hold/refusal without learning about foreign work.

**Exact command:** `node --test scripts/w4-r5-returning-poll.test.mjs`.

**CI commands:** `node --test scripts/w4-r5-returning-poll.test.mjs`.

- `RenewedBindingMissesBlockedRow`: same authorized continuity reaches last eligible row within the configured (unmeasured) test bound; changed class/audience, lost continuity, unsupported actor and stale grant do not reopen.
- `ReturningPollPreservesOriginalDeadlineAndOrder`: late poll, exhausted scan budget, other entitled jobs and an already changed epoch; no extension, lost cursor, priority skipping, duplicate offer or seat allocation.
- `ReturningPollDoesNotDiscloseBlockedMetadata`: foreign or unattributed shared requester never sees blocked IDs, tenant presence, underlying paths or typed other-tenant reasons; no effect or claim can follow a read.

## 4. Exact immutable input and recovery horizon

**Files:** existing `src/lent-snapshot.mjs`, `src/lent-tools.mjs`, `src/tool-registry.mjs`, `src/execution.mjs` and `src/server.mjs` as source anchors; new `src/w4-artifact-horizon.mjs` and `scripts/w4-r5-artifact-horizon.test.mjs`. Cited runtime source is re-baselined as text anchors (v3 W4.3 "Gate 4 re-baseline"); `node --test scripts/w4-source-anchors.test.mjs` fails when a cited text leaves its file or a line-number anchor returns. Use a local typed reader fixture and inert regular files; no generic command, arbitrary real path, service bind or user data. Depends on Gates 1–3 and exact typed scope/retention facts. Keep any qualified adapter explicitly unavailable until its independent proof.

**Invariant:** one exact generation, projection and current authority bind bytes through the original deadline plus agreed readback interval. Revocation or absence is a scoped typed refusal, never replacement bytes or proof of release. An authorized owner may retain metadata without continued access to revoked bytes.

**Exact command:** `node --test scripts/w4-r5-artifact-horizon.test.mjs`.

**CI commands:** `node --test scripts/w4-inputs.test.mjs`, `node --test scripts/w4-input-authority.test.mjs`, `node --test scripts/w4-archive-read.test.mjs`, `node --test scripts/w4-source-anchors.test.mjs`. The named exact command is a proposed file that is not built; these shipped tests run this gate in CI.

- `InputEvictedMidJob`: too-short retention, eviction before stage, live authority revoked before a modeled launch and during unresolved-effect fixture; no replay, substitution, publication or renewal, original duration and protection retained.
- `InputGenerationAndConfinedMediaAreExact`: equal-byte new grant invalidates old binding. Check same basename, wrong media, invalid typed-entry descriptors, alias and unsupported execution profile are scoped refusals, not ambient reads. The regular fixture can be read only with exact matching digest/size and current entitlement.

## 5. One committed history across restore, successor and readback

**Files:** existing `src/store.mjs`, `src/dispatch-deadlines.mjs` and disabled seam in `src/server.mjs`; new `src/w4-restore-admission.mjs`, `scripts/w4-r5-restore-revision.test.mjs`. Depends on Gates 1–4. W6 owns external custody/real fence; use an independent journal and two simulated writer handles. W1 owns actual old effect/seat fences; W2 owns original readback/notice dedup; W5 original committed verification may not be replaced by a rerun; W3 cannot infer publication. No state migration on an installed Store or real failure/stop action.

**Invariant:** every acceptance affecting operation has an independent pending witness and current incarnation; reconcile witness before outward acceptance. Old writers are denied at the external boundary of every write. Older snapshots or lost pending/witness continuity remain read-only/unknown. A distinct successor has its own authorized capacity, never the original obligation's.

**Exact command:** `node --test scripts/w4-r5-restore-revision.test.mjs`.

**CI commands:** `node --test scripts/w4-restore.test.mjs`. The named exact command is a proposed file that is not built; these shipped tests run this gate in CI.

- `RestoreResurrectsSettledRow`: stale backup before normal/fault terminal decision and accepted outbox; exact protected history, refusal when absent, no old operation or fence replay, overdue originals drain before reopening.
- `WitnessGapBeforeAcknowledgment`: crash after local Store commit but before durable external advance, then restore old snapshot with pending witness. No outward acceptance and no apparently clean rewind; exact reconciled commit can be acknowledged once only.
- `OldWriterStillRunningCannotCommit`: old writer holds an old snapshot while the externally admitted incarnation advances; each attempted old write is denied by the external fence, not a local boolean.
- `SuccessorRevisionCapacityRefusalUntyped`: full original partition refuses the new linked successor with its own typed reason and unchanged original receipt. Exact retry can reserve a new token only when current authority and spare capacity are proved. No partial admission, old grant reuse or budget implication.

The `CI commands` lines are the gate list `scripts/w4-gates.test.mjs` checks against `scripts/test-segments.json`: every command must be in the manifest, and the gates must appear in this order.

A build receipt must bind the actual SHA, independently verified test environment, exact test names, commands, expected-failure controls and requested verdict scope. A passing mock is not wall-clock service qualification, physical stop, usable result delivery, or production readiness. Do not advance those claims without the sibling evidence and explicitly scoped route qualification.
