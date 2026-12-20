---- MODULE ExecutorAdmissionBoundary ----
EXTENDS Naturals
CONSTANTS Fault, Route
VARIABLE s
vars == <<s>>
Routes == {"exact", "batch", "scheduled", "handoff", "finish_exchange"}
\* This is a symbolic model of the five callers of the same writer boundary,
\* not an assertion that the installed entry points already call it.
None == [binding |-> 0, sequence |-> 0, validThrough |-> 0, ready |-> FALSE]
Obs(binding, seq, through, ready) ==
  [binding |-> binding, sequence |-> seq, validThrough |-> through, ready |-> ready]
Init ==
  s = [binding |-> 1, seq |-> 0, diskOK |-> TRUE, draining |-> FALSE,
       mono |-> 0, wall |-> 5, workerEnd |-> 5, current |-> None,
       probe |-> None, failureFloor |-> 0, plan |-> 0,
       result |-> "none", grantGood |-> TRUE, spent |-> 0, queue |-> 1,
       loss |-> FALSE, refusedRace |-> FALSE, latest |-> 0, badObservation |-> FALSE]
Min(a,b) == IF a < b THEN a ELSE b
TrustedCap == Min(Min(5,6),Min(7,8)) \* provider / run / lease / job end
FitsAt(t) == t + 1 + 1 <= Min(TrustedCap,s.workerEnd) \* duration + return reserve
ReadyAt(t) ==
  s.current.binding = s.binding /\ s.current.ready /\ s.current.sequence > s.failureFloor
  /\ t <= s.current.validThrough /\ ~s.draining /\ ~s.loss
SafeNow == ReadyAt(s.mono) /\ FitsAt(s.mono) /\ s.plan = s.binding

TrustedTick == /\ s.mono < 5
               /\ s' = [s EXCEPT !.mono = @ + 1]
WallJump == /\ s.wall = 5
            /\ s' = [s EXCEPT !.wall = 0]
EarlierDeclaration == /\ s.workerEnd = 5
                      /\ s' = [s EXCEPT !.workerEnd = 3]
Replace == /\ s.binding = 1
           /\ s' = [s EXCEPT !.binding = 2, !.latest = 0]
DiskFails == /\ s.diskOK
             /\ s' = [s EXCEPT !.diskOK = FALSE, !.failureFloor = s.seq, !.loss = TRUE]
DiskRecovers == /\ ~s.diskOK
                /\ s' = [s EXCEPT !.diskOK = TRUE]
Drain == /\ ~s.draining
         /\ s' = [s EXCEPT !.draining = TRUE]
Probe ==
  /\ s.diskOK /\ s.seq < 2
  /\ s' = [s EXCEPT !.seq = @ + 1, !.probe = Obs(s.binding,s.seq+1,s.mono+1,TRUE)]
AcceptObservation(o, authenticated) ==
  /\ o # None
  /\ LET fresh == authenticated /\ o.binding = s.binding
                  /\ o.sequence > s.latest /\ o.sequence > s.failureFloor
                  /\ o.validThrough >= s.mono
         accept == fresh \/ (Fault = "trust_stale_observation" /\ o.binding # s.binding)
                         \/ (Fault = "trust_unauthenticated" /\ ~authenticated)
                         \/ (Fault = "trust_old_same_binding" /\ authenticated
                             /\ o.binding = s.binding /\ o.sequence <= s.failureFloor)
     IN IF accept THEN /\ s.current # o \/ s.loss \/ ~fresh /\ ~s.badObservation
                        /\ s' = [s EXCEPT !.current = o, !.latest = o.sequence,
                                  !.loss = FALSE, !.badObservation = @ \/ ~fresh]
                 ELSE UNCHANGED s
DeliverProbe == AcceptObservation(s.probe,TRUE)
DeliverUnauthenticated == AcceptObservation(Obs(s.binding,2,s.mono+1,TRUE),FALSE)
Plan ==
  /\ s.plan = 0 /\ s.result = "none" /\ ReadyAt(s.mono) /\ FitsAt(s.mono)
  /\ s' = [s EXCEPT !.plan = s.binding]
GrantByBoundary ==
  /\ s.plan # 0 /\ s.result = "none"
  /\ LET admitted == SafeNow
                       \/ (Fault = Route /\ s.plan = s.binding)
                       \/ (Fault = "trust_old_plan")
                       \/ (Fault = "fit_uses_wall" /\ FitsAt(s.wall) /\ ReadyAt(s.mono))
         good == SafeNow
     IN IF admitted THEN s' = [s EXCEPT !.result = "granted", !.grantGood = good,
                                        !.queue = 0, !.spent = 1]
                    ELSE s' = [s EXCEPT !.result = "refused", !.refusedRace = TRUE]
ExactEntry == Route = "exact" /\ GrantByBoundary
BatchEntry == Route = "batch" /\ GrantByBoundary
ScheduledEntry == Route = "scheduled" /\ GrantByBoundary
HandoffEntry == Route = "handoff" /\ GrantByBoundary
FinishExchangeEntry == Route = "finish_exchange" /\ GrantByBoundary
Next == TrustedTick \/ WallJump \/ EarlierDeclaration \/ Replace \/ DiskFails
  \/ DiskRecovers \/ Drain \/ Probe \/ DeliverProbe \/ DeliverUnauthenticated \/ Plan
  \/ ExactEntry \/ BatchEntry \/ ScheduledEntry \/ HandoffEntry \/ FinishExchangeEntry
Spec == Init /\ [][Next]_vars

OnlyQualifiedCommittedGrant == s.grantGood
OnlyAuthenticFreshObservation == ~s.badObservation
RefusalPreservesQueueAndCapacity == s.result = "refused" => s.queue = 1 /\ s.spent = 0
NoBoundGrantWitness == ~(s.result = "granted" /\ s.spent = 1 /\ s.grantGood)
NoRecheckedRefusalWitness ==
  ~(s.result = "refused" /\ s.refusedRace /\ s.plan # 0 /\ s.plan # s.binding /\ s.queue = 1 /\ s.spent = 0)
NoRecoveryObservationWitness ==
  ~(s.result = "granted" /\ s.failureFloor = 1 /\ s.current.sequence = 2 /\ s.spent = 1)
====
