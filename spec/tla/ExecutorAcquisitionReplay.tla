---- MODULE ExecutorAcquisitionReplay ----
EXTENDS Naturals
CONSTANT Fault
VARIABLE s
vars == <<s>>

\* One principal and one request key, with a conflicting request body.
\* A receipt is the entire bounded immutable response payload, not a count.
Receipt == [key |-> "same-key", body |-> "original", epoch |-> 1, grant |-> "grant-1"]
OtherReceipt == [Receipt EXCEPT !.body = "conflicting", !.grant = "grant-other"]
NoReceipt == [Receipt EXCEPT !.grant = "none"]
ConflictResponse == [Receipt EXCEPT !.grant = "conflict"]
Init == s = [record |-> NoReceipt, grants |-> 0, active |-> FALSE,
             delivery |-> "uncommitted", response |-> NoReceipt,
             phase |-> "before_commit", online |-> TRUE, restarted |-> FALSE,
             replies |-> 0, postCloseReplay |-> FALSE, conflictRefused |-> FALSE,
             wrongReply |-> FALSE, replayChangedAuthority |-> FALSE, conflictLeaked |-> FALSE]
Commit ==
  /\ s.online /\ s.record = NoReceipt
  /\ s' = [s EXCEPT !.record = Receipt, !.grants = 1,
             !.active = TRUE, !.phase = "active", !.delivery = "awaiting"]
LoseAcquisitionReply ==
  /\ s.online /\ s.delivery = "awaiting"
  /\ s' = [s EXCEPT !.delivery = "lost"]
DeliverAcquisitionReply ==
  /\ s.online /\ s.delivery = "awaiting"
  /\ s' = [s EXCEPT !.delivery = "delivered", !.response = s.record]
ReleaseAuthority ==
  /\ s.online /\ s.phase = "active"
  /\ s' = [s EXCEPT !.active = FALSE, !.phase = "closed"]
Crash ==
  /\ s.online /\ s.record # NoReceipt /\ ~s.restarted
  /\ s' = [s EXCEPT !.online = FALSE, !.response = NoReceipt,
             !.delivery = IF s.delivery = "awaiting" THEN "lost" ELSE s.delivery]
Restart ==
  /\ ~s.online
  /\ s' = [s EXCEPT !.online = TRUE, !.restarted = TRUE,
            !.record = IF Fault = "lose_receipt_on_restart" THEN NoReceipt ELSE s.record]
Replay ==
  /\ s.online /\ s.record # NoReceipt /\ s.delivery = "lost" /\ s.replies < 2
  /\ LET returned == IF Fault = "wrong_receipt" THEN OtherReceipt ELSE s.record
         active == s.active \/ Fault = "reopen_authority"
         grants == s.grants + (IF Fault = "replay_spends_grant" THEN 1 ELSE 0)
     IN s' = [s EXCEPT !.replies = @ + 1, !.response = returned,
                !.active = active, !.grants = grants,
                !.postCloseReplay = @ \/ s.phase = "closed",
                !.wrongReply = @ \/ returned # s.record,
                !.replayChangedAuthority = @ \/ active # s.active \/ grants # s.grants]
ConflictingRetry ==
  /\ s.online /\ s.record # NoReceipt /\ ~s.conflictRefused
  /\ s' = [s EXCEPT !.conflictRefused = TRUE,
             !.conflictLeaked = Fault = "accept_conflicting_request",
             !.response = IF Fault = "accept_conflicting_request" THEN s.record ELSE ConflictResponse]
Next == Commit \/ LoseAcquisitionReply \/ DeliverAcquisitionReply \/ ReleaseAuthority
        \/ Crash \/ Restart \/ Replay \/ ConflictingRetry
Spec == Init /\ [][Next]_vars

CanonicalReceiptPersists == s.grants > 0 => s.record = Receipt
ReplayReturnsCanonicalReceipt == ~s.wrongReply
ReplayPreservesAuthority == ~s.replayChangedAuthority /\ (s.phase = "closed" => ~s.active)
AtMostOneGrant == s.grants <= 1
ConflictRejected == ~s.conflictLeaked
NoPostCloseRestartReplayWitness ==
  ~(s.delivery = "lost" /\ s.restarted /\ s.postCloseReplay /\ s.replies = 2
    /\ s.response = Receipt /\ ~s.active /\ s.grants = 1)
NoConflictWitness == ~(s.conflictRefused /\ s.response = ConflictResponse)
====
