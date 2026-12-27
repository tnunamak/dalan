--------------------------- MODULE OwnerMessages ---------------------------
(* Owner -> agent messages in src/store.mjs (pinned 6c19b697). Can one get lost,
   stay out of sight for good, or be shown after its end?
   Page = 2 stands for 50; at most 4 messages (slots 1-3 unbound, slot 4 the one
   bound to a job); texts x/y/z, so two tells can have the same words; one agent,
   two sessions s1/s2, each keeping its last list (which may be stale when it acts).
   Each action is one function = one transaction = one step
   (transaction(), store.mjs:1045, BEGIN IMMEDIATE..COMMIT :1047-1057).

   Step -> code:
   Tell(t)      tell/tellInTransaction :6640-6669. Unbound only: an identical
                pending unbound message to this worker (same text, same
                in_reply_to -- here always none) is not added again; its
                told_count rises and last_told_at moves to now, the same id is
                returned with coalesced:true, and no second wake event is
                queued (:6653-6663; the queueMessageEvent loop :6667 is only
                reached on insert). Otherwise a new pending row is inserted
                (:6664-6665) and queueMessageEvent (:6670-6677) queues a wake
                event per active subscription (modelled as outcome "created";
                subscriptions themselves are left out). told_count saturates
                at 2 here: only ">1" is ever shown (repeatFields :6753).
   TellBound(t) tellInTransaction with work (:6642-6648): bound job must be
                queued/claimed or it throws; never merges (:6653 if(!work));
                inserts the work_messages binding (:6666).
   Untell(m)    untell :6678-6686: acknowledged -> throws "message already
                acknowledged"; withdrawn -> returns unchanged; else status
                becomes withdrawn and pending/failed wake notifications are
                suppressed (:6682-6683).
   List(s)      listPending/readPending :7722-7823 with unreadInbox :6702-6712:
                valid = pending and (unbound or bound job queued/claimed)
                (:6708); inbox order newest first by COALESCE(last_told_at,
                created_at) DESC (:6710), modelled as move-to-front `order`
                (assumes distinct stamps; see report on same-ms ties); inbox
                page and list page both Page; total = COUNT OVER() over
                all valid rows, before the limit (:6705, :6711), reported as
                unread_by_kind (server.mjs:2936, store.mjs:6741); page ranks
                unblocked jobs/resumes first, messages next, blocked last
                (:7815-7820; blocked/resumes folded into `jobs`/omitted, they
                cannot crowd messages out: blocked rank after messages);
                if jobs fill the page and no message is on it, the last place
                is given to the newest unread message (:7821-7824). The
                session keeps the page as its possibly stale list; the total
                reported with it is checked at that moment (badCount).
   Read(m)    getMessage :6743-6751 + messageBindingForWorker :6687-6692:
                any status stays readable by id; bound message reports
                stale = bound job no longer queued/claimed.
   Ack(m)       ackMessage :6754-6772: withdrawn -> throws "message
                withdrawn"; acknowledged -> returns unchanged (second ack
                changes nothing); pending -> acknowledged, even if its bound
                job has ended (the progress receipt is written only while
                the job is open, :6762-6768). AckSeen is Ack restricted to
                the acting session's (stale) list.
   JobEnds      the bound assignment leaves queued/claimed (finished or
                cancelled): the message stops counting and leaves the inbox
                (:6693-6696, :6708) but stays pending/readable by id.
   JobArrive/JobLeave  a queued unblocked job (or resume offer) takes / frees
                a place on the shared page (:7815-7822).
   Restart      server restart: messages/work_messages/assignments are SQLite
                rows (:937, :2041), so durable state is unchanged; the
                agent-side stale lists are the agent's, also unchanged.
                One representative restart; it is a no-op on all modelled state.
   StopOwner    owner tells/withdraws no more (for property 5).
   Fault        "oldest-first": inbox order reversed (mutation for prop. 4).
                "untell-no-refusal": untell of acknowledged withdraws it
                instead of throwing (mutation for prop. 3).
   Reuse        starve check only: a tell after ack may reuse the freed slot
                as a NEW message (new id in the code; the slot is just the
                bounded stand-in), so the owner can tell for ever. Off in the
                safety checks, where ids must stay distinct and countable.
   Abstractions that only shrink state: restart is a pure self-loop (it
   changes no modelled state, so one at any point is the same graph);
   StopOwner only in liveness mode (safety states before it are the superset);
   the bound message's text is fixed to x (it never merges, so its words are
   unobservable here); told_count is kept only while pending; in safety mode
   the list page is checked where it is produced and not stored per session
   (storing it cannot change a safety transition: AckSeen is a subset of Ack;
   witness mode stores both stale pages, canonically ordered since the
   sessions are symmetric; liveness/starve store one session's page -- a
   second session listing/acking the same page cannot prevent progress, and
   the starve counterexample needs only one; ended messages leave
   shownEver/seenPage, where they can no longer affect a property;
   liveness does not track told_count/repeat debt, which it does not use);
   Read is taken
   on ended messages, where readability is the question. `jobs` saturates at Page (more jobs
   change nothing for messages once the page is full, :7821); a message that
   ends leaves `order` (the inbox filters valid rows before ordering, :6708,
   so only the relative order of valid rows is observable).
   Left out: other workers/canSee/mayAct, in_reply_to answers, subscriptions
   and wake delivery, blocked/resume detail, claim/finish of the bound job
   beyond open/ended, message text beyond equality, real clock (see report). *)
EXTENDS Integers, FiniteSets, Sequences
CONSTANTS Page, Fault, Mode, Reuse
Msgs == 1..4
Unbound == 1..3
Sessions == {"s1","s2"}
Texts == {"x","y","z"}
Statuses == {"none","pending","acknowledged","withdrawn"}

VARIABLES
  status,      \* msg -> status (:937; default pending on insert :6665)
  textOf,      \* msg -> text, "" if none; equality is all dedupe compares (:6655)
  order,       \* created msgs, newest last-told first (:6710); move-to-front
  toldCount,   \* msg -> 0..2, saturated (:6659, :6753)
  jobs,        \* unblocked queued jobs/resumes competing for the page, 0..Page
  boundOpen,   \* bound job still queued/claimed
  ownerStopped,
  seenPage,    \* session -> msgs on its last list (stale allowed)
  badCount,    \* a list reported a total != valid count at that list (prop 1)
  badAfterEnd, \* a list showed a message not valid at that list (prop 2)
  shownEver,   \* msgs shown on some list
  repeatDue,   \* merged msg owed a place on the next list, 0 = none
  badRepeat,   \* a list broke that debt
  badFalse,    \* monitor: ack/untell false success (prop 3)
  badTellAgain,\* monitor: merge onto non-pending, or tell-again reusing an ended id (prop 4)
  badRead      \* monitor: read by id of an ended message failed
vars == <<status,textOf,order,toldCount,jobs,boundOpen,ownerStopped,
          seenPage,shownEver,repeatDue,badRepeat,badAfterEnd,badCount,
          badFalse,badTellAgain,badRead>>

Bound(m) == m = 4
Valid(m) == status[m] = "pending" /\ (~Bound(m) \/ boundOpen)
ValidSet == {m \in Msgs : Valid(m)}
Pos(m) == CHOOSE i \in 1..Len(order) : order[i] = m
\* Effective inbox order position: newest first, or oldest first under mutation.
EffPos(m) == IF Fault = "oldest-first" THEN Len(order) - Pos(m) ELSE Pos(m)
Before(n,m) == EffPos(n) < EffPos(m)
TopK(S,k) == {m \in S : Cardinality({n \in S : Before(n,m)}) < k}
InboxPage == TopK(ValidSet, Page)
\* Places messages get on the shared page: jobs first, last place reserved
\* for the newest message when jobs fill the page (:7815-7822).
MsgPlaces == IF ValidSet = {} THEN 0
             ELSE IF jobs >= Page THEN 1 ELSE Page - jobs
ListMsgs == TopK(InboxPage, MsgPlaces)
NewestValid == CHOOSE m \in ValidSet : \A n \in ValidSet : ~Before(n,m)

Init == /\ status = [m \in Msgs |-> "none"] /\ textOf = [m \in Msgs |-> ""]
        /\ order = <<>> /\ toldCount = [m \in Msgs |-> 0] /\ jobs = 0
        /\ boundOpen = TRUE /\ ownerStopped = FALSE
        /\ seenPage = [s \in Sessions |-> {}]
        /\ badAfterEnd = FALSE /\ badCount = FALSE
        /\ shownEver = {} /\ repeatDue = 0 /\ badRepeat = FALSE
        /\ badFalse = FALSE /\ badTellAgain = FALSE /\ badRead = FALSE

MoveFront(m) == <<m>> \o SelectSeq(order, LAMBDA x : x # m)
\* A later tell, or the owed message ending, cancels the repeat debt: the
\* guarantee is about the next list before the owner moves the goalposts.
ClearDue(m) == IF repeatDue = m THEN 0 ELSE repeatDue
\* Ended messages leave shownEver/seenPage: their shown/seen status cannot
\* affect any property once they are no longer valid (ack/read of them are
\* refusal/no-op/read).  The agent's real stale list still names them.
PruneSeen(m) == [s \in Sessions |-> seenPage[s] \ {m}]

Tell(t) ==
  /\ ~ownerStopped
  /\ LET pendingSame == {m \in Unbound : status[m] = "pending" /\ textOf[m] = t}
         free == {m \in Unbound : status[m] = "none"}
         reusable == {m \in Unbound : Reuse /\ status[m] \in {"acknowledged","withdrawn"}}
         prevEnded == {m \in Unbound : status[m] \in {"acknowledged","withdrawn"} /\ textOf[m] = t}
     IN
     IF pendingSame # {} THEN
       \* Merge onto the (unique, by construction) pending row :6654-6662.
       LET m == CHOOSE x \in pendingSame : TRUE IN
       /\ status' = status /\ textOf' = textOf /\ order' = MoveFront(m)
       /\ toldCount' = IF Mode = "liveness" THEN toldCount
                        ELSE [toldCount EXCEPT ![m] = IF @ < 2 THEN @ + 1 ELSE 2]
       /\ repeatDue' = IF Mode = "liveness" THEN 0 ELSE m
       /\ shownEver' = shownEver
       /\ badTellAgain' = (badTellAgain \/ status[m] # "pending")
     ELSE IF free # {} \/ reusable # {} THEN
       LET m == CHOOSE x \in (IF free # {} THEN free ELSE reusable) :
                  \A y \in (IF free # {} THEN free ELSE reusable) : x <= y
       IN
       /\ status' = [status EXCEPT ![m] = "pending"]
       /\ textOf' = [textOf EXCEPT ![m] = t]
       /\ order' = MoveFront(m)
       /\ toldCount' = IF Mode = "liveness" THEN toldCount
                        ELSE [toldCount EXCEPT ![m] = 1]
       /\ repeatDue' = 0
       /\ shownEver' = shownEver \ {m}   \* reuse = a new message, not yet shown
       /\ badTellAgain' = (badTellAgain \/ (~Reuse /\ m \in prevEnded))
     ELSE FALSE
  /\ UNCHANGED <<jobs,boundOpen,ownerStopped,seenPage,badRepeat,badAfterEnd,badCount,badFalse,badRead>>

TellBound(t) ==
  /\ ~ownerStopped /\ boundOpen /\ status[4] = "none"
  /\ status' = [status EXCEPT ![4] = "pending"]
  /\ textOf' = [textOf EXCEPT ![4] = t]
  /\ order' = MoveFront(4)
  /\ toldCount' = [toldCount EXCEPT ![4] = 1]
  /\ repeatDue' = 0 /\ shownEver' = shownEver /\ badTellAgain' = badTellAgain
  /\ UNCHANGED <<jobs,boundOpen,ownerStopped,seenPage,badRepeat,badAfterEnd,badCount,badFalse,badRead>>

Untell(m) ==
  /\ ~ownerStopped /\ status[m] # "none"
  /\ IF status[m] = "acknowledged" /\ Fault # "untell-no-refusal" THEN
       /\ status' = status /\ order' = order /\ toldCount' = toldCount /\ repeatDue' = repeatDue
       /\ seenPage' = seenPage /\ shownEver' = shownEver
       /\ badFalse' = badFalse  \* refused: "message already acknowledged" :6680
     ELSE IF status[m] = "withdrawn" THEN
       /\ status' = status /\ order' = order /\ toldCount' = toldCount /\ repeatDue' = repeatDue
       /\ seenPage' = seenPage /\ shownEver' = shownEver
       /\ badFalse' = badFalse
     ELSE
       /\ status' = [status EXCEPT ![m] = "withdrawn"]
       /\ order' = SelectSeq(order, LAMBDA x : x # m)
       /\ toldCount' = [toldCount EXCEPT ![m] = 0]
       /\ repeatDue' = ClearDue(m) /\ seenPage' = PruneSeen(m)
       /\ shownEver' = shownEver \ {m}
       /\ badFalse' = (badFalse \/ status[m] = "acknowledged")
  /\ UNCHANGED <<textOf,jobs,boundOpen,ownerStopped,
                 badRepeat,badAfterEnd,badCount,badTellAgain,badRead>>

Ack(m) ==
  /\ status[m] # "none"
  /\ IF status[m] = "withdrawn" THEN
       /\ status' = status /\ order' = order /\ toldCount' = toldCount /\ repeatDue' = repeatDue
       /\ seenPage' = seenPage /\ shownEver' = shownEver
       /\ badFalse' = badFalse  \* refused: "message withdrawn" :6759
     ELSE IF status[m] = "acknowledged" THEN
       /\ status' = status /\ order' = order /\ toldCount' = toldCount /\ repeatDue' = repeatDue
       /\ seenPage' = seenPage /\ shownEver' = shownEver
       /\ badFalse' = badFalse  \* second ack: status/count unchanged above
     ELSE
       /\ status' = [status EXCEPT ![m] = "acknowledged"]
       /\ order' = SelectSeq(order, LAMBDA x : x # m)
       /\ toldCount' = [toldCount EXCEPT ![m] = 0]
       /\ repeatDue' = ClearDue(m) /\ seenPage' = PruneSeen(m)
       /\ shownEver' = shownEver \ {m}
       /\ badFalse' = (badFalse \/ status[m] = "withdrawn")
  /\ UNCHANGED <<textOf,jobs,boundOpen,ownerStopped,
                 badRepeat,badAfterEnd,badCount,badTellAgain,badRead>>

\* Ack what a session's (possibly stale) list showed it.
AckSeen(s,m) == m \in seenPage[s] /\ Ack(m)
AckSeenAny == \E s \in Sessions, m \in Msgs : AckSeen(s,m)

Read(m) ==
  /\ status[m] \in {"acknowledged","withdrawn"} \/ (Bound(m) /\ status[m] = "pending" /\ ~boundOpen)
  /\ badRead' = (badRead \/ status[m] = "none")  \* ok, stale flag if bound+ended :6691
  /\ UNCHANGED <<status,textOf,order,toldCount,jobs,boundOpen,ownerStopped,
                 seenPage,shownEver,
                 repeatDue,badRepeat,badAfterEnd,badCount,badFalse,badTellAgain>>

PageCode(S) == LET f[m \in Msgs] == IF m = 1 THEN (IF 1 \in S THEN 1 ELSE 0)
                                      ELSE f[m-1] + (IF m \in S THEN 2^(m-1) ELSE 0)
               IN f[4]
List(s) ==
  /\ LET np == [seenPage EXCEPT ![s] = ListMsgs] IN
     seenPage' = IF Mode = "safety" THEN seenPage
                 ELSE IF Mode = "witness" THEN
                   IF PageCode(np["s1"]) <= PageCode(np["s2"]) THEN np
                   ELSE [s1 |-> np["s2"], s2 |-> np["s1"]]  \* sessions symmetric
                 ELSE IF s = "s1" THEN np ELSE seenPage
  /\ badAfterEnd' = (badAfterEnd \/ ~(ListMsgs \subseteq ValidSet))
  /\ badCount' = (badCount \/ Cardinality(ValidSet) #
                    Cardinality({m \in Msgs : status[m] = "pending" /\ (m # 4 \/ boundOpen)}))
  /\ shownEver' = IF Mode = "safety" THEN shownEver ELSE shownEver \cup ListMsgs
  /\ badRepeat' = (badRepeat \/ (repeatDue # 0 /\ repeatDue \notin ListMsgs))
  /\ repeatDue' = 0
  /\ UNCHANGED <<status,textOf,order,toldCount,jobs,boundOpen,ownerStopped,
                 badFalse,badTellAgain,badRead>>
ListAny == \E s \in Sessions : List(s)
\* Starve behaviour: list, then ack only the newest valid message seen.
AckNewestSeen == \E s \in Sessions :
                   ValidSet # {} /\ NewestValid \in seenPage[s] /\ Ack(NewestValid)

JobArrive == /\ jobs < Page /\ jobs' = jobs + 1
             /\ UNCHANGED <<status,textOf,order,toldCount,boundOpen,ownerStopped,
                            seenPage,
                            shownEver,repeatDue,badRepeat,badAfterEnd,badCount,badFalse,badTellAgain,badRead>>
JobLeave == /\ jobs > 0 /\ jobs' = jobs - 1
            /\ UNCHANGED <<status,textOf,order,toldCount,boundOpen,ownerStopped,
                           seenPage,
                           shownEver,repeatDue,badRepeat,badAfterEnd,badCount,badFalse,badTellAgain,badRead>>
JobEnds == /\ boundOpen /\ boundOpen' = FALSE
           /\ order' = SelectSeq(order, LAMBDA x : x # 4)
           /\ repeatDue' = ClearDue(4) /\ seenPage' = PruneSeen(4)
           /\ shownEver' = shownEver \ {4}
           /\ UNCHANGED <<status,textOf,toldCount,jobs,ownerStopped,
                          badRepeat,badAfterEnd,badCount,badFalse,badTellAgain,badRead>>
Restart == UNCHANGED vars  \* no-op on durable + agent-side state (see header)
StopOwner == /\ Mode = "liveness" /\ ~ownerStopped /\ ownerStopped' = TRUE
             /\ UNCHANGED <<status,textOf,order,toldCount,jobs,boundOpen,
                            seenPage,
                            shownEver,repeatDue,badRepeat,badAfterEnd,badCount,badFalse,badTellAgain,badRead>>
Idle == UNCHANGED vars

Next == \/ \E t \in Texts : Tell(t) \/ TellBound("x")
        \/ \E m \in Msgs : Untell(m) \/ Ack(m)
        \/ \E m \in Msgs : Read(m)
        \/ ListAny \/ JobArrive \/ JobLeave \/ JobEnds \/ Restart
        \/ StopOwner \/ Idle

\* Liveness behaviour: agent keeps listing and acking what it sees.
\* Starve behaviour: owner keeps telling "x"; agent lists and acks newest only.
Spec == Init /\ [][Next]_vars
        /\ (Mode = "liveness" => WF_vars(ListAny) /\ WF_vars(AckSeenAny))
        /\ (Mode = "starve" => WF_vars(Tell("x")) /\ WF_vars(ListAny)
                               /\ WF_vars(AckNewestSeen))

TypeOK == /\ status \in [Msgs -> Statuses]
          /\ textOf \in [Msgs -> Texts \cup {""}]
          /\ toldCount \in [Msgs -> 0..2] /\ jobs \in 0..Page
          /\ repeatDue \in 0..4 /\ shownEver \subseteq Msgs
          /\ \A s \in Sessions : seenPage[s] \subseteq Msgs

\* 1. Exact count: reported total = number of unread messages still valid.
ExactCount == ~badCount
\* 2. Nothing after its end: a new list shows only messages valid at that list
\*    (never withdrawn, acknowledged, or bound to an ended job).
NothingAfterEnd == ~badAfterEnd
\* 3. No false success: ack of withdrawn refused ("message withdrawn" :6759),
\*    second ack changes nothing, withdrawing acknowledged refused
\*    ("message already acknowledged" :6680). Monitored at the transition.
NoFalseSuccess == ~badFalse
\* 4. Repeat never lost (next list, before any further tell/end), and
\*    ack-then-tell-again (or withdraw-then-tell) gives a new message.
RepeatNeverLost == ~badRepeat
TellAgainNew == ~badTellAgain
\* Readable by id after its end, with the stale flag on a bound message.
ReadableAfterEnd == ~badRead
\* Witness (expected to FAIL): an old valid message hidden behind a full page.
OldNeverHidden == ~\E m \in ValidSet :
                    /\ m \notin shownEver
                    /\ \A n \in ValidSet : Pos(n) <= Pos(m)  \* m is oldest valid
                    /\ \E s \in Sessions : seenPage[s] # {}
\* 5. In sight in the end, once the owner stops (a message that stops being
\*    valid -- withdrawn, or its job ends -- is the honest exception).
EventuallyShown == \A m \in Msgs :
                     (ownerStopped /\ Valid(m))
                       ~> (m \in shownEver \/ ~Valid(m))
\* Starve opposite (expected to FAIL in starve mode): slot 1, told first with
\* words nobody repeats, is shown some time while it stays pending.
OldEventuallyShown == (status[1] = "pending" /\ textOf[1] = "y")
                        ~> (1 \in shownEver \/ status[1] # "pending")
=============================================================================
