--------------------------- MODULE Commitment ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Scenario, Fault, LaneLimit
VARIABLE s

Jobs == {1, 2}
Operations == {"A", "B"}  \* Two pollers share one service quota.
Era == {"2024-11-05", "2025-11-25", "2026-07-28"}
Phases == {"queued", "active", "revoked", "finished"}
Epochs == {1, 2}
NoJobs == [a \in Operations |-> {}]
SlotKinds == {"unplanned", "granted", "withdrawn", "taken", "capacity", "no-grant"}
GrantIds == {<<a,j>> : a \in Operations, j \in Jobs}
Outcome(kind) == [kind |-> kind, grantId |-> <<>>, deadline |-> 0]
GrantReceipt(a,j) == [kind |-> "granted", grantId |-> <<a,j>>, deadline |-> j]
EmptySlots == [j \in Jobs |-> Outcome("unplanned")]
NoOutcomes == [a \in Operations |-> EmptySlots]
SlotMap == [Jobs -> [kind : SlotKinds, grantId : GrantIds \cup {<<>>}, deadline : 0..3]]

Init ==
  \E e \in (IF Scenario = "transport" THEN Era ELSE {"2024-11-05"}):
    s = [submits |-> 0, originalSubmit |-> "idle", submitReply |-> "attached", submitEvidence |-> "none",
         offered |-> Jobs, withdrawn |-> {}, claimObservedByWithdraw |-> {},
         plans |-> NoJobs, planned |-> {},
         preflight |-> NoJobs, grants |-> NoJobs, live |-> NoJobs, ended |-> NoJobs,
         closed |-> {}, sealed |-> NoOutcomes, lostAcqReply |-> {},
         replayed |-> {}, replay |-> NoOutcomes, replayCrossedConnection |-> FALSE,
         phase |-> "queued", epoch |-> 0, started |-> {},
         workerWire |-> "attached", awaiting |-> FALSE, stopRequest |-> 0,
         began |-> {}, effects |-> {}, external |-> {}, effectAtRevocation |-> {},
         lostEffectReply |-> FALSE, replayedEffect |-> 0,
         badEffect |-> FALSE, claimedStopped |-> FALSE,
         firstReport |-> 0, report |-> 0, auditedLate |-> {}, unauthorizedReport |-> FALSE,
         era |-> e, disconnect |-> FALSE, explicitCancel |-> FALSE, requestCancelled |-> FALSE,
         transportChangedJob |-> FALSE, peerTakesLane |-> FALSE, resultRead |-> FALSE]

TypeOK ==
  /\ s.submits \in 0..2
  /\ s.originalSubmit \in {"idle", "pending", "settled", "aborted"}
  /\ s.submitReply \in {"attached", "lost", "reconciled"}
  /\ s.submitEvidence \in {"none", "original", "unresolved"}
  /\ s.offered \in SUBSET Jobs
  /\ s.withdrawn \in SUBSET Jobs
  /\ s.claimObservedByWithdraw \in SUBSET Jobs
  /\ s.plans \in [Operations -> SUBSET Jobs]
  /\ s.planned \in SUBSET Operations
  /\ s.preflight \in [Operations -> SUBSET Jobs]
  /\ s.grants \in [Operations -> SUBSET Jobs]
  /\ s.live \in [Operations -> SUBSET Jobs]
  /\ s.ended \in [Operations -> SUBSET Jobs]
  /\ s.closed \in SUBSET Operations
  /\ s.sealed \in [Operations -> SlotMap]
  /\ s.lostAcqReply \in SUBSET Operations
  /\ s.replayed \in SUBSET Operations
  /\ s.replay \in [Operations -> SlotMap]
  /\ s.replayCrossedConnection \in BOOLEAN
  /\ s.phase \in Phases
  /\ s.epoch \in 0..2
  /\ s.started \in SUBSET Epochs
  /\ s.workerWire \in {"attached", "timedout"}
  /\ s.awaiting \in BOOLEAN
  /\ s.stopRequest \in 0..2
  /\ s.began \in SUBSET Epochs
  /\ s.effects \in SUBSET Epochs
  /\ s.external \in SUBSET Epochs
  /\ s.effectAtRevocation \in SUBSET Epochs
  /\ s.lostEffectReply \in BOOLEAN
  /\ s.replayedEffect \in 0..2
  /\ s.badEffect \in BOOLEAN
  /\ s.claimedStopped \in BOOLEAN
  /\ s.firstReport \in 0..2
  /\ s.report \in 0..2
  /\ s.auditedLate \in SUBSET Epochs
  /\ s.unauthorizedReport \in BOOLEAN
  /\ s.era \in Era
  /\ s.disconnect \in BOOLEAN
  /\ s.explicitCancel \in BOOLEAN
  /\ s.requestCancelled \in BOOLEAN
  /\ s.transportChangedJob \in BOOLEAN
  /\ s.peerTakesLane \in BOOLEAN
  /\ s.resultRead \in BOOLEAN

\* T1. One owner/key/payload tuple. Losing the reply leaves the original
\* attempt in flight or settled. Both writers use the same admission key.
SendSubmit ==
  /\ s.originalSubmit = "idle"
  /\ s' = [s EXCEPT !.originalSubmit = "pending"]
CommitSubmit ==
  /\ s.originalSubmit = "pending"
  /\ s' = [s EXCEPT !.originalSubmit = "settled",
                   !.submits = IF Fault = "original-ignores-retry" THEN @+1 ELSE 1]
LoseSubmitReply ==
  /\ s.originalSubmit # "idle"
  /\ s.submitReply = "attached"
  /\ s' = [s EXCEPT !.submitReply = "lost"]
AbortSubmit ==
  /\ s.originalSubmit = "pending"
  /\ s.submitReply # "attached"
  /\ s' = [s EXCEPT !.originalSubmit = "aborted"]
RetrySubmit ==
  /\ s.submitReply = "lost"
  /\ \E answer \in {"original", "unresolved"}:
     s' = [s EXCEPT !.submitReply = "reconciled", !.submitEvidence = answer,
                   !.submits = IF answer = "unresolved" THEN @
                               ELSE IF Fault = "duplicate-submit" /\ @=1 THEN 2
                               ELSE IF Fault = "claim-missing-submit" THEN @ ELSE 1]
SubmitOnce ==
  /\ s.submits <= 1
  /\ (s.submitEvidence = "original" => s.submits = 1)

\* T2/T3. Store.claimBatch persists its plan before awaiting remote preflight.
\* Claim and conditional cancellation each check/commit in their own writer
\* transaction. No preflight snapshot is itself an ownership grant.
SavePlan(a, ids) ==
  /\ a \notin s.planned
  /\ ids \subseteq s.offered
  /\ Cardinality(ids) <= (IF a = "A" THEN 2 ELSE 1)
  /\ s' = [s EXCEPT !.planned = @ \cup {a}, !.plans[a] = ids]
StartPreflight(a, j) ==
  /\ a \in s.planned
  /\ j \in s.plans[a] \cap s.offered
  /\ j \notin s.preflight[a]
  /\ a \notin s.closed
  /\ s' = [s EXCEPT !.preflight[a] = @ \cup {j}]

WithdrawQueued(j) ==
  /\ j \in s.offered
  /\ s' = [s EXCEPT !.offered = @ \ {j}, !.withdrawn = @ \cup {j}]

\* The owner observes that a current claim won. No revocation is part
\* of conditional withdrawal, so lane ownership remains with the worker.
WithdrawLoses(j) ==
  /\ j \in (s.live["A"] \cup s.live["B"]) \ s.claimObservedByWithdraw
  /\ s' = [s EXCEPT !.claimObservedByWithdraw = @ \cup {j}]

LiveCount == Cardinality(s.live["A"]) + Cardinality(s.live["B"])
CommitAcquire(a, j) ==
  /\ j \in s.preflight[a]
  /\ j \in s.offered \/ (Fault = "withdraw-race" /\ j \in s.withdrawn)
  /\ LiveCount < LaneLimit \/ Fault = "ignore-quota"
  /\ a \notin s.closed \/ Fault = "top-up"
  /\ s' = [s EXCEPT !.offered = @ \ {j}, !.grants[a] = @ \cup {j},
                   !.live[a] = @ \cup {j}, !.preflight[a] = @ \ {j}]

\* T2. Snapshot a terminal disposition for every original slot. The grant
\* key and deadline are symbolic labels, fixed at grant creation. Live
\* authority is separate and can end without erasing the sealed receipt.
CloseSlot(a,j) ==
  IF j \notin s.plans[a] THEN Outcome("unplanned")
  ELSE IF j \in s.grants[a] THEN GrantReceipt(a,j)
  ELSE IF j \in s.withdrawn THEN Outcome("withdrawn")
  ELSE IF j \notin s.offered THEN Outcome("taken")
  ELSE IF LiveCount = LaneLimit THEN Outcome("capacity")
  ELSE Outcome("no-grant")

Finalize(a) ==
  /\ a \in s.planned \ s.closed
  /\ s' = [s EXCEPT !.closed = @ \cup {a},
            !.sealed[a] = [j \in Jobs |->
              IF Fault = "omit-denied-slot" /\ j \in s.plans[a] \ s.grants[a]
              THEN Outcome("unplanned") ELSE CloseSlot(a,j)]]
LoseAcquisitionReply(a) ==
  /\ a \in s.closed \ s.lostAcqReply
  /\ s' = [s EXCEPT !.lostAcqReply = @ \cup {a}]
ReplaySlot(a,j) ==
  LET original == s.sealed[a][j] IN
    IF Fault = "drop-ended-grant" /\ original.kind = "granted" /\ j \notin s.live[a]
    THEN Outcome("unplanned")
    ELSE IF Fault = "slide-replay-deadline" /\ original.kind = "granted"
    THEN [original EXCEPT !.deadline = @+1]
    ELSE original
ReadReplay(a, connection) ==
  /\ a \in s.closed
  /\ connection = a \/ Fault = "replay-to-peer"
  /\ s' = [s EXCEPT !.replayed = @ \cup {a}, !.replay[a] = [j \in Jobs |-> ReplaySlot(a,j)],
                   !.replayCrossedConnection = @ \/ connection # a,
                   !.live[a] = IF Fault = "revive-ended-on-replay"
                               THEN @ \cup (s.ended[a] \cap s.grants[a]) ELSE @]
EndGrant(a, j) ==
  /\ j \in s.live[a]
  /\ s' = [s EXCEPT !.live[a] = @ \ {j}, !.ended[a] = @ \cup {j}]

CapacityBound == LiveCount <= LaneLimit
WithdrawalWins ==
  /\ s.withdrawn \cap (s.grants["A"] \cup s.grants["B"]) = {}
  /\ s.grants["A"] \cap s.grants["B"] = {}
StableAcquisition ==
  /\ ~s.replayCrossedConnection
  /\ \A a \in Operations:
    /\ s.grants[a] \subseteq s.plans[a]
    /\ s.ended[a] \subseteq s.grants[a]
    /\ s.live[a] = s.grants[a] \ s.ended[a]
    /\ a \in s.closed =>
      \A j \in Jobs:
        LET slot == s.sealed[a][j] IN
          /\ ((slot.kind # "unplanned") <=> (j \in s.plans[a]))
          /\ IF j \in s.grants[a] THEN slot = GrantReceipt(a,j)
             ELSE slot = Outcome(slot.kind) /\ slot.kind # "granted"
    /\ (a \in s.replayed => s.replay[a] = s.sealed[a])

\* T4/T8. A worker RPC can cross an await between validation and the
\* authoritative effect. Authorization is fenced by epoch. The effects set
\* records the epochs that committed the same single mediated effect key.
Grant ==
  /\ s.phase \in {"queued", "revoked"}
  /\ s.epoch < 2
  /\ ~s.peerTakesLane
  /\ s.stopRequest = 0
  /\ s' = [s EXCEPT !.phase = "active", !.epoch = @+1,
                   !.started = @ \cup {s.epoch+1}, !.awaiting = FALSE]

TimeoutWorkerCall ==
  /\ s.phase = "active"
  /\ s.workerWire = "attached"
  /\ s' = [s EXCEPT !.workerWire = "timedout"]

\* T17. This abstraction has one service lane, held by this job or a peer.
Full == s.phase = "active" \/ s.peerTakesLane
CanService == ~Full \/ Fault # "block-existing"
Revoke ==
  /\ s.phase = "active" \/ (s.phase = "finished" /\ Fault = "stop-overwrites-finish")
  /\ Scenario # "services" \/
     (s.stopRequest = s.epoch /\ CanService /\ (~Full \/ Fault # "block-stop-revoke"))
  /\ s' = [s EXCEPT !.phase = "revoked", !.awaiting = FALSE,
                   !.effectAtRevocation = s.effects,
                   !.effects = IF Fault = "undo-effect" THEN {} ELSE @,
                   !.claimedStopped = Fault = "invent-stop"]

BeginEffect(i) ==
  /\ s.phase = "active"
  /\ i = s.epoch
  /\ i \notin s.began
  /\ s' = [s EXCEPT !.began = @ \cup {i}]

Authorized(i) == s.phase = "active" /\ i = s.epoch
CommitEffect(i) ==
  /\ i \in s.began \ s.effects
  /\ Authorized(i) \/ Fault = "skip-fence"
  /\ s.effects = {} \/ (Fault = "effect-key-is-epoch" /\ s.lostEffectReply)
  /\ s' = [s EXCEPT !.effects = @ \cup {i}, !.badEffect = @ \/ ~Authorized(i)]

LoseEffectReply ==
  /\ s.effects # {} /\ ~s.lostEffectReply
  /\ s' = [s EXCEPT !.lostEffectReply = TRUE]
RecoverEffect(i) ==
  /\ Authorized(i) /\ i \in s.began
  /\ s.lostEffectReply /\ s.replayedEffect = 0
  /\ \E original \in s.effects:
    s' = [s EXCEPT !.replayedEffect = IF Fault = "rebind-effect-receipt" THEN i ELSE original]

\* Outside effects can occur after bridge revocation; the bridge cannot undo them.
IndependentEffect(i) ==
  /\ i \in s.started \ s.external
  /\ s' = [s EXCEPT !.external = @ \cup {i}]

Finish(i) ==
  /\ i \in s.started
  /\ (Authorized(i) /\ ~s.awaiting /\ CanService)
     \/ (Fault = "stale-finish" /\ ~Authorized(i))
  /\ s' = [s EXCEPT !.phase = "finished", !.awaiting = FALSE,
                   !.report = i, !.firstReport = IF @=0 THEN i ELSE @,
                   !.unauthorizedReport = @ \/ ~Authorized(i)]
LoseBothResultCopies ==
  /\ Fault = "lose-both-result-copies"
  /\ s.phase = "finished"
  /\ s.report # 0 /\ s.report = s.firstReport
  /\ s' = [s EXCEPT !.report = 0, !.firstReport = 0]

AuditLate(i) ==
  /\ i \in s.started
  /\ ~Authorized(i)
  /\ i # s.report
  /\ i \notin s.auditedLate
  /\ s' = [s EXCEPT !.auditedLate = @ \cup {i}]

MediatedFence == ~s.badEffect
EffectOnce == Cardinality(s.effects) <= 1 /\ (s.replayedEffect = 0 \/ s.replayedEffect \in s.effects)
TruthfulStop == ~s.claimedStopped /\ s.effectAtRevocation \subseteq s.effects
AuthoritativeResult ==
  /\ ~s.unauthorizedReport
  /\ s.report = s.firstReport
  /\ (s.report # 0 => s.phase = "finished" /\ s.report = s.epoch)

FinishedHasResult == s.phase = "finished" => s.report # 0

\* T16. 2024 uses a shared event stream and 2025 allows SSE resumption;
\* those disconnects are separate from an explicit cancel notification.
\* In 2026 a client closes that request's SSE response stream to cancel it.
\* These wire actions never authorize withdrawal of an application job.
LoseTransport ==
  /\ ~s.disconnect
  /\ s' = [s EXCEPT !.disconnect = TRUE,
                   !.requestCancelled = @ \/
                     (s.era = "2026-07-28" /\ Fault # "ignore-request-close") \/
                     (s.era = "2024-11-05" /\ Fault = "cancel-legacy-on-close") \/
                     (s.era = "2025-11-25" /\ Fault = "cancel-resumable-on-close"),
                   !.phase = IF Fault = "cancel-work-on-close" /\ s.phase = "active"
                             THEN "revoked" ELSE @,
                   !.transportChangedJob = Fault = "cancel-work-on-close" /\ s.phase = "active"]
ExplicitCancel ==
  /\ s.era # "2026-07-28"
  /\ ~s.disconnect /\ ~s.explicitCancel
  /\ s' = [s EXCEPT !.explicitCancel = TRUE,
                   !.requestCancelled = Fault # "ignore-explicit-cancel"]
WireEra ==
  s.requestCancelled <=> (s.explicitCancel \/ (s.disconnect /\ s.era = "2026-07-28"))
WireLeavesWork == ~s.transportChangedJob

Ask ==
  /\ s.phase = "active" /\ ~s.awaiting
  /\ s' = [s EXCEPT !.awaiting = TRUE]
Answer ==
  /\ s.phase = "active" /\ s.awaiting /\ CanService
  /\ s' = [s EXCEPT !.awaiting = FALSE]
RequestStop ==
  /\ s.phase = "active" /\ s.stopRequest = 0 /\ CanService
  /\ s' = [s EXCEPT !.stopRequest = s.epoch]
PeerFillsLane ==
  /\ s.phase = "finished" /\ ~s.peerTakesLane
  /\ s' = [s EXCEPT !.peerTakesLane = TRUE]
ReadResult ==
  /\ s.report # 0 /\ ~s.resultRead /\ CanService
  /\ s' = [s EXCEPT !.resultRead = TRUE]
FullLaneControl ==
  /\ (Full /\ s.phase = "active" /\ ~s.awaiting => ENABLED Finish(s.epoch))
  /\ (Full /\ s.phase = "active" /\ s.awaiting => ENABLED Answer)
  /\ (Full /\ s.phase = "active" /\ s.stopRequest = 0 => ENABLED RequestStop)
  /\ (Full /\ s.phase = "active" /\ s.stopRequest = s.epoch => ENABLED Revoke)
  /\ (Full /\ s.report # 0 /\ ~s.resultRead => ENABLED ReadResult)

Next ==
  CASE Scenario = "submit" -> SendSubmit \/ CommitSubmit \/ LoseSubmitReply \/ AbortSubmit \/ RetrySubmit
    [] Scenario = "acquire" ->
      (\E a \in Operations, ids \in SUBSET Jobs: SavePlan(a,ids))
      \/ (\E j \in Jobs: WithdrawQueued(j) \/ WithdrawLoses(j))
      \/ (\E a \in Operations, j \in Jobs:
            StartPreflight(a,j) \/ CommitAcquire(a,j) \/ EndGrant(a,j))
      \/ (\E a \in Operations: Finalize(a) \/ LoseAcquisitionReply(a))
      \/ (\E acquisition, connection \in Operations: ReadReplay(acquisition,connection))
    [] Scenario = "effects" -> Grant \/ TimeoutWorkerCall \/ Revoke \/ ReadResult \/ LoseEffectReply
      \/ (\E i \in Epochs: BeginEffect(i) \/ CommitEffect(i) \/ RecoverEffect(i)
                          \/ IndependentEffect(i) \/ Finish(i) \/ AuditLate(i))
    [] Scenario = "transport" -> Grant \/ LoseTransport \/ ExplicitCancel \/ TimeoutWorkerCall \/ Revoke \/ ReadResult
      \/ (\E i \in Epochs: Finish(i) \/ AuditLate(i))
    [] Scenario = "services" -> Grant \/ Ask \/ Answer \/ RequestStop \/ Revoke \/ PeerFillsLane \/ ReadResult
      \/ (\E i \in Epochs: Finish(i))
      \/ LoseBothResultCopies
    [] OTHER -> FALSE
=============================================================================
