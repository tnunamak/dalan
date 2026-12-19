---------------------------- MODULE ExecutorReadiness ----------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLE s

Init ==
  s = [gen |-> 1, readyGen |-> 0, readiness |-> "unknown", readyProof |-> FALSE, fit |-> TRUE,
    planned |-> 0, grants |-> 0, grantGood |-> TRUE, releaseReceipt |-> FALSE,
    lostResponse |-> FALSE, replayed |-> FALSE, replayBefore |-> 0, replayAfter |-> 0, releaseBasis |-> FALSE,
    localStop |-> FALSE, pendingUse |-> FALSE, sealed |-> FALSE,
    cleaned |-> FALSE, refused |-> FALSE]

CurrentReady == s.readyGen = s.gen /\ s.readiness = "ready"
Qualified == CurrentReady /\ s.fit /\ s.planned = s.gen
Ready ==
  /\ (s.readiness # "ready" \/ s.readyGen # s.gen \/ ~s.readyProof)
  /\ s' = [s EXCEPT !.readyGen = s.gen, !.readiness = "ready", !.readyProof = TRUE]
DiskUnavailable ==
  /\ s.readiness # "workspace_unavailable"
  /\ s' = [s EXCEPT !.readiness = "workspace_unavailable", !.readyGen = s.gen, !.readyProof = FALSE]
Replace ==
  /\ s.gen = 1
  /\ s' = [s EXCEPT !.gen = 2]
StaleReady ==
  /\ s.gen = 2
  /\ IF Fault = "accept_stale_ready"
        THEN s' = [s EXCEPT !.readyGen = 2, !.readiness = "ready", !.readyProof = FALSE]
        ELSE s' = [s EXCEPT !.refused = TRUE]
RunWindowCloses ==
  /\ s.fit
  /\ s' = [s EXCEPT !.fit = FALSE]
Plan ==
  /\ CurrentReady /\ s.fit
  /\ s.planned # s.gen
  /\ s' = [s EXCEPT !.planned = s.gen]
Grant ==
  /\ s.grants < 2
  /\ (s.grants = 0 \/ s.releaseBasis \/ Fault = "grant_without_basis")
  /\ (Qualified \/ (s.planned > 0 /\ Fault = "trust_old_plan"))
  /\ s' = [s EXCEPT !.grants = @ + 1, !.grantGood = @ /\ Qualified /\ s.readyProof]
RefuseChangedPlan ==
  /\ s.planned > 0 /\ ~Qualified /\ ~s.refused
  /\ s' = [s EXCEPT !.refused = TRUE]
TakeUse ==
  /\ s.grants > 0 /\ ~s.pendingUse /\ ~s.sealed
  /\ s' = [s EXCEPT !.pendingUse = TRUE]
Seal ==
  /\ s.grants > 0 /\ ~s.sealed
  /\ s' = [s EXCEPT !.sealed = TRUE]
EndUse ==
  /\ s.pendingUse
  /\ s' = [s EXCEPT !.pendingUse = FALSE]
RecordRelease ==
  /\ s.grants = 1 /\ ~s.releaseReceipt
  /\ s' = [s EXCEPT !.releaseReceipt = TRUE]
LoseResponse ==
  /\ s.releaseReceipt /\ ~s.lostResponse
  /\ s' = [s EXCEPT !.lostResponse = TRUE]
Replay ==
  /\ s.releaseReceipt /\ s.lostResponse /\ ~s.replayed
  /\ IF Fault = "replay_spends_grant"
        THEN s' = [s EXCEPT !.replayed = TRUE, !.replayBefore = s.grants, !.replayAfter = s.grants + 1, !.grants = @ + 1]
        ELSE s' = [s EXCEPT !.replayed = TRUE, !.replayBefore = s.grants, !.replayAfter = s.grants]
ObserveReleaseBasis ==
  /\ s.releaseReceipt /\ ~s.releaseBasis
  /\ s' = [s EXCEPT !.releaseBasis = TRUE]
ObservePositiveLocalStop ==
  /\ s.releaseReceipt /\ ~s.localStop
  /\ s' = [s EXCEPT !.localStop = TRUE]
Reclaim ==
  /\ s.releaseReceipt /\ s.sealed /\ ~s.cleaned
  /\ (s.releaseBasis \/ Fault = "cleanup_without_basis")
  /\ (s.localStop \/ Fault = "cleanup_without_stop")
  /\ (~s.pendingUse \/ Fault = "cleanup_while_in_use")
  /\ s' = [s EXCEPT !.cleaned = TRUE]

Next == Ready \/ DiskUnavailable \/ Replace \/ StaleReady \/ RunWindowCloses \/ Plan \/ Grant
  \/ RefuseChangedPlan \/ TakeUse \/ Seal \/ EndUse \/ RecordRelease \/ LoseResponse \/ Replay
  \/ ObserveReleaseBasis \/ ObservePositiveLocalStop \/ Reclaim

Spec == Init /\ [][Next]_s
ReadyAtCommittedGrant == s.grantGood
NoCleanupWithoutReleaseBasis == s.cleaned => s.releaseBasis
NoCleanupWithoutPositiveStop == s.cleaned => s.localStop
NoCleanupWithPendingUse == s.cleaned => s.sealed /\ ~s.pendingUse
NoSuccessorBeforeBasis == s.grants > 1 => s.releaseBasis
ReplayIsReadOnly == s.replayed => s.releaseReceipt /\ s.replayBefore = s.replayAfter
NoPendingUseWitness ==
  ~(s.pendingUse /\ s.sealed /\ s.localStop /\ s.releaseReceipt /\ ~s.cleaned)
NoSeparateBasisWitness ==
  ~(s.grants = 2 /\ s.releaseBasis /\ ~s.localStop /\ ~s.cleaned)
NoRefusedRaceWitness ==
  ~(s.refused /\ s.planned > 0 /\ ~Qualified /\ s.grants = 0)
NoReplayPreservedWitness ==
  ~(s.replayed /\ s.lostResponse /\ s.grants = 1 /\ s.replayBefore = s.replayAfter)
DoNotReachCombinedWitness ==
  ~(s.refused /\ s.replayed /\ s.cleaned /\ s.grants = 2 /\ s.releaseBasis /\ s.localStop)
================================================================================
