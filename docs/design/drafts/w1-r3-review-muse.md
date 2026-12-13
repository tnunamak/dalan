# W1-R3 independent review

By job dalan-design-w1-r3-review-muse-1213. Review of the matching draft.

Independent design review — W1 round 3 (worker activation and claims)
Draft: docs/design/drafts/w1-r3-dot.md (W1:<line>) at assignment base 55714017db7181f31fcc5dc4b1f80f788f61e622.
Prior review: docs/design/drafts/w1-r2-review-muse.md. Also read target-architecture-v3.md
(P2/P3/P6/P8, T2/T14/T15, Rv3-I) and spot-checked cited code at the pin:
src/workers.mjs:21-45 (finish_handoff max_jobs 1-8 confirmed), src/pull-pacing.mjs
(advisory vs declared capacity), docs/pull-workers.md (local reservation, schedule vs hook).
Read-only; no tests run (draft's gates are proposed fixtures, correctly labelled W1:111-117).

Prior-finding resolution: real, not cosmetic. R2 P1-1 disclosure state now first-class
(sealed_unexposed vs exposed_unproven, marker before any authority-bearing boundary,
W1:33-41); P1-2 eligible-wait clock A separate from known-free SLA B, flap pause-not-reset,
operator+requester typed notices, poll-only operator route required (W1:71-79); P1-3
operator-owned K, tenant sub-ceilings, lower-only tenant policy, owner-assigned urgency
with quota, Sybil/identity qualification (W1:13-19,57-59); P2-1..P2-6 delayed-exchange
trigger/hold keys, contention/cursor rule, alert intent not exactly-once, legacy sunset,
simpler per-class cursor, DB guard/witness and model states (W1:27,45-55,61-65,81,85-107).
Consistent with v3 P2 (worker-local credit, one immutable disposition), P3 (unknown is not
an observed negative), P8/Rv3-I (polling first-class, wake qualified separately). The
disclosure invariant is the right core and the simplest complete safety rule. Remaining
holes are liveness/selection-domain, below.

P1 findings

P1-1. Exposed-unproven debt can permanently brick an opaque/poll-only pool; no adjudication
exit. W1:41-43: possible exposure with no qualified atomic not-started/stop proof keeps the
charged slot and lineage fence past lease and W4 deadline (terminal execution_unknown),
credit is not released, and "renaming/re-pairing an opaque pool cannot erase debt"; only a
qualified proof or "truly isolated replacement infrastructure" frees capacity. For the
exact worker kind this must serve (hosted poll-only, e.g. muse.ai, no control plane that
can issue an atomic not-started receipt, no provably distinct replacement infrastructure
under the same account), one lost response after the disclosure marker — or one slow start
past the 30-90s pending-start bound (W1:49) with first work at 45s+ — permanently consumes
a K=1 pool. Every later job then waits, alerts correctly, and settles at deadline, forever.
Safety is resolved; the failure case is not: the system has no bounded, audited way for the
pool operator/owner to retire the debt. Correction: add an explicit operator/owner
risk-accepted debt-retirement transition, distinct from proof: after credential/epoch
revocation, W4 deadline, and a stated cooling period, the operator may retire a named
charge with a signed audit record acknowledging possible unmediated effects; the old job
stays terminal execution_unknown and is never auto-redispatched (any successor is a new
W4 intent, W1:43 already requires this), mediated rights of the old epoch stay revoked, and
retirement is never automatic, never worker-asserted, and rate/visibility-limited so it
cannot become the normal release path. Fixture: opaque K=1, marker-then-lost-response,
deadline passes, pool still fenced; operator retirement frees exactly one slot, old epoch
mediated write still rejected, no same-job reissue. Mutant: AutoExpireUnknownDebt.

P1-2. Allocator selection domain is contradictory: partitioned ceilings, round-robin, and
same-slot exchange do not compose. W1:15-17 sets sum C_t <= K, reserved R_t exclusive, and
unassigned/other-tenant credit "not borrowed silently in v1" — a hard partition in which
per-tenant FIFO already decides and a cross-tenant cursor (W1:57) has nothing to arbitrate
except unassigned credit nobody may use. W1:47-49 then requires the finish exchange to use
"the same fairness/caps as ordinary work" and W1:57 that fast refill never jumps the order,
but never binds a reserved local slot to a tenant/credential scope: if the cursor selects
another tenant's job for the freed slot, either the harness is granted work outside its
tenant/connection scope, or the exchange returns zero despite its own tenant's eligible
queued work (and that lost opportunity is absent from the 4T(b+1) bound, W1:63, which counts
only "successful compatible general opportunities" without saying whether exchange grants
are inside or outside that count). Correction: pick one model and state it. Simplest:
slots are tenant-bound at reservation; C_t partitions K; fairness cursor governs only
genuinely shared/unassigned credit if borrowing is ever enabled (then sum C_t <= K must be
restated as reserved partitions plus a shared remainder with its own cap), and exchange
refill is FIFO within the slot's tenant/class, counted explicitly in or out of the bound.
Alternatively make slots pool-scoped with per-grant tenant credential switching as a
qualified capability. Fixture: K=2, C1=C2=1, tenant1 finishes with tenant1 and tenant2 work
queued and tenant2 at cap; successor is tenant1's oldest or typed zero, never tenant2's
job on tenant1's slot; bound accounting matches.

P2 findings

P2-1. Alert/monitor actor redundancy and episode re-arm unspecified. W1:77-81 makes one
"independent bridge monitor" create operator intent and the 360s requester notice; crash
reconstruction assumes it restarts. If the monitor (not Store) stays down, no actor creates
either notice and the requester guarantee fails silently. Also intent key (audience,
attempt/episode, category-family, stage) does not define when a recovered-then-restalled
attempt opens a new episode vs enriching the old one, so a second stall could be suppressed
as the same first alert. Name a second creator (sweeper/Store-side due-stage scan on any
authenticated read) and episode close/reopen rules; fixture monitor-down and
stall-recover-stall.

P2-2. Rate/capacity hold lifetime vs exchange window and ordinary path. W1:53 allows backoff
to 300s but exchange dies at 120s (W1:49-53); whether the hold then binds ordinary
acquisition after 120s, and who clears it, is implied not stated. A poll at +130s must not
re-claim into a 300s provider hold. State holds as allocator-checked state independent of
exchange lifetime, with expiry/clearing actor; fixture delayed exchange expiring under a
live hold, ordinary poll refused until hold expiry.

P2-3. DB guard scope. W1:27 fences inserts/updates to live state via connection-local guard
+ admission witness, but settlement, sweeper, monitor and debt transitions also write
charged state, and deletes/backdating are unmentioned. Inventory every writer of charged
rows (allocator, sweeper, settlement, retirement per P1-1) under the same guard/witness
discipline and forbid delete of charge/audit rows; extend slice-1 unauthorized-write tests
to each.

P2-4. Store clock across restart. W1:25,75 rely on Store monotonic time and suspend on
"uncertain Store epoch", but persisted deadlines vs a restarted monotonic clock (and wall
clock steps) have no stated reconciliation: a restart must neither extend a pending-start/
lease bound nor instantly expire live grants. Specify persisted wall deadline + monotonic
pairing and the admission freeze/reconciliation on disagreement; fixture restart and clock
step at each bound.

P3 findings

P3-1. Pending-start default 30s/max 90s (W1:49) is tight for hosted model workers whose
first mediated action after a pull claim can lag; with P1-1 fencing this converts ordinary
latency into terminal unknown. Make the bound a qualified per-route policy value with the
30/90 as defaults for qualified fast routes, and fixture a slow-but-live hosted route.
P3-2. Evidence baseline pin 2d1fafb (W1:7) differs from assignment base 5571401; anchors
spot-checked agree, but restate citations at the adoption pin so they are checkable.
P3-3. "Aging on the ordinary class" (W1:57) is undefined next to FIFO; either define or drop
the term to avoid a second, unmodelled ordering rule.

Corrected design deltas (only where I disagree): (1) audited operator risk-accepted
debt retirement for exposed-unproven charges, never automatic, old job never redispatched
(P1-1); (2) one stated selection model — tenant-bound slots + partitioned ceilings with
cursor only over shared credit, exchange counted in the fairness bound (P1-2). Everything
else in W1-r3 stands as written, including the disclosure fence and eligible-wait clocks.

Verdict: REVISE

