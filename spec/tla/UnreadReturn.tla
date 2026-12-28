---------------------------- MODULE UnreadReturn ----------------------------
(* Finished results that nobody has read. After a day they come back to their sender, once and in one message; what is still unread a day
   later, or has a sender that no message reaches, goes to the person once, in at most one message a day. It is counted until it is read or decided. *)
EXTENDS Integers, FiniteSets
CONSTANTS Rules, Results
On(r) == r \in Rules
VARIABLES st, age, filed, said1, said2, reach, full, out, leadToday, leadMsgs, old, switches, bad
vars == <<st,age,filed,said1,said2,reach,full,out,leadToday,leadMsgs,old,switches,bad>>
None == [to |-> "none", what |-> {}, phase |-> "none"]
Init == /\ st = [r \in Results |-> "working"] /\ age = [r \in Results |-> 0] /\ filed = [r \in Results |-> FALSE]
        /\ said1 = [r \in Results |-> 0] /\ said2 = [r \in Results |-> 0] /\ reach \in BOOLEAN /\ full = FALSE /\ out = None
        /\ leadToday = FALSE /\ leadMsgs = 0 /\ old = FALSE /\ switches = 0 /\ bad = FALSE
Open(r) == st[r] = "open"
(* What every count and list shows. *)
Shown(r) == Open(r) /\ (On("filing-settles-nothing") \/ ~filed[r])
Finish(r) == st[r] = "working" /\ st' = [st EXCEPT ![r] = "open"] /\ UNCHANGED <<age,filed,said1,said2,reach,full,out,leadToday,leadMsgs,old,switches,bad>>
Read(r) == Open(r) /\ st' = [st EXCEPT ![r] = "closed"] /\ UNCHANGED <<age,filed,said1,said2,reach,full,out,leadToday,leadMsgs,old,switches,bad>>
Day == /\ \E r \in Results : Open(r) /\ (age[r] < 2 \/ leadToday)
       /\ age' = [r \in Results |-> IF Open(r) /\ age[r] < 2 THEN age[r]+1 ELSE age[r]] /\ leadToday' = FALSE /\ leadMsgs' = 0
       /\ UNCHANGED <<st,filed,said1,said2,reach,full,out,old,switches,bad>>
Reach == reach' = ~reach /\ UNCHANGED <<st,age,filed,said1,said2,full,out,leadToday,leadMsgs,old,switches,bad>>
Limit == full' = ~full /\ UNCHANGED <<st,age,filed,said1,said2,reach,out,leadToday,leadMsgs,old,switches,bad>>
Due1 == {r \in Results : Shown(r) /\ age[r] >= 1 /\ said1[r] = 0 /\ said2[r] = 0}
Due2 == {r \in Results : Shown(r) /\ said2[r] = 0 /\ (age[r] = 2 \/ (age[r] = 1 /\ ~reach))}
Cap(n) == IF n < 2 THEN n+1 ELSE 2
Mark(f,s) == [r \in Results |-> IF r \in s THEN Cap(f[r]) ELSE f[r]]
(* Stored in one step with the names in it, before it is sent. Without that rule the mark is made when the answer came. *)
Back == /\ ~old /\ out = None /\ Due1 # {} /\ reach /\ ~full
        /\ out' = [to |-> "sender", what |-> Due1, phase |-> "stored"]
        /\ said1' = (IF On("store-first") THEN Mark(said1,Due1) ELSE said1)
        /\ UNCHANGED <<st,age,filed,said2,reach,full,leadToday,leadMsgs,old,switches,bad>>
Lead == /\ ~old /\ out = None /\ Due2 # {} /\ (~leadToday \/ ~On("one-a-day"))
        /\ out' = [to |-> "lead", what |-> Due2, phase |-> "stored"] /\ leadToday' = TRUE /\ leadMsgs' = Cap(leadMsgs)
        /\ said2' = (IF On("store-first") THEN Mark(said2,Due2) ELSE said2)
        /\ UNCHANGED <<st,age,filed,said1,reach,full,old,switches,bad>>
Arrives == /\ out.phase = "stored" /\ out' = [out EXCEPT !.phase = "arrived"] /\ bad' = bad
        /\ UNCHANGED <<st,age,filed,said1,said2,reach,full,leadToday,leadMsgs,old,switches>>
Done == /\ out.phase = "arrived" /\ out' = None
        /\ said1' = (IF ~On("store-first") /\ out.to = "sender" THEN Mark(said1,out.what) ELSE said1)
        /\ said2' = (IF ~On("store-first") /\ out.to = "lead" THEN Mark(said2,out.what) ELSE said2)
        /\ UNCHANGED <<st,age,filed,reach,full,leadToday,leadMsgs,old,switches,bad>>
(* Dalan stops in the middle. A message that had arrived and has no mark goes again: `bad`. *)
Crash == /\ out # None /\ out' = None
        /\ bad' = (bad \/ (out.phase = "arrived" /\ ~On("store-first")))
        /\ UNCHANGED <<st,age,filed,said1,said2,reach,full,leadToday,leadMsgs,old,switches>>
(* The version before this one files what nobody decided, and sends neither message. *)
File(r) == old /\ Open(r) /\ age[r] = 2 /\ ~filed[r] /\ filed' = [filed EXCEPT ![r] = TRUE]
        /\ UNCHANGED <<st,age,said1,said2,reach,full,out,leadToday,leadMsgs,old,switches,bad>>
Switch == /\ switches < 2 /\ switches' = switches+1 /\ old' = ~old /\ out' = None
        /\ bad' = (bad \/ (out.phase = "arrived" /\ ~On("store-first")))
        /\ UNCHANGED <<st,age,filed,said1,said2,reach,full,leadToday,leadMsgs>>
Next == Day \/ Reach \/ Limit \/ Back \/ Lead \/ Arrives \/ Done \/ Crash \/ Switch \/ \E r \in Results : Finish(r) \/ Read(r) \/ File(r)
Fair == WF_vars(Day) /\ SF_vars(Lead) /\ WF_vars(Arrives) /\ WF_vars(Done)
Spec == Init /\ [][Next]_vars /\ Fair
CountedUntilRead == \A r \in Results : Open(r) => Shown(r)
OnceEach == ~bad /\ \A r \in Results : said1[r] <= 1 /\ said2[r] <= 1
OnePersonMessageADay == leadMsgs <= 1
SenderFirst == \A r \in Results : said2[r] > 0 => age[r] >= 1
PersonHears == \A r \in Results : <>[](~old) => (Open(r) ~> (st[r] = "closed" \/ said2[r] > 0))
=============================================================================
