---- MODULE ExecutorRecoveryAdmission ----
EXTENDS Naturals
CONSTANT Fault
VARIABLE s
vars == <<s>>

\* One queued job, one opt-in executor binding. CleanupAck represents the exact
\* verified removal/absence handoff proved separately by ExecutorWorkspaceReclaim.
Init == s = [cleanup |-> "idle", seq |-> 0, observation |-> "unobserved",
             qualifiedSeq |-> 0, floor |-> 0, originalPlan |-> 0, plan |-> 0,
             refused |-> FALSE, refusedFailed |-> FALSE, refusedInconclusive |-> FALSE,
             freshPlanned |-> FALSE, queue |-> 1, grants |-> 0,
             safeAtGrant |-> TRUE, freshPlanAtGrant |-> TRUE]
Ready == s.qualifiedSeq > s.floor /\ s.observation = "success"
ObserveOriginal ==
  /\ s.seq = 0
  /\ s' = [s EXCEPT !.seq = 1, !.qualifiedSeq = 1, !.observation = "success"]
PlanOriginal ==
  /\ Ready /\ s.cleanup = "idle" /\ s.originalPlan = 0
  /\ s' = [s EXCEPT !.plan = s.qualifiedSeq, !.originalPlan = s.qualifiedSeq]
BeginCleanup ==
  /\ s.originalPlan > 0 /\ s.cleanup = "idle"
  /\ s' = [s EXCEPT !.cleanup = "pending", !.floor = s.seq, !.observation = "unobserved"]
CleanupAck ==
  /\ s.cleanup = "pending"
  /\ s' = [s EXCEPT !.cleanup = "ack"]
RefuseOldPlan ==
  /\ s.cleanup = "ack" /\ ~s.refused /\ ~Ready
  /\ s' = [s EXCEPT !.refused = TRUE]
FailedProbe ==
  /\ s.cleanup = "ack" /\ s.refused /\ s.seq = 1
  /\ s' = [s EXCEPT !.seq = 2, !.observation = "failed"]
InconclusiveProbe ==
  /\ s.cleanup = "ack" /\ s.refused /\ s.seq \in {1,2}
  /\ s' = [s EXCEPT !.seq = 3, !.observation = "inconclusive"]
TryFailedProbe ==
  /\ s.observation = "failed" /\ ~s.refusedFailed /\ s.grants = 0
  /\ IF Fault = "grant_after_failed_probe"
       THEN s' = [s EXCEPT !.queue = 0, !.grants = 1, !.safeAtGrant = Ready]
       ELSE s' = [s EXCEPT !.refusedFailed = TRUE]
TryInconclusiveProbe ==
  /\ s.observation = "inconclusive" /\ ~s.refusedInconclusive /\ s.grants = 0
  /\ IF Fault = "grant_after_inconclusive_probe"
       THEN s' = [s EXCEPT !.queue = 0, !.grants = 1, !.safeAtGrant = Ready]
       ELSE s' = [s EXCEPT !.refusedInconclusive = TRUE]
ObserveNewSuccess ==
  /\ s.cleanup = "ack" /\ s.refused /\ s.grants = 0 /\ s.seq < 4
  /\ s' = [s EXCEPT !.seq = 4, !.qualifiedSeq = 4, !.observation = "success"]
PlanFresh ==
  /\ s.refused /\ Ready /\ ~s.freshPlanned
  /\ s' = [s EXCEPT !.plan = s.qualifiedSeq, !.freshPlanned = TRUE]
WriterGrant ==
  /\ s.refused /\ s.queue = 1 /\ s.grants = 0 /\ Ready
  /\ (s.plan = s.qualifiedSeq \/ Fault = "reuse_refused_plan")
  /\ s' = [s EXCEPT !.queue = 0, !.grants = 1, !.safeAtGrant = Ready,
            !.freshPlanAtGrant = s.plan = s.qualifiedSeq /\ s.plan > s.originalPlan]
Next == ObserveOriginal \/ PlanOriginal \/ BeginCleanup \/ CleanupAck \/ RefuseOldPlan
        \/ FailedProbe \/ InconclusiveProbe \/ TryFailedProbe \/ TryInconclusiveProbe
        \/ ObserveNewSuccess \/ PlanFresh \/ WriterGrant
Spec == Init /\ [][Next]_vars
OnlyGrantAfterVerifiedSuccess == s.grants > 0 => s.safeAtGrant
OnlyFreshPlanCanGrant == s.grants > 0 => s.freshPlanAtGrant
RefusalKeepsQueueAndOneCredit == s.grants \in {0,1} /\ s.queue + s.grants = 1
NoOrderedRecoveryWitness ==
  ~(s.refused /\ s.refusedFailed /\ s.refusedInconclusive
    /\ s.freshPlanned /\ s.plan > s.originalPlan /\ s.grants = 1)
====
