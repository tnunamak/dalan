# W6/W7 build plan: independent onboarding

Status: ordered design gates, not executed. Source is [the W6/W7 section of the target architecture](target-architecture-v3.md#w6w7-independent-setup-and-one-proved-human-request), composed at `33e6789b48023390cb58b825e012b853fc8a1a74`. Name one accountable implementer for each workstream-owned slice before code starts. Proposed new file names are marked **new**. Use pinned Node ≥24, isolated throwaway homes and Stores, deterministic fixture clocks and authenticated test doubles. No external traffic, real credentials, installed service change or actual user approval is needed. “Proof” below means the fixture establishes the stated invariant, not installed-host qualification. Mutation cases run on the same inert fixture and must fail on the intended assertion, not on setup or compilation. Initial bounds are design defaults: a qualified clock observation may differ by at most 30 seconds, and this is never expiry grace.

## 1. Tenant and scoped enrollment, main alone

**Owner:** W6 enrollment maintainer. **Files:** `src/w6-enrollment.mjs` and `scripts/w6-r3-tenant-enrollment.test.mjs` (**new**), existing `src/scopes.mjs` only if additive mode labeling is needed. Use a standalone deterministic enrollment-policy module and a fixture journal adapter. It must be testable and ship disabled on current main alone. No W1/W4 allocator or commit path, W2/3/5 PR #750 API, supervisor, public origin, provider dependency, protected composer, or legacy scope/alias rewrite in this slice. The adapter only binds current identity, role, tenant, target and inspected digest; it does not grant existing capabilities.

**Invariant:** Separate owner/home, supervisor/principal and pool identities cannot imply authority, report read, capacity or default substitution. Two owners in one fixture host remain separate. One exact invitation yields one equivalent pairing receipt; failed checks cannot modify policy or disclose another tenant's records. Expiry is strict and a clock fault cannot create authority.

**Command:** `node --test scripts/w6-r3-tenant-enrollment.test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `EnrollmentKeepsTenantsAndRolesSeparate` | Two isolated fixture owners and distinct authenticated roles. Foreign reads and public control fail; operator health/report-only does not produce policy/grant/dispatch; same-UID standalone remains labeled unisolated; duplicate shared pool is refused. |
| `EnrollmentBindsInspectedPlanAndNamedDefault` | Change only worker/default, role, recipient, digest or grant generation before commit. Stale approval has no effect; an asleep named worker results in typed wait/refusal bounded by the same deadline, never substitution. |
| `InvitationConsumesOnceAndSurvivesLostAck` | Authorized matching role accepts once. Duplicate, crash before commit and lost ACK recover the exact original only when committed. Unrelated tenant, expired reference and unauthorized role refuse uniformly without revealing state. |
| `InvitationClockBoundAndStrictExpiry` | With a virtual trusted clock, accepted observation just inside and refusal over the 30-second uncertainty bound; expiry minus one tick, at equality and after; restart/disagreement does not extend a deadline. |
| `RevocationCannotReviveFinishOrRecipient` | Isolated fixture reports before/after revoke; only the committed-before receipt stays owner-visible under independently valid policy; no stale access, successor, fabricated stop or unauthorized debit. Production W1/W4/W5 adapters depend on their separately accepted contracts. |

Required mutant failures: `OperatorCanReadTenantReport`, `TwoHomesBorrowOnePool`, `ApproveChangedPlan`, `RerouteSleepingDefault`, `AcceptForeignInvitation`, `AcceptFinishAfterRevoke`, `RevokedRequesterReadsResult`.

## 2. Origin proof and recipient qualification

**Owner:** W6 origin/service custody maintainer; W2 requester-return owner owns the later sender/receipt adapter. **Files:** `src/service.mjs`, `src/server.mjs`, `package.json`, `docs/service-setup.md`; `src/w6-origin-proof.mjs` and `scripts/w6-r3-origin-recipient-proof.test.mjs` (**new**). Depends on Slice 1 for current owner/host actor and exact-plan facts. The independent proof and origin state machine can land behind an off switch without PR #750. Wire W2 only after its one durable send/receipt ledger is accepted. No second retry system, new broad outbound probe, live connection, or provider route newly enabled by this slice.

**Invariant:** Owner mode has no provider requirement. One owner-approved public origin/generation can acquire at most one current externally observed proof with a bounded public response; that observation grants neither protected client access nor a report send. Qualified W2 transport uses the same vetted address and exact TLS and origin, preserving one original effect key even if delivery is uncertain.

**Command:** `node --test scripts/w6-r3-origin-recipient-proof.test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `OwnerInstallDoesNotImportProviderOrProbe` | Use a fixture loader that refuses optional provider imports; owner-mode install plan stays usable, and a fake transport records zero server-originated verification fetches. |
| `ChallengeServesOnceWithinLimits` | Fixture discloses only fixed approved public proof; duplicate/foreign/expired records refuse uniformly, both local role quota and independent global budget bound proof work. Lost transcript response cannot serve a second transcript; final valid proof consumes once and committed replay reads the original receipt. |
| `VerifierRotationNeedsNewProof` | Rotate, revoke or mark the test verifier suspected before serve and again between serve and final commit; fail closed without reviving retired verification, preserve old receipt state, and require current enrolled identity and separate proof. |
| `OriginClockBoundAndStrictExpiry` | Test qualified observation within/over skew, Store deadline equality, rollback and recovery of a previously committed receipt without extending its scope. |
| `OriginObservationDoesNotQualifyPrivateClient` | Origin proof alone, wrong generation or wrong observation cannot become protected-client authorization or a dispatch lane; check proof output is bounded and excludes all private connector data. |
| `RecipientBindingPreservesOneW2Effect` | Inert transport receipt asserts same vetted address and TLS/Host, no fallback/re-resolution; revoked binding, failed connection qualification, report-only receiver or uncertain original send does not gain a new effect key or alternate destination. This test operates on the receipt contract until W2 is separately accepted. |

Required mutant failures: `VerifierLearnsSecret`, `ForgedOriginProof`, `ProofReplayAcrossGeneration`, `ServeChallengeTwice`, `CommitRotatedVerifierProof`, `UnboundRecipientConnect`.

## 3. Managed cutover, restore and doctor

**Owner:** W6 install/restore custody maintainer; Store history contract remains owned by the existing Store maintainers. **Files:** `src/service.mjs`, `src/as-store.mjs`, `docs/service-setup.md`; `src/w6-cutover-journal.mjs` and `scripts/w6-r3-cutover-restore.test.mjs` (**new**). Use Slice 1 actor bound approvals and Slice 2 exact origin/recipient qualification on release change. Require explicitly supported local supervisor/storage; unsupported or unproved continuity is not managed readiness. Use only one active Store lineage. The W1/W2/W5 dependent receipt slots in this slice are inert fixture records until those contracts qualify. Do not open a live Store from plain doctor.

**Invariant:** No unowned config overwrite, dual writer, discarded committed authority, self-attested latest backup or recreated grant. Before the first newer authority/history commit, restore the exact predecessor only with affirmative no-new-commit proof; afterwards use forward recovery. A truthful read-only diagnostic does not itself register, claim or wake anything.

**Command:** `node --test scripts/w6-r3-cutover-restore.test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `CutoverRecoversOneWriterAtEachCrashCut` | Fake supervisor interruption before and after every journal point and first new authority/result/revocation commit. Restore held state with one writer; after the first newer commit never roll back lineage. Two setup actors with changed digest cannot both approve one generation. |
| `ManagedConfigAndTopologyFailClosed` | Unsupported shared/synced home or unknown supervisor refuses; owned fragment expected-value comparison protects hand edits, unrelated config and external proxy; uninstall does not revoke unrelated roles. |
| `MissingOrStaleWitnessIsArchiveOnly` | Remove or stale the independently held witness, mismatch generation/authority digest or omit possible later tail; even an otherwise valid encrypted snapshot stays isolated read-only. With exact independent latest checkpoint and old-writer fence, stage the identical owner-scoped lineage, subject to current requalification. Lost owner key gives typed new-home requirement, not restored authority. |
| `RestoreDoesNotExtendDeadlineOrResurrectRights` | Current witness but time disagreement or prior revoke keeps action held/refused, while exact already committed retained readback remains scoped. |
| `DoctorReadsImmutableProjectionWithoutEffects` | Fixture doctor reads only a versioned immutable scoped report; missing/stale fields stay unknown. No Store open/lock/write, provider call, probe, claim or token change. |

Required mutant failures: `ServeSharedHomeTwice`, `RestoreOldAuthority`, `RollbackPastNewCommit`, `TrustWitnessFromCandidateHome`, `DoctorWritesStore`.

## 4. Human composer and W7 first-job proof

**Owner:** W6 requester integration maintainer owns Dalan composer, pairing, key custody and verified issuer boundary; W4 admission maintainer owns the actual atomic permit-consume plus one typed commitment. **Files:** `src/server.mjs`, `docs/service-setup.md`, `src/w6-direct-intent.mjs`, `src/w6-requester-composer.mjs` and `scripts/w6-r3-direct-intent-w7.test.mjs` (**new** for the two W6 modules and test). Use Slices 1–3 and require W4's accepted commitment interface for execution, W1's exact pull/claim/slot, W5's exact authoritative finish and W2's original recovery. An initial fixture composition of those contracts is not qualification or permission to use a pending real adapter. Stock harnesses remain confirmation-required/manual until each trusted direct-input and local execution or return boundary is independently qualified. W3 publication is outside the starter sentence and remains separately approved.

**Invariant:** An authenticated human input via the qualified composer commits at most one scoped text-only job and preserves one original result. Model/inert inputs, unproved issuers, changed plan/party/generation, invalid time or changed spend must commit nothing. A report-only receiver or scheduled poll does not itself imply availability, automatic activation or actual use.

**Command:** `node --test scripts/w6-r3-direct-intent-w7.test.mjs`.

| Exact test | Deciding observations |
| --- | --- |
| `SameUidCannotIssueOrExport` | Inert same-UID model principal cannot perform either protected key export or issuer operation; fixture of a protector that cannot prove one of them downgrades to confirmation-required/manual and makes no job. The enrolled human composer peer may issue under its current auth only. |
| `DirectActBindsOneHumanTurnAndOneOperation` | Distinguish the same legitimate operation replay from two authenticated acts with identical words. Handled restart/lost reply returns same original on replay; different session/plan/default/scope/recipient/cost, forged or untrusted input cannot commit or debit. |
| `DirectActClockBoundAndStrictExpiry` | Test offset/uncertainty inside and above bound, just before/equal/after expiry, expiry under clock rollback, persisted operation replay and missing timestamps. No guard substitutes a client clock or extends lifetime. |
| `ConfirmationRequiresIndependentHumanAndExactPlan` | The fallback authenticates an independent reviewer and binds the exact inspected plan; approval, decline, timeout, absent actor, changed data and preflight scopes have separate dispositions. Confirmation-required is never reported as one-sentence W7 qualification. |
| `PollOnlyFirstJobUsesOriginalResult` | One direct human fixture event, one immutable W4 operation, W1 verified pull, exact worker-only proof/signature bound to epoch/result, authoritative W5 finish, original W2 receipt and simulated separate use. Include no endpoint, sleeping/default unavailable, quota hold, oversized/clarification, lost reply, restart and explicitly linked follow-up. Preserve no job or effect for inert scenarios. |

Required mutant failures: `ModelMintsDirectAct`, `SameUidMayInvokeProtectedIssuer`, `AcceptDirectActAfterExpiry`, `ConsumePermitTwice`, `ForgeUseFromQuotedText`. Later installed qualification needs separately authorized, preregistered and exact route proof (including manually operated routes). The design's future 30 positive/30 negative W7 cases are sampled live evidence, not a test or permission contained in this plan.
