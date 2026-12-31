# Job connection authority state paths

## Executor readiness and workspace reclaim

Run the Amendment 14 controls with Everystate 0.4.2 and an empty receipt directory:

```sh
python spec/tla/check-executor-readiness.py --checker /path/to/everystate --receipts NEW_DIR
```

The positive controls deliberately falsify named reachability predicates. The safety run must pass and each planted mutant must fail its own named invariant. The model covers two grant epochs and one old disposable workspace; its observations are not installed-host attestations.

Additional [bounded boundary checks](EXECUTOR-READINESS-BOUNDARIES.md) cover acquisition replay, workspace restart and identity, the five modeled admission entry points, and conditional chooser progress.

## Publication proof (Amendment 15)

`PublicationProof.tla` models one finished job, two publishers that can crash or pause, the owner's withdrawals, and a forge whose answer can be lost. Run each configuration with Everystate 0.4.2:

```sh
npx -y everystate@0.4.2 -config PublicationProof.cfg PublicationProof.tla
```

| Configuration | Expected |
| --- | --- |
| `PublicationProof` | no error: 23,088 distinct states |
| `PublicationProofSkipCheck`, `PublicationProofTrustReserve` | `ProofAtEveryWrite` violated: a send without the check, or with the proof of the reserve |
| `PublicationProofBlindRetry`, `PublicationProofForgeNotUnique` | `OneOfEach` violated: a retry without a read-back, or a paused publisher, on a forge that accepts a second pull request |
| `PublicationProofPublishedWitness`, `PublicationProofHalfwayWitness` | violated on purpose: the model reaches a draft, and a branch whose draft was withdrawn |

### The steward's record on top of it

`StewardPublication.tla` models one finished job that the steward publishes by the owner's `auto_draft` setting: the steward's own record, a computer that can stop between any two steps (at most three times), an owner who takes the setting out and puts it back, and a requester who decides on the result at any moment. Run it the same way with `StewardPublication.cfg`.

| Configuration | Expected |
| --- | --- |
| `StewardPublication`, `StewardPublicationForgeNotUnique`, `StewardPublicationNamed` | no error: 714, 714 and 707 distinct states. One branch, one draft, the setting and the decision read before every write, and every job ends |
| `StewardPublicationBlindResume` | `OneOfEach` violated: a later pass sends again without looking |
| `StewardPublicationLateFreeze` | `PatchIsSilent` violated: the candidate is recorded after the push, so a branch is left behind for a job called a patch |
| `StewardPublicationNoResume` | `CanFinish` violated: a stop between the branch and the draft is never finished |
| `StewardPublicationTrustAdmission` | `SettingAtEveryWrite` violated: the setting is not read again |
| `StewardPublicationDecisionAtStart` | `NoWriteAfterDecision` violated: the decision is read when a publication starts and not before each write |
| `StewardPublicationResumedWitness`, `StewardPublicationHalfwayWitness`, `StewardPublicationLeftWitness` | violated on purpose: the model reaches a resumed draft, a branch without its draft, and a branch that stays after a decision |

`StewardPlaces.tla` models `max_open` for three jobs and two places.

| Configuration | Expected |
| --- | --- |
| `StewardPlaces` | no error: 189 distinct states. Never more open drafts than allowed, and no two stopped jobs block each other |
| `StewardPlacesResumeUncounted` | `NotTooMany` violated: a stopped job starts again without counting the others |
| `StewardPlacesAgeFromFirstStart` | `NotTooMany` violated: a job that started again loses its place too early |
| `StewardPlacesWitness` | violated on purpose: a stopped job beside an open draft |

## Taking a waiting job (Amendment 13)

`Takes.tla` models one unstarted job, the worker it waits for, and two others that ask for work and may never claim what they took. The first worker may be too busy to ask; the regular pass (`GiveBack`) then returns the job to it. A claim and a take each look first and commit later. Run both configurations with Everystate 0.4.2:

```sh
npx -y everystate@0.4.2 -config Takes.cfg Takes.tla
npx -y everystate@0.4.2 -config TakesNamed.cfg Takes.tla
```

Both must report no error (9,072 and 16 distinct states). Set `Fault` to see each rule at work:

| `Fault` | Expected |
| --- | --- |
| `claim-trusts-look`, `take-trusts-look` | `HolderIsTarget` violated: the commit does not read the job again |
| `no-bound` | `ListIsBounded` violated: a worker may leave the same job again and again |
| `no-way-back` | `SomebodyStarts` violated: without the regular pass the job stays with a worker that only looks |
| `named-moves` with `Movable = FALSE` | `NamedStays` violated |

The same rules are walked on the real Store in `src/same-job-attempts.test.mjs` (the worlds that take waiting jobs).

## Current status

This directory records which authority rules hold in the code and which are known limits. Run the Node suites and the TLC configs below to check it. Nothing here depends on an earlier baseline.

| Rule | Node replay | TLC config | Status |
| --- | --- | --- | --- |
| GrantAdmitted | `GrantAdmitted` (Store, HTTP) | `Claims.cfg` | holds |
| RevokedCannotCommit | two Store tests, one HTTP test | `Claims.cfg` | holds: finish checks connection liveness inside the committing transaction (`RefuseFinish` in the model) |
| CancelWins, ResultDurable, AtMostOnce, RequesterAtMostOnce | controls | `Claims.cfg` | hold |
| CancelledPlace | `CancelledPlace` (Store) | none: the models have no places | holds in the replay: after a cancel, the worker's own `release`, or the sweep once the lease is over and nothing speaks against it, frees the place only. The job stays `cancelled`, which no transition leaves, so it cannot be done twice; it had already ended, so it cannot be lost |
| ReleaseWhileSending | `ReleaseWhileSending` (Store) | none: the models have no deliveries | holds in the replay: a `release` while an owner delivery is unconfirmed queues the job again. The released epoch is fenced before the job is queued, and claim, resume and takeover all wait for that delivery, so there are never two live grants; the job stays queued, so it is not lost |
| ReleaseAfterPark | in `src/same-job-attempts.test.mjs` (Store) | none: no transition | holds: a run that asked a question and was then taken back by the bridge gets a plain "released" for its own late `release`. The call writes nothing, so it can neither queue the job twice nor touch a later claim |
| NoStuck | `NoStuck` (Store) | `Lease.cfg` | holds: `sweepStaleLeases` releases an expired dead holder whether or not a usage break is open |
| ReadAdmitted | `ReadAdmitted/get`, `ReadAdmitted/list_pending` (HTTP) | `ClaimsReads.cfg` | **known limit**: a replacement connection can read jobs approved for the connection it replaced; it cannot claim or write. See SECURITY.md, "Known limits" |
| QueueProgress | `QueueProgress known limit` (Store) | `Queue.cfg` | **known limit**: a drifted undated queued job stays queued until the owner cancels it or restores the destination. See SECURITY.md, "Known limits" |

The two known limits have Node tests that pin today's behavior and TLC configs that report the matching violation (exit 1). A change that closes a limit must update the test, the config expectation and SECURITY.md together.

TLC run on 2026-11-06 with tla2tools 1.7.4, one worker: `Claims.cfg` no error (28,998 states generated, 4,296 distinct); `Lease.cfg` no error (53 generated, 20 distinct); `ClaimsReads.cfg` ReadAdmitted violated (3 actions); `Queue.cfg` QueueProgress violated (11 generated, 5 distinct). Command: `java -cp tla2tools.jar tlc2.TLC -workers 1 -deadlock -config Claims.cfg Claims.tla`.

The sections below keep the original requirement text and the archived results in `results/`. Where they say a rule was open or TODO, the status table above takes precedence. No production source changes are part of this directory.

## Reproduce

Use Node 24 or newer and `npm ci --ignore-scripts`. Run from the repository root:

```sh
node --test --test-reporter=tap --test-timeout=45000 scripts/claim-statechart-test.mjs scripts/claim-statechart-http-test.mjs
```

Both suites are registered in `scripts/test-segments.json` with a hard `timeout --kill-after=5s 90s` and a 60 s per-test limit.

Set `DALAN_STATECHART_TMP` to `$SCRATCH_DIR/dalan-statechart/` to use a scratch directory. Fixtures close SQLite, stop child servers and delete their directories. Every wait in the HTTP suite has a bound: `as-init` (30 s), server start (20 s), each admin and MCP call (5 s), the IPC barrier (5 s in the test, 30 s in the server-side gate), and child exit (2 s after SIGTERM, then 2 s after SIGKILL). The HTTP suite uses real built-in bearer verification, connection replacement, owner submission and MCP dispatch. It seeds synthetic grant/token records in the real AsStore, rather than exercising browser pairing. A test-only `--import` module pauses the actual `Workspace.makeRoom` await in finish; the parent revokes the connection and releases that await. The production server and Store are otherwise unchanged. No external services or executor are required.

## What each assertion requires

Nested `t.test('desired contract', ...)` assertions state the required behavior. Their normal parent owns setup, operations, response-shape controls, barrier handling and cleanup; unexpected errors there fail the run. Every replay first proves its setup: the job is submitted and queued, the claim returns a `claim_id` and epoch 1, and the connection set is what the test says (`liveConnectionIds`). Over HTTP each replay also makes authorized control calls, with HTTP 200 and a decoded result, for the connection that is later refused: A claims, B lists its own job. Then it requires an exact outcome:

| Test | Exact refusal or transition | Unchanged afterwards |
| --- | --- | --- |
| GrantAdmitted (Store, HTTP) | B's repeat of A's claim fails with code `destination_changed` (HTTP: status 200, tool error with that JSON code) | the claim row (claim ID, epoch, state, activity, lease and deadline columns), reports and lifecycle log |
| ReadAdmitted get, list_pending (HTTP) | B's `get` of A's job fails with `destination_changed`; B's `list_pending` succeeds, lists B's own job and omits A's | the assignment, claim, report and lifecycle rows |
| RevokedCannotCommit (Store x2, HTTP) | finish after revoke or replace fails with `connection_not_live` | the claim row, assignment status and the absence of any report; HTTP compares the state taken at the barrier |
| NoStuck | with a break open, the claim expired and no live holder, `sweepStaleLeases()` returns the job ID, the job is `queued`, the claim is `abandoned` with reason `lease_expired`, and the log has one `abandoned` event by actor `system` with that reason. The control test requires the same transition with no break. | no report |
| QueueProgress | B is live and its claim fails with `destination_changed`; after a year of sweeps the job is `cancelled` with `cancelled_reason` `destination_changed` and one `cancelled` event by actor `system` with that reason | no claim and no report |

The codes `destination_changed`, `connection_not_live` and `lease_expired` already exist in the Store. For ReadAdmitted, RevokedCannotCommit and QueueProgress the code is this suite's choice of contract, because the historical baseline did not refuse. A fix that picks another name must change the test with it. HTTP tool counters (`tool_calls`, `last_tool*`) are not compared, because an authenticated refused call may count as a call; `last_claim_activity_at` is.

HTTP 500, an invalid token (401), a JSON-RPC error, a wrong claim or request ID (an error with a different code) and a success reply never count as a refusal. `assertion guards` in the Store suite checks those shapes against the helpers. For the HTTP suite, `DALAN_STATECHART_MUTATE` corrupts the one call under test, and the passing GrantAdmitted/http test must then fail:

```sh
for m in http500 bad-token wrong-claim; do DALAN_STATECHART_MUTATE=$m node --test --test-name-pattern=GrantAdmitted scripts/claim-statechart-http-test.mjs; done
```

`http500` sends the call to a stub that returns 500, `bad-token` sends an invalid bearer, and `wrong-claim` replaces the claim or request ID with an unknown one. Each run exits 1.

To check that a setup failure is reported as a normal failure, inject it into the HTTP fixture before server startup:

```sh
DALAN_STATECHART_MUTATE=setup node --test --test-name-pattern=ReadAdmitted scripts/claim-statechart-http-test.mjs
```

Expected: nonzero exit, normal parent failures with `injected setup failure`.

The Node replays above do not require the chart-generation tool. The checked-in charts are archived outputs and cannot be regenerated from this repository yet. The recorded raw TLC output, Mermaid and reports are in `results/`, with lease and queue checks in their own subdirectories. `tlc.out` is the original check; the tool rechecked after removing each broken invariant so subsequent failures and holding rules were checked too.

## Expected outcomes

| Model/config | Rule | Expected |
| --- | --- | --- |
| Claims.tla / Claims.cfg | GrantAdmitted: only an admitted connection gets or renews a grant | HOLD |
| Claims.tla / ClaimsReads.cfg | ReadAdmitted: only an admitted connection reads the assignment | BREAK, shortest safety path 3 actions (known limit) |
| Claims.tla / Claims.cfg | RevokedCannotCommit: a connection revoked before commit cannot commit | HOLD |
| Claims.tla / Claims.cfg | CancelWins: cancellation never publishes a result | HOLD in the bounded model |
| Claims.tla / Claims.cfg | ResultDurable: finished jobs retain their result | HOLD in the bounded model |
| Claims.tla / Claims.cfg | AtMostOnce: at most one committed result | HOLD in the bounded model |
| Claims.tla / Claims.cfg | RequesterAtMostOnce: submit retry cannot create a second job | HOLD in the bounded model |
| Lease.tla / Lease.cfg | NoStuck: a dead holder eventually releases the claim | HOLD |
| Queue.tla / Queue.cfg | QueueProgress: every queued state eventually admits a claim or cancels with a reason | BREAK after immutable approval drifts (known limit) |

`ClaimsReads.cfg` and `Queue.cfg` are expected to exit **1** (known limits); `Claims.cfg` and `Lease.cfg` are expected to exit 0. NoDeadlock holds because terminal states and idle time have explicit stuttering actions. No invariant was removed or weakened in the committed configurations. Lease progress uses weak fairness for clock advancement and sweeping. No fairness assumption forces an owner to undo a break or cancel a job. The queue trace is a valid behavior even with fair clock/sweep ticks: they leave this undated, unlisted, unclaimed job unchanged. TLC's invariant traces are shortest; its temporal lasso traces are counterexamples, not a claim of globally shortest lassos.

## Paths and real-code evidence

### GrantAdmitted

1. Owner approves A; requester submits the job with A's destination revision.
2. A claims with claimant `run` and acquisition `acq`.
3. Owner replaces A with live B for the same worker.
4. B repeats `run` / `acq`. Before destination admission was checked on duplicate claims, B received A's claim ID and epoch, and the legacy duplicate path also touched activity.

Replays: `claim-statechart-test.mjs` and `claim-statechart-http-test.mjs`, tests named GrantAdmitted. The destination-admission fix checks the destination before the duplicate branch. In the recorded post-fix baseline, B received `destination_changed`, A's claim was unchanged, and both replays passed. Claims bind worker and OAuth subject (`owner` for both), not the connection that acquired them. Fresh, idle-rotation and takeover admissions refuse drift; the positive control exercises those actual Store branches.

### ReadAdmitted

1. Owner approves A; requester submits a queued job approved for A.
2. Owner replaces A with B.
3. B calls `get`, or calls `list_pending`. Get returns the brief; list returns its first 160 characters as the title.

Replays: both named ReadAdmitted HTTP tests. `server.mjs` filters by `store.mayAct(worker,id)`; get and list do not compare the caller connection with the immutable approval. PROTOCOL.md v6 explicitly says pre-claim list/get/wake disclosure remains possible. This check keeps the stronger requested rule and reports that disagreement.

### RevokedCannotCommit

1. Owner approves A; requester submits.
2. A claims.
3. A begins finish and passes grant validation before the awaited workspace work.
4. Owner replaces A with B (TLC's shortest trace), or revokes A (the supplied review case).
5. Finish resumes and commits a report, although A is no longer live.

Replays: the two Store tests named RevokedCannotCommit cover replace and revoke separately. The HTTP replays share the same claim/finish/`makeRoom` barrier flow. The normal live control leaves A live and requires HTTP 200, decoded success, one report and a finished assignment with its claim still unabandoned. The revoke replay revokes A, resumes finish and checks both the response and the number of persisted report rows. In the historical baseline, finish returned a stored receipt and one report row existed, against the required refusal `connection_not_live` with no report. In that baseline `assertFinishClaim` / `assertClaim` revalidated subject, worker, claim and lease, but not built-in connection liveness. A fresh HTTP call using revoked A's bearer is refused with HTTP 401 in the positive control, so the finding concerns a request already authenticated before revocation.

### NoStuck

1. Submit the approved job.
2. A claims with a 10 ms lease.
3. Owner starts a usage break after A's last authenticated call.
4. Advance the clock 5 ms.
5. Revoke A; no connection is live.
6. Advance the clock another 6 ms. Repeated sweeps leave the expired claim held while the break remains open.

Replay: NoStuck Store test. `sweepStaleLeases` explicitly excludes legacy worker claims during an active break. Finite tests cannot establish infinity: the model supplies the fair infinite lasso; the test reaches its state and exercises the unchanged sweep; the code predicate explains why further time cannot release it. The current protocol documents break-aware sweeping. Closing the break or owner cancellation recovers the job, but neither is guaranteed by the requested unconditional rule.

### QueueProgress

1. Submit an A-approved queued job without a preparation deadline and without listing/skip history.
2. Replace A with B. Keep B live and leave the immutable approval unchanged.
3. Clock/sweep stuttering continues forever; every fresh claim refuses destination drift and no automatic cancellation predicate matches.

Replay: QueueProgress Store test. It tries the new B claim, checks `destination_changed`, advances one year and runs expiry, lease and skip sweeps. The job is still queued without a cancellation reason. The model's lasso starts after step 2; the test's refusal and sweeps replay its stuttering suffix. `sweepExpired` requires `valid_until`, `sweepSkipped` requires listing/skip evidence, and lease sweeping requires a claim. The protocol calls cancel/resubmit with a new ID the recovery path. It does not promise automatic recovery.

## Passing real-code controls

The new suites also check cancellation keeps bounded late output as audit evidence without a report; one lost submit reply or one lost finish reply survives one restart without another job/report; finish replay still returns its original receipt after lease expiry; revoked bearer calls and another worker's get are refused; fresh, idle and takeover drift admissions refuse; and native v5 fixed-lease claim retry plus keyed renewal replay do not slide deadlines. Expired native grants cannot renew. These extend the requested rules with PROTOCOL.md's fixed lease, receipt replay, epoch admission and audit-only cancellation requirements.

The two known limits are pinned by tests that assert today's behavior and name it as a known limit; no test is marked TODO. Raw TAP includes each assertion and observed value.

## Model scope and limits

A and B are real connections for one named worker. An arbitrary other worker is an explicit denied/no-change action and an HTTP negative control. Owner and requester share the same cancellation transition because both ultimately authenticate the saved owner capability. Approval and first submit are combined into one atomic action; they bind A immutably. The clock has two remaining-lease ticks. Epoch numbers saturate/toggle to keep the graph finite; they represent fresh authority rather than unbounded numeric IDs. Regrant represents the admission common to idle rotation and takeover, while Store replays exercise each route. The lease model isolates legacy worker claims; the queue model isolates an undated job. The safety model includes fixed and sliding lease modes. Explicit native renewal details are tested in code, not modeled as their own keyed command ledger.

The fresh-epoch destination-admission check is represented by requiring live A and matching approval. B cannot start a fresh epoch. The `Duplicate` action still lets live B renew, modeling behavior from before duplicate-claim destination admission was added; the model's read branches also remain open. Regenerate the models after changing `Duplicate` to require live A. This is not a claim about empty approvals, undeclared destinations or external OAuth.

Restart preserves durable job/result identity. The model does not simulate WAL crash windows, filesystem failures, the restart grace period for sweeping, cryptographic OAuth, refresh races, multiple requests, capacity pressure, repository preflight internals, stop receipts, uncertain deliveries, artifacts, questions, retention tombstones or actual remote compute. A model HOLD is bounded evidence, not a proof of all production behavior. Result and retry rules are deliberately checked in the real SQLite implementation as well, because the abstraction encodes atomic persistence and same-ID retry. No host executor or live provider was exercised. Confidence is high for the reproduced paths, limited to the stated scope for global guarantees.

Charts show only bug paths for the safety model because it exceeds 500 states. The smaller liveness charts retain the full graph. Self-loops merged by the skill are recorded in each generated report; no custom step hiding is used. The state label distinguishes fixed leases so the break-blocked sweep cannot be confused with a fixed-deadline sweep.

## Recorded results

`results/main.tap` is the unedited TAP output of both Node suites on this tree (checkout paths replaced by `<repo>`). It reports 23 tests, 23 pass, 0 fail, 0 TODO:

```text
# tests 23
# suites 0
# pass 23
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

TLC outputs (tla2tools 1.7.4, one worker, `-deadlock`): `results/tlc.out` (`Claims.cfg`, no error, 28,998 states generated, 4,296 distinct), `results/lease/tlc.out` (`Lease.cfg`, no error), `results/tlc-reads.out` (`ClaimsReads.cfg`, ReadAdmitted violated: known limit) and `results/queue/tlc.out` (`Queue.cfg`, QueueProgress violated: known limit). Of the earlier rendered charts only [queue progress](results/queue/chart.svg) is kept, with its Mermaid source and shortest-path report; the charts for the safety and lease models showed paths that the code no longer allows.

## W1 model gates

`W1.tla` (config `W1.cfg`: all scenarios, two tenants, the four safety invariants; config `W1Scan.cfg`: the scan scenario with the temporal scan property, which is vacuous outside it) models the W1 credit domain: pool cap K, tenant partitions C_t, one H,H,H,L pointer and FIFO sequence per domain, exposure from the grant, unknown stops, one retirement with an immutable decision, held resume, and a discovery scan with a high-water mark. It states five gates: `W1NoUnchargedOrCrossTenantGrant`, `W1ExposedEarlierEpochNeverReissuesEffect`, `W1OneRetirementAndImmutableDecision`, `W1ScopedHeldResumePreservesOrder` (invariants) and `W1BoundedScanProgressGivenFairMaintenance` (temporal, needs fair `StartPass` and `ScanStep`). Same checker as above (everystate 0.4.2).

```sh
node --test scripts/w1-model-gates-test.mjs   # EVERYSTATE_BIN=path to use a local binary
npx -y everystate@0.4.2 -config spec/tla/W1.cfg spec/tla/W1.tla       # four safety gates, no error
npx -y everystate@0.4.2 -config spec/tla/W1Scan.cfg spec/tla/W1.tla   # scan gate, no error
```

The test also requires that the two checked-in configs together name all five gates and that both pass as written. With `Fault` set to a mutant name in a copy of `W1.cfg` (for example `"uncharged"` or `"over-budget"`), the checker reports the matching invariant as violated with a trace.

The test runs the model per scenario and then each mutant (the `Fault` constant), and requires the named property to fail with a trace: exit 12 for an invariant, 13 for the scan property. It does not prove the code; it checks the model at these bounds (5 jobs, K = 2, scan window 2).

## Attempt-aware hand-over (Amendment 13)

Use the independently verified, offline Everystate 0.4.2 executable. The
historical Commitment checker and its byte pin are unchanged.

    python3 spec/tla/check-attempts.py "$EVERYSTATE_BIN" --receipts EMPTY_DIR

The four primary scenarios use one job each, two approved workers, one
excluded worker and cap 2 including the initial offer: mixed safety, failure-only
progress, pinning as an independent narrowing of a two-worker allowlist, and
a pre-deadline restart rehearsal. A fifth case runs two jobs with cap 1 to
check cross-job claim identity and separation of search and fetch evidence. The
model offers and discloses separately,
then verifies exact stop/non-start before closure. A cancelled job may retain
a held attempt. Report cases enter the same transition with distinct claim,
worker and epoch inputs, including old epochs of the same logical claim.

The failure-only property includes a safe expired attempt still open and is
checked with fair bridge closure/settlement, not fair provider stop. The restart
property uses a controlled valid beta observation and a pre-deadline horizon;
two mutants remove observation or re-offer and must exhibit liveness failures.
The deliberate PostRestartHandoverUnreachable invariant must also fail, proving
a post-restart successor grant is reachable. This is a witness, not a safety
failure in the clean model. The committed receipt is
results/attempts-everystate-0.4.2.out.

Falsifier scope: repository, execution class and effect eligibility are
abstracted by the initial approved set; current grant revocation and exact tool
observations are separate, but cryptographic or installed provider proof is
not modeled. Stop/non-start receipt validity is an independent observation,
never a deadline proxy; its physical production is not modeled. No claim is
made about FIFO, cross-job lane/account arbitration, simultaneous worker pools,
cap scales beyond the configured bounds, public response parsing, or actual
delivery of job-view receipts. The model checks the exact terminal attempt
snapshot and alternative set; it does not qualify implementation or display.
The restart witness deliberately holds the horizon open and supplies the proof;
outage, unproved stop, and real clocks are not assumed to terminate.

## Messages from the owner to an agent

`OwnerMessages.tla` models `tell`, `untell`, the newest-first page of unread messages, reading, acknowledging, jobs that crowd the page, and a restart. A page of two stands for the real page of fifty. It is the page of 0.9.137; since 0.9.138 the last of the fifty places shows the oldest unread message when not all fit, which ends what `OwnerMessagesStarve` shows. Run each configuration with Everystate 0.4.2 and the option `-deadlock`:

```sh
npx -y everystate@0.4.2 -deadlock -config OwnerMessages.cfg OwnerMessages.tla
```

| Configuration | Expected |
| --- | --- |
| `OwnerMessages` | no error: 57,030 distinct states. The total is exact, nothing is listed after its end, and a repeated message is on the next page |
| `OwnerMessagesLive` | no error: once the owner stops, every message is shown |
| `OwnerMessagesOldestFirst`, `OwnerMessagesUntellNoRefusal` | violated: planted faults that the model must find |
| `OwnerMessagesWitness`, `OwnerMessagesStarve` | violated on purpose: while new messages keep coming, the oldest unread one can stay off the page. The agent still sees the exact total, and the sender sees the number and the age of the oldest |

## Reach my agent: one bell and an unread list

`ReachAgent.tla` models the non-T3 session path in `src/agent-calls.mjs` at
`f89f9af936f2be3fc32de6b976d7af3c66f70ee7`, with the door and hand-over
boundaries in `agent-doors.mjs` and `server.mjs`. Two sessions (a1, a2) share a
place, b is elsewhere, and one message and one ordinary job result can wait
together. The call item and the compatibility state are durable; pending
dispatch and incomplete command output are not. A lost bell is not a read.
The old-version branch sends only unsent legacy message rows; a successful
legacy send is abstracted as text handed to the old client, not proof of
understanding. The main configuration assumes no ambiguous old send: the
separate OldUncertain configuration deliberately challenges that assumption.

Run from this directory with Node 24 and Everystate 0.4.2 (no Java):

```sh
npx -y everystate@0.4.2 -deadlock -config ReachAgent.cfg ReachAgent.tla
for c in LateMark HandAtRead LegacyUnsent OldUncertain PhysicalGate Witness Both Probe; do
  npx -y everystate@0.4.2 -deadlock -config "ReachAgent$c.cfg" ReachAgent.tla
done
```

Results at the pin (single worker; expected counterexamples exit 12, not 0):

| Configuration | Result | Generated / distinct states |
| --- | --- | ---: |
| ReachAgent | no error, queue exhausted, depth 22, 41 s | 7,781,059 / 551,988 |
| ReachAgentLateMark | NoDuplicate violated: record only after dispatch, rollback before recording | 3,555 / 1,085 |
| ReachAgentHandAtRead | HonestHandover violated: mark on request instead of after output | 121 / 64 |
| ReachAgentLegacyUnsent | NoDuplicate violated: leave old state unsent on new take | 3,555 / 1,109 |
| ReachAgentOldUncertain | NoDuplicate violated: ambiguous legacy send then forward | 18,846 / 4,318 |
| ReachAgentPhysicalGate | Gated violated at physical dispatch after permission changes | 896 / 366 |
| ReachAgentWitness | NotDelivered violated on purpose: bell heard, then message handed over | 82,044 / 24,991 |
| ReachAgentBoth | NotBothRung violated on purpose: both things rang and both same-place sessions are open and list the message | 211,035 / 33,485 |

The core checks type bounds, a duplicate-effect observer (not used to gate
calls), output-before-hand-over, computed agent/person lists, authorization
at the durable take transaction, and a saved-home observer independent of
later choices. The ordinary gate property is about the linearization point,
not a promise that an already-reserved closed-client launch cannot occur
after off. PhysicalGate checks the stronger interpretation. The three first
negative configurations are planted faults; the next two challenge actual
compatibility/dispatch assumptions, not production fix candidates in this
patch. Witness and Both are intentionally failing reachability assertions;
they are not failed safety checks.

To verify action reachability independently, reuse the included Probe
configuration with every action label. A violation of NotAction proves
that action occurred, rather than assuming an enabled branch is reachable.

```sh
for a in save clock choice open cut return end limit off on tick heard lost \
         refused request give confirm dies restart rollback forward old-send; do
  sed "s/Probe = \"return\"/Probe = \"$a\"/" ReachAgentProbe.cfg > /tmp/reach-probe.cfg
  npx -y everystate@0.4.2 -deadlock -config /tmp/reach-probe.cfg ReachAgent.tla
done
sed 's/Fault = "none"/Fault = "late-mark"/;s/Probe = "return"/Probe = "late-mark"/' \
  ReachAgentProbe.cfg > /tmp/reach-probe.cfg
npx -y everystate@0.4.2 -deadlock -config /tmp/reach-probe.cfg ReachAgent.tla
```

22 ordinary labels and the mutation-only late-mark label each produced
the expected NotAction violation. The Witness trace is Save, Clock,
Tick, Heard, Request, Give, Confirm. The two-item witness additionally
requires both to have rung, both same-place doors open and both lists to
contain the unread message. Deadlock is disabled intentionally: the
owner may stop, nobody need open a session, and the list—not guaranteed
start or eventual comprehension—is the fallback.

### Bounds and what the proof does not say

One immutable winner per job, no questions, patch decisions, parent line,
T3 reminders, wait/delegate arbitration, or competing notification path
for the result. One item per serialized bell transaction abstracts a
batch (bounded to 20 in the real implementation); no batch half-write
under transaction atomicity. Session identities are known throughout;
fixed tie order replaces typed/seen time and client/config/folder
matching. A cut door models the live-but-unreachable process; expiry and
closed-client probe details are abstracted. Clock advances a message
directly to the 30-minute threshold; a result first becomes eligible
after grace, then transfers to the person. Rolling-day counts,
quiet hours, pauses, result spacing, retry delays, and the result's
before-yes filter are abstracted by a gate/eligibility boundary (the
model permissively includes results that code would leave on the list).
The "off" and "full" states represent a blocked gate, not individual
quota counters. Restart and rollback preserve all durable rows; old saves,
old actual client outcomes, schema migration, old reads and expiry of
known places are not proved. A command that dies before confirmation
leaves a new unread message eligible to be opened again. For the result,
Give abstracts its existing result read receipt, not the message's
two-call protocol. There is no assumption of fairness or that a bell
will be heard. No proof of actual client behavior, real time, storage
failure, or all-version upgrade compatibility.

### What the model changed in the code

- `ReachAgentOldUncertain`: a message that the older version may have sent rang again after the way forward. Now only what is `stored` or `held` rings.
- `ReachAgentPhysicalGate`: a closed session could start after `dalan wake off`, because the look for its client takes a moment. Now the yes is asked again directly before the client starts.
- Outside the model: a message for an agent that is gone reached the list of the person only after 30 minutes. Now it is there at once.

`ReachAgent.tla` gates a bell where it is stored; the second look is in `openClosed` (src/agent-doors.mjs) and has a test there.
