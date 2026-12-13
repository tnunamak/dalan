# W1-R2 independent review

By job dalan-design-w1-r2-review-muse-1213. Review of the matching draft.

Independent design review — W1 round 2 (worker activation and claim ownership)
Draft: docs/design/drafts/w1-r2-dot.md (W1:<line>) at assignment base b6d6d90aee2b91909a9f5ab1dcfd277fc120c40d.
Prior review: docs/design/drafts/w1-review-muse.md. Also read target-architecture-v3.md key sections
(P2/P3/P6/P8, T2/T14/T15, Rv3-I, line 33), W2/W4-r2 seams; spot-checked src/workers.mjs:21-45
(finish_handoff max_jobs 1-8 confirmed) and src/pull-pacing.mjs:49-58 at the pin. Read-only; no tests run
(the draft's gates are proposed fixtures, correctly labelled as such at W1:89).

Prior-finding resolution: substantially real, not cosmetic. P1-1 clocks/alerts now designed (W1:57-61);
P1-2 learned width/registry removed, owner-set hard K + honest opaque-worker guarantee (W1:7,13-17);
P1-3 route table + legacy synthesized slot under same K + drain cutover (W1:23-31,51); P1-4 fixed
120s non-renewable exchange, typed blocked/failed backoff, decline consumes exchange, run-budget floor
(W1:35-43); P1-5 wake lifecycle/coalescing/isolation (W1:55-56); P1-6 hierarchical round-robin with a
stated finite bound (W1:47-49); P2-2/P2-3/P2-4/P2-6 evidence classes, parked-vs-held, W4/W2 seams,
bounded redacted replay (W1:17,33,41-43); P3 appendix split done (W1:91-97). Consistent with v3:33
(no inferred capacity as authority) and v3 P2 (worker-local credit). Remaining holes below.

P1 findings

P1-1. Pending-start release can duplicate execution on exactly the opaque routes it must protect.
W1:41 releases job/slot at the 30s pending-start deadline "only if no old mediated effect/start needs
reconciliation", and asserts "old grants can never execute afterward". But for a text-only/opaque worker
(W1:17) absence of qualified start evidence is not evidence of no start — W1:15 itself forbids inferring
start/stop from elapsed time or silence. If the grant capability was disclosed (finish reply delivered,
worker began, first substantive progress lands at 45s), deadline release + reissue creates two live
executors; epoch fencing stops bridge-mediated writes by the old epoch, not its unmediated local/external
effects. The design never distinguishes grant-never-disclosed from grant-disclosed-but-unproven.
Correction: track disclosure state in the settlement record. Never-disclosed (reply lost, no replay
within window): release at deadline as specified. Disclosed: start is possible, therefore uncertain —
fence until worker attests not-started/stopped under its continuity identity, or the ordinary lease/deadline
boundary; advertise capacity as fenced meanwhile (the W1:41 known-running rule, extended to
disclosed-unproven). Same rule for fresh claims, not only successors. Add fixture: disclosed grant,
silent worker, deadline passes, second grant must not issue; attested-not-started then releases.

P1-2. Pickup SLA can be evaded indefinitely by a live-but-unhelpful poller, and the requester is never told.
SLA time accrues only with "fresh authenticated capacity evidence >0" (W1:57); unknown capacity is not
charged; fresh full/pause suppresses the SLA alert (W1:57,59). A poll-only worker that polls every 30s
(resetting activation silence) but declares zero/absent capacity forever, or a route whose W4 eligibility
flaps so intervals keep restarting (W1:49 starts a new eligibility interval on invalidated evidence;
clock pause-vs-reset on flap is unstated), produces: no SLA miss, no silence page, eligible work waiting
without bound, and no escalation to the affected requester — escalation (W1:59) triggers only off the
same suppressed clocks. That is the muse.ai poll-only case failing in a new way: not dead, just never
claiming. Correction: keep SLA-miss semantics honest (don't charge guessed room), but add a separate
capacity-bound/unknown-capacity episode clock on eligible queue wait: when eligible work has waited past
the escalation budget with capacity persistently zero/unknown/flapping, notify operator then requester
with that typed reason (not an SLA breach). Eligibility flaps pause, never reset, accumulated wait within
an attempt. Also require a registered operator/alert destination for poll-only qualification (W1:55
requires one only for push), or state the fallback recipient.

P1-3. Authority composition for shared workers and priority is undefined, so "any user" fairness/K are
not yet enforceable. W1:13 has "the authenticated tenant" approve K, ceilings and route policy, with the
quota spanning "every principal on that worker" — but when two tenants/requesters share one worker (the
case W1:47 fairness exists for), whose K wins, who may shrink it, and how cost/host ceilings compose
(min? operator-set? per-tenant sub-ceilings summing to K?) is unstated; a tenant could also raise K to
capture shared capacity. Likewise urgency class (W1:47): who assigns high priority, and what stops every
requester labelling everything high, or splitting into many requester/repository identities to multiply
round-robin shares (bound at W1:49 assumes finite, non-inserting principals; identity-creation/admission
caps are referenced, not defined)? Correction: name a single worker-operator authority for K/ceilings
(tenants get sub-ceilings whose sum is bounded by operator K; shrinking rules per level), assign urgency
by owner policy with a per-requester high-priority quota, and state the identity/admission assumption
the fairness bound rests on as a qualification requirement, with a Sybil-split fixture.

P2 findings

P2-1. Delayed blocked/failed exchange has no trigger or hold scope. W1:39 opens a delayed exchange after
30s and installs scoped rate-limit holds (30s doubling to 300s), but nothing says what wakes the exchange
at +30s if the worker is not in a bounded pull (server timer? worker poll obligation?), nor the scope key
of a hold (provider? worker? repo? job class?) — too broad starves unrelated work, too narrow re-loops
against the same provider. The typed-failure taxonomy's owner/versioning (who classifies job-local vs
unknown) is also unstated. Specify timer/pull ownership, hold key, and taxonomy source; fixture the
no-poll delayed exchange.

P2-2. Concurrent allocator contention and fairness cursor interaction unspecified. Preflight runs outside
the Store lock (W1:21) and cursors advance only on committed service (W1:47), but when two allocators
select the same candidate and one loses the commit race, rescan/retry bounds within the 5s/120s windows
are unstated; spurious zero settlements under contention would silently void the W1:49 opportunity bound
(lost races must not count as compatible opportunities for the loser, or must be retried). State it and
add a contention fixture to slice 3.

P2-3. Alert exactly-once is asserted, not mechanised. W1:59 promises exactly one first alert per episode
with stable keys and tracked acceptance, but a monitor crash after send/before record duplicates, and
before send loses until restart scan; receiver-side dedupe on the alert key is not required of
destinations. Require idempotent alert keys at the destination (or accept at-least-once and say so), and
add crash-cut fixtures to slice 4 (restarted alert worker is listed; send/record cut is the missing case).

P2-4. Legacy sunset conflict with W4 and v3 T15. W4-r2 requires legacy only under explicit migration
policy with expiry/sunset; W1:51 synthesizes a legacy slot or isolates/refuses with no sunset, so a
frozen legacy client can persist indefinitely in its isolated profile. v3 T15 says "preserve legacy
semantics" while W1 kills multi-handoff after drain — probably right, but the supersession should be
stated in the T15 crosswalk (W1:89) rather than left implicit. Align sunset language across W1/W4.

P2-5. Simplicity: the core invariant is now minimal (local credit + bridge uniqueness + K + one exchange),
but hierarchical 3-level round-robin with roster snapshots, scan cursors and a 4xOxRxPx(b+1) bound is the
heaviest machinery in the draft for a guarantee that only holds under P1-3's unstated identity
assumptions. A per-tenant weighted share with oldest-eligible inside and aging would be simpler to prove;
if hierarchy is kept, justify it against that baseline in one paragraph. Similarly three clocks could be
two (eligible wait + silence) once P1-2's capacity-bound episode reuses eligible wait.

P2-6. Build gates: strong thresholds (W1:85-89), but missing fixtures for P1-1 disclosed-unproven grant,
P1-2 capacity-evading poller/flapping eligibility, P1-3 shared-worker K composition and identity split,
P2-1 delayed-exchange trigger, P2-3 alert send/record crash. Slice 1's "mechanically constrain inserts
to the shared Store function" (W1:85) needs its mechanism named (static analysis rule? sole exported
writer?) or the inventory guard is only as good as its grep. Model slice (W1:89) should include
disclosure state and capacity-evidence state, or P1-1/P1-2 remain unmodelled.

P3 findings

P3-1. Evidence appendix is pinned to bc3e2bab (W1:93), not the assignment base b6d6d90a; anchors I
spot-checked agree at b6d6d90a, but the pin should be restated at adoption so citations are checkable
against the reviewed tree.
P3-2. Default numbers (5s/30s/90s/120s/180s/360s) are labelled proposed owner policy (W1:35,59) — good —
but interactions are unexamined: e.g. 30s blocked delay + 5s preflight inside a 120s exchange leaves one
retry at most; state whether that is intended.

Corrected design deltas (only where I disagree): (1) disclosure-aware pending-start fencing (P1-1);
(2) capacity-bound/unknown episode clock with operator-then-requester notice, flap-pauses-not-resets,
operator required for poll-only qualification (P1-2); (3) operator-owned K with tenant sub-ceilings,
owner-assigned urgency with per-requester quota, explicit identity/admission assumption (P1-3);
(4) named delayed-exchange trigger + hold scope key + failure-taxonomy owner (P2-1). Everything else in
W1-r2 stands as written.

Verdict: REVISE

