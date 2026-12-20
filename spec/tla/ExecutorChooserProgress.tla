---- MODULE ExecutorChooserProgress ----
CONSTANT Fault
VARIABLE s
vars == <<s>>
\* Two jobs retain their original order. A fixed compatible executor and available
\* capacity are explicit scenario assumptions, not a guarantee of live readiness.
Init == s = [head |-> "queued", tail |-> "waiting_input", running |-> "none", pulse |-> FALSE]
HeadFits == FALSE
TailFits == s.tail = "queued"
OfferTail ==
  /\ s.tail = "waiting_input"
  /\ s' = [s EXCEPT !.tail = "queued"]
Background == s' = [s EXCEPT !.pulse = ~s.pulse]
Choose ==
  /\ s.running = "none" /\ TailFits
  /\ (HeadFits \/ Fault # "block_on_head")
  /\ s' = [s EXCEPT !.tail = "running", !.running = "tail"]
Next == OfferTail \/ Background \/ Choose
Spec == Init /\ [][Next]_vars /\ WF_vars(Choose)
SpecWithoutFairness == Init /\ [][Next]_vars
CompatibleTailProgress == (s.tail = "queued") ~> (s.tail = "running")
HeadRetainsPosition == s.head = "queued"
NoSkipWitness == ~(s.head = "queued" /\ s.tail = "running" /\ s.running = "tail")
====
