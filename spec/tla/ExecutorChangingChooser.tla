---- MODULE ExecutorChangingChooser ----
CONSTANT Fault
VARIABLE s
vars == <<s>>

\* Two immutable queue positions and one seat. Inputs can invalidate a cached
\* plan once, then a tail job becomes continuously eligible. Only that
\* stabilized suffix requires weak fairness; external recovery is not fair.
Init == s = [headPosition |-> 1, tailPosition |-> 2, phase |-> "head_eligible",
             plan |-> "none", refused |-> FALSE, granted |-> "none",
             headSpent |-> FALSE, eligibleAtGrant |-> TRUE, pulse |-> FALSE]
HeadFits == s.phase = "head_eligible"
TailFits == s.phase \in {"head_eligible","stable_tail"}
PlanHead ==
  /\ HeadFits /\ s.plan = "none"
  /\ s' = [s EXCEPT !.plan = "head"]
Invalidate ==
  /\ s.plan = "head" /\ s.phase = "head_eligible"
  /\ s' = [s EXCEPT !.phase = "no_fit"]
RejectInvalidPlan ==
  /\ s.phase = "no_fit" /\ s.plan = "head" /\ ~s.refused /\ s.granted = "none"
  /\ IF Fault = "chooser_trusts_old_eligibility"
       THEN s' = [s EXCEPT !.granted = "head", !.headSpent = TRUE, !.eligibleAtGrant = HeadFits]
       ELSE s' = [s EXCEPT !.refused = TRUE, !.plan = "none"]
TailRecovers ==
  /\ s.phase = "no_fit" /\ s.refused
  /\ s' = [s EXCEPT !.phase = "stable_tail"]
ChooseTail ==
  /\ s.phase = "stable_tail" /\ TailFits /\ s.granted = "none"
  /\ Fault # "chooser_blocks_recovered_tail"
  /\ s' = [s EXCEPT !.granted = "tail", !.eligibleAtGrant = TailFits]
Background == s' = [s EXCEPT !.pulse = ~s.pulse]
Next == PlanHead \/ Invalidate \/ RejectInvalidPlan \/ TailRecovers \/ ChooseTail \/ Background
Spec == Init /\ [][Next]_vars /\ WF_vars(ChooseTail)
FreshEligibilityAtGrant == s.granted # "none" => s.eligibleAtGrant
HeadKeepsOrderAndCredit == s.headPosition = 1 /\ s.tailPosition = 2 /\ ~s.headSpent
ContinuouslyEligibleTailProgress == (s.phase = "stable_tail") ~> (s.granted = "tail")
NoChangingEligibilityWitness == ~(s.refused /\ s.phase = "stable_tail" /\ s.granted = "tail")
====
