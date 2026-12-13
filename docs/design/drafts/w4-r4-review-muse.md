# W4-R4 independent review

By job dalan-design-w4-r4-review-muse-1213. Review of the matching draft.

# W4-R4 independent design review

Reviewed docs/design/drafts/w4-r4-dot.md and the full design in
docs/design/drafts/w4-r4-amendment.patch (59 lines, 23,853 bytes; one insertion
into docs/design/target-architecture-v3.md before Execution graph) at pinned
33e6789b48023390cb58b825e012b853fc8a1a74, against w4-r3-review-muse.md,
target-architecture-v3.md, and the w1-r4-dot summary (retire-or-keep seam).
Spot-checked cited code at the pin: src/lent-tools.mjs command effectClass
'write' (~308-317, accurate), src/tool-registry.mjs class validation
(~116-135, accurate), src/server.mjs:1852-1855 read/write dispatch split
(accurate), src/lent-snapshot.mjs:60-89 bounded redacted snapshot_read
(accurate), src/execution.mjs:19-63 host profiles not qualifying
immutable_input_snapshot (accurate). Note the amendment cites source baseline
8d8f7495, not the review pin 33e6789b; citations re-verified at the pin by
this review (P3-1). Read-only; no tests run (design review; gates unrun).

## Prior-finding disposition (r3)

- P1-1 sweep/scan progress: mechanism now specified and the proof is correct
  as far as it goes. Every open obligation holds a capacity-accounted
  (due_at, seq) row reserved before any open receipt; replacements cannot
  extend the hard bound or insert past-due; due drain claims minimum keys
  ORDER BY due_at, seq LIMIT B with committed removals as the durable cursor;
  reserved cadence T; bound d + ceil(N/B)*T (N=256,B=32,T=10s -> 80s < 2m
  shortest window); equality already too late on claim/commit/disclosure/
  launch; lazy authorized settlement on readback/notice; foreign callers
  cannot trigger or learn presence. Blocked scan: cap R on all potential
  blocked members per (tenant, relationship, class), K tuples per poll,
  complete entitled set K*R in deadline order within declared P, reopen only
  with d-now>P and commit recheck, shortfall is eligibility_unverified never
  a false no_eligible_executor. Residual gaps: P1-1/P1-2/P2-1 below.
- P2-1 credit fence: resolved at the seam. W4 commits finite
  execution_unknown/effect_uncertain_terminal; W1-r4 owns the bounded audited
  retire-or-keep (operator+owner decisions, fenced old rights, ceilings,
  cooldown/cutoff/audit, no automatic retirement, no same-lineage replay).
  Risk acceptance never becomes stop proof or new authorization.
- P2-2 clock fault: resolved in substance. Named operator, ack 5m /
  escalate 15m on an independent elapsed monitor, clock_unverified /
  clock_monitor_unverified typed postures, no escalation claim when monitor
  absent, resweep before reopening, never resurrect/extend. Residual P2-2.
- P2-3 metadata/principal: resolved. Internal scan only, nondisclosing
  generic response, no pre-claim ids/paths/counts/reasons, probe charging per
  principal+relationship+service including invalid attempts,
  principal_unverified refusal for unattributed shared harness, no pooled
  substitution or reverse lookup.
- P2-4 archive cache: resolved. Exact material equivalence incl. tenant,
  subject/audience, claim/epoch and current grant generation at
  read/replay/return; revoke->regrant equal bytes invalidates.
- P3-1/2/3: mostly resolved (illustrative constants marked as qualification
  profile; independent Gate 4). Citation baseline still 8d8f7495 (P3-1).
- New typed-input section W4.3: sound shape. repo_file vs artifact_file
  (upload/tool_snapshot) manifest entries with opaque owner-scoped id,
  immutable generation, exact projection, digest/size/media type, provenance
  and lineage, grant generation/audience/retention bound into the plan;
  bare filename is a label only; input_ref_required / input_unverified /
  immutable_input_unsupported / input_scope_revoked with nondisclosing
  foreign/absent response; no fall-through to host reads/fetch/generic
  execution; substitute requires reprepare+consent; mounting/execution only
  on separately qualified backend; bounded_archive_read/v1 confinement
  preserved. Residual P2-4/P3-2.

Strengths to keep: one deadline row per open obligation is the simplest
complete invariant (no separate sweeper cursor machinery); capacity reserved
before receipt; honest unverified-vs-proven distinction throughout; typed
manifest instead of filename inference; named mutants; five ordered offline
gates with discriminating cases (multi-batch churn, last-ranked return,
uncertain-time restart, same-basename inputs, state-model enumeration).

## P1 findings

P1-1 One poison deadline row blocks the whole drain forever (head-of-line).
W4.1 timer lane: each opportunity claims the minimum B due keys and commits
receipt+outbox together; advancing the minimum by committed removals is the
cursor. No per-row failure isolation, retry bound, or quarantine is specified.
A single row whose disposition deterministically fails -- unknown record
kind/policy after a version rollback, a generation/payload mismatch, a
corrupt payload, an outbox constraint conflict -- rolls back (or fails) every
batch that includes it, and because it is the minimum key it is in every
subsequent batch. All later due rows then miss the ceil(N/B)*T bound
indefinitely under a perfectly healthy Store/clock, contradicting the
finite-settlement claim; Gate 1 tests crash/restart and lost reply (transient
failures) but not a deterministically failing row. Corrected design: close
rows with per-row savepoints (or one row per sub-transaction within the
reserved batch budget); on deterministic failure, after a bounded retry
count, durably quarantine that exact obligation with a typed
settlement_fault/unknown disposition, one W2 operator+owner notice, and its
fences preserved, then continue with the next keys in the same opportunity.
Quarantine must not mint rights, release credit, or claim a proven outcome.
Add mutant PoisonDeadlineRowBlocksDrain and a Gate 1 case: oldest row
unknown-kind, >B later due rows across two relationships, assert later rows
settle within the lag bound and the poison row reaches the typed fault
disposition exactly once across crash/restart.

P1-2 Global settlement capacity N has no per-tenant/relationship partition,
so one tenant can deny admission to every other user indefinitely. W4.1
charges each open obligation against a single profile cap (illustrative
N=256) and refuses new obligations with settlement_capacity_full when it
cannot demonstrate the bound; R/K bound the blocked partition and probes are
charged per principal/relationship/service, but deadline-row capacity itself
is not partitioned or reserved. W1-r4's tenant partition covers claim lanes,
not W4 settlement rows. One tenant (or one relationship with many principals)
continuously renewing finite obligations keeps N full and every other
tenant's clarify/proposal/job/batch admission is refused forever -- each
refusal is honest, but admission truth for ANY user under adversarial churn
(the r3 framing) is not complete, and the refusal gives the starved tenant
no bounded remedy. Corrected design: partition N by tenant (and cap per
relationship) with a reserved minimum share per enrolled tenant that
borrowing cannot consume; bounded borrowing only from genuinely idle shares
with the lag proof restated per partition (sum of partition caps = N, each
partition's bound uses its own N_i). Refusal then names the exhausted
partition. Add mutant SettlementCapacityMonopolized and a gate case: tenant A
fills/renews its full share plus all borrowable capacity under churn while
tenant B's obligation is still admitted and settles within B's lag bound.

## P2 findings

P2-1 Drain-service liveness has no detector. The T cadence is guaranteed
"under its qualified Store profile" and downtime must be visible, but no
actor detects a silently dead/hung maintenance loop (Store and clock healthy,
no drain commits, a hung drain transaction holding locks past its bounded
transaction time) or alerts within a bound. Name a watchdog on last committed
drain opportunity (independent elapsed clock, as for clock faults), a
transaction timeout/abort bound, and the typed posture/admission stop when
cadence is missed; gate with loop-killed and hung-transaction cases.
Mutant: DrainLoopSilentDeath.

P2-2 Clock skew tolerance is unbounded in the small. Forward discontinuity
fences, but no maximum tolerated skew/step is stated; repeated sub-threshold
forward steps could expire grants and settle obligations before their true
deadlines. State the qualified skew bound, cumulative-step accounting
against the high-water mark, and that settlement before true deadline under
skew is recorded as such. Mutant: ClockCreepExpiresEarly.

P2-3 Blocked-scan partition continuity across credential/relationship/class
generation change. The scan key is (tenant, relationship, qualified class);
if a returning worker's relationship id or class generation is renewed, rows
blocked under the old tuple are never scanned by the new binding and settle
eligibility_unverified even though the same qualified worker returned in
time. Specify binding continuity/aliasing under W6 (old tuples remain
scannable by the successor binding until their deadlines, without widening
audience) or state the limitation and typed remedy explicitly.
Mutant: RenewedBindingMissesBlockedRow.

P2-4 Input retention/revocation horizon not tied to the obligation. W4.3
refuses missing/short retention but does not define short relative to what:
retention must cover hard deadline plus recovery/readback horizon, and
revocation or eviction after admission but before stage/read/return needs a
typed job disposition (not a generic failure) that still settles by the
original deadline. State both; add Gate 4 cases for retention expiring
mid-window and revoke-after-stage. Mutant: InputEvictedMidJob.

P2-5 Store restore/rollback and successor-revision capacity. Backup restore
to an earlier snapshot can resurrect settled obligations, reuse seq, and
duplicate receipts/outbox rows; the design is silent on restore fencing
(epoch/incarnation in the deadline key and receipt identity). Separately, a
linked successor revision needs a new deadline row while the old obligation
is open; if capacity is full the typed refusal/remedy for the revision (old
obligation still settles) should be named. Mutants:
RestoreResurrectsSettledRow, SuccessorRevisionCapacityRefusalUntyped.

## P3 findings

P3-1 Re-baseline citations from 8d8f7495 to the adoption pin or record
re-verification (done above for the five citations at 33e6789b).
P3-2 W4.3: state explicitly that archive projections admit regular files
only (no symlink/hardlink/device entries, no path traversal in entry names)
and that declared media type is verified against content, not trusted.
P3-3 Keep N/B/T/R/K/P and 5m/15m marked illustrative/qualification values
through adoption, not derived constants.

## Simplicity / consistency assessment

Close to the simplest complete shape and consistent with
target-architecture-v3 (P1-P4/P7/P8, T1-T4/T11-T15/T17 as applicable) and
sibling authority (W1 allocation/fence/retirement, W2 notice/recovery, W5
finish/check evidence, W6 enrollment/qualification). The deadline-row
invariant replaces sweeper-cursor machinery with one ordered table; the
typed manifest replaces filename inference with one descriptor. The two P1s
are not missing machinery but missing isolation/partition invariants on
machinery already specified: per-row failure isolation in the drain, and
per-tenant partition of the capacity the proof depends on.

## Verdict

REVISE -- r4 resolves all r3 P1/P2 findings in substance and the typed-input
design is sound, but finite settlement for any user still needs (1) poison-row
isolation/quarantine so one deterministically failing deadline row cannot
block the minimum-key drain, and (2) per-tenant/relationship partition of
settlement capacity N so one tenant cannot monopolize admission, each with
its mutant and gate case. P2/P3 items above can fold in during build once
the P1s are specified.

