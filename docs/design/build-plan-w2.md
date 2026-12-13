# W2 build plan: recover the original job, then qualify automatic return

Implementation sequence for [W2](target-architecture-v3.md#w2-amendment-return-the-result-to-the-asker-without-depending-on-their-turn), adopted after the [SOUND review](drafts/w2-r2-review-muse.md) at `55714017db7181f31fcc5dc4b1f80f788f61e622`. Below, **add** marks a proposed new file; named tests are release gates, not checks run during adoption.

Use the real isolated Store, a fixed fake clock, a disposable protected artifact directory, injected storage/commit fault cuts, synthetic principals, and inert host/transport doubles. Never use real host, network, callback, provider, credential, model, or billing. Tripwires enforce the boundary. Test mutations apply only to controlled fixtures or disposable copies, not a production switch. Record exact positive and mutant results. Require a test receipt for each review P2, or explicit owner-approved versioned deferral with the affected claim/route disabled.

## 1. Durable inbox-only return on current main

**No sibling dependencies.** Extend main's existing submit/replay, finish/cancel Store transaction, authenticated original-work recovery, durable waiter/inbox and owner event page. Use local supported artifacts and current approved recovery scopes. Do not depend on W1/W3/W4/W5/W6 draft APIs, provider artifact service, permit, host capability, new tool catalog, signed webhook or destination change. Existing legacy delivery state stays intact; a new recovery row cannot arm a host. If the required artifact horizon is unsupported, refuse it or require explicit consent to the stated weaker horizon before submit. Slice 1 is independently buildable and shippable while other slices remain off.

**Files:** `src/store.mjs`, `src/server.mjs`, `src/durable-waiters.mjs`; add `src/w2-return-journal.mjs`, `src/w2-artifact-retention.mjs`, `scripts/w2-return-journal-test.mjs`. Use the existing Store migration boundary, not another database.

**Invariant:** exact submission replay returns one job/revision, terminal result and recovery event commit together, and a promised artifact points only to the exact, durable bytes with an explicit byte horizon. Neither retained metadata nor old route state may masquerade as bytes or a new dispatch.

**Run:** `node --test scripts/w2-return-journal-test.mjs`.
- `exact terminal result survives artifact and journal crash cuts`: cut before/after staging, file sync, immutable rename/directory sync, terminal+event commit and response; reopen and replay. Assert no ready committed reference to missing bytes, exactly one result/event, both finish/cancel orders, and no state on unauthorized submit. GC removes expired orphan only, never a still-staged or committed reference, including concurrent reference acquisition.
- `artifact horizon is verified as bytes, not metadata`: promised exact bytes at terminal+30d−1, typed expiry at +30d, shorter explicitly accepted horizon while metadata survives, hard-minimum refusal, and immediate revocation/erasure exception.
- `closed requester recovers without arming a second delivery`: recover after context/process loss; typed owner snapshot/gap, foreign owner denied, callback/host/setup tripwires untouched, existing T3 effect unchanged.
- Negative mutants: `SplitOutboxCommit`, `SealBeforeArtifactDurable`, `CollectCommittedBlob`, `MetadataPretendsArtifact`, `BlindRetrySubmit`, `RecoveryArmsLegacyDispatch`. P2-3/P2-8 and P2-7 first guard.

## 2. Noncompeting cursor, parked clarification and answer disposition

**Files:** `src/store.mjs`, `src/server.mjs`, `src/durable-waiters.mjs`, `src/w2-return-journal.mjs`; add `src/w2-inbox-question.mjs`, `scripts/w2-inbox-question-test.mjs`. Enable parked execution only once W1/W4 interfaces are ready. Cursor and inbox can ship separately.

**Invariant:** no cursor/view acknowledges another binding's actions. Park ends old authority at its original bound and preserves eligible questions/answers, never frees an unproved W1 charge or creates a new epoch. Answer receipt remains distinct from final job disposition.

**Run:** `node --test scripts/w2-inbox-question-test.mjs`.
- `two installations advance independent owner recovery positions`: interleave two owners, two installations/harnesses, filtered/empty pages, page-boundary append and read-only owner display; uncommittable Store cut preserves cursor, poison does not stall other work.
- `park surrenders old authority but cannot free unverifiable capacity`: inert W1 pending bound before question TTL; old token denied, charge held, no successor, in-time answer journaled and W4 deadline yields the scoped `blocked:input_ready_deadline` reason. Later safe release frees W1 charge, not terminal work. Compare verified early release, fresh authorized epoch and exactly-once input.
- `answer and work deadline have two honest terminal orders`: answer-first => accepted input remains and deadline/irreversible ineligibility gives typed no-successor; deadline-first => stale with zero late-body retention. Include revoke, cancel, supersession, duplicate-conflicting answers, human-only question and third-clarification cap across epochs.
- Negative mutants: `GlobalCursorAck`, `ParkBlocksCursor`, `ParkFreesUnknownSlot`, `ReviveOldEpoch`, `DropAcceptedAnswer`, `UnlimitedClarifications`. P2-1/P2-4/P3-4.

## 3. One permit, native arbitration and finite attention/cost

**Files:** `src/store.mjs`, `src/server.mjs`, `src/mcp-tasks.mjs`, `src/w2-return-journal.mjs`; add `src/w2-effect-permit.mjs`, `scripts/w2-effect-fence-test.mjs`. Keep automatic routes off until exact host evidence can honor the fence.

**Invariant:** at most one qualified host acceptance per occurrence. Opaque native following is exclusive; reading a result cannot arm a competing route. Only a current authenticated exact binding can obtain a permit, and host acceptance queues only reference/digest, not bytes. Time and costs are separately bounded for continuation and attention.

**Run:** `node --test scripts/w2-effect-fence-test.mjs`.
- `native and receiver contenders share one qualified permit`: race; deny stale/wrong native credential, incarnation, exact session/stop generation or actor. Opaque native delayed/followed cannot gain alternate route on timeout; unknown cannot auto-reroute. Assert both orders for revoke/stop versus accept.
- `accepted turn rechecks live reference at actual start`: inspect queued body exactly; supersede/cancel/revoke after accept and before start; only an authorized typed no-bytes disposition or generic denial, not old result or actionable prompt; unchanged case reads exact bytes inside the started turn.
- `continuation and attention budgets are independently finite`: zero defaults and every cap boundary, simultaneous roots/cost uncertainty without refund, 15-minute expiry then a 20-minute sleeping receiver uses inbox only. Fixed owner timezone fixtures for both fall-back folds, skipped spring-forward interval and fresh/missing/expired/wrong-owner presence.
- Negative mutants: `UnfencedNativeAuto`, `AllowRerouteOnTimeout`, `TrustForeignNativePermit`, `InlineQueuedPayload`, `AuthorizeCachedPermit`, `ResetRootBudget`, `AttentionBuysContinuation`, `LateContactResetsWindow`. P2-2/P2-6/P3-1/P3-2/P3-3/P3-5.

## 4. One signed owner envelope and receipt readback

**Files:** `src/destinations/index.mjs`, `src/owner-attention.mjs`, `src/w2-return-journal.mjs`, `src/w2-effect-permit.mjs`, `docs/api/owner-wake-v1.asyncapi.json`; add `src/w2-owner-receipt.mjs`, `scripts/w2-owner-receipt-test.mjs`. Use W6 registration/verified egress and existing ledger projection; no second outbox or worker payload channel.

**Invariant:** stable effect key and digest across attempts, signed direction/role/audience and genuine stage separation, bounded signatures and query freshness, current receiver incarnation. Catch-up remains independent of optional callback.

**Run:** `node --test scripts/w2-owner-receipt-test.mjs`.
- `signed readback cannot promote a foreign or weaker stage`: fake keys and recipient, cut before/after send, receiver storage, host acceptance and ACK record; lost ACK reconciles exact accepted effect. Deny wrong direction/key class, audience/body, replay nonce, stale query, old generation, changed endpoint/redirect and de-pair. Receiver storage is not a host accept or run. An unqueryable/ambiguous route stays unknown with no resend or destination fallback.
- `restored receiver cannot acknowledge or reserve after successor pairing`: old checkpoint and credential, new active incarnation, exact current snapshot and occurrence continuity, no duplicate acceptance, no permit from stale restore.
- `start-time fetch refuses stale and corrupted references without leaking bytes`: grant/causality change or digest/size failure after queue/accept; assert zero body; poison parked, unrelated job proceeds, worker signal contains no owner return data.
- Negative mutants: `RetryOnUncertain`, `PromoteTransportAck`, `AcceptQueryFromWrongAudience`, `OldCloneCanAck`, `AllowUnverifiedPayload`, `WorkerAvailabilityCarriesOwnerEvent`. P2-2/P2-5/P2-6.

## 5. Legacy migration, requester projections and finite model

**Files:** `src/mcp-tasks.mjs`, `src/a2a-requester.mjs`, `src/destinations/t3.mjs`, `src/owner-attention.mjs`, `src/w2-return-journal.mjs`, `src/w2-owner-receipt.mjs`, `spec/tla/Commitment.tla`, `spec/tla/check-commitment.py`; add `scripts/w2-requester-projection-test.mjs`.

**Invariant:** migration/poll/readback preserve exact historical keys and scopes; unknown legacy effects cannot be reissued; W1 may reuse proved released local credit after durable W2 terminal commit independently of external delivery ACK.

**Run:** `node --test scripts/w2-requester-projection-test.mjs`. For the finite model set `EVERYSTATE_BIN` to the pre-staged verified offline checker and `W2_RECEIPTS_DIR` to an empty disposable directory, then run `python3 spec/tla/check-commitment.py "$EVERYSTATE_BIN" --receipts "$W2_RECEIPTS_DIR"`. Do not download anything during verification.
- `pending T3 return and unresolved owner attention survive cutover without reissue`: populate existing schema with lost ACK sends, map original exact keys, project same result from new journal, cut before/after mapping and restart; preserve old authority/readback, no substitute action and no invented delivery from logs.
- `native projections and poll-only worker keep the same recoverable work`: inert Claude/Headless/Codex/T3/A2A/plain requester fixtures, open/busy/idle/exited/gone, lost context, another machine, large result and no installed adapter. W1 safe-release vs older unresolved effect; W4 finite authority and current disclosure; use witness distinct from fetch.
- Model two owners/installs, two incarnations/worker epochs, opaque native and permit-capable modes, one result/effect, one answer, reduced budgets, legacy pending key, digest/ref/byte visibility, query/delivery stages, retention/deadline and crash cuts. Required modeled safety mutants have counterexamples; genuine liveness under a silent host is not assumed. Additional mutants: `GiveLegacyEffectNewKey`, `DropUnresolvedLegacyAttention`, `AckBlocksReleasedWorker`. P2-7/P3-6.

## 6. Qualification reporting; live proof stays separate

**Files:** `src/w2-owner-receipt.mjs`, W6 doctor boundary; add `src/w2-route-qualification.mjs` and `scripts/w2-route-qualification-test.mjs`. Do not add a second configuration writer.

**Invariant:** actual installed version/actor/route and exact observation stage stay separate from portable recovery and offline fixture behavior. Drift or lost qualification disables stronger claims, not owner recovery.

**Run:** `node --test scripts/w2-route-qualification-test.mjs`. Test `doctor separates recoverable record from actual turn and use`: no host, different version, key expired, clock/policy unknown, asleep after 20 min, lost machine, unqualified same-user boundary and correctly missing independent host turn receipt. Negative mutants `OfflineFixtureQualifiesLive` and `VersionDriftKeepsPermit`. Live host evidence belongs to v3 T14 after separate authorization.

## SOUND-review witness index

| Finding(s) | Required build evidence |
| --- | --- |
| P2-1 / P2-4 | Slice 2 charged fence and answer/deadline order. |
| P2-2 | Slice 3 no-inline queued body and slice 4 actual start-time fetch. |
| P2-3 / P2-8 | Slice 1 actual artifact bytes and sync/terminal/GC cuts. |
| P2-5 / P2-6 | Slice 3 native actor; slice 4 clone, signed query directions and proof stage. |
| P2-7 | Slice 1 no reroute and slice 5 preserving old delivery/attention effects. |
| P3-1 / P3-2 | Slice 3 finite effect window and refused time-only reroute; slice 6 route proof. |
| P3-3 / P3-4 / P3-5 | Slices 2–3 separate caps, timezone/DST and authenticated presence. |
| P3-6 | All named mutants, finite model and explicit owner-approved deferral as disabled claim only. |
