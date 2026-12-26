---------------------------- MODULE ResultOwner ----------------------------
(* One result (or one question: `Kind`) and the line of those who answer for it: the helper that asked (1), the thread that started the
   helper (2), and the person's inbox (3), which always exists. docs/design/result-owner.md.

   Work outlives its contexts. A context is what an agent knows at one time: a session, the session after a move to another account,
   the same session after compaction. `Rules` is the design: with Today's rules each cause of loss that was found in real use fails here,
   with all rules it passes. `Events` is what may happen in one scenario; the full check allows all of it, in every order.

   Showing a result in a context that begins anyway starts nobody. A start does, and one result has one.
   Not modelled: clock times, limits, what the owner excluded (ThreadMessages.tla, HelperMessages.tla), two results. *)
EXTENDS Integers, FiniteSets
CONSTANTS Rules, Events, Kind, MaxSwitches
Agents == 1..2
On(r) == r \in Rules
May(e) == e \in Events
VARIABLES
  job,      \* working | ready | done : done is a recorded word of what became of it
  acts,     \* how often somebody acted on it
  gone,     \* agents that ended for good
  known,    \* ended agents of which Dalan knows
  own,      \* agents whose current context has the address that the job names
  told,     \* agents whose current context was told and still knows it
  second,   \* agents with an earlier context that was told and still runs: the second reader
  mark,     \* "announced", one for a job: today's mark
  took,     \* 0 | an agent whose context read the result (the receipt)
  other,    \* somebody else read it
  start,    \* none | stored | sent | arrived | unknown : the one record of a start
  whom,     \* whom it starts
  begun,    \* turns that this result started
  old,      \* TRUE while an older version runs
  shadow,   \* the older version's view of `start` when the two keep different records
  switches
vars == <<job,acts,gone,known,own,told,second,mark,took,other,start,whom,begun,old,shadow,switches>>

Init == /\ job = "working" /\ acts = 0 /\ gone = {} /\ known = {} /\ own = Agents /\ told = {} /\ second = {} /\ mark = FALSE /\ took = 0
        /\ other = FALSE /\ start = "none" /\ whom = 0 /\ begun = 0 /\ old = FALSE /\ shadow = FALSE /\ switches = 0

(* The rules that hold now. An older version has none of the new ones. *)
Has(r) == On(r) /\ ~old
(* Who answers now. It is worked out from the line at every look and never stored, so no crash can leave a result without an owner. *)
Answers == IF 1 \notin known THEN 1 ELSE IF ~Has("next-in-line") THEN 1 ELSE IF 2 \notin known THEN 2 ELSE 3

Finish == job = "working" /\ job' = "ready" /\ UNCHANGED <<acts,gone,known,own,told,second,mark,took,other,start,whom,begun,old,shadow,switches>>

(* Is the result still open for the agent whose context begins? *)
Open == /\ job = "ready"
        /\ (Has("until-done") \/ took = 0)                \* today a read closes it, also when nothing came of the read
        /\ (Has("owner-read") \/ ~other)                  \* today anybody's read closes it
        /\ (Has("mark-per-context") \/ ~mark)             \* today anybody's list closes it, and so does the first context
        /\ (Kind = "question" => Has("questions-too"))    \* today no context that begins is told of a question
Reaches(o) == Has("work-address") \/ o \in own
(* A context of agent o begins: `how` it began. After a move the earlier one may still run. After compaction and after a kill it is gone. *)
Begin(o, how) ==
        /\ May(how) /\ o \notin gone
        /\ own' = (IF how = "move" THEN own \ {o} ELSE own)
        /\ second' = (IF how = "move" /\ May("two-readers") /\ o \in told THEN second \cup {o} ELSE second)
        /\ LET show == Open /\ o = Answers /\ (how = "move" => Has("work-address")) /\ Reaches(o) IN
             /\ told' = (IF show THEN told \cup {o} ELSE told \ {o})
             /\ mark' = (mark \/ show)
        /\ UNCHANGED <<job,acts,gone,known,took,other,start,whom,begun,old,shadow,switches>>
Lists == May("other-lists") /\ job = "ready" /\ ~mark /\ mark' = TRUE
         /\ UNCHANGED <<job,acts,gone,known,own,told,second,took,other,start,whom,begun,old,shadow,switches>>
Reads == May("other-reads") /\ job = "ready" /\ ~other /\ other' = TRUE
         /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,took,start,whom,begun,old,shadow,switches>>
End(o) == /\ (o = 1 /\ May("helper-ends") \/ o = 2 /\ May("thread-ends")) /\ o \notin gone /\ gone' = gone \cup {o}
          /\ told' = told \ {o} /\ second' = second \ {o}
          /\ UNCHANGED <<job,acts,known,own,mark,took,other,start,whom,begun,old,shadow,switches>>
Learn(o) == /\ o \in gone \ known /\ known' = known \cup {o}
          /\ UNCHANGED <<job,acts,gone,own,told,second,mark,took,other,start,whom,begun,old,shadow,switches>>

(* A start. It is stored before it is sent. Both versions must read the same record. *)
Free == IF On("one-record") THEN start = "none" ELSE (IF old THEN ~shadow ELSE start \in {"none"}) \/ (start \in {"arrived","unknown"} /\ old /\ ~shadow)
Store(o) == /\ May("start") /\ job = "ready" /\ took = 0 /\ o = Answers /\ o \in Agents /\ Free
            /\ start' = "stored" /\ whom' = o /\ shadow' = (shadow \/ old)
            /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,took,other,begun,old,switches>>
Send   == start = "stored" /\ start' = "sent" /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,took,other,whom,begun,old,shadow,switches>>
NotSent == start = "stored" /\ start' = "none" /\ whom' = 0  \* it surely did not leave this computer, also after a restart that finds no ID of it
          /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,took,other,begun,old,shadow,switches>>
Arrive(sure) == /\ start = "sent" /\ (sure \/ May("answer-lost"))
          /\ start' = (IF sure THEN "arrived" ELSE IF On("keep-unknown") THEN "unknown" ELSE "none")
          /\ IF whom \in gone THEN UNCHANGED <<begun,told>>
             ELSE begun' = begun + 1 /\ told' = (IF job = "ready" THEN told \cup {whom} ELSE told)
          /\ UNCHANGED <<job,acts,gone,known,own,second,mark,took,other,whom,old,shadow,switches>>
Vanish == /\ start = "sent" /\ May("answer-lost") /\ start' = (IF On("keep-unknown") THEN "unknown" ELSE "none")
          /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,took,other,whom,begun,old,shadow,switches>>

(* A context that was told reads the result, and later says what became of it. Between the two it can be compacted or killed. *)
Read(o) == /\ o \in told \cup second /\ job = "ready" /\ took = 0 /\ took' = o
           /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,other,start,whom,begun,old,shadow,switches>>
Done(o) == /\ o \in told \cup second /\ took # 0 /\ (job = "ready" \/ (~On("first-word") /\ job = "done" /\ acts < 2))
           /\ job' = "done" /\ acts' = acts + 1 /\ told' = (IF o \in told THEN told \ {o} ELSE told)
           /\ second' = (IF o \in told THEN second ELSE second \ {o})
           /\ UNCHANGED <<gone,known,own,mark,took,other,start,whom,begun,old,shadow,switches>>
Switch == /\ May("version") /\ switches < MaxSwitches /\ switches' = switches + 1 /\ old' = ~old
          /\ UNCHANGED <<job,acts,gone,known,own,told,second,mark,took,other,start,whom,begun,shadow>>

Next == Finish \/ Lists \/ Reads \/ Send \/ NotSent \/ Arrive(TRUE) \/ Arrive(FALSE) \/ Vanish \/ Switch
        \/ \E o \in Agents : End(o) \/ Learn(o) \/ Store(o) \/ Read(o) \/ Done(o)
                              \/ Begin(o,"move") \/ Begin(o,"compact") \/ Begin(o,"kill") \/ Begin(o,"again")
(* The work goes on: a living agent gets a context again and again, and one that is told often enough reads and decides at some time.
   Nothing is assumed about a start: the promise holds when none ever arrives. *)
Fair == \A o \in Agents : /\ SF_vars(Read(o)) /\ SF_vars(Done(o)) /\ WF_vars(Learn(o))
                          /\ WF_vars(Begin(o,"move") \/ Begin(o,"compact") \/ Begin(o,"kill") \/ Begin(o,"again"))
Spec == Init /\ [][Next]_vars /\ WF_vars(Finish) /\ Fair

TypeOK == /\ job \in {"working","ready","done"} /\ acts \in 0..2 /\ took \in 0..2 /\ begun \in 0..3 /\ whom \in 0..2
          /\ start \in {"none","stored","sent","arrived","unknown"} /\ known \subseteq gone /\ gone \subseteq Agents
StartedOnce == begun <= 1
UsedOnce == acts <= 1
(* Exactly one answers for an open result, and once Dalan has looked it is a living agent or the person. *)
OneLivingOwner == (job = "ready" /\ ~old /\ known = gone) => Answers \in ({1,2} \ gone) \cup {3} /\ (Answers = 3 => gone = Agents)
(* A ready result gets a recorded word, or it stands before the person because every agent of the line has ended. *)
NotLost == <>[](~old) => ((job = "ready") ~> (job = "done" \/ gone = Agents))
=============================================================================
