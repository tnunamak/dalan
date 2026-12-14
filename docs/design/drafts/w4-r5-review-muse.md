# W4-R5 independent review

By job dalan-design-w4-r5-review-muse-1213. Review of the matching draft.

# W4-R5 independent design review

Reviewed docs/design/drafts/w4-r5-dot.md and the full design in
docs/design/drafts/w4-r5-amendment.patch (66 lines, 31,038 bytes; one insertion
into docs/design/target-architecture-v3.md immediately before "Execution graph")
at pinned base 703fa417021359617729710c6e2a3922ebc5d8d9 in tnunamak/dalan,
against docs/design/drafts/w4-r4-review-muse.md, target-architecture-v3.md,
and the w1-r4 / w2-r2 / w6-r3 draft summaries for seam consistency.
Spot-checked the five cited source seams at the review pin: src/lent-tools.mjs
command effectClass 'write' (~308), src/tool-registry.mjs:132 class-mismatch
refusal, src/server.mjs:1853-1855 read/write dispatch split,
src/lent-snapshot.mjs:58-87 bounded redacted snapshot_read, and
src/execution.mjs:19-63 capability vocabulary/profiles -- all accurate in
substance (see P3-1 on the citation pin). Read-only; no tests run (design
review; the five gates are proposed and unrun, as the draft states).

## Prior-finding disposition (r4)

- P1-1 poison deadline row: RESOLVED. The trusted bounded envelope (owner/
  tenant/relationship, stable operation ID, generation, hard deadline, Store
  incarnation, sequence, fence reference; integrity validated separately from
  per-kind payload) plus a per-row pre-reserved, version-stable fault
  disposition and W2 fault-notice intent in an independent namespace is the
  right invariant: the failure path is reserved at admission, before it is
  needed, so it cannot itself be starved by the corruption it handles.
  Per-row transaction with a savepoint around business decoding / normal
  disposition / ordinary outbox write; proven deterministic unknown kind,
  wrong payload generation, corrupt per-kind payload, or ordinary outbox
  collision rolls back the savepoint and commits settlement_fault
  (outcome unknown, non-actionable, fences and charge retained, one stable
  W2 notice) in the outer transaction, zero deterministic retries, then the
  next due row in the same opportunity. Storage-class failures (unreadable
  envelope, failed commit, fault-slot corruption, unverified abort) are
  correctly NOT reclassified as business faults: no guessed routing, profile
  excluded until verified healthy, bound explicitly not claimed. Quarantine
  retains its N_i / N_i,r charge and can produce typed same-tenant
  settlement_capacity_full with a repair-held subreason; it never releases
  W1 credit, clears an effect, or fabricates an outcome, and operator repair
  is exact-original, linked, no re-dispatch/effect/authority renewal, age
  never converted to proof. Exactly-once is by stable logical operation +
  notice purpose, surviving crash around savepoint/fault commit and lost
  reply (Gate 1). This is the r4 corrected design, specified completely.
- P1-2 settlement-capacity monopolization: RESOLVED. Hard per-tenant N_i
  (positive, operator-assigned within verified W6 enrollment, sum(N_i) <= N),
  per-relationship ceilings N_i,r, no borrowing of idle shares in v1,
  occupancy counting quarantined/batch/blocked entries, admission charging
  only the authenticated tenant/relationship regardless of principals,
  workers, repo aliases or credentials, cap cuts closing intake without
  discarding obligations, and a nondisclosing foreign response with a typed
  own-gate refusal. Crucially, capacity partition is paired with reserved
  service: per-tenant B_i dispositions per completed opportunity at interval
  T_i for ALL enrolled partitions, so the lag proof is per-partition --
  S_i + ceil(N_i/B_i) * T_i after deadline d, including fault-disposition
  cost, with no new row able to enter ahead of a due target and catch-up
  oldest-first after recovery. The illustrative profile arithmetic
  (128/16*10s+1s = 81s < 2m) is correct and explicitly conditioned on the
  Store actually supplying both tenants' turns. One tenant filling and
  renewing its share cannot deny a neighbor admission or settlement.
- P2-1 drain liveness: resolved in substance. Committed per-tenant
  opportunity sequence including healthy empties, independent elapsed
  watchdog, bounded transaction/abort/lock-release inside T_i,
  settlement_service_unverified / settlement_monitor_unverified typed
  postures, gate freshness checked on every effect-bearing path, lazy
  authorized settlement without granting rights. Residual: P2-2 below.
- P2-2 clock creep: resolved. Conservative authority interval [L,U] with
  qualified maximum uncertainty and S_i lag of L; new rights only while
  U < d, expiry recorded no earlier than L >= d, equality past, the
  L < d <= U window an explicit early gate refusal rather than early
  expiry; cumulative drift/step envelope against the protected high-water,
  not per-step; ambiguous restart / suspect leap/rollback is
  clock_unverified; elapsed monitor never supplies expiry authority.
- P2-3 renewal continuity: resolved. Logical (tenant, relationship, class)
  tuple retained across renewal only on W6 attestation of same tenant,
  owner scope/audience, relationship, class and grant continuity, with fresh
  authorization/generation checked at scan and commit; material change is
  typed blocked_binding_changed with reprepare remedy, never a false
  no_eligible_executor and never alias guessing.
- P2-4 input horizon: resolved. Retention required through original hard
  deadline plus promised recovery/readback horizon (or an explicitly weaker
  accepted horizon at ingress); post-admission revoke/evict blocks use,
  returns typed input_scope_revoked / input_bytes_unavailable to entitled
  parties only, keeps the original deadline and fences, no substitution,
  no retained-but-revoked return, equal-byte regrant invalidates cache.
- P2-5 restore / successor: resolved in substance. Independently durable
  incarnation + high-water not rewound with the snapshot, old writer stopped
  and stale incarnations fenced, read-only outcome_unknown /
  restore_unverified unless latest decisions/fences/dedup identities
  reconcile, stable logical IDs across restore, no sequence reuse below
  high-water, overdue drain before reopening, and no managed writable
  restore at all without protected latest history. Successor needs its own
  same-tenant reservation or typed successor_settlement_capacity_full with
  the original receipt and settlement intact; never steals the old token.
  Residual: P2-1 below.
- P3-1/2/3: resolved (regular-file-only, no link/traversal, media type
  verified against bytes under a qualified parser; constants explicitly
  illustrative/unrun). Citation pin: P3-1 below.

Completeness check against the brief: any user (hard tenant partition +
reserved service; unenrolled/over-cap refusal is typed and nondisclosing to
foreign callers), any repository (typed repo_file/artifact_file manifest,
immutable generation/digest/projection, no filename inference, no generic
execution fall-through, bounded_archive_read/v1 separately qualified), any
requester harness (principal_unverified for unattributed shared harness, no
pooled substitution or reverse lookup, W2 notice intent independent of
requester return), any worker kind including poll-only (internal bounded
blocked scan K*R within P, reopen is an offer to W1 allocation not a grant,
no push assumption, deadline settles in the drain with no worker present).
Failure cases: crash mid-step and lost acknowledgement (per-row atomic
commit, stable-ID dedup, stale-CAS reread distinguished from fault),
duplicate (same-operation replay, one fault record + one notice intent),
concurrent runs (one-writer W6 boundary, atomic replacement that cannot
extend the hard bound, commit-time generation/predicate recheck), stale
state (incarnation fencing, grant-generation-bound cache/input checks,
clock high-water). Consistency: W1 owns claim/epoch/credit/effect fences
and retire-or-keep, W2 owns readback/delivery from durable intent, W3
publication, W5 finish/check evidence, W6 enrollment/cutover/qualification;
no composite route assembles incompatible partials; consistent with v3
explicit commitments and conditional progress (P2/P8) and the lost-reply /
full-capacity scenarios (T1/T17) without renumbering scenarios. Simplicity:
hard partition with no borrowing and one transaction per row are the
simplest complete choices; the reserved fault slot, watchdog, clock
interval and external restore witness are each load-bearing for a named
failure, not ornament. Build slices: five ordered offline gates with eight
named discriminating mutants (poison row, monopolization, silent drain,
clock creep, renewed binding, evicted input, restore resurrection,
successor capacity) plus retained r4 gates; sufficient to prove the design
without a live run, subject to the P2 gate additions below.

## P1 findings

None. Both r4 P1s are resolved by specified invariants with correct proofs
under their stated qualified conditions, and the design is honest about
which guarantees stop when Store/time/recovery trust breaks (visible typed
unavailability, never a fabricated outcome or released fence).

## P2 findings (fold in during build)

P2-1 Restore witness ordering. W4.2 requires an "independently durable
current" incarnation/high-water, but does not state the update ordering
against Store commit acknowledgement. If the witness is updated after a
commit is acknowledged and a crash intervenes, a restore to the pre-commit
snapshot can compare clean against the lagging witness and silently drop an
accepted decision/revocation or resurrect a settled row. Specify: either
the witness advance is synchronous before the corresponding commit is
acknowledged as accepted, or any commit not yet witnessed is treated as
unreconciled on restore (read-only unknown for the affected operations);
and stale-incarnation fencing must be checked against the external witness
on every write, not only state inside the restored snapshot (which by
construction does not know it is stale). Add a Gate 5 crash point between
Store commit and witness update, and an old-writer-still-running case.

P2-2 Watchdog observes sequence, not progress; duplicate opportunities.
W4.1's watchdog checks the last committed per-tenant opportunity sequence
including healthy empties. An actor that commits empty heartbeats while due
rows sit undrained (scheduler bug, wrong partition predicate) keeps the
sequence fresh and is not detected; Gate 2 kills the loop and hangs a write
but does not test heartbeat-without-drain. Also, concurrent duplicate
opportunities for one tenant (drain racing lazy settlement or a second
maintenance actor) can both select the same earliest B_i rows; the loser
dedups by stale CAS, but the design does not state that a dedup-only
opportunity does not count as the reserved completed opportunity for the
lag proof. Specify a serialized per-tenant opportunity claim (monotonic
opportunity lease/sequence) or define completion as B_i removals-or-proved-
empty under that claim, and have the watchdog also check oldest-due age /
due-count progress against the bound. Add mutants
HeartbeatWithoutDrain and DuplicateOpportunityConsumesTurn to Gate 1/2.

P2-3 Aggregate service qualification on enrollment. sum(N_i) <= N bounds
rows, but each enrolled partition also consumes heartbeat + B_i/T_i service;
many small tenants (e.g. N_i=1 each) can make aggregate reserved service
exceed Store capacity while every per-tenant profile looks qualified, at
which point some partition's T_i silently slips. The draft's "new verified
capacity profile before enrolling beyond existing reserve" covers this in
principle; make it explicit that enrollment/reassignment requalifies
aggregate service (sum of heartbeat and drain budgets under contention,
including dirty re-evaluation bound) and refuses typed when the aggregate
cannot be supplied, with a Gate 1 case at maximum enrolled partitions, not
only two tenants. Relatedly, state batch admission atomicity: a batch whose
slots exceed remaining N_i / N_i,r is refused whole (or the typed partial
rule) with no slot left reserved behind a refused batch.

P2-4 Within-relationship starvation and quarantine repair bound.
Relationship caps are ceilings, not subshares, and one principal can fill
its relationship cap (or a tenant's partition via several relationships
each under cap) denying peers in the same trust unit indefinitely; the
draft states this limitation for relationships but not for principals.
Either add a per-principal ceiling inside a relationship or state
explicitly that the relationship is the fairness unit and peer denial
inside it is accepted, so builders do not improvise. Similarly, quarantined
entries hold capacity until authorized repair with no acknowledgement/
escalation bound for the repair itself (unlike drain/clock incidents);
name the operator ack/escalate expectation for settlement_fault incidents
so a tenant's partition cannot be held silently forever by an unworked
repair queue. A mass-quarantine guard is also worth stating: unknown-kind /
future-generation rows appearing en masse (rolling deploy / version skew)
should pause the affected profile for version reconciliation rather than
fault-isolating the tenant's whole partition row by row, even though each
individual fault ack is safe.

## P3 findings

P3-1 Citation pin. The amendment cites source at exact
2d1fe4abb4b04e6f14bf4e162c9cd31f3e9a084b while this review's pinned base is
703fa417021359617729710c6e2a3922ebc5d8d9; the five seams were re-verified at
the review pin above and hold. Re-baseline citations to the adoption pin.
P3-2 Keep N/B/T/R/K/P, S_i/J_i and 5m/15m marked illustrative qualification
values through adoption; the 81s example must not harden into a default.
P3-3 Name the unenrolled-tenant refusal explicitly (typed, nondisclosing)
alongside settlement_capacity_full, so "any user" has a specified answer
before enrollment as well as over cap.

## Verdict

SOUND -- r5 resolves both r4 P1s (poison-row isolation via trusted envelope
+ pre-reserved fault path; hard per-tenant capacity partition with reserved
per-tenant service and a correct per-partition lag proof) and all r4 P2/P3
items in substance, with no remaining P1. The P2 items above (restore
witness ordering, watchdog progress/duplicate-opportunity definition,
aggregate service requalification on enrollment, within-relationship
fairness and quarantine repair bound) and P3 items should be folded in
during build with their gate cases; none requires another design round.

