--------------------------- MODULE HelperMessages ---------------------------
(* A helper thread C, the thread P that started it, and the messages Dalan sends them (src/thread-messages.mjs, helpers on).
   C sent a job with a result and one with a question; P sent a job of its own. ThreadMessages.tla covers one thread in depth: here a
   lost frame, a refusal and a joined turn are left out. Each action is one indivisible step in the code. `Fault` breaks one rule. *)
EXTENDS Integers, FiniteSets
CONSTANTS MaxMessages, Limit, MaxMoves, MaxCrashes, Fault
Messages == 1..MaxMessages
Threads == {"C","P"}
Items == {"result","question","own"}
From(i) == IF i = "own" THEN "P" ELSE "C"
VARIABLES
  ready,     \* items that are ready and that nobody read
  told,      \* the message that names an item; 0 is none
  to, names, \* the recipient and the items of a message; "" is a free message
  open,      \* messages whose arrival is not known (state 'sending')
  state,     \* thread -> open | held | gone, as it is in T3
  never,     \* threads that the owner excluded, or whose account the owner excluded
  helpers,   \* the owner's switch
  pc,        \* idle | above | child | up | parent | sending
  sender,    \* the thread whose items this visit is about
  viewC, viewP, \* what this visit read; "" is not read
  cur,       \* the message of this visit; 0 is a new one
  shown,     \* messages that T3 shows; it keeps each ID once
  bad,       \* rules that a leaving frame broke at that moment
  taken,     \* items for which the other route (it resumes the session that sent the job) starts the agent
  known,     \* TRUE: the last look found nobody to tell for C; in memory only
  moves, crashes
vars == <<ready,told,to,names,open,state,never,helpers,pc,sender,viewC,viewP,cur,shown,bad,taken,known,moves,crashes>>
other == <<taken,known>>
db == <<told,to,names,open>>
Init == /\ ready = {} /\ told = [i \in Items |-> 0] /\ to = [m \in Messages |-> ""] /\ names = [m \in Messages |-> {}] /\ open = {}
        /\ state = [t \in Threads |-> "open"] /\ never = {} /\ helpers = TRUE /\ pc = "idle" /\ sender = "C" /\ viewC = "" /\ viewP = ""
        /\ cur = 0 /\ shown = {} /\ bad = {} /\ taken = {} /\ known = FALSE /\ moves = 0 /\ crashes = 0

(* The jobs, the person and the owner *)
Finish(i) == i \notin ready /\ told[i] = 0 /\ ready' = ready \cup {i} /\ UNCHANGED <<told,to,names,open,state,never,helpers,pc,sender,viewC,viewP,cur,shown,bad,other,moves,crashes>>
Move == /\ moves < MaxMoves /\ moves' = moves + 1
        /\ \/ \E t \in Threads, s \in {"open","held","gone"} : state' = [state EXCEPT ![t] = s] /\ UNCHANGED <<never,helpers>>
           \/ \E t \in Threads : never' = never \cup {t} /\ UNCHANGED <<state,helpers>>
           \/ helpers' = ~helpers /\ UNCHANGED <<state,never>>
        /\ UNCHANGED <<ready,told,to,names,open,pc,sender,viewC,viewP,cur,shown,bad,other,crashes>>

Due(t) == {i \in ready : told[i] = 0 /\ From(i) = t /\ (i \notin taken \/ Fault = "ignore-other-route")}
Free == {m \in Messages : to[m] = ""}
Count(t) == Cardinality({m \in Messages : to[m] = t})
Waits(t) == \E m \in open : to[m] = t
(* closedTo() for a message to C: P counts too, because T3 starts P when C ends. *)
OpenC == /\ "C" \notin never /\ viewC = "open"
         /\ viewP # "" => helpers  \* helpers were on when this visit began, and the owner turned them off since
         /\ (viewP # "" /\ Fault # "ignore-above") => ("P" \notin never /\ viewP # "held")
(* closedTo() for a message to P; `forC`: it names jobs of C. *)
OpenP(forC) == "P" \notin never /\ viewP = "open" /\ (forC => helpers /\ ("C" \notin never \/ Fault = "ignore-helper"))
ForC(m) == \E i \in names[m] : From(i) = "C"

Start == /\ pc = "idle"
         /\ \/ \E t \in Threads : Due(t) # {} /\ sender' = t /\ cur' = 0
            \/ \E m \in open : cur' = m /\ sender' = to[m]
         /\ pc' = (IF sender' = "C" THEN (IF helpers THEN "above" ELSE "child") ELSE "parent") /\ viewC' = "" /\ viewP' = ""
         /\ UNCHANGED <<ready,told,to,names,open,state,never,helpers,shown,bad,other,moves,crashes>>
Above == pc = "above" /\ viewP' = state["P"] /\ pc' = "child" /\ UNCHANGED <<ready,db,state,never,helpers,sender,viewC,cur,shown,bad,other,moves,crashes>>
LookC == pc = "child" /\ viewC = "" /\ viewC' = state["C"] /\ UNCHANGED <<ready,db,state,never,helpers,pc,sender,viewP,cur,shown,bad,other,moves,crashes>>
LookP == pc = "parent" /\ viewP = "" /\ viewP' = state["P"] /\ UNCHANGED <<ready,db,state,never,helpers,pc,sender,viewC,cur,shown,bad,other,moves,crashes>>
Save(t) == LET m == CHOOSE x \in Free : \A y \in Free : x <= y IN
           /\ to' = [to EXCEPT ![m] = t] /\ names' = [names EXCEPT ![m] = Due(sender)] /\ open' = open \cup {m} /\ cur' = m /\ pc' = "sending"
           /\ told' = [i \in Items |-> IF i \in Due(sender) /\ ~(Fault = "told-to-helper-only" /\ t # From(i)) THEN m ELSE told[i]]
CanSave(t) == Due(sender) # {} /\ Free # {} /\ ~Waits(t) /\ (Count(t) < Limit \/ (Fault = "limit-by-sender" /\ sender # t))
DecideC == /\ pc = "child" /\ viewC # ""
           /\ IF cur # 0 THEN pc' = (IF OpenC THEN "sending" ELSE "idle") /\ UNCHANGED <<db,cur,viewP>>
              ELSE IF OpenC /\ CanSave("C") THEN Save("C") /\ UNCHANGED viewP
              ELSE IF helpers /\ (viewC = "gone" \/ (Fault = "up-when-stopped" /\ viewC = "held")) THEN pc' = "parent" /\ viewP' = "" /\ UNCHANGED <<db,cur>>
              ELSE pc' = "idle" /\ UNCHANGED <<db,cur,viewP>>
           /\ known' = (viewC = "gone" /\ pc' = "idle")
           /\ UNCHANGED <<ready,state,never,helpers,sender,viewC,shown,bad,taken,moves,crashes>>
DecideP == /\ pc = "parent" /\ viewP # ""
           /\ IF cur # 0 THEN pc' = (IF OpenP(ForC(cur)) THEN "sending" ELSE "idle") /\ UNCHANGED <<db,cur>>
              ELSE IF OpenP(sender = "C") /\ CanSave("P") THEN Save("P")
              ELSE pc' = "idle" /\ UNCHANGED <<db,cur>>
           /\ known' = (IF sender = "C" /\ cur = 0 THEN viewP = "gone" /\ pc' = "idle" ELSE known)
           /\ UNCHANGED <<ready,state,never,helpers,sender,viewC,viewP,shown,bad,taken,moves,crashes>>
(* dispatch(): the owner's rules are asked again as the frame leaves; T3's state is the one that was read. *)
Leaves == Fault = "no-last-check" \/ IF to[cur] = "C" THEN OpenC ELSE OpenP(ForC(cur))
Broken == (IF never \cap (IF to[cur] = "C" THEN (IF viewP # "" THEN Threads ELSE {"C"}) ELSE (IF ForC(cur) THEN Threads ELSE {"P"})) # {} THEN {"excluded"} ELSE {})
          \cup (IF to[cur] = "P" /\ ForC(cur) /\ ~helpers THEN {"helpers-off"} ELSE {})
          \cup (IF to[cur] = "C" /\ viewP = "held" THEN {"stopped-above"} ELSE {})
          \cup (IF to[cur] = "P" /\ viewC \notin {"","gone"} THEN {"helper-not-gone"} ELSE {})
Send == /\ pc = "sending" /\ pc' = "idle"
        /\ IF Leaves
           THEN shown' = shown \cup {cur} /\ bad' = bad \cup Broken /\ (open' = open \/ open' = open \ {cur}) /\ UNCHANGED <<told,to,names>>
           ELSE /\ UNCHANGED <<shown,bad>>
                /\ IF cur \in shown THEN UNCHANGED db
                   ELSE told' = [i \in Items |-> IF told[i] = cur THEN 0 ELSE told[i]] /\ to' = [to EXCEPT ![cur] = ""] /\ names' = [names EXCEPT ![cur] = {}] /\ open' = open \ {cur}
        /\ UNCHANGED <<ready,state,never,helpers,sender,viewC,viewP,cur,other,moves,crashes>>
Crash == pc # "idle" /\ crashes < MaxCrashes /\ crashes' = crashes + 1 /\ pc' = "idle" /\ UNCHANGED <<ready,db,state,never,helpers,sender,viewC,viewP,cur,shown,bad,taken,moves>> /\ known' = FALSE

(* responsible() and the reservation of the other route are one step: it takes a result only when nobody here can be told. *)
OtherRoute(i) == /\ i \in ready \ taken /\ From(i) = "C" /\ "C" \notin never /\ told[i] = 0 /\ known
                 /\ taken' = taken \cup {i} /\ UNCHANGED <<ready,db,state,never,helpers,pc,sender,viewC,viewP,cur,shown,bad,known,moves,crashes>>

Next == (\E i \in Items : OtherRoute(i)) \/ (\E i \in Items : Finish(i)) \/ Move \/ Start \/ Above \/ LookC \/ LookP \/ DecideC \/ DecideP \/ Send \/ Crash
Spec == Init /\ [][Next]_vars
(* No job is named in two messages that a thread shows: not to both threads, and not again when the helper comes back. *)
NamedOnce == \A i \in Items : Cardinality({m \in shown : i \in names[m]}) <= 1
OneRoute == \A m \in shown : names[m] \cap taken = {}
OneAtATime == \A t \in Threads : Cardinality({m \in open : to[m] = t}) <= 1
WithinLimit == \A t \in Threads : Count(t) <= Limit
Excluded == "excluded" \notin bad
HelpersOff == "helpers-off" \notin bad
StoppedAbove == "stopped-above" \notin bad
OnlyWhenGone == "helper-not-gone" \notin bad
(* These are reachable, so the rules above are not true for want of a message. *)
NeverOtherRoute == taken = {}
NeverToParent == \A m \in shown : ~(to[m] = "P" /\ ForC(m))
NeverToChild == \A m \in shown : to[m] # "C"
=============================================================================
