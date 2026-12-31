---------------------------- MODULE ReachAgent ----------------------------
(* A finite model of src/agent-calls.mjs at f89f9af. Two sessions share
   a place; another is elsewhere. One message and one ordinary result,
   no job question/patch, no parent thread, no other delivery for the job.
   The list is computed, not a second queue. Door loss changes availability,
   not the durable rows. A safe refusal means no effect left the computer.

   Action correspondence:
   Save/admit: agent-calls:100-106; work result becomes unread :164-169.
   Tick/take: :148-158,177-188,195-205 (one DB transaction).
   Heard/Lost/Refused: :206-211,189-193; agent-doors:175-182.
   Door/Open/Cut/Return: :64-79,228-236; client ends/reopens:
   agent-doors:108-123. "cut" folds the away grace into a running but
   disconnected process; it cannot ring until the door returns.
   Request/Give/Confirm/CommandDies: :124-129,239-242; peek and separate
   acknowledgement at server:5101,5123-5124. Result receipt is abstracted
   as a read on Give (which models receipt, not raw stdout).
   Choose: :80-105,115-120; saved place never recomputed.
   Switch/Limit: :148-158. Two minutes of result grace and 30 minutes
   of escalation are represented by two ordered clock boundaries.
   Restart/rollback/forward: :36-59,185, docs "What is stored".
   An old version sends just a stored/held message; the compatibility
   model assumes a successful old send is delivered, or no effect leaves.
   OldUncertain is a separate counterexample for an ambiguous old send.
   No actual clients, commands, credentials, or external effects.
*)
EXTENDS Integers, FiniteSets
CONSTANTS Fault, Mode, Probe
Items == {"m","r"}
Sessions == {"a1","a2","b"}
Places == {"a","b","person"}
Place(s) == IF s = "b" THEN "b" ELSE "a"
VARIABLES savedHome, choice, home, saved, age, door, permission, version,
          mark, old, rang, pending, io, emitted, badBell, badGate, heard, covered
vars == <<savedHome,choice,home,saved,age,door,permission,version,mark,old,rang,
          pending,io,emitted,badBell,badGate,heard,covered>>
(* "mark" is durable call-item, "old" the legacy row; "rang" is an
   observer, not used to suppress a retry. 'pending' is a volatile
   reservation. A single bell in flight serializes tick's call loop. *)
Init ==
  /\ savedHome = "person" /\ choice = "a" /\ home = "person" /\ saved = {}
  /\ age = [i \in Items |-> 0]
  /\ door = [s \in Sessions |-> "closed"]
  /\ permission = "on" /\ version = "new"
  /\ mark = {} /\ old = "stored" /\ rang = {} /\ pending = "none"
  /\ io = [i \in Items |-> "unread"] /\ emitted = {}
  /\ badBell = FALSE /\ badGate = FALSE /\ heard = {}
  /\ covered = {}
(* The coverage observer is only retained in witness mode. *)
See(a) == covered' = IF Mode = "witness" \/ (Mode = "probe" /\ a = Probe)
                     THEN covered \cup {a} ELSE covered
Unread(i) == i \in saved /\ io[i] # "handed"
AgentList(s) == {i \in saved : Unread(i) /\
                  IF i = "m" THEN home = Place(s) /\ old # "delivered"
                  ELSE s = "a1" /\ age[i] < 2}
PersonList == {i \in saved : Unread(i) /\
                (age[i] = 2 \/ (i = "m" /\ home = "person"))}
CanCome(i) == \E s \in Sessions : i \in AgentList(s)
(* sessionsAt prefers an open session; tie order fixed to a1,a2,b.
   Closed sessions still have a known durable process in this model. *)
At(p) == IF p = "b" THEN "b"
         ELSE IF door["a1"] # "closed" THEN "a1"
         ELSE IF door["a2"] # "closed" THEN "a2" ELSE "a1"
Receiver(i) == IF i = "m" THEN At(home) ELSE "a1"
Eligible(i) ==
  /\ version = "new" /\ Unread(i)
  /\ i \notin mark
  /\ i \in AgentList(Receiver(i))
  /\ (i = "m" \/ age[i] = 1)
  /\ door[Receiver(i)] # "cut"
  /\ permission = "on" /\ pending = "none"

Save(i) ==
  /\ version = "new" /\ i \notin saved
  /\ saved' = saved \cup {i}
  /\ home' = IF i = "m" THEN choice ELSE home
  /\ savedHome' = IF i = "m" THEN choice ELSE savedHome
  /\ age' = [age EXCEPT ![i] = 0]
  /\ See("save")
  /\ UNCHANGED <<choice,door,permission,version,mark,old,rang,pending,
                 io,emitted,badBell,badGate,heard>>
Clock(i) ==
  /\ Unread(i) /\ age[i] < 2
  /\ age' = [age EXCEPT ![i] = IF i = "m" THEN 2 ELSE @+1]
  /\ See("clock")
  /\ UNCHANGED <<savedHome,choice,home,saved,door,permission,version,mark,old,rang,
                 pending,io,emitted,badBell,badGate,heard>>
Choose(p) ==
  /\ version = "new" /\ p # choice /\ choice' = p
  /\ home' = IF Fault = "move-message" /\ "m" \in saved THEN p ELSE home
  /\ See("choice")
  /\ UNCHANGED <<savedHome,saved,age,door,permission,version,mark,old,rang,pending,
                 io,emitted,badBell,badGate,heard>>
Door(s,from,to,a) ==
  /\ version = "new" /\ door[s] = from
  /\ door' = [door EXCEPT ![s] = to] /\ See(a)
  /\ UNCHANGED <<savedHome,choice,home,saved,age,permission,version,mark,old,rang,
                 pending,io,emitted,badBell,badGate,heard>>
Gate(p) ==
  /\ permission # p /\ permission' = p
  /\ See(IF p = "full" THEN "limit" ELSE IF p = "off" THEN "off" ELSE "on")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,version,mark,old,rang,pending,
                 io,emitted,badBell,badGate,heard>>
Tick(i) ==
  /\ Eligible(i)
  /\ mark' = IF Fault = "late-mark" THEN mark ELSE mark \cup {i}
  /\ old' = IF i = "m" /\ Fault \notin {"late-mark","legacy-unsent"}
             THEN "uncertain" ELSE old
  /\ pending' = i /\ badGate' = (badGate \/ permission # "on")
  /\ See("tick")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,rang,
                 io,emitted,badBell,heard>>
(* Take and its external effect are apart: toggles may occur between.
   Gated normally checks reservation, the transaction's linearization
   point. "physical-gate" checks the stronger physical-effect boundary
   and exposes the closed-client asynchronous dispatch gap. *)
Send(i,h) ==
  /\ pending = i /\ version = "new"
  /\ pending' = (IF Fault = "late-mark" THEN (IF i = "m" THEN "late-m" ELSE "late-r") ELSE "none")
  /\ badBell' = (badBell \/ i \in rang)
  /\ rang' = rang \cup {i}
  /\ badGate' = (badGate \/ (Fault = "physical-gate" /\ permission # "on"))
  /\ heard' = IF Mode = "witness" /\ h THEN heard \cup {i} ELSE heard
  /\ See(IF h THEN "heard" ELSE "lost")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,mark,old,
                 io,emitted>>
RecordLater(i) ==
  /\ Fault = "late-mark" /\ pending = (IF i = "m" THEN "late-m" ELSE "late-r")
  /\ i \in rang /\ i \notin mark /\ pending' = "none"
  /\ mark' = mark \cup {i}
  /\ old' = (IF i = "m" THEN "uncertain" ELSE old) /\ See("late-mark")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,rang,
                 io,emitted,badBell,badGate,heard>>
Refused(i) ==
  /\ pending = i /\ version = "new"
  /\ pending' = "none" /\ mark' = mark \ {i}
  /\ old' = (IF i = "m" THEN "stored" ELSE old) /\ See("refused")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,rang,
                 io,emitted,badBell,badGate,heard>>
CanRead(i) == Unread(i) /\
  (i \in PersonList \/ \E s \in Sessions : door[s] = "open" /\ i \in AgentList(s))
Request(i) ==
  /\ version = "new" /\ CanRead(i) /\ io[i] = "unread"
  /\ io' = [io EXCEPT ![i] = IF Fault = "hand-at-read" /\ i = "m" THEN "handed" ELSE "requested"]
  /\ See("request")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,mark,old,
                 rang,pending,emitted,badBell,badGate,heard>>
Give(i) ==
  /\ io[i] = "requested" /\ version = "new"
  /\ io' = [io EXCEPT ![i] = IF i = "r" THEN "handed" ELSE "given"]
  /\ emitted' = emitted \cup {i} /\ See("give")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,mark,old,
                 rang,pending,badBell,badGate,heard>>
Confirm(i) ==
  /\ version = "new" /\ io[i] = "given"
  /\ io' = [io EXCEPT ![i] = "handed"] /\ See("confirm")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,mark,old,
                 rang,pending,emitted,badBell,badGate,heard>>
CommandDies(i) ==
  /\ io[i] \in {"requested","given"}
  /\ io' = [io EXCEPT ![i] = "unread"] /\ emitted' = emitted \ {i} /\ See("dies")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,mark,old,
                 rang,pending,badBell,badGate,heard>>
Power(v,a) ==
  /\ pending' = "none" /\ version' = v
  /\ door' = [s \in Sessions |-> IF door[s] = "open" THEN "cut" ELSE door[s]]
  /\ io' = [i \in Items |-> IF io[i] = "requested" \/ io[i] = "given"
                               THEN "unread" ELSE io[i]]
  /\ emitted' = {i \in emitted : io[i] = "handed"}
  /\ See(a)
  /\ UNCHANGED <<savedHome,choice,home,saved,age,permission,mark,old,rang,
                 badBell,badGate,heard>>
Restart == Power(version,"restart")
Rollback == version = "new" /\ Power("old","rollback")
Forward == version = "old" /\ Power("new","forward")
(* Only a success/ambiguous external old delivery is modelled here,
   not a retry-safe refusal. Success gave the text; the old reader may
   still not have understood it. Unknown old outcome is separate. *)
OldSend ==
  /\ version = "old" /\ Unread("m") /\ old = "stored" /\ permission = "on"
  /\ old' = IF Fault = "old-uncertain" THEN "uncertain" ELSE "delivered"
  /\ rang' = rang \cup {"m"} /\ badBell' = (badBell \/ "m" \in rang)
  /\ io' = IF Fault = "old-uncertain" THEN io ELSE [io EXCEPT !["m"] = "handed"]
  /\ emitted' = IF Fault = "old-uncertain" THEN emitted ELSE emitted \cup {"m"}
  /\ See("old-send")
  /\ UNCHANGED <<savedHome,choice,home,saved,age,door,permission,version,mark,pending,
                 badGate,heard>>
Next ==
  \/ \E i \in Items : Save(i) \/ Clock(i) \/ Tick(i) \/ Send(i,TRUE) \/ Send(i,FALSE)
                       \/ RecordLater(i) \/ Refused(i) \/ Request(i) \/ Give(i)
                       \/ Confirm(i) \/ CommandDies(i)
  \/ \E p \in Places : Choose(p)
  \/ \E s \in Sessions : Door(s,"closed","open","open") \/ Door(s,"open","cut","cut")
                          \/ Door(s,"cut","open","return") \/ Door(s,"open","closed","end")
                          \/ Door(s,"cut","closed","end")
  \/ \E p \in {"on","off","full"} : Gate(p)
  \/ Restart \/ Rollback \/ Forward \/ OldSend
Spec == Init /\ [][Next]_vars
TypeOK == /\ savedHome \in Places /\ choice \in Places /\ home \in Places /\ saved \subseteq Items
          /\ age \in [Items -> 0..2] /\ door \in [Sessions -> {"open","cut","closed"}]
          /\ permission \in {"on","off","full"} /\ version \in {"new","old"}
          /\ mark \subseteq saved /\ rang \subseteq saved
          /\ old \in {"stored","uncertain","delivered"} /\ pending \in Items \cup {"none","late-m","late-r"}
          /\ io \in [Items -> {"unread","requested","given","handed"}]
          /\ emitted \subseteq saved /\ heard \subseteq rang
NoDuplicate == ~badBell
HonestHandover == \A i \in saved : io[i] = "handed" => i \in emitted
NeverLost == \A i \in saved : Unread(i) =>
               (CanCome(i) \/ i \in PersonList) /\ (age[i]=2 => i \in PersonList)
Gated == ~badGate
(* savedHome observes the selection at admission independently of later choices. *)
PlaceRetained == "m" \in saved => home = savedHome
NotDelivered == ~("m" \in heard /\ io["m"] = "handed")
NotAction == Probe \notin covered
NotBothRung == ~(rang = Items /\ door["a1"] = "open" /\ door["a2"] = "open"
                 /\ "m" \in AgentList("a1") /\ "m" \in AgentList("a2"))
=============================================================================
