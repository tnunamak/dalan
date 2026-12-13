# W5-R2 independent review

By job dalan-design-w5-r2-review-muse-1213. Review of the matching draft.

# W5-R2 independent design review
Draft: docs/design/drafts/w5-r2-dot.md at pin 2d1fafb747957b42994b9562e6ba9b3d956c890c (draft cites source rechecked f5c5922; citations re-verified at pin, claims hold, line drift minor)
Round-1: docs/design/drafts/w5-checks-any-project-review-muse.md. Context: target-architecture-v3.md, w1/w2/w3/w4-r2-dot.md.
Read-only review; no repo changes, no tests run (build tests are future acceptance tests).

VERIFIED CLAIMS (at pin, via bridge read_file)
- src/projects.mjs detectFromFiles (~518-549): npm no-lockfile proposes unpinned `install --package-lock=false`; Python `uv sync`, Cargo `cargo fetch`, Go `go mod download`; Node no-deps/Make can have no install. Draft accurate.
- src/delegated-frozen-requirements.mjs:18-22 verificationLaunchRefusal refuses install_argv. Accurate.
- src/server.mjs ~2036-2081: check_busy/checks_running deferred return before store.finish; report not stored. Accurate — the core intake defect W5 fixes.
- src/workspace.mjs ~2030-2040 recoverUnmaterializedVerification settles open verification as interrupted/unconfirmed, no resume. Accurate.
- Consistency: v3 P1/P3/P7/P8 (immutable identity, recoverable uncertainty, mediated policy, conditional progress) respected. W4-r2 single-leg v1 and "later check separately authorized and linked, not part of this receipt" matches W5.1 exactly; W2-r2 (host-check receipts separately authorized, one Store outbox) and W3-r2 (single-leg, W5 inputs) seams agree. No sibling contradiction found.

ROUND-1 P1 DISPOSITIONS — all genuinely addressed, not just relabeled
P1-1 cold/clocks: prewarm on authorized admission/claim, separate monotonic prep/queue/execution budgets under independent owner absolute ceilings, wall-step rule. Yes.
P1-2 parsers: pinned manager offline assembly is closure oracle; adapter only enumerates fetch allowlist; mismatch = refuse, never fetch-more. Yes.
P1-3 upgrades: standing candidate_lock.allow_if with bounded deltas, base_only default. Yes.
P1-4 GC race: durable staging intent before upload, fsync-before-seal, generation tombstones, collector transaction, pointer-flip bundle publish. Yes.
P1-5 op-id/recovery: server canonical hash, typed already_accepted to authorized readers only, W2 owner-bound recovery, destination generation. Yes.
P1-6 frozen vs revoked: identity freezes, live policy wins, refused/plan_revoked with versions, opt-in grandfathering. Yes.
P1-7 any-project/coverage: versioned adapter qualification contract + named importer/selector coverage, partial never rounds up. Yes.
P2-1..P2-6 and P3s likewise folded (independent terminals, fairness/quotas/backoff, verified stop/quarantine, flaky/build/cache semantics, broker integrity/redirect/credential rules, legacy projection + drain/rollback, reuse ledger, metrics denominators).

P1 FINDINGS: none remaining.
The completeness partition (W5.4) is exhaustive as argued: finish is inadmissible/unknown pre-commit, the one accepted result, or same-revision conflict; check routes are no-dependency, sealed bundle, or qualified locked prep, else typed negative; obligations end in pre-launch refusal/no-start, attributable terminal observation, or indeterminate + quarantine. Crash mid-step, duplicate, lost ack, concurrent dispatchers, stale epoch/policy, poll-only worker disappearance, and legacy projection each land in exactly one cell. No fourth route, no silent loss, no promoted evidence.

P2 FINDINGS (fold in during build; none blocks adoption)
P2-1 Linked-leg expectation gap (W5.1): patch leg terminal + separately authorized verification leg is forced by W4 v1, but a crash between patch acceptance and linked-request admission leaves verification silently uncreated if the owner expected it from the original plan. Corrected: admission header must state verification is not promised until the linked receipt exists, and record a durable linked-verification intent (derived idempotent admission key from original receipt) at original admission so recovery creates the linked leg exactly once or settles it typed-refused. Intent is not acceptance and does not violate single-leg.
P2-2 Supervisor dedupe/fencing contract implicit (W5.3.3): persist attempt key + reconcile + requeue-only-proven-no-start implies it, but state it as a supervisor requirement: start-or-get by attempt/host-operation key (duplicate dispatch returns same operation, never a second start) and reject stale CAS fence tokens from a superseded dispatcher. Add duplicate-dispatch and stale-fence cases to slice 2.
P2-3 Intake linearization (W5.3.2): "validate gates before writing" + "one transaction" must mean claim epoch, note/question/withdrawal gates, and generation compare are checked inside the intake transaction (epoch CAS), so a revocation/cancellation racing validation cannot slip an acceptance through. Same for revocation-vs-terminal-settlement race in W5.2: first Store commit wins; name it. Add gate-race cases to slice 1.
P2-4 Canonical hash field list (W5.3.2): enumerate hashed vs excluded fields (outcome, summary as submitted vs server-derived/repaired, result, artifact digests/order; exclude runs/session/advisory op-id) at the versioned boundary, else a lost-ack retry with regenerated summary or reordered artifacts reads as conflict instead of replay. Test field-mutation matrix in slice 1.
P2-5 Budget checkpointing (W5.2): monotonic phase budgets need persisted elapsed checkpoints at bounded cadence; crash loops during queue/prep must not repeatedly refund elapsed time since last checkpoint. Absolute ceilings cap the damage; specify conservative charge (last checkpoint + bounded unknown interval) and cross-host clock ownership (service vs supervisor) per phase.
P2-6 Evidence truth label (W5.2 Phase B): supervisor attests argv/env/bound inputs/exit/stop, not that tests internally ran — candidate code can exit 0. Receipt "observed coverage" must say who observed it (supervisor vs runner-reported, the latter untrusted) so coverage is never stronger than the evidence class. Also define multi-check aggregation: obligation per check vs per plan, per-check attempt numbering, overall state when one check is indeterminate and others pass (must not round up; retry scope per check).
P2-7 Staging/bundle resource bounds: namespace quotas cover bundles; add staging-intent count/byte quota per owner/job and a bound on crashed-reader pin retention (generation fencing makes expiry safe; unproven stop must not pin forever into store-full for everyone). Prewarm churn (admit/cancel loops) should charge the preparation budget/fair queue visibly.

P3 FINDINGS
P3-1 Draft source pin f5c5922 vs assignment pin 2d1fafb: restate citations at adoption pin (verified substantively; server.mjs lines drifted slightly).
P3-2 candidate_lock tasks waste base prewarm; metrics should split prewarm usefulness by base_only vs candidate-lock outcomes (denominators already required; add this cut).
P3-3 Slice test files are large; keep per-slice oracles as named deciding observations (already good) and add broker egress cases (DNS rebinding, redirect chain, signed-URL replay) explicitly to slice 4 rather than implying them under mirror tests.

SIMPLICITY
Machinery (broker, adapters, staging intents, effect keys, outbox) is forced by the invariants; nothing decorative found. Server-derived idempotency and manager-as-oracle correctly remove client state and adapter proof burden. Separate linked leg is W4-imposed, not W5 excess; P2-1 intent record is the smallest bridge over it. Do not simplify away terminal/delivery/publication separation.

BUILD SLICES / TESTS
Slices 1-5 with named commands and deciding observations are sufficient to argue completeness without a live run: power-cut storage double, split-brain Stores, manager differential, archive/mount interleavings, fairness/store-full, legacy projection/rollback, cross-workstream recovery. Add only the P2 cases above (linked-leg crash, duplicate dispatch/stale fence, gate races, hash field matrix, budget checkpoint crash loop, broker egress).

VERDICT: SOUND
No P1 remains. Round-1 P1-1..P1-7 are each closed by a concrete mechanism, the partition argument covers crash/duplicate/lost-ack/concurrent/stale cases for any user/repo/harness/worker including poll-only, and seams with v3/W1/W2/W3/W4 agree. Fold P2-1..P2-7 into the build slices as specified; they are specification explicitness and bounds, not architecture changes.

