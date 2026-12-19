---- MODULE ExecutorWorkspaceReclaim ----
EXTENDS Naturals
CONSTANT Fault
VARIABLE s
vars == <<s>>
Workspace(g) == [bridge |-> "B", worker |-> "W", root |-> "R", request |-> "Q",
                 claim |-> "C", epoch |-> 1, directoryGeneration |-> g]
Exact == Workspace(1)
Absent == Workspace(0)

Init ==
  s = [path |-> Exact, release |-> FALSE, stop |-> FALSE, custody |-> FALSE,
       pending |-> FALSE, retention |-> FALSE, reader |-> FALSE, sealed |-> FALSE,
       receipt |-> Absent, intent |-> Absent, removed |-> Absent, ack |-> Absent,
       online |-> TRUE, restarted |-> FALSE, crashedAfterRemove |-> FALSE,
       ready |-> TRUE, probed |-> FALSE, verifiedAbsence |-> FALSE,
       unsafeRemoval |-> FALSE, mismatchedRemoval |-> FALSE, earlyAck |-> FALSE, successor |-> FALSE]
AcceptExactReleaseBasis ==
  /\ s.online /\ ~s.release
  /\ s' = [s EXCEPT !.release = TRUE]
GrantSuccessor ==
  /\ s.online /\ s.release /\ ~s.successor
  /\ s' = [s EXCEPT !.successor = TRUE]
PositiveStop == /\ s.online /\ ~s.stop
                /\ s' = [s EXCEPT !.stop = TRUE]
DurableCustody == /\ s.online /\ ~s.custody
                  /\ s' = [s EXCEPT !.custody = TRUE]
TakeUse == /\ s.online /\ ~s.sealed /\ ~s.pending
           /\ s' = [s EXCEPT !.pending = TRUE]
EndUse == /\ s.online /\ s.pending
          /\ s' = [s EXCEPT !.pending = FALSE]
Seal == /\ s.online /\ ~s.sealed
        /\ s' = [s EXCEPT !.sealed = TRUE]
Hold == /\ s.online /\ s.intent = Absent /\ ~s.retention
        /\ s' = [s EXCEPT !.retention = TRUE]
DropHold == /\ s.online /\ s.retention
            /\ s' = [s EXCEPT !.retention = FALSE]
OpenReader == /\ s.online /\ s.intent = Absent /\ ~s.reader
              /\ s' = [s EXCEPT !.reader = TRUE]
CloseReader == /\ s.online /\ s.reader
               /\ s' = [s EXCEPT !.reader = FALSE]
ReceiveReceipt ==
  /\ s.online /\ s.receipt = Absent
  /\ s' = [s EXCEPT !.receipt = Exact]
BeginRemoval ==
  /\ s.online /\ s.intent = Absent /\ s.receipt = Exact /\ s.path = s.receipt
  /\ s.sealed /\ s.release /\ s.stop /\ ~s.pending
  /\ (s.custody \/ Fault = "skip_custody")
  /\ (~s.retention \/ Fault = "skip_retention")
  /\ (~s.reader \/ Fault = "skip_verified_reader")
  /\ s' = [s EXCEPT !.intent = s.receipt, !.ready = FALSE]
ReplaceDirectory ==
  /\ s.path = Exact /\ s.ack = Absent
  /\ s' = [s EXCEPT !.path = Workspace(2)]
Unlink ==
  /\ s.online /\ s.intent = Exact /\ s.removed = Absent
  /\ s.path # Absent
  /\ (s.path = s.intent \/ Fault = "skip_identity_recheck")
  /\ s' = [s EXCEPT !.removed = s.path, !.path = Absent,
            !.mismatchedRemoval = s.path # s.intent,
            !.unsafeRemoval = ~(s.release /\ s.stop /\ s.custody /\ s.sealed /\ ~s.pending /\ ~s.retention /\ ~s.reader)]
Crash ==
  /\ s.online /\ s.intent # Absent /\ ~s.restarted
  /\ s' = [s EXCEPT !.online = FALSE, !.verifiedAbsence = FALSE,
           !.crashedAfterRemove = s.removed # Absent /\ s.ack = Absent,
           !.ready = FALSE, !.probed = FALSE]
Restart ==
  /\ ~s.online
  /\ s' = [s EXCEPT !.online = TRUE, !.restarted = TRUE]
VerifyAbsence ==
  /\ s.online /\ ~s.verifiedAbsence /\ s.intent = Exact
  /\ s.path = Absent /\ s.removed = Exact
  /\ s' = [s EXCEPT !.verifiedAbsence = TRUE]
Acknowledge ==
  /\ s.online /\ s.intent = Exact /\ s.ack = Absent
  /\ (s.verifiedAbsence \/ Fault = "ack_before_verified_absence")
  /\ s' = [s EXCEPT !.ack = s.intent, !.earlyAck = ~s.verifiedAbsence]
ProbeDisk ==
  /\ s.online /\ s.ack = Exact /\ ~s.probed
  /\ s' = [s EXCEPT !.probed = TRUE]
ReportReady ==
  /\ s.online /\ s.intent = Exact /\ ~s.ready
  /\ (s.probed \/ Fault = "ready_without_reprobe")
  /\ s' = [s EXCEPT !.ready = TRUE]

Next == AcceptExactReleaseBasis \/ GrantSuccessor \/ PositiveStop \/ DurableCustody \/ TakeUse \/ EndUse \/ Seal
  \/ Hold \/ DropHold \/ OpenReader \/ CloseReader \/ ReceiveReceipt \/ BeginRemoval
  \/ ReplaceDirectory \/ Unlink \/ Crash \/ Restart \/ VerifyAbsence \/ Acknowledge
  \/ ProbeDisk \/ ReportReady
Spec == Init /\ [][Next]_vars
ExactWorkspaceOnly == ~s.mismatchedRemoval
RequiredGatesAtRemoval == ~s.unsafeRemoval
AckAfterVerifiedRemoval == ~s.earlyAck /\ (s.ack # Absent => s.removed = s.ack)
PostCleanupReadyAfterProbe == s.intent # Absent /\ s.ready => s.probed
NoCrashRecoveryWitness ==
  ~(s.crashedAfterRemove /\ s.restarted /\ s.ack = Exact /\ s.ready /\ s.probed)
NoWrongGenerationHeldWitness ==
  ~(s.intent = Exact /\ s.path = Workspace(2) /\ s.removed = Absent /\ s.ack = Absent)
NoIsolatedPendingUseWitness ==
  ~(s.release /\ s.stop /\ s.custody /\ s.sealed /\ s.pending /\ ~s.retention
    /\ ~s.reader /\ s.receipt = Exact /\ s.path = Exact /\ s.intent = Absent)
NoSuccessorWithoutExactBasis == s.successor => s.release
NoSuccessorBeforeLocalStopWitness == ~(s.successor /\ s.release /\ ~s.stop /\ s.removed = Absent)
NoIsolatedRetainedReaderWitness ==
  ~(s.release /\ s.stop /\ s.custody /\ s.sealed /\ ~s.pending /\ ~s.retention
    /\ s.reader /\ s.receipt = Exact /\ s.path = Exact /\ s.intent = Absent)
====
