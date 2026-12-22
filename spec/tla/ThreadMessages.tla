--------------------------- MODULE ThreadMessages ---------------------------
(* One T3 thread that sent jobs, and the messages Dalan sends it when results are ready (src/thread-messages.mjs).
   Each action is one indivisible step in the code: a database transaction, one request to T3, or something the person or T3 does.
   `Fault` breaks one rule on purpose, so the check is seen to fail. Not modelled: clock times (grace, spacing), several threads,
   questions as a second kind of item, quiet hours. *)
EXTENDS Integers, FiniteSets
CONSTANTS Items, MaxMessages, MaxSends, Limit, MaxCrashes, MaxLosses, MaxStops, Fault
Messages == 1..MaxMessages
VARIABLES
  item,      \* working | ready | read : the job, and whether somebody read its result
  told,      \* the message that named the item; 0 is none (thread_message_items)
  msg,       \* none | sending | accepted | delivered | unknown (thread_messages.state)
  names,     \* the items that the text of a message names; for the rule only, the code keeps it as `told`
  counted,   \* messages counted against the limit (thread_messages.start_ms)
  sends,     \* how often a message was sent
  pc,        \* idle | looked | sending : one visit of the running server; nothing here survives a crash
  view,      \* the thread's state that this visit read from T3
  saw,       \* whether that read showed the message of this visit
  cur,       \* the message of this visit; 0 is none
  on,        \* the owner's switch
  thread,    \* idle | running | stopped
  wire,      \* the frames that T3 has not handled yet, a set because the ID makes two frames of one message equal
  shown,     \* how often the thread shows a message
  begun,     \* messages that started a turn
  late,      \* messages in a turn that another one started, for which T3 may still start a turn after that one
  no,        \* messages that T3 refused; it keeps the refusal under the ID
  stale,     \* messages that were stored before the owner turned it off and on again
  crashes, losses, stops
vars == <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>

Init == /\ item = [i \in Items |-> "working"] /\ told = [i \in Items |-> 0] /\ msg = [m \in Messages |-> "none"] /\ names = [m \in Messages |-> {}]
        /\ counted = {} /\ sends = [m \in Messages |-> 0] /\ pc = "idle" /\ view = "idle" /\ saw = FALSE /\ cur = 0 /\ on = TRUE /\ thread = "idle"
        /\ wire = {} /\ shown = [m \in Messages |-> 0] /\ begun = {} /\ late = {} /\ no = {} /\ stale = {} /\ crashes = 0 /\ losses = 0 /\ stops = 0

Unread(m) == {i \in Items : told[i] = m /\ item[i] = "ready"}
Ready == {i \in Items : item[i] = "ready" /\ told[i] = 0}
Pending == {m \in Messages : msg[m] = "sending"}
Open == {m \in Messages : msg[m] \in {"sending","accepted"}}
Free == {m \in Messages : msg[m] = "none" /\ sends[m] = 0 /\ m \notin no}

Finish(i) == item[i] = "working" /\ item' = [item EXCEPT ![i] = "ready"]
             /\ UNCHANGED <<told,names,msg,counted,sends,pc,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>
Read(i)   == item[i] = "ready" /\ item' = [item EXCEPT ![i] = "read"]
             /\ UNCHANGED <<told,names,msg,counted,sends,pc,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>
Switch    == on' = ~on /\ stops < MaxStops /\ stops' = stops + 1 /\ stale' = (IF on THEN stale ELSE {m \in Messages : msg[m] # "none"})
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,thread,wire,shown,begun,late,no,crashes,losses>>

(* The person and T3 *)
Stop      == thread # "stopped" /\ stops < MaxStops /\ thread' = "stopped" /\ stops' = stops + 1
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,wire,shown,begun,late,no,stale,crashes,losses>>
PersonStarts == thread # "running" /\ thread' = "running"
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,wire,shown,begun,late,no,stale,crashes,losses,stops>>
TurnEnds  == thread = "running" /\ thread' = "idle"
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,wire,shown,begun,late,no,stale,crashes,losses,stops>>

(* visit(): read the thread. `cur` is a message to look for again (lookAgain), or 0 for a new one (tell). *)
Look == /\ pc = "idle" /\ on
        /\ \/ Open # {} /\ cur' \in Open
           \/ Pending = {} /\ Ready # {} /\ cur' = 0
        /\ pc' = "looked" /\ view' = thread /\ saw' \in (IF cur' # 0 /\ shown[cur'] > 0 THEN {TRUE,FALSE} ELSE {FALSE})  \* T3's short view may leave an old message out
        /\ UNCHANGED <<item,told,names,msg,counted,sends,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>

WithinLimit == Fault = "no-limit" \/ Cardinality(counted \ {cur}) < Limit
(* The transaction in tell(): decide, and store the message before it is sent. *)
Store == /\ pc = "looked" /\ cur = 0
         /\ IF on /\ view # "stopped" /\ Ready # {} /\ Free # {} /\ WithinLimit
            THEN LET m == CHOOSE x \in Free : \A y \in Free : x <= y IN
                 /\ cur' = m /\ pc' = "sending" /\ sends' = [sends EXCEPT ![m] = 1] /\ names' = [names EXCEPT ![m] = Ready]
                 /\ counted' = (IF Fault = "count-when-shown" THEN counted ELSE counted \cup {m})
                 /\ IF Fault = "store-after-send" THEN UNCHANGED <<msg,told>>
                    ELSE msg' = [msg EXCEPT ![m] = "sending"] /\ told' = [i \in Items |-> IF i \in Ready THEN m ELSE told[i]]
            ELSE pc' = "idle" /\ UNCHANGED <<cur,sends,counted,msg,told,names>>
         /\ UNCHANGED <<item,view,saw,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>
(* learn(): T3 has the message. Its record says that it started or joined a turn, or that is not settled (yet). *)
Learn == \E recordShows \in BOOLEAN :
         /\ recordShows => (cur \notin late \/ Fault = "joined-at-once")
         /\ counted' = IF recordShows THEN (IF cur \in begun THEN counted \cup {cur} ELSE counted \ {cur}) ELSE counted
         /\ msg' = [msg EXCEPT ![cur] = IF recordShows THEN "delivered" ELSE "accepted"]
(* The transaction in lookAgain(): it arrived, it is not wanted any more, or it goes again under the same ID. *)
Again == /\ pc = "looked" /\ cur # 0
         /\ \/ saw /\ Learn /\ pc' = "idle" /\ UNCHANGED <<sends,told,names,cur>>
            \/ ~saw /\ msg[cur] = "accepted" /\ Fault # "resend-accepted" /\ pc' = "idle" /\ UNCHANGED <<msg,counted,sends,told,names,cur>>
            \/ ~saw /\ (msg[cur] = "sending" \/ Fault = "resend-accepted") /\ (cur \in stale \/ sends[cur] >= MaxSends \/ Unread(cur) = {})
               /\ msg' = [msg EXCEPT ![cur] = "unknown"] /\ pc' = "idle" /\ UNCHANGED <<sends,counted,told,names,cur>>
            \/ ~saw /\ (msg[cur] = "sending" \/ Fault = "resend-accepted") /\ cur \notin stale /\ sends[cur] < MaxSends /\ Unread(cur) # {}
               /\ IF on /\ (view # "stopped" \/ Fault = "resend-to-stopped") /\ WithinLimit
                  THEN IF Fault = "new-id" /\ Free # {}
                       THEN LET m == CHOOSE x \in Free : TRUE IN /\ cur' = m /\ pc' = "sending" /\ sends' = [sends EXCEPT ![m] = 1]
                              /\ msg' = [msg EXCEPT ![m] = "sending", ![cur] = "unknown"]
                              /\ told' = [i \in Items |-> IF told[i] = cur THEN m ELSE told[i]] /\ names' = [names EXCEPT ![m] = names[cur]] /\ UNCHANGED counted
                       ELSE /\ pc' = "sending" /\ sends' = [sends EXCEPT ![cur] = @ + 1] /\ UNCHANGED <<msg,told,names,cur>>
                            /\ counted' = counted \cup {cur}
                  ELSE pc' = "idle" /\ UNCHANGED <<sends,counted,msg,told,names,cur>>
         /\ UNCHANGED <<item,view,saw,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>

(* The request to T3. The owner's rules are asked again as the frame leaves (`allowed`). NotSent: it did not leave. *)
Send    == /\ pc = "sending" /\ ((on /\ cur \notin stale) \/ Fault = "no-last-check") /\ wire' = wire \cup {cur} /\ pc' = "sent"
           /\ UNCHANGED <<item,told,names,msg,counted,sends,view,saw,cur,on,thread,shown,begun,late,no,stale,crashes,losses,stops>>
NotSent == /\ pc = "sending" /\ pc' = "idle"
           /\ IF on /\ cur \notin stale THEN losses < MaxLosses /\ losses' = losses + 1 ELSE UNCHANGED losses
           /\ IF sends[cur] = 1 /\ msg[cur] = "sending" /\ Fault # "forget-nothing"
              THEN msg' = [msg EXCEPT ![cur] = "none"] /\ told' = [i \in Items |-> IF told[i] = cur THEN 0 ELSE told[i]]
                   /\ counted' = counted \ {cur} /\ sends' = [sends EXCEPT ![cur] = 0] /\ names' = [names EXCEPT ![cur] = {}]
              ELSE sends' = [sends EXCEPT ![cur] = @ - 1] /\ UNCHANGED <<msg,told,names,counted>>  \* it did not leave, so it is not one of the sends
           /\ UNCHANGED <<item,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,stops>>
Record(m) == IF Fault = "store-after-send" THEN told' = [i \in Items |-> IF i \in Ready THEN m ELSE told[i]] ELSE UNCHANGED told
Answer  == /\ pc = "sent" /\ shown[cur] > 0 /\ Record(cur) /\ Learn /\ pc' = "idle"
           /\ UNCHANGED <<item,names,sends,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>
(* T3 answers that it refused this message before: nothing of it will arrive, so the jobs are ready again. *)
Refused == /\ pc = "sent" /\ cur \in no /\ pc' = "idle" /\ msg' = [msg EXCEPT ![cur] = "none"] /\ told' = [i \in Items |-> IF told[i] = cur THEN 0 ELSE told[i]]
           /\ counted' = counted \ {cur} /\ sends' = [sends EXCEPT ![cur] = 0] /\ names' = [names EXCEPT ![cur] = {}]
           /\ UNCHANGED <<item,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>
AnswerLost == /\ pc = "sent" /\ pc' = "idle"
           /\ UNCHANGED <<item,told,names,msg,counted,sends,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,crashes,losses,stops>>
(* T3 handles a frame: a message ID it knows changes nothing. *)
Arrive(m) == /\ m \in wire /\ m \notin no /\ wire' = wire \ {m}
             /\ IF shown[m] = 0 \/ Fault = "t3-forgets-ids"
                THEN /\ shown' = [shown EXCEPT ![m] = @ + 1]
                     /\ IF thread = "running" THEN late' = late \cup {m} /\ UNCHANGED <<thread,begun>> ELSE thread' = "running" /\ begun' = begun \cup {m} /\ UNCHANGED late
                ELSE UNCHANGED <<shown,thread,begun,late>>
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,no,stale,crashes,losses,stops>>
Refuse(m) == /\ m \in wire /\ wire' = wire \ {m} /\ (shown[m] = 0 /\ thread = "running" \/ m \in no) /\ no' = no \cup {m}
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,thread,shown,begun,late,stale,crashes,losses,stops>>
(* The turn that a message joined ended. It had taken the message, or T3 starts a turn for it now. *)
Settled(m) == /\ m \in late /\ thread # "running" /\ late' = late \ {m}
             /\ \/ UNCHANGED <<thread,begun>>
                \/ thread' = "running" /\ begun' = begun \cup {m}
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,wire,shown,no,stale,crashes,losses,stops>>
FrameLost(m) == /\ m \in wire /\ losses < MaxLosses /\ losses' = losses + 1 /\ wire' = wire \ {m}
             /\ UNCHANGED <<item,told,names,msg,counted,sends,pc,view,saw,cur,on,thread,shown,begun,late,no,stale,crashes,stops>>
(* An update or a crash: the visit is gone, the database stays. *)
Crash   == /\ crashes < MaxCrashes /\ crashes' = crashes + 1 /\ pc' = "idle"
           /\ UNCHANGED <<item,told,names,msg,counted,sends,view,saw,cur,on,thread,wire,shown,begun,late,no,stale,losses,stops>>

Next == (\E i \in Items : Finish(i) \/ Read(i)) \/ Switch \/ Stop \/ PersonStarts \/ TurnEnds \/ Look \/ Store \/ Again \/ Send
        \/ NotSent \/ Answer \/ Refused \/ AnswerLost \/ (\E m \in Messages : Arrive(m) \/ Refuse(m) \/ Settled(m) \/ FrameLost(m)) \/ Crash
Fair == WF_vars(Look) /\ WF_vars(Store) /\ WF_vars(Again) /\ WF_vars(Send) /\ WF_vars(Answer \/ Refused \/ AnswerLost) /\ WF_vars(TurnEnds)
        /\ \A m \in Messages : WF_vars(Arrive(m) \/ Refuse(m)) /\ WF_vars(Settled(m))
Spec == Init /\ [][Next]_vars /\ Fair

TypeOK == /\ item \in [Items -> {"working","ready","read"}] /\ told \in [Items -> 0..MaxMessages]
          /\ msg \in [Messages -> {"none","sending","accepted","delivered","unknown"}] /\ pc \in {"idle","looked","sending","sent"}
          /\ view \in {"idle","running","stopped"} /\ thread \in {"idle","running","stopped"} /\ wire \subseteq Messages
          /\ late \subseteq Messages /\ no \subseteq Messages
(* The thread shows a message once, and no result in two messages. *)
ShownOnce == \A m \in Messages : shown[m] <= 1
NamedOnce == \A i \in Items : Cardinality({m \in Messages : shown[m] > 0 /\ i \in names[m]}) <= 1
OneMessageAtATime == Cardinality(Pending) <= 1
(* The turns that messages start stay within the limit, also when a running turn ends while a message is on its way. *)
StartsWithinLimit == Cardinality(begun) <= Limit
(* At every moment, also between any two steps, each turn that a message started is counted. *)
StartsAreCounted == begun \subseteq counted
NoSecondSend == [][(pc # "sending" /\ pc' = "sending") => msg[cur'] # "accepted"]_<<pc,cur,msg>>
OffMeansOff == [][~on => wire' \subseteq wire]_wire
NothingFromBefore == [][\A m \in stale : m \in wire' => m \in wire]_<<wire,stale>>
(* Nothing is sent when the look saw a stopped thread. A stop after the look is seen by the next one. *)
NoSendToStopped == [][pc = "looked" /\ pc' = "sending" => view # "stopped"]_pc
(* A ready result is told or read, or the owner, the person or the limit is in the way. *)
Closed == ~on \/ thread = "stopped" \/ Cardinality(counted) >= Limit \/ Free = {}
NothingForgotten == \A i \in Items : (item[i] = "ready" /\ told[i] = 0) ~> (item[i] = "read" \/ told[i] # 0 \/ Closed)
=============================================================================
