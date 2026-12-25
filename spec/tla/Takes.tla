----------------------------- MODULE Takes -----------------------------
\* Amendment 13: a worker that asks for work takes a job that nobody started, while the worker it waits for makes a late
\* first call. Both the claim and the take look first, wait (repository copy, preflight) and then decide in one Store
\* transaction. The look is not trusted: each transaction reads the job again. Asking for work is what takes a job, so a worker
\* may take one and never claim it, and "first" may be too busy to ask. Those are ordinary runs here, not faults.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Cap,      \* attempts a worker really started
          Movable,  \* FALSE: the sender named the worker and allowed no other
          Fault
Workers == {"first", "second", "third"}

VARIABLES target,   \* assignments.target_worker, the one column that says whose job it is
          status,   \* "queued", "claimed" or "finished"
          attempts, \* the ledger: [worker, granted, ended]
          rev,      \* the ledger revision
          live,     \* the workers whose claim is live
          claimPc,  \* what each worker's claim call has seen: "idle" or "seen"
          takePc,   \* the revision each worker's take has seen; 0 while there is none
          results   \* accepted results
vars == <<target,status,attempts,rev,live,claimPc,takePc,results>>

Cur == attempts[Len(attempts)]
Count(granted) == Cardinality({n \in 1..Len(attempts): attempts[n].granted=granted})
Started(w) == \E n \in 1..Len(attempts): attempts[n].worker=w /\ attempts[n].granted
\* "first" is the worker the job was placed on. Each other worker may leave it unstarted once; "first" may always take it back.
Left(w) == \E n \in 1..Len(attempts): attempts[n].worker=w /\ ~attempts[n].granted
MayTake(w) == w="first" \/ ~Left(w)
Row(w) == [worker |-> w, granted |-> FALSE, ended |-> FALSE]
End(row) == [row EXCEPT !.ended=TRUE]
MoveTo(w) == Append([attempts EXCEPT ![Len(attempts)]=End(@)], Row(w))

Init ==
  /\ target="first" /\ status="queued" /\ attempts= <<Row("first")>> /\ rev=1
  /\ live={} /\ claimPc=[w \in Workers |-> "idle"] /\ takePc=[w \in Workers |-> 0] /\ results=0

\* A claim call finds the job in the worker's list, then waits for its preflight.
ClaimLook(w) ==
  /\ claimPc[w]="idle" /\ status="queued" /\ target=w
  /\ claimPc'=[claimPc EXCEPT ![w]="seen"]
  /\ UNCHANGED <<target,status,attempts,rev,live,takePc,results>>

ClaimCommit(w) ==
  /\ claimPc[w]="seen"
  /\ claimPc'=[claimPc EXCEPT ![w]="idle"]
  /\ IF status="queued" /\ (target=w \/ Fault="claim-trusts-look")
     THEN /\ status'="claimed" /\ live'=live \cup {w} /\ rev'=rev+1
          /\ attempts'=[attempts EXCEPT ![Len(attempts)].granted=TRUE]
     ELSE UNCHANGED <<status,live,rev,attempts>>
  /\ UNCHANGED <<target,takePc,results>>

Takeable(w) ==
  /\ Movable \/ Fault="named-moves"
  /\ status="queued" /\ target#w /\ ~Cur.granted /\ ~Started(w)
  /\ Count(TRUE)<Cap /\ (MayTake(w) \/ Fault="no-bound")

TakeLook(w) ==
  /\ takePc[w]=0 /\ Takeable(w)
  /\ takePc'=[takePc EXCEPT ![w]=rev]
  /\ UNCHANGED <<target,status,attempts,rev,live,claimPc,results>>

TakeCommit(w) ==
  /\ takePc[w]#0
  /\ takePc'=[takePc EXCEPT ![w]=0]
  /\ IF Fault="take-trusts-look" \/ (rev=takePc[w] /\ Takeable(w))
     THEN /\ target'=w /\ attempts'=MoveTo(w) /\ rev'=rev+1 /\ status'="queued"
     ELSE UNCHANGED <<target,attempts,rev,status>>
  /\ UNCHANGED <<live,claimPc,results>>

\* The regular pass: a job left unstarted for the silence limit goes back to "first", which need not ask or have a free place.
\* A send naming "first" was accepted, so no comparison with the worker that has the job may close this way.
GiveBack ==
  /\ Fault#"no-way-back" /\ Takeable("first")
  /\ target'="first" /\ attempts'=MoveTo("first") /\ rev'=rev+1
  /\ UNCHANGED <<status,live,claimPc,takePc,results>>

\* The hand-back limit is another rule: here hand-backs just end at some point.
HandBackUntil == 8
\* The holder gives the job back: the attempt has a grant, so it is not an unstarted job and no take may have it.
HandBack(w) ==
  /\ w \in live /\ status="claimed" /\ rev<HandBackUntil
  /\ live'=live \ {w} /\ status'="queued" /\ rev'=rev+1
  /\ UNCHANGED <<target,attempts,claimPc,takePc,results>>

\* The existing move of a started attempt whose run has ended (declined, went quiet). It needs a worker that never started it.
MoveOn(w) ==
  /\ Movable /\ status="queued" /\ Cur.granted /\ live={} /\ target#w /\ ~Started(w) /\ Count(TRUE)<Cap
  /\ target'=w /\ attempts'=MoveTo(w) /\ rev'=rev+1
  /\ UNCHANGED <<status,live,claimPc,takePc,results>>

Report(w) ==
  /\ w \in live
  /\ live'=live \ {w} /\ results'=results+1 /\ status'="finished"
  /\ UNCHANGED <<target,attempts,rev,claimPc,takePc>>

Next == GiveBack \/ \E w \in Workers: ClaimLook(w) \/ ClaimCommit(w) \/ TakeLook(w) \/ TakeCommit(w) \/ HandBack(w) \/ MoveOn(w) \/ Report(w)
\* Nothing is assumed about who asks for work, only that "first" gets to the jobs that are its own.
Spec == Init /\ [][Next]_vars /\ WF_vars(GiveBack) /\ WF_vars(ClaimLook("first")) /\ WF_vars(ClaimCommit("first"))

OneHolder == Cardinality(live)<=1
HolderIsTarget == live \subseteq {target}
OneResult == results<=1
StartedWithinCap == Count(TRUE)<=Cap
ListIsBounded == Count(FALSE)<=2*Cardinality(Workers)
NamedStays == Movable \/ target="first"
OneOpenAttempt == \A n \in 1..Len(attempts): attempts[n].ended <=> n<Len(attempts)
\* A job that has a live claim never changes worker.
NoMoveWhileHeld == [][live#{} /\ live'#{} => target'=target]_vars
\* However often others take the job and leave it, somebody starts it.
SomebodyStarts == <>(\E n \in 1..Len(attempts): attempts[n].granted)
========================================================================
