# Worker-side delegation amendment

**Status: proposal for independent review.** The frozen v2 design was published in [6a67889]. The interaction amendment in [75902de] and the packet decisions it records also apply. This amendment changes only the worker-side decisions specified below. It adds no qualification credit.

A requester should see whether a job is waiting, held for assignment, claimed, or actually underway. A worker with room should be able to take the jobs it can start. A worker that becomes unreachable must lose the right to change the job after its claim expires, even if its process keeps running. These are separate guarantees.

## Baseline and gaps

The taxonomy numbers here refer to [Divan's twenty decisions][taxonomy]. The caller parity numbers in v2 are a separate list.

| Taxonomy decision and v2 parity | What v2 already decides | Cross-family evidence and remaining gap |
|---|---|---|
| D9 admission, placement and time. Caller D2, D12, D14 | v2 §3 qualifies capabilities, §6 reserves a broker lane for an eligible waiting caller, and §§6 and 8 separate queue forecasts from observed starts. | Temporal reserves a worker slot before polling. Celery can bound unacked work per consumer. Kueue reserves quota it controls before checks. A service quota can coexist with worker-local readiness. A broker hold does not measure headroom on an opaque provider. [Slots and visibility][slots] · [Pool contracts][pool] |
| D4 durability and lineage, D12 authority. Caller D6, D7, D11 | v2 §§3, 5, and 14 preserve durable work IDs, retry receipts, and epochs. A withdrawn or expired claim loses authority. | SQS and JetStream grant or redeliver from delivery time. Temporal separates pickup, heartbeat and attempt deadlines. Sidekiq recovers from lost process heartbeats without proving the exact instant execution ended. A verified current holder can renew, but a copied receipt cannot keep an attempt alive. [Fenced queues][fence] · [Timeouts][timeouts] · [Batch delivery][batch] |
| D8 delivery and wake, D17 hosting. Caller D3, D6, D12, D17 | v2 §§4–5 keep requester delivery versioned, with a durable inbox floor. §§9 and 12 put hosted activation outside Dalan and keep fleet nudges in operator tooling. | Many systems combine pull and wake hints. Successful webhook delivery, a provider turn and a first tool action are different observations. The host adapter can report a correlated turn receipt only if it actually sees one. [Push and pull][push] · [Hosted reconciliation][opaque] · [Reservation and execution][reservation] |
| D11 vendor reliability, D15 acceptance, D7 verification. Caller D7, D11, D13–15, D17 | v2 §§1.1 and 8 preserve typed refusals, known breaks, unknowns and per-kind results. §6 reports censored claim/start samples separately. | A downstream service reporting 429 can justify delaying requests to that service. A completion, silence or generic inability to run supplies no estimate of unused provider slots. Latency-based concurrency controllers need attributable, comparable samples and control of the measured traffic. [Ramp and retries][ramp] · [Adaptive concurrency][adaptive] · [Outcomes and uptake][synthesis] |
| D0 task, D1 context, D2 actions, D3 integration, D19 data flow. Caller D1, D8–11, D16 | v2 §§3 and 7 keep pushed input, manifest, scope, proof and publication distinct. §14 records where older prose disagrees with the packet on publication and authority. | A wake, batch, cache hit or retry must not broaden repo, current-claim, manifest or publication authority. Continue the existing bundle, manifest, secret exclusion and blocked-row fixes under their own contracts. A queue amendment has no reason to change transfer formats or write privileges. [Durable recovery][durable] · [Taxonomy][taxonomy] |
| D5 steering, D6 graphs, D10 cost, D13 onboarding, D14 approval, D16 attention, D18 portability | v2 §§1, 3–5, 12 and 14 define these independently of offer width. | Retain native steering, approval, provider billing ownership, owner acceptance, and adapter qualification rules. Separate actual accepted outcomes from claims and finishes. Queue placement adds no graph, credential exchange, or provider dependency. [Taxonomy][taxonomy] · [Original decision register][prior-register] |

Operational evidence motivates the questions without sizing the answer. One earlier observed cohort had 49 poll replies with 9–12 eligible jobs and five free broker lanes but zero recommended claims because the installed hint limited that worker to three. That hint was removed. A separate interval included a successful list response offering eligible work with no ensuing claim call. Successful wake requests established receipt at the event endpoint. The request trace had no provider scheduler observation. A prior stale-head incident also showed why raw backlog must not stand in for eligible work. These are distinct causes. None calibrates a provider capacity model.

## Decision register

| Decision and goal | Existing contract and alternatives | Proposed disposition and falsifier |
|---|---|---|
| **D9 · Match worker demand to eligible work.** Use available capacity while preserving normal/background ordering. | v2 §§3 and 6 keep capability filtering and broker reservation. The §6.1 draft makes a configured per-worker ceiling the scheduler's estimate. Alternatives include fixed prefetch, a central controller that owns the executor, and an executor declaring only the work it is prepared to start. | **Keep** broker eligibility, queue order and atomic admission. **Change** the §6.1 proposal to let a capable executor allocate local slots before pulling. A batch grant is bounded by declared demand, eligible work and independently enforced service quotas. Zero is explicit; absence uses the route's existing contract. A lost response reuses the same acquisition identity and local slot allocation. Use one local allocator across host pollers and reconcile the existing acquisition before making new demand for an ambiguous slot. **Falsifier:** two pollers, one local slot and duplicate/lost responses produce at most one usable grant. Four declared slots with four eligible jobs should be offered four when broker room permits. A blocked head does not hide the eligible next row. [Slots and visibility][slots] · [Pool contracts][pool] · [Consumer credit and replay][credit] |
| **D9/D7 · Report the actual phase.** Make live admission useful to a caller. | Original §6 and parity row 2 use legacy `start: now` for a reservation plus a live subscription. §6 also defines start as the first substantive event. A subscription, claim and first action can diverge. | **Change** requester presentation to “reserved until …”, “claimed” and “started” when each fact is known. Preserve existing legacy wire meanings. An expired hold goes back to queued. Reuse the existing exact-attempt first action evidence, and keep bridge-generated notes and heartbeat from populating it. **Falsifier:** a reserved-but-unpolled request, a heartbeat-only claim and a substantive action each yield distinct receipts. Duplicated or late first-action events cannot rewrite the first start. [Reservation and execution][reservation] · [Hosted reconciliation][opaque] |
| **D4/D12 · Keep claim liveness separate from run duration.** Recover silently lost claims without reviving an older epoch. | v2 §14 already fences fresh grants and distinguishes physical execution from work authority. §6.1 conflates a configured lease with activity. Alternatives include process-bound leases, renewable attempt leases, and a single fixed timeout. | **Keep** currently qualified legacy leases and shipped current-holder renewal. **Test** optional idle renewal plus an independently bounded attempt on adapters that can demonstrate heartbeat cadence. Valid activity and explicit heartbeat may renew only the live claim up to its absolute authority limit. Job validity and physical stop are separate. Require current worker, claim, subject and route authority for replay and effects. **Falsifier:** expiry, withdrawal or takeover prevents an older attempt from renewing, completing or publishing. A heartbeat cannot extend the absolute cap. Restart preserves the same deadlines and late writes stay fenced. Pick timeout values from a measured active-route heartbeat distribution. [Timeouts][timeouts] · [Fenced queues][fence] |
| **D11 · Attribute pressure before adjusting demand.** Avoid stranding good work behind a guessed ceiling. | v2 can display a known break and pass an actual provider refusal. Fixed operator ceilings and the later completion-based ramp are alternatives. An opaque host's own available slots and unrelated workload remain unobserved. | **Keep** its existing explicit pull or batch request as intent. When a client omits demand, preserve its negotiated legacy route exactly. A new route with only a named-claim operation can request one job at a time and repeat the operation. Call this a protocol limit. Leave host headroom unknown. **Test** opt-in adapter pacing only on attributable capacity feedback at the affected resource, using bounded and expiring scope. Replay uses the same attempt once. Skip unknowns, a hard deadline, access or tool failures, and silence. No bridge-owned per-worker width. **Falsifier:** on comparable, demand-saturated attempts, a proposed adapter policy increases substantive starts per ready minute without increasing expired unstarted grants, attributed refusals or p90 start wait. It must recover after the signal expires. Independently replay an unrelated 429, idle queue and a healthy host outside the cohort. If a cohort is too sparse or lacks the right signal, retain the compatibility default. [Adaptive concurrency][adaptive] · [Ramp and retries][ramp] |
| **D8/D17 · Wake as a hint to pull.** Preserve one owner of each delivery. | v2 §§4–5 and 12 already distinguish delivery and operator tooling. A bridge-initiated browser message would put account control and policy in the bridge. | **Keep** the host-owned activation route and durable polling/inbox floor. A verified blocked or expired row contributes no ready offer or new-work wake; an existing actionable claim or result notification has its own predicate. Coalesce hints against durable state. Report offer and claim observations separately and make the gap visible to the operator. **Falsifier:** a two-hundred response with no worker poll leaves the job queued; a queued blocked-only store reopened after a crash emits no new-work wake; one newly eligible item can wake and be claimed. [Push and pull][push] · [Hosted reconciliation][opaque] |
| **D1/D19/D3 · Preserve input and publication authority.** Deliver the same approved inputs through retries and release controlled effects once. | Original v2 §7 and the §14 packet decisions separate sealed source, exact grants and owner-side publishing. One implementation can cache immutable bytes; another can generate them repeatedly. A presented manifest is evidence of served bytes and does not show that a worker used them. | **Keep** the shipped transfer behavior and its authority boundaries. Known secret exclusions, approved scope and current epoch apply to every page and later controlled effect. Leave changing published access rules out of this amendment. **Falsifier:** page one followed by revoked access returns no further bytes; another authorized epoch can finish a verified read without allowing the old epoch to finish or publish. A lost receipt reconciles the existing effect before any retry. [Durable recovery][durable] · [Fenced queues][fence] |

## Reconcile the original decisions

- **§1.1 row 2 and §6.** Change the caller wording for the same durable reservation. Keep the priority rules, queue fallback, delay policy, and censored estimates. A full wire rename or new lifecycle event store would change §3 without a demonstrated need.
- **§§3 and 14.** A live lease controls the right to perform effects through the service. A host may keep running after expiry. Keep the original authorization checks, successor relationships, exact retry and uncertain-delivery rules. Negotiating independent clocks needs exact adapter qualification before any advertisement. An older service that cannot enforce a negotiated ceiling must wait for those attempts to settle before a downgrade.
- **§§4, 5, 9 and 12.** Recent provider activation gaps belong in diagnostics and existing adapter qualification. A wake can be a useful signal even when it yields no provider turn. Operator recovery and demand generation stay outside core. Adoption must not assume the native route wakes when its adapter is unqualified.
- **§7 and §14's publication ruling.** The bundle is delivery of approved bytes. The manifest and a current grant are distinct. Use the existing separate publication authority after delivery. Full-feature delegation and secret exclusion stay governed by §7.
- **Historical §6.1.** Retain shipped fixes for lease touch, pinned bundle delivery and eligible-queue filtering. Replace the proposal's configured capacity estimator with explicit demand where available and a compatibility path where it is absent. No new worker-name rule or adaptive constant follows from the evidence. PR 466 already implemented an earlier experiment. Its package was published before the design pause. The next release must either exclude those behaviors or qualify the exact revised semantics. Package publication is no evidence of worker adoption.

## Admission order and retry

A worker-local slot is permission from the executor to ask for work.
A requester hold is a service reservation for one eligible normal-priority
queue head. It requires a live subscription, lasts at most 15 seconds and
belongs to that work and route. A grant is the claim recorded by Dalan that
authorizes a worker to act. Display a hold that expires before the caller sees
it as queued. A local slot does not consume service capacity by itself.

At each service quota, **live grants plus unconsumed live requester holds
must fit within that quota**. Use the same atomic accounting for a batch,
single claim, hold and successor transfer. Claiming the held job converts its
own hold into one grant. Other work cannot use the hold. Expiry releases that
hold once. Work without a hold can use unreserved capacity in normal queue
order, after relationship and capability checks.

A qualified same-holder successor may reuse its predecessor's lane in an
atomic handoff. The transaction fences the old authority and records a fresh,
eligible grant within the same quota. It requires worker demand. Without that
transfer, the successor follows the ordinary queue and no-wait continuity stays
unqualified. Section 14(a) still controls correction: preserve the exact
successor link, distinguish explicit withdrawal from detach, and fence old
material effects and requester acceptance. Ordinary finish-next is a separate
operation. [Pool contracts][pool] · [Reservation and execution][reservation]
· [Consumer credit and replay][credit]

| Demand at the pull | Offer and grant | Effect on reservation and wake |
|---|---|---|
| Field absent | Preserve the route's current list and claim behavior. Explicit legacy batch requests still express demand. A single named operation can be repeated as room becomes available. | A list is informational. Existing requester holds expire under §6. |
| Explicit zero | Report ready and blocked state accurately with zero offered grants for this poll. A claim needs fresh positive demand or a still-valid exact replay. | Makes no hold and does not cancel an existing one. The sample is local to the poll, so it cannot permanently suppress a later eligible-work wake. |
| Positive demand | Offer at most demand, eligible work, and service room. Recheck all three on grant. Partial grants settle individually. | Returned items are offers until claimed. Existing holds can be consumed only by their own work and route. |

A batch acquisition is keyed to the authenticated worker and subject on its
qualified route. Store the immutable demand and local slot order. Each slot in
the returned batch has a final disposition, either a specific grant with its
original deadline or no grant. Keep any in-progress slots unresolved. Only
one transaction may close the plan. It records all dispositions, including an
empty batch, before replying and prevents any further grants under that plan.
After any grant has committed, another invocation with the same key may
reconcile or help close the plan once its in-flight admissions settle. It
cannot open a new admission or replace a slot's disposition. An in-progress
plan before its first grant can finish only its original selected IDs.

A retry with changed parameters is a conflict. Replay a closed plan with its
original slot-to-grant association and report which grants have ended.
Replaying an ended grant gives no authority. Keep the keyed decision for at
least the later of the supported retry window and the last possible live grant.
Outside that window require reconciliation and a fresh acquisition identity.
Release unused local slots only after their definitive no-grant disposition,
and release the granted ones once on completion, withdrawal or expiry. A lost
response or uncertain crash leaves unresolved slots unavailable for new demand.
No plan can commit another grant after reporting a slot as ungranted.

| Cut | Required observation |
|---|---|
| Lost partial reply and concurrent retry | Four slots, two original grants. The closed plan returns the original grant IDs and deadlines and two explicit no-grant dispositions. New demand may use just those two released slots. No old operation can fill them. A finalized zero-grant plan stays zero when service room returns. Changed demand conflicts. Expiry replay stays ended. |
| Contention with a requester hold | One service lane and competing workers. An unrelated pull acquires nothing while the hold is live. The held job converts the hold with one charge. In a separate expiry cut, release the hold once, then grant at most one claimant. Check quota accounting after every transition. |
| Contention with a successor transfer | One service lane, a predecessor and its eligible linked successor, plus an unrelated pull. Atomic reuse keeps one live writer and fences the predecessor before the successor acts. If reuse is unsupported, queue the successor and report no continuity guarantee. Test a late predecessor effect and owner acceptance after withdrawal. Check quota accounting after every transition. |
| Compatibility and zero | Pin the pre-experiment 0.9.7 semantics. With four eligible jobs and four usable service lanes, repeat four valid named claims and separately request four in a qualified explicit batch. Both paths can take all four under the same service policy. An absent list field preserves the negotiated catalog; explicit zero offers zero on that poll. Provider headroom remains unknown after ready offers, successful wake receipts, silence, or a generic failure. |

## Clocks and evidence

| Fact | Clock and boundary |
|---|---|
| Queue eligibility and requester hold | Dalan's authoritative time at admission. Queue validity and the §6 reservation limit keep their own anchors. |
| Claim idle lease and attempt ceiling | Dalan records the grant and anchors any negotiated attempt ceiling there. Authorized activity is checked against Dalan's time inside the claim transition. A heartbeat uses its arrival at the authority, never a worker timestamp. The earlier effective idle deadline or attempt ceiling fences the next activity. |
| Heartbeat cadence | A qualified adapter uses elapsed monotonic time to schedule a heartbeat while it can actually run. A repeated acquisition, heartbeat operation or delayed receipt proves at most the original accepted action. |
| First substantive action | Dalan timestamps the first accepted workspace action or explicitly typed substantive progress for each live epoch. The requester forecast uses the first observed start of the work across epochs. Duplicated or old-epoch events cannot rewrite either fact. Listing, successful notification, brief delivery, a generic note or heartbeat leaves start unset. |
| Provider session or break | Accept a source-labeled provider observation only at its stated account, route and time boundary. Missing provider time stays unknown. |

An activity that reaches the transaction after expiry or a new epoch cannot
renew or complete the old attempt. Persist the original absolute deadline and
last accepted activity so restart cannot re-anchor them. An adapter that
cannot preserve authority through a bad service clock or downgrade must leave
timed leases unqualified. The conformance cut includes a simulated backwards
clock on restart and verifies that known expired authority stays expired.
Test a skewed worker clock, a repeated heartbeat receipt, and both orderings of
activity versus expiry/takeover. Race a stale-holder renew, finish and controlled publication with the superseding grant and assert refusal at each actual effect boundary. Report idle expiry apart from run deadline and
pre-start lapse. [Fenced queues][fence] · [Timeouts][timeouts]

## What would justify adaptive pacing

An admissible signal names the affected resource and issuer. For example, a
provider can report an account- and model-scoped limit without asserting the
same limit for the forge or bridge. A worker-reported error retains that
provenance. Shared-account signals affect only the matching scope; route
adapters without verified shared identity cannot infer it. Retry delays expire
as stated. Pressure caused by a forge or another upstream follows that tool's
retry policy. Silence and unknowns never create a provider break.

Fix the observation window, lane split, resource cohort and outcome rule before
a comparison. The denominator is service time with eligible backlog and a
usable service lane, measured independently of worker demand, and segmentation
includes the legacy route. Keep expired-unclaimed, cancelled-unclaimed and
claimed-without-observed-start samples visible. Apply §6's insufficient-history
rule. Compare a current rate limit at the matched resource with an unrelated 429, the same signal after expiry, and two workers sharing a confirmed limit. Include an idle interval and censored start. At scope expiry, a formerly constrained eligible worker can request new work under the ordinary policy. Success requires more observed starts
without worse expiry, refusal or p90 wait in the matched cohort. Sparse or
unattributable records leave the baseline in place. [Adaptive concurrency][adaptive]
· [Ramp and retries][ramp]

Each new behavior needs its own worker route, adapter version, authority
binding and negative controls in the compatibility record. A declaration
alone supplies no qualification credit. The §5 receipt and reconcile-before-
retry rules remain in force for wakes. The offer-without-claim diagnostic gives
operators a boundary to investigate. Recovery of an opaque provider session
belongs to the provider or operator tooling under §12.

## Research coverage

The survey screened all tracked entries at the cited personal snapshot:
13 queue systems, 57 remote delegation, 7 agent capacity and 98 agent
harness entries. Seven Divan queries covered capacity, leases, wake, congestion
and admission across the personal and team corpora. Relevant neighboring
studies added pool quotas, claim fencing, and attribution. Two new comparative
studies cover the gaps in credit replay and adaptive signals. The corpus
supports the boundaries and failure cuts. It establishes neither a universal
heartbeat ratio nor a numeric estimator for opaque hosted workers.

## Sources

[6a67889]: https://github.com/tnunamak/dalan/blob/6a67889/docs/design/target-architecture-v2.md
[75902de]: https://github.com/tnunamak/dalan/blob/75902de/docs/design/target-architecture-v2.md
[taxonomy]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/remote-agent-delegation/taxonomy-v2-remote-coding-delegation-is-a-six-stage-lifecycle-with-twenty-dimensions-each-owning-one-design-decision.md
[prior-register]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/remote-agent-delegation/PLAN.md
[synthesis]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/remote-agent-delegation/synthesis-remote-coding-delegation-should-first-stop-unconsumed-supply-and-preventable-admission-failures-then-add-owner-side-integration-before-widening-what-workers-can-do.md
[slots]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/queue-consumers-bound-unacked-work-by-prefetch-or-slots-and-set-lease-timers-from-max-job-time-with-heartbeats-at-one-third-or-less-of-the-detection-timeout.md
[fence]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/replicated-queues-need-fenced-claims-and-explicit-recovery-under-partition.md
[timeouts]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/distributed-systems/bounding-a-hung-job-uses-heartbeat-plus-wall-clock-timeout-a-startup-reaper-and-fencing-tokens.md
[push]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/agent-job-delivery-push-vs-pull-and-what-mcp-lets-a-server-push.md
[opaque]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/agent-harnesses/agent-fleets-need-level-reconciliation-and-policy-boundaries-around-opaque-workers.md
[reservation]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/a-reservation-permission-to-execute-and-evidence-of-execution-are-three-different-facts-so-a-lending-app-should-take-the-human-yes-before-the-execution-lease.md
[batch]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/no-surveyed-queue-or-scheduler-documents-a-primitive-combining-batch-receipt-per-helper-start-confirmation-and-return-of-unstarted-work-because-every-lease-clock-runs-from-delivery-not-from-start.md
[ramp]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/queue-rate-ramp-up-ramp-down-keeps-request-retry-separate-from-scheduler-continuation.md
[durable]: https://github.com/tnunamak/divan-personal/blob/8a864a7bbcc928ce2af10047d087a7fa7e03c0db/queue-systems/durable-worker-protocols-separate-recovery-validation-and-acceptance.md
[pool]: https://github.com/vana-com/vana-knowledge-base/blob/55380b70e1422819c4aa8d0dbc6646ca26adaf8d/research/queue-systems/remote-worker-pools-need-separate-contracts-for-admission-execution-capacity-and.md
[adaptive]: https://github.com/tnunamak/divan-personal/blob/e76d2f263f21dd1867113e2991fb4b625b092966/queue-systems/adaptive-concurrency-needs-attributable-load-samples-and-control-of-the-measured.md
[credit]: https://github.com/tnunamak/divan-personal/blob/f55bc1f8af70d517823dd17c0bfd786888b0a9ac/queue-systems/consumer-credits-limit-delivery-while-acquisition-replay-and-execution-slots-req.md
