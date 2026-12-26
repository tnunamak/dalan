---------------------------- MODULE ResultOwner ----------------------------
(* One finished result, or one question of a worker (`Kind`), and those who answer for it in turn: the agent that sent the job (1), the
   agent that started that one as a helper (2), and the person (3), who is always there. docs/design/result-owner.md.

   Three facts from real use shape the model. An agent that ended its turn may never begin another one (`idle`), so no promise may lean on
   it. An agent that works on begins turns or calls Dalan, so telling it then costs no start. And nobody can see from outside whether a quiet
   agent will come back, so the owner is worked out from the time that has passed and never from a guess about its health.

   `Rules` is the design: with the rules of 0.9.130 each real cause of loss fails here, with all rules it passes. `Events` is what may
   happen in one scenario; the full check allows all of it in every order. `Address` is whom the job names: "agent" (its sender), "digest" (a
   reader that is not its sender), "person" (a question that only a person may decide) or "nobody" (sent from a terminal).
   Not modelled: clock times, what the owner excluded from starts (ThreadMessages.tla, HelperMessages.tla), two results in one message. *)
EXTENDS Integers, FiniteSets
CONSTANTS Rules, Events, Kind, Address, MaxSwitches
Agents == 1..2
May(e) == e \in Events
VARIABLES
  job,      \* working | ready | corrected | done | dropped : corrected is closed as long as a newer job replaces it; done is a read answer, a decided patch or an answered question; dropped was closed and nobody of the line had seen it
  waited,   \* how many of the two times to take it have passed since it was ready
  live,     \* each agent: busy | idle | gone
  moved,    \* agents that go on as another session than the one that the job names
  told,     \* agents whose current context was told
  second,   \* agents with an earlier context that was told and still runs
  announced,\* one mark for a job: how 0.9.130 remembers that a session that began was told
  taken,    \* an agent has read it
  receipt,  \* Dalan has a record of that read
  acts,     \* how often somebody applied, decided or answered it
  repeated, \* a start went out for something that was read already
  start,    \* none | stored | sent | arrived | unknown : the one record of a start
  whom,     \* whom it starts
  begun,    \* turns that it started
  full,     \* the limit of starts is used up
  old,      \* an older version runs
  shadow,   \* the older version's own record of a start, if the two keep different ones
  switches,
  above,    \* Dalan knows an agent above the sender. It never changes: there is one, or there is none, or T3 cannot say
  sentold,  \* an older version stored the job
  early     \* who read it before it was their turn: 0 nobody, 2 the agent above the sender, 3 the person; 4: somebody marked the job as read while it still worked
vars == <<job,waited,live,moved,told,second,announced,taken,receipt,acts,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>

On(r) == r \in Rules
Has(r) == On(r) /\ ~old          \* an older version has none of the new rules

Init == /\ job = "working" /\ waited = 0 /\ live = [a \in Agents |-> "busy"] /\ moved = {} /\ told = {} /\ second = {}
        /\ announced = FALSE /\ taken = FALSE /\ receipt = FALSE /\ acts = 0 /\ repeated = FALSE /\ start = "none" /\ whom = 0 /\ begun = 0
        /\ full = FALSE /\ old \in (IF May("sent-before") THEN {TRUE,FALSE} ELSE {FALSE}) /\ sentold = old
        /\ above \in (IF May("no-parent") THEN {TRUE,FALSE} ELSE {TRUE}) /\ shadow = FALSE /\ switches = 0 /\ early = 0

(* The one who answers for it now: a function of the job and the time, never stored, so no crash and no version can lose or double it. *)
Sent == Address = "agent" \/ (Address = "digest" /\ Has("sender-stored") /\ ~sentold)
Owner == IF ~Sent THEN (IF Has("person-list") THEN 3 ELSE 0)
         ELSE IF waited = 0 \/ ~(Has("pass-on") \/ Has("person-list")) THEN 1
         ELSE IF waited = 1 /\ above /\ Has("pass-on") THEN 2
         ELSE IF Has("person-list") THEN 3 ELSE 2
(* It stands on the person's list, which every way to look at Dalan shows. *)
BeforePerson == job = "ready" /\ Has("person-list") /\ Owner = 3
(* Everyone it was handed to keeps hearing of it: a quiet sender may come back, and the first word closes it for all. *)
MayTell(a) == Sent /\ a <= Owner /\ (a = 2 => above /\ Has("pass-on"))

(* The thread that sent the job is stored with it, by 0.9.130 too. So a moved agent is recognized whenever it moved. *)
Known(a) == a \notin moved \/ Has("work-address")

Finish == job = "working" /\ job' = (IF early = 4 THEN "dropped" ELSE "ready")
          /\ UNCHANGED <<acts,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* An early read by one of the line counts from its turn on. Until then it takes nothing from those before it. *)
Wait == job = "ready" /\ waited < 2 /\ waited' = waited + 1
        /\ job' = (IF Kind = "answer" /\ early # 0 /\ (early = 2 \/ ~above \/ waited = 1) THEN "done" ELSE job)
        /\ UNCHANGED <<acts,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>

(* A busy agent begins its next turn, or gets a reply of Dalan. *)
Turn(a) == /\ live[a] = "busy" /\ job = "ready" /\ a \notin told /\ Has("turn-tells") /\ MayTell(a) /\ Known(a)
           /\ told' = told \cup {a}
           /\ UNCHANGED <<acts,job,waited,live,moved,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* The sender thinks of it by itself, for example because it waits for the job. It may, and it may not. *)
Remember == /\ live[1] = "busy" /\ job = "ready" /\ 1 \notin told /\ Address # "person" /\ told' = told \cup {1}
           /\ UNCHANGED <<acts,job,waited,live,moved,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* A new session begins. 0.9.130 tells it then, once for a job, of a result and not of a question. *)
Session(a) == /\ May("new-session") /\ live[a] # "gone" /\ live' = [live EXCEPT ![a] = "busy"]
           /\ LET show == job = "ready" /\ a = 1 /\ MayTell(a) /\ Known(a) /\ Kind # "question" /\ ~announced /\ ~receipt IN
                told' = (IF show THEN told \cup {a} ELSE told \ {a}) /\ announced' = (announced \/ show)
           /\ UNCHANGED <<acts,job,waited,moved,second,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Compact(a) == /\ May("compact") /\ live[a] = "busy" /\ a \in told /\ told' = told \ {a}
           /\ UNCHANGED <<acts,job,waited,live,moved,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* The conversation goes on as another session, on another account. The earlier one may still run for a while. *)
Move(a) == /\ May("move") /\ live[a] # "gone" /\ a \notin moved /\ moved' = moved \cup {a}
           /\ told' = told \ {a} /\ second' = (IF a \in told THEN second \cup {a} ELSE second)
           /\ UNCHANGED <<acts,job,waited,live,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Rest(a) == /\ May("rest") /\ live[a] = "busy" /\ live' = [live EXCEPT ![a] = "idle"]
           /\ UNCHANGED <<acts,job,waited,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Wake(a) == /\ May("wake") /\ live[a] = "idle" /\ live' = [live EXCEPT ![a] = "busy"]
           /\ UNCHANGED <<acts,job,waited,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
End(a) ==  /\ May("end") /\ live[a] # "gone" /\ live' = [live EXCEPT ![a] = "gone"] /\ told' = told \ {a} /\ second' = second \ {a}
           /\ UNCHANGED <<acts,job,waited,moved,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Fill == May("limit") /\ ~full /\ full' = TRUE
           /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,old,shadow,switches,above,sentold,early>>

(* A start: at most one for a result, whoever it goes to. It is stored before it is sent, in a record that both versions read. *)
Free == IF On("one-record") THEN start = "none" ELSE (IF old THEN ~shadow ELSE start = "none")
Store(a) == /\ May("start") /\ job = "ready" /\ Address = "agent" /\ a = Owner /\ a \in Agents /\ (a = 2 => above) /\ ~receipt /\ ~full /\ Free
            /\ start' = "stored" /\ whom' = a /\ shadow' = (shadow \/ old) /\ repeated' = (repeated \/ taken)
            /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,begun,full,old,switches,above,sentold,early>>
Send == start = "stored" /\ start' = "sent"
            /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,repeated,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* It surely did not leave this computer. *)
NotSent == start = "stored" /\ start' = "none" /\ whom' = 0
            /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,repeated,begun,full,old,shadow,switches,above,sentold,early>>
Lost == IF On("keep-unknown") THEN "unknown" ELSE "none"
Arrive(sure) == /\ start = "sent" /\ (sure \/ May("answer-lost")) /\ start' = (IF sure THEN "arrived" ELSE Lost)
            /\ live' = (IF live[whom] = "gone" THEN live ELSE [live EXCEPT ![whom] = "busy"])
            /\ begun' = (IF live[whom] = "gone" THEN begun ELSE begun + 1)
            /\ told' = (IF live[whom] = "gone" \/ job # "ready" THEN told ELSE told \cup {whom})
            /\ UNCHANGED <<acts,job,waited,moved,second,announced,taken,receipt,repeated,whom,full,old,shadow,switches,above,sentold,early>>
Vanish == /\ start = "sent" /\ May("answer-lost") /\ start' = Lost
            /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,repeated,whom,begun,full,old,shadow,switches,above,sentold,early>>

(* A told agent reads. An answer is done then; a patch waits for its decision, a question for its answer. Whoever comes second is told that
   it is closed. In 0.9.130 some reads leave no receipt. *)
Reads(a) == (a \in told /\ live[a] = "busy") \/ a \in second
Read(a) == /\ Reads(a) /\ job = "ready" /\ ~taken /\ taken' = TRUE
           /\ receipt' \in (IF Has("reads-count") THEN {TRUE} ELSE {TRUE,FALSE})
           /\ job' = (IF Kind = "answer" /\ receipt' THEN "done" ELSE job)
           /\ waited' = (IF Has("keeps-place") \/ ~On("pass-on") THEN waited ELSE 0)     \* time counts more slowly from here on, and never backwards
           /\ UNCHANGED <<acts,live,moved,told,second,announced,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Decide(a) == /\ Reads(a) /\ taken /\ (job = "ready" \/ (~On("first-word") /\ job = "done" /\ acts = 1)) /\ job' = "done" /\ acts' = acts + 1
           /\ UNCHANGED <<waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* Someone else looks at it, or one of the line before its turn. It closes nothing for those that it belongs to. *)
Look == /\ May("look") /\ job = "ready" /\ ~taken /\ early = 0 /\ Owner # 3
           /\ job' = (IF Has("own-reads") THEN job ELSE "dropped")
           /\ early' \in (IF Has("own-reads") /\ Has("person-list") THEN {0,3} \cup (IF above THEN {2} ELSE {}) ELSE {0})
           /\ UNCHANGED <<acts,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold>>
(* Somebody marks the job as read, because of its question, before its result is there. *)
MarkEarly == /\ May("mark") /\ job = "working" /\ early = 0 /\ early' = (IF Has("marks-results") THEN 0 ELSE 4)
           /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold>>
(* A newer job corrects it: what counts is the correction. When that one is cancelled, the original counts again. *)
Correct == /\ May("correct") /\ job = "ready" /\ job' = "corrected"
           /\ UNCHANGED <<acts,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Uncorrect == /\ May("correct") /\ job = "corrected" /\ job' = (IF Has("stands-again") THEN "ready" ELSE "dropped")
           /\ UNCHANGED <<acts,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* The person closes what stands before them. *)
Closes == /\ May("person-acts") /\ BeforePerson /\ job' = "done" /\ acts' = acts + 1
           /\ UNCHANGED <<waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* The sender takes a job that says "queued" for one that no worker began, and cancels it. A cancel is never refused; its reply names the
   question that it ended, so the sender can send the work again with the answer. *)
Cancel == /\ May("cancel") /\ Kind = "question" /\ job = "ready" /\ live[1] = "busy" /\ 1 \notin told
           /\ told' = (IF Has("cancel-tells") THEN told \cup {1} ELSE told) /\ job' = (IF Has("cancel-tells") THEN "done" ELSE "dropped")
           /\ UNCHANGED <<acts,waited,live,moved,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
(* Dalan files a result that nobody decided for a week. 0.9.130 takes its own filing for a decision in some places. *)
File == /\ May("filed") /\ job = "ready" /\ ~taken /\ waited = 2 /\ ~Has("filing-closes-nothing") /\ Kind # "question" /\ job' = "dropped"
           /\ UNCHANGED <<acts,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,old,shadow,switches,above,sentold,early>>
Switch == /\ May("version") /\ switches < MaxSwitches /\ switches' = switches + 1 /\ old' = ~old
          /\ UNCHANGED <<acts,job,waited,live,moved,told,second,announced,taken,receipt,repeated,start,whom,begun,full,shadow,above,sentold,early>>

Next == Finish \/ Wait \/ Fill \/ Send \/ NotSent \/ Arrive(TRUE) \/ Arrive(FALSE) \/ Vanish \/ Cancel \/ Look \/ MarkEarly \/ Correct \/ Uncorrect \/ Closes \/ Remember \/ File \/ Switch
        \/ \E a \in Agents : Turn(a) \/ Session(a) \/ Compact(a) \/ Move(a) \/ Rest(a) \/ Wake(a) \/ End(a) \/ Store(a) \/ Read(a) \/ Decide(a)
(* Time passes, and an agent that stays busy goes on: it begins turns, and reads and decides what it was told. Nothing is assumed about an
   idle agent, a new session or a start. *)
Fair == WF_vars(Finish) /\ WF_vars(Wait) /\ \A a \in Agents : SF_vars(Turn(a)) /\ SF_vars(Read(a)) /\ SF_vars(Decide(a))
Spec == Init /\ [][Next]_vars /\ Fair

TypeOK == /\ job \in {"working","ready","corrected","done","dropped"} /\ waited \in 0..2 /\ begun \in 0..3 /\ acts \in 0..2 /\ whom \in 0..2
          /\ start \in {"none","stored","sent","arrived","unknown"} /\ live \in [Agents -> {"busy","idle","gone"}]
StartedOnce == begun <= 1
UsedOnce == acts <= 1
(* Not across versions: a read that 0.9.130 did not record stays unknown. *)
Before == switches > 0 \/ sentold
NothingRepeated == repeated => Before
NotDropped == job = "dropped" => Before
(* While this version runs, one answers for each open result, and the person only when no agent took it in its time or none was named. *)
OneOwner == (job = "ready" /\ On("person-list") /\ On("pass-on") /\ ~old) =>
               Owner \in 1..3 /\ (Owner = 3 <=> BeforePerson) /\ (Owner = 2 => above) /\ (Owner = 3 => ~Sent \/ waited = 2 \/ (waited = 1 /\ ~above))
(* What stands before the person stays there until it is done. *)
StaysThere == [][(BeforePerson /\ ~old') => (BeforePerson' \/ job' \in {"done","corrected"})]_vars
(* No result is lost: it is taken, or it stands before the person. *)
NotLost == <>[](~old) => ((job = "ready") ~> (job \in {"done","dropped","corrected"} \/ BeforePerson))
(* The person is not the crutch: while an agent of the line stays at work, an agent takes it, however often it is compacted or moved. *)
AgentTakes(a) == (<>[](~old) /\ (Address = "agent" \/ (Address = "digest" /\ ~sentold)) /\ (a = 2 => above) /\ <>[](live[a] = "busy")) => <>(job \in {"done","dropped","corrected"})
SenderTakes == AgentTakes(1)
ParentTakes == AgentTakes(2)
=============================================================================
