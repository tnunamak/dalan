---------------------------- MODULE Attempts ----------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Cap, FailureOnly, BothJobs, Fault
Jobs == IF BothJobs THEN {"free", "pinned"} ELSE {"free"}
Workers == {"alpha", "beta", "foreign"}
Admitted(j) == IF j = "pinned" THEN {"alpha"} ELSE {"alpha", "beta"}
Reasons == {"tool_unavailable", "worker_dark", "handed_back"}
Outcomes == {"open", "succeeded", "cancelled", "tool_unavailable"}

VARIABLES attempts, outcome, writes, fresh, expired, cancelling, alternatives, late, restarted
durable == <<attempts, outcome, writes, fresh, expired, cancelling, alternatives>>
vars == <<attempts, outcome, writes, fresh, expired, cancelling, alternatives, late, restarted>>
Ord(j) == 1..Len(attempts[j])
Open(j) == {n \in Ord(j): attempts[j][n].stage # "ended"}
Used(j) == {attempts[j][n].target: n \in Ord(j)}
Eligible(j) == Admitted(j) \cap fresh
NextEligible(j) == Eligible(j) \ Used(j)
Row(w) == [target |-> w, holder |-> "none", stage |-> "offered",
           reason |-> "none", safe |-> FALSE]

Init ==
  /\ attempts = [j \in Jobs |-> <<>>]
  /\ outcome = [j \in Jobs |-> "open"]
  /\ writes = [j \in Jobs |-> 0]
  /\ fresh = Workers
  /\ expired = {}
  /\ cancelling = {}
  /\ alternatives = [j \in Jobs |-> {}]
  /\ late = FALSE /\ restarted = FALSE

Offer(j,w) ==
  /\ outcome[j] = "open" /\ j \notin (expired \cup cancelling)
  /\ (Open(j) = {} \/ Fault = "two-open")
  /\ Len(attempts[j]) < (IF Fault = "over-cap" THEN Cap+1 ELSE Cap)
  /\ w \in (IF Fault = "pin-drifts" /\ j = "pinned" THEN fresh \ Used(j) ELSE NextEligible(j))
  /\ attempts' = [attempts EXCEPT ![j] = Append(@, Row(w))]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, fresh, expired, cancelling, alternatives>>

Grant(j,n) ==
  /\ outcome[j] = "open" /\ j \notin (expired \cup cancelling)
  /\ attempts[j][n].stage = "offered"
  /\ attempts[j][n].target \in Eligible(j)
  /\ attempts' = [attempts EXCEPT ![j][n].stage = "running",
       ![j][n].holder = IF Fault = "wrong-holder" THEN "foreign" ELSE attempts[j][n].target]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, fresh, expired, cancelling, alternatives>>

Fail(j,n,r) ==
  /\ outcome[j] = "open" /\ attempts[j][n].stage = "running"
  /\ attempts' = [attempts EXCEPT ![j][n].stage = "held", ![j][n].reason = r]
  /\ fresh' = IF r = "tool_unavailable" THEN fresh \ {attempts[j][n].target} ELSE fresh
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, expired, cancelling, alternatives>>

Proof(j,n) ==
  /\ attempts[j][n].stage = "held" /\ ~attempts[j][n].safe
  /\ attempts' = [attempts EXCEPT ![j][n].safe = TRUE]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, fresh, expired, cancelling, alternatives>>

Close(j,n) ==
  /\ outcome[j] = "open"
  /\ \/ /\ attempts[j][n].stage = "held"
         /\ (attempts[j][n].safe \/ Fault = "unknown-stop")
     \/ /\ attempts[j][n].stage = "offered"
         /\ j \in (expired \cup cancelling)
  /\ attempts' = [attempts EXCEPT ![j][n].stage = "ended",
       ![j][n].reason = IF attempts[j][n].reason = "none" THEN "not_started" ELSE attempts[j][n].reason]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, fresh, expired, cancelling, alternatives>>

CancelIntent(j) ==
  /\ ~FailureOnly /\ outcome[j] = "open" /\ j \notin cancelling
  /\ cancelling' = cancelling \cup {j}
  /\ attempts' = [attempts EXCEPT ![j] = [n \in Ord(j) |->
       IF attempts[j][n].stage = "running" THEN
         [attempts[j][n] EXCEPT !.stage = "held", !.reason = "cancel_requested"]
       ELSE attempts[j][n]]]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, fresh, expired, alternatives>>

Finish(j,n) ==
  /\ ~FailureOnly /\ outcome[j] = "open" /\ j \notin cancelling
  /\ attempts[j][n].stage = "running"
  /\ attempts' = [attempts EXCEPT ![j][n].stage = "ended", ![j][n].reason = "succeeded"]
  /\ outcome' = [outcome EXCEPT ![j] = "succeeded"]
  /\ writes' = [writes EXCEPT ![j] = @ + 1]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<fresh, expired, cancelling, alternatives>>

Exhausted(j) ==
  /\ outcome[j] = "open" /\ Open(j) = {}
  /\ Len(attempts[j]) >= Cap \/ j \in expired

Settle(j) ==
  /\ outcome[j] = "open" \/ (Fault = "twice" /\ writes[j] = 1)
  /\ Open(j) = {}
  /\ j \in cancelling \/ Exhausted(j) \/ (Fault = "twice" /\ writes[j] = 1)
  /\ outcome' = [outcome EXCEPT ![j] = IF j \in cancelling THEN "cancelled" ELSE "tool_unavailable"]
  /\ writes' = [writes EXCEPT ![j] = @ + 1]
  /\ alternatives' = [alternatives EXCEPT ![j] = IF j \in cancelling THEN {} ELSE Eligible(j)]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<attempts, fresh, expired, cancelling>>

Expire(j) ==
  /\ outcome[j] = "open" /\ j \notin expired
  /\ expired' = expired \cup {j}
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<attempts, outcome, writes, fresh, cancelling, alternatives>>

RefuseLate(j,n) ==
  /\ attempts[j][n].stage = "ended"
  /\ attempts[j][n].holder # "none"
  /\ late' = TRUE /\ UNCHANGED restarted
  /\ IF Fault = "late-writes" THEN
       /\ alternatives' = [alternatives EXCEPT ![j] = { "foreign" }]
       /\ UNCHANGED <<attempts, outcome, writes, fresh, expired, cancelling>>
     ELSE UNCHANGED durable

MoveClaim(j,n) ==
  /\ Fault = "claim-moves" /\ j = "free"
  /\ attempts[j][n].target = "alpha" /\ attempts[j][n].holder = "alpha"
  /\ attempts' = [attempts EXCEPT ![j][n].target = "beta", ![j][n].holder = "beta"]
  /\ late' = FALSE /\ UNCHANGED restarted
  /\ UNCHANGED <<outcome, writes, fresh, expired, cancelling, alternatives>>

Restart ==
  /\ ~restarted /\ restarted' = TRUE
  /\ fresh' = {} /\ late' = FALSE
  /\ UNCHANGED <<attempts, outcome, writes, expired, cancelling, alternatives>>

Next ==
  \/ Restart
  \/ \E j \in Jobs, w \in Workers: Offer(j,w)
  \/ \E j \in Jobs: CancelIntent(j) \/ Settle(j) \/ Expire(j)
  \/ \E j \in Jobs: \E n \in Ord(j):
       Grant(j,n) \/ Proof(j,n) \/ Close(j,n) \/ Finish(j,n) \/ RefuseLate(j,n) \/ MoveClaim(j,n)
       \/ (\E r \in Reasons: Fail(j,n,r))

FairClock == WF_vars(Expire("free")) /\ (IF BothJobs THEN WF_vars(Expire("pinned")) ELSE TRUE)
FairDrain == WF_vars(Settle("free")) /\ (IF BothJobs THEN WF_vars(Settle("pinned")) ELSE TRUE)
Spec == Init /\ [][Next]_vars /\ FairClock /\ (IF Fault = "no-maintenance" THEN TRUE ELSE FairDrain)

TypeOK ==
  /\ fresh \subseteq Workers /\ expired \subseteq Jobs /\ cancelling \subseteq Jobs
  /\ outcome \in [Jobs -> Outcomes] /\ writes \in [Jobs -> Nat]
  /\ alternatives \in [Jobs -> SUBSET Workers] /\ late \in BOOLEAN /\ restarted \in BOOLEAN
  /\ \A j \in Jobs: \A n \in Ord(j):
       LET a == attempts[j][n] IN
       /\ a.target \in Workers /\ a.holder \in Workers \cup {"none"}
       /\ a.stage \in {"offered", "running", "held", "ended"}
       /\ a.reason \in Reasons \cup {"none", "not_started", "succeeded", "cancel_requested"}
       /\ a.safe \in BOOLEAN

AtMostOneOpen == \A j \in Jobs: Cardinality(Open(j)) <= 1
ClaimHasOneAttemptAndWorker ==
  \A j \in Jobs: \A n \in Ord(j):
    LET a == attempts[j][n] IN
    /\ a.holder # "none" => a.holder = a.target
    /\ a.stage \in {"running", "held"} => a.holder # "none"
AttemptCap == \A j \in Jobs: Len(attempts[j]) <= Cap
TerminalOnce ==
  \A j \in Jobs:
    /\ writes[j] = (IF outcome[j] = "open" THEN 0 ELSE 1)
    /\ outcome[j] # "open" => Open(j) = {}
PinStable == \A j \in Jobs: Used(j) \subseteq Admitted(j)
NoUnprovedRelease ==
  \A j \in Jobs: \A n \in Ord(j):
    LET a == attempts[j][n] IN
    a.stage = "ended" /\ a.holder # "none" /\ a.reason # "succeeded" => a.safe
ClaimStep ==
  \A j \in Jobs: \A n \in Ord(j):
    /\ n \in 1..Len(attempts'[j])
    /\ attempts'[j][n].target = attempts[j][n].target
    /\ attempts[j][n].holder # "none" => attempts'[j][n].holder = attempts[j][n].holder
ClaimNeverMoves == [][ClaimStep]_vars
LateReportNoWrite == [][late' => UNCHANGED durable]_vars
FailedAttemptsTerminate ==
  \A j \in Jobs: (FailureOnly /\ Exhausted(j)) ~> (outcome[j] = "tool_unavailable")
=============================================================================
