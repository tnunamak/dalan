---- MODULE ExecutorTwoEpochReceipts ----
EXTENDS Naturals
CONSTANT Fault
VARIABLE s
vars == <<s>>
Receipt(g) == [request |-> "one-request", key |-> g, epoch |-> g, grant |-> g]
None == Receipt(0)
Original == Receipt(1)
Successor == Receipt(2)
Init == s = [original |-> None, successor |-> None, basisEpoch |-> 0,
             activeEpoch |-> 0, spent |-> 0, online |-> TRUE,
             restarted |-> FALSE, originalReplyLost |-> FALSE, successorReplyLost |-> FALSE,
             replayOriginal |-> FALSE, replaySuccessor |-> FALSE, returned |-> None,
             swapped |-> FALSE, reopened |-> FALSE, invalidBasisAccepted |-> FALSE]

CommitOriginal ==
  /\ s.online /\ s.original = None
  /\ s' = [s EXCEPT !.original = Original, !.activeEpoch = 1, !.spent = 1]
LoseOriginalReply ==
  /\ s.online /\ s.original = Original /\ ~s.originalReplyLost
  /\ s' = [s EXCEPT !.originalReplyLost = TRUE]
\* One exact accepted release basis; wrong epoch is an explicit negative input.
\* The model does not identify this basis with positive local stop.
ReleaseOriginal(epoch) ==
  /\ s.online /\ s.activeEpoch = 1 /\ s.basisEpoch = 0
  /\ (epoch = 1 \/ Fault = "accept_wrong_release_epoch")
  /\ s' = [s EXCEPT !.basisEpoch = epoch, !.activeEpoch = 0,
             !.invalidBasisAccepted = epoch # 1]
ExactRelease == ReleaseOriginal(1)
WrongEpochRelease == ReleaseOriginal(2)
CommitSuccessor ==
  /\ s.online /\ s.basisEpoch = 1 /\ s.activeEpoch = 0 /\ s.successor = None
  /\ s' = [s EXCEPT !.successor = Successor, !.activeEpoch = 2, !.spent = @ + 1]
LoseSuccessorReply ==
  /\ s.online /\ s.successor = Successor /\ ~s.successorReplyLost
  /\ s' = [s EXCEPT !.successorReplyLost = TRUE]
Crash ==
  /\ s.online /\ ~s.restarted /\ s.successor # None
  /\ s' = [s EXCEPT !.online = FALSE, !.returned = None]
Restart ==
  /\ ~s.online
  /\ s' = [s EXCEPT !.online = TRUE, !.restarted = TRUE]
Lookup(key) == IF key = 1 THEN s.original ELSE s.successor
Reply(key) ==
  LET exact == Lookup(key)
      response == IF Fault = "swap_epoch_receipts" THEN Lookup(IF key = 1 THEN 2 ELSE 1) ELSE exact
      active == IF Fault = "reopen_old_epoch" /\ key = 1 THEN 1 ELSE s.activeEpoch
  IN s' = [s EXCEPT !.returned = response, !.activeEpoch = active,
             !.swapped = @ \/ response # exact,
             !.reopened = @ \/ active # s.activeEpoch,
             !.replayOriginal = @ \/ key = 1,
             !.replaySuccessor = @ \/ key = 2]
ReplayOriginal ==
  /\ s.online /\ s.restarted /\ s.originalReplyLost /\ ~s.replayOriginal
  /\ Reply(1)
ReplaySuccessor ==
  /\ s.online /\ s.restarted /\ s.successorReplyLost /\ ~s.replaySuccessor
  /\ Reply(2)

Next == CommitOriginal \/ LoseOriginalReply \/ ExactRelease \/ WrongEpochRelease \/ CommitSuccessor
        \/ LoseSuccessorReply \/ Crash \/ Restart \/ ReplayOriginal \/ ReplaySuccessor
Spec == Init /\ [][Next]_vars
SeparateExactReceipts == ~s.swapped /\ (s.spent = 2 => s.original = Original /\ s.successor = Successor)
OldReplayCannotReopenAuthority == ~s.reopened /\ (s.spent = 2 => s.activeEpoch = 2)
ExactReleaseBeforeSuccessor == ~s.invalidBasisAccepted /\ (s.spent = 2 => s.basisEpoch = 1)
NoTwoEpochReplayWitness ==
  ~(s.restarted /\ s.spent = 2 /\ s.activeEpoch = 2 /\ s.replayOriginal
    /\ s.replaySuccessor /\ s.returned = Successor)
====
