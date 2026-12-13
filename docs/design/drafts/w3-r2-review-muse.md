# W3-R2 independent review

By job dalan-design-w3-r2-review-muse-1213. Review of the matching draft.

Independent design review: W3 publish-any-repo round 2 (docs/design/drafts/w3-r2-dot.md)
Pin 2d1fafb747957b42994b9562e6ba9b3d956c890c (tnunamak/dalan), read-only.
Read in full via bridge: w3-r2-dot.md (81 lines), round-1 review
(w3-publish-any-repo-review-muse.md), target-architecture-v3.md seams (P1/P3/P7),
sibling r2 decisions W1/W2/W4/W5/W6. Spot-checked cited code at this pin:
src/patch-apply.mjs materialize (standingOnly report_not_completed refusal before
artifact inspection ~:124-137; 40-hex base; --force-with-lease=<ref>: create-only
push; draft create with open-PR lookup fallback and head/base identity readback),
src/publish-plan.mjs, src/projects.mjs. Citations in the draft (stated at f5c5922)
agree in substance at this pin. No tests run (design review; W3-A-D suites are
specified future gates, correctly not claimed as evidence).

What is sound: publication separated from worker authority and from outcome/
verification/use receipts; sealed patch is the universal fallback with typed
shortfall, never silent class change; branch create-only CAS on a deterministic
reserved ref with exact-commit readback; draft demoted to timestamped observation,
off by default, E6 branch-only preserved absent explicit reviewed policy revision
plus route qualification; unknown never retries blindly; one E8 terminal with
fence retained; unsupported host/format/fork returns patch before any write.
Consistent with v3 P1/P3/P7, W4 admission truth (single-leg patch-only promises
no later publication; later owner binding is a distinct linked intent), W5/E5
independent verification receipts, W2 durable return for poll-only requesters,
W6 owner picker for detached HEAD. Every round-1 finding is addressed on paper:
P1-1 candidate/draft-observation split with no lifetime-lock or SHA-pinned-base
claim; P1-2 separate stable head/base repo+namespace IDs, endpoints, grants,
fork syntax and readback, no auto-fork; P1-3 single enrolled publisher/Store,
monotonic epoch checked at egress, takeover only after known old-egress
exclusion plus reconciliation, refusal of independent deployments sharing a
principal/namespace; P1-4 owner-config-only identity/endpoint/credential,
checkout URL at most a verified inert hint, isolated Git/index/transport, no
hooks/filters/helpers/ambient credentials; P2-1 owner accept_observed /
proved_nonapplication / abandon_with_tombstone; P2-2 admission-time binding or
explicit W4 patch-only; P2-3 per-effect visibility/namespace/content recheck and
allowlisted draft body; P2-4 exact tree/parent equality, no-op, symlink/mode,
gitlink/LFS/filter typed patch-only; P2-5 one ledger, deterministic branch,
GitHub/SHA-1 first; P3 named offline suites with mutation controls, absolute
15-minute E8 bound, named live-qualification observations in W3-E.

Failure-case walk: crash before dispatch claim = zero effect, retry same intent;
crash/timeout/lost ack after claim = dispatch_uncertain, read-only reconcile,
no second write, E8 indeterminate terminal at bound with fence retained and
patch available; duplicate branch create is absorbed by create-only CAS +
exact-commit attribution (different commit/case/prefix collision = typed stop,
no suffix invention, no overwrite); duplicate draft create is never re-sent,
reconciliation across states/repos accepts only attributable exact PR, lookalike
stays unknown; concurrent fronts/CLI/ACP serialize in the one Store, fork
head-ref + base lineage in one transaction; stale epoch/grant/visibility/
identity at effect time refuses; post-dispatch drift is named and escalated,
never claimed rolled back; revocation before claim = zero effects, after claim
honestly not claimed cancelled. The partition in W3.5 is complete: refuse/
patch, one branch (+ optional one gated draft), retain-and-stop on mismatch,
or indeterminate-with-fence. No edge from absent receipt to second ambiguous
write. This is the simplest complete shape: the epoch/ledger machinery is each
load-bearing for a named cut, and draft/multi-forge generality is deferred
behind qualification rather than built speculatively.

P1 findings: none.

P2 findings (fold in during build):
P2-1. Base-advance default is over-conservative and under-specified (W3.3
"Branch by construction": moved base before dispatch "refuses by default or
allows an explicitly authorized historical branch archive labelled stale").
On any active repository the base branch advancing between admission and
finish is the normal case, and a branch/draft whose parent is the pinned base
against the same named base ref is ordinary forge operation; refusal-by-default
risks the qualified route systematically failing the common case (the round-1
P1-1 pattern in milder form). Corrected design: make stale-base policy a
binding-time field, e.g. base_advance: allow_same_ref (default when a draft is
requested) | archive_only | refuse; identity change of the base ref/repo still
always refuses; W3-D must test base-advance-same-ref as a success-with-drift-
label case, not only move/delete as stops.
P2-2. Egress fencing rests on "known exclusion of the old egress" (W3.3) with
no establishment mechanism. A paused-then-resumed egress (SIGSTOP, VM snapshot
restore) that committed its dispatch claim before takeover can still emit the
effect after reconciliation/abandonment; the design honestly names this as
late-effect residual, and branch CAS makes it harmless there, but a late draft
create after revocation is a real unwanted effect. Fold in: recheck epoch
immediately before send (narrows, not closes, the window) and, where the
provider supports it, rotate/revoke the publisher credential on takeover so
the forge itself fences the old egress; state which routes qualify without
credential fencing and keep drafts off there. W3-C's paused-stale-egress test
should assert the credential-fenced behaviour, not only zero new stage claims.
P2-3. "Refuse enrollment/dispatch if uniqueness cannot be established" (W3.3
deployment boundary) needs a definition of establishment, or no GitHub route
can ever qualify (two independent owners enrolling the same principal cannot
detect each other from inside). Define it as single credential custody in the
enrolled service + owner attestation + reserved-namespace probe, with the
residual (a second custodian of the same credential elsewhere) named; branch
CAS + draft attribution rules already bound the damage to unknown/conflict,
never silent overwrite.
P2-4. Appended post-terminal evidence delivery (W3.4: later readback "appended
to the same operation, not a second terminal") has no W2 delivery obligation:
a poll-only requester that consumed the indeterminate terminal may never learn
the branch/draft later proved to exist. Specify a versioned terminal revision
or linked-evidence notice through the same W2 inbox, distinct from consumption
receipt, and test it in W3-C alongside the bounded-terminal assertion.
P2-5. Outgoing-content review mechanism is unnamed (W3.3 "recheck the exact
outgoing tree/content/scope and allowed audience; unreviewable input stays
patch-only"). The patch itself can contain secrets the worker introduced;
before disclosure to a wider audience (public fork/upstream) name the gate:
deterministic secret-pattern scan + scope/path policy at minimum, typed
patch-only on hit, with the scan receipt bound to the candidate digest.
Add hostile-content fixtures to W3-B.

P3 findings:
P3-1. Ambiguous Store-commit outcome (dispatch-claim transaction commits but
ack is lost) is not enumerated in W3.4; state explicitly: egress sends only on
confirmed commit, an unconfirmed claim is reconciled as possibly-dispatched
(fenced, read-only) before any reuse. Add the cut to W3-C crash enumeration.
P3-2. Clock/deadline semantics: issue deadline and the 15-minute E8 bound
should state whose clock and behaviour under provider backoff longer than the
bound (terminal fires, reconciliation may continue as appended evidence only).
P3-3. Deterministic ref derivation should state hash input encoding and
truncation length; collision already degrades safely to different-commit stop,
but naming it makes W3-D prefix/case tests checkable.
P3-4. Draft cites source at f5c5922 while this review pin is 2d1fafb; re-pin
citations at adoption (spot-checks agree here).

Missing cases summary: none blocking. Fold-ins: binding-time base-advance
policy, credential fencing on takeover, uniqueness-establishment definition,
post-terminal evidence delivery, outgoing-content scan gate, ambiguous-commit
cut.

Verdict: SOUND

