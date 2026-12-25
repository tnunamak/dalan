--------------------------- MODULE HelperMessages ---------------------------
(* A helper thread C, the thread P that started it, and the messages Dalan sends them (src/thread-messages.mjs, mayStart).
   C sent a job with a result and one with a question; P sent a job of its own. ThreadMessages.tla covers one thread in depth: here a
   refusal for good and a joined turn are left out. Not modelled: clock times (pauses, spacing, quiet hours), more than two threads,
   the `only` list. Each action is one indivisible step in the code. `Fault` breaks one rule on purpose.
   T3's part: when a turn ends that a message started in C, T3 starts P, unless P is archived or deleted ("archived" here). *)
EXTENDS Integers, FiniteSets
CONSTANTS MaxMessages, Limit, MaxMoves, MaxCrashes, MaxLosses, Fault
Messages == 1..MaxMessages
Threads == {"C","P"}
Items == {"result","question","own"}
From(i) == IF i = "own" THEN "P" ELSE "C"
None == [seen |-> FALSE, st |-> "open", x |-> FALSE]
VARIABLES
  ready,     \* items that are ready and that nobody read
  told,      \* the message that names an item; 0 is none
  why,       \* the thread's reason in the status: why its items were not told; "" is none. In memory only
  to, names, \* the recipient and the items of a message; "" is a free message
  open,      \* messages whose arrival is not known (state 'sending')
  state,     \* thread -> open | held | settled | archived, as it is in T3
  never,     \* threads that the owner excluded by their ID
  onX,       \* threads that run on account X (or model X); only a look at the thread shows it
  noX,       \* the owner excluded X
  blind,     \* T3 does not show P: not found, on another machine, or too far up
  helpers,   \* the owner's switch
  pc,        \* idle | line | C | P | sending
  sender,    \* the thread whose items this visit is about
  lined,     \* whether this visit looked at the line above C
  view,      \* what this visit read of each thread
  cur,       \* the message of this visit; 0 is a new one
  fresh,     \* this visit stored the message, so it was never sent before
  shown,     \* messages that T3 shows; it keeps each ID once
  bad,       \* rules that a leaving message broke at that moment
  moves, crashes, losses
vars == <<ready,told,why,to,names,open,state,never,onX,noX,blind,helpers,pc,sender,lined,view,cur,fresh,shown,bad,moves,crashes,losses>>
db == <<told,to,names,open>>
world == <<state,never,onX,noX,blind,helpers,moves>>
Init == /\ ready = {} /\ told = [i \in Items |-> 0] /\ why = [t \in Threads |-> ""] /\ to = [m \in Messages |-> ""] /\ names = [m \in Messages |-> {}]
        /\ open = {} /\ state = [t \in Threads |-> "open"] /\ never = {} /\ onX = {} /\ noX = FALSE /\ blind = FALSE /\ helpers \in BOOLEAN /\ pc = "idle"
        /\ sender = "C" /\ lined = FALSE /\ view = [t \in Threads |-> None] /\ cur = 0 /\ fresh = FALSE /\ shown = {} /\ bad = {} /\ moves = 0 /\ crashes = 0 /\ losses = 0

(* The jobs, the person and the owner. Each may step between any two steps of a visit. *)
Finish(i) == i \notin ready /\ told[i] = 0 /\ ready' = ready \cup {i} /\ UNCHANGED <<db,why,world,pc,sender,lined,view,cur,fresh,shown,bad,crashes,losses>>
Move == /\ moves < MaxMoves /\ moves' = moves + 1
        /\ \/ \E t \in Threads, s \in {"open","held","settled","archived"} : s # state[t] /\ state' = [state EXCEPT ![t] = s] /\ UNCHANGED <<never,onX,noX,blind,helpers>>
           \/ \E t \in Threads : never' = (IF t \in never THEN never \ {t} ELSE never \cup {t}) /\ UNCHANGED <<state,onX,noX,blind,helpers>>
           \/ \E t \in Threads : onX' = (IF t \in onX THEN onX \ {t} ELSE onX \cup {t}) /\ UNCHANGED <<state,never,noX,blind,helpers>>
           \/ noX' = ~noX /\ UNCHANGED <<state,never,onX,blind,helpers>>
           \/ blind' = ~blind /\ UNCHANGED <<state,never,onX,noX,helpers>>
           \/ helpers' = ~helpers /\ UNCHANGED <<state,never,onX,noX,blind>>
        /\ UNCHANGED <<ready,db,why,pc,sender,lined,view,cur,fresh,shown,bad,crashes,losses>>

Due(t) == {i \in ready : (told[i] = 0 \/ Fault = "tell-again") /\ From(i) = t}
Free == {m \in Messages : to[m] = ""}
Count(t) == Cardinality({m \in Messages : to[m] = t})
Waits(t) == \E m \in open : to[m] = t
ForC(m) == \E i \in names[m] : From(i) = "C"
Read(t) == [seen |-> TRUE, st |-> state[t], x |-> t \in onX]
Gone(v) == v.seen /\ v.st \in {"settled","archived"}

(* mayStart() for a message to `t` about the jobs of `sender`. *)
Line(t) == IF sender = "P" THEN {"P"} ELSE IF lined /\ ~(Fault = "ignore-above" /\ t = "C") THEN Threads ELSE {"C"}
KnownNo(t) == \/ never \cap Line(t) # {}
              \/ \E u \in Line(t) : view[u].x /\ noX /\ ~(Fault = "gone-first" /\ Gone(view[u]))
Above == \/ Line("C") = {"C"}
         \/ view["P"].seen /\ (view["P"].st \in {"open","archived"} \/ (Fault = "settled-is-harmless" /\ view["P"].st = "settled"))
MayStart(t) ==
  /\ (sender = "C" /\ helpers) => (lined \/ Fault = "switch-unseen")
  /\ (sender = "C" /\ t = "P") => helpers
  /\ ~KnownNo(t)
  /\ view[t].seen /\ view[t].st = "open"
  /\ (t = "C") => Above

Start == /\ pc = "idle" /\ fresh' = FALSE
         /\ \/ \E t \in Threads : Due(t) # {} /\ sender' = t /\ cur' = 0
            \/ \E m \in open : cur' = m /\ sender' = (IF ForC(m) THEN "C" ELSE "P")
         /\ lined' = (sender' = "C" /\ helpers) /\ pc' = (IF lined' THEN "line" ELSE IF cur' = 0 THEN sender' ELSE to[cur'])
         /\ view' = [t \in Threads |-> None] /\ UNCHANGED <<ready,db,why,world,shown,bad,crashes,losses>>
ReadLine == /\ pc = "line" /\ view' = [t \in Threads |-> IF t = "P" /\ blind THEN None ELSE Read(t)]
            /\ pc' = (IF cur = 0 THEN "C" ELSE to[cur]) /\ UNCHANGED <<ready,db,why,world,sender,lined,cur,fresh,shown,bad,crashes,losses>>
(* The visit to the thread that is told: T3's answer, and then the transaction in tell() or lookAgain(). *)
LookAt(t) == /\ pc = t /\ view' = [view EXCEPT ![t] = Read(t)] /\ pc' = (IF t = "C" THEN "decideC" ELSE "decideP")
             /\ UNCHANGED <<ready,db,why,world,sender,lined,cur,fresh,shown,bad,crashes,losses>>
(* A visit that sends nothing leaves its reason in the status. *)
Say == /\ why' = [why EXCEPT ![sender] = IF Fault = "silent" THEN @ ELSE "no"]
       /\ bad' = (IF why'[sender] = "" THEN bad \cup {"silent"} ELSE bad)
Decide(t) ==
  /\ pc = (IF t = "C" THEN "decideC" ELSE "decideP")
  /\ LET ok == MayStart(t)
         place == Free # {} /\ ~Waits(t) /\ (Count(t) < Limit \/ (Fault = "limit-by-sender" /\ sender # t)) IN
     IF cur \in shown THEN pc' = "idle" /\ open' = open \ {cur} /\ UNCHANGED <<told,to,names,cur,fresh,why,bad>>
     ELSE IF cur # 0 THEN (IF ok THEN pc' = "sending" /\ UNCHANGED <<why,bad>> ELSE pc' = "idle" /\ Say) /\ UNCHANGED <<db,cur,fresh>>
     ELSE IF Due(sender) = {} THEN pc' = "idle" /\ UNCHANGED <<db,cur,fresh,why,bad>>
     ELSE IF ok /\ place THEN
       LET m == CHOOSE x \in Free : \A y \in Free : x <= y IN
         /\ to' = [to EXCEPT ![m] = t] /\ names' = [names EXCEPT ![m] = Due(sender)] /\ open' = open \cup {m} /\ cur' = m /\ fresh' = TRUE /\ pc' = "sending"
         /\ told' = [i \in Items |-> IF i \in Due(sender) THEN m ELSE told[i]] /\ why' = [why EXCEPT ![sender] = ""] /\ UNCHANGED bad
     ELSE IF t = "C" /\ lined /\ ~KnownNo("C") /\ view["P"].seen /\ (Gone(view["C"]) \/ (Fault = "up-when-stopped" /\ view["C"].st = "held"))
       THEN pc' = "P" /\ UNCHANGED <<db,cur,fresh,why,bad>>
     ELSE pc' = "idle" /\ Say /\ UNCHANGED <<db,cur,fresh>>
  /\ UNCHANGED <<ready,world,sender,lined,view,shown,crashes,losses>>

(* dispatch(): the gate is asked again as the message leaves. T3's states are the ones that this visit read. *)
Leaves == MayStart(to[cur]) \/ Fault = "no-last-check"
(* What the owner may expect at that moment, written without the gate. With helpers on, a thread that T3 starts and that this visit did
   not look at is a broken rule too. With helpers off the owner is told that nothing above C is looked at. *)
Starts == IF to[cur] = "C" /\ helpers /\ ~(view["P"].seen /\ view["P"].st = "archived") THEN {"C","P"} ELSE {to[cur]}
Whole == IF ForC(cur) /\ helpers THEN Threads ELSE Starts
Broken == (IF never \cap Whole # {} \/ (noX /\ \E t \in Whole : view[t].x) THEN {"excluded"} ELSE {})
     \cup (IF \E t \in Whole : ~view[t].seen THEN {"not-looked-at"} ELSE {})
     \cup (IF \E t \in Starts : view[t].st # "open" THEN {"closed"} ELSE {})
     \cup (IF to[cur] = "P" /\ ForC(cur) /\ (~helpers \/ (fresh /\ ~Gone(view["C"]))) THEN {"in-place"} ELSE {})
Forget == /\ told' = [i \in Items |-> IF told[i] = cur THEN 0 ELSE told[i]] /\ to' = [to EXCEPT ![cur] = ""]
          /\ names' = [names EXCEPT ![cur] = {}] /\ open' = open \ {cur}
Send == /\ pc = "sending" /\ pc' = "idle"
        /\ \/ /\ Leaves /\ bad' = bad \cup Broken /\ UNCHANGED <<told,to,names,why>>
              /\ \/ shown' = shown \cup {cur} /\ open' = open \ {cur} /\ UNCHANGED losses
                 \/ losses < MaxLosses /\ losses' = losses + 1 /\ UNCHANGED open /\ shown' \in {shown, shown \cup {cur}}  \* the answer, or the message, is lost
           \/ /\ ~Leaves /\ Say /\ UNCHANGED <<shown,losses>>
              /\ IF fresh THEN Forget ELSE UNCHANGED db  \* a message that may have arrived keeps its jobs
        /\ UNCHANGED <<ready,world,sender,lined,view,cur,fresh,crashes>>
Crash == pc # "idle" /\ crashes < MaxCrashes /\ crashes' = crashes + 1 /\ pc' = "idle" /\ why' = [t \in Threads |-> ""]
         /\ UNCHANGED <<ready,db,world,sender,lined,view,cur,fresh,shown,bad,losses>>

Next == \/ \E i \in Items : Finish(i)
        \/ Move \/ Start \/ ReadLine \/ (\E t \in Threads : LookAt(t) \/ Decide(t)) \/ Send \/ Crash
Spec == Init /\ [][Next]_vars

(* The rules. *)
NamedOnce == \A m, n \in Messages : m # n => names[m] \cap names[n] = {}
OneAtATime == \A m, n \in open : m # n => to[m] # to[n]
WithinLimit == \A t \in Threads : Count(t) <= Limit
NoneExcluded == "excluded" \notin bad
AllLookedAt == "not-looked-at" \notin bad
NoneClosed == "closed" \notin bad
OnlyWhenGone == "in-place" \notin bad
Explained == "silent" \notin bad
(* Not rules: each must be broken, which shows that the model reaches it. *)
NeverToParent == \A m \in shown : ~(to[m] = "P" /\ ForC(m))
NeverToChild == ~(helpers /\ \E m \in shown : to[m] = "C")
NeverRepeated == ~(pc = "sending" /\ ~fresh)
=============================================================================
