---------------------------- MODULE StewardPlaces ----------------------------
(* max_open of the owner's auto_draft setting, over several jobs of one repository. How one job is published is StewardPublication.tla; here
   a job only has or has not a draft that is open. One pass at a time (pass.lock), so counting and starting is one step.
     Start    src/steward.mjs#ownerDraftMayStart, then publishOne, or resumePrepared for a job that was stopped before it sent anything
     Open     the draft is on GitHub
     Expire   this start ended without a draft: stopped before it sent anything, or past the ledger's bound
     Forget   30 minutes after its last start src/steward.mjs#ownerDraftsOpen asks GitHub instead of the record
   The bound (15 minutes) is shorter than the 30 minutes, so Forget comes after Expire. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Jobs, MaxOpen,
          ResumeUncounted,  \* mutant: a stopped job starts again without counting the others
          AgeFromFirstStart \* mutant: a job that started again is still as old as its first start
VARIABLES job, \* new, running (this start can still open a draft), stopped, open, closed
          held \* the record counts the job as under way
vars == <<job, held>>

Init == job = [j \in Jobs |-> "new"] /\ held = [j \in Jobs |-> FALSE]
Counted(j) == Cardinality({k \in Jobs \ {j} : held[k] \/ job[k] = "open"})
Start(j) == /\ job[j] \in {"new", "stopped"}
            /\ Counted(j) < MaxOpen \/ (ResumeUncounted /\ job[j] = "stopped")
            /\ held' = [held EXCEPT ![j] = ~(AgeFromFirstStart /\ job[j] = "stopped")]
            /\ job' = [job EXCEPT ![j] = "running"]
Open(j) == job[j] = "running" /\ job' = [job EXCEPT ![j] = "open"] /\ held' = [held EXCEPT ![j] = FALSE]
Expire(j) == job[j] = "running" /\ job' = [job EXCEPT ![j] = "stopped"] /\ UNCHANGED held
Forget(j) == held[j] /\ job[j] = "stopped" /\ held' = [held EXCEPT ![j] = FALSE] /\ UNCHANGED job
Close(j) == job[j] = "open" /\ job' = [job EXCEPT ![j] = "closed"] /\ UNCHANGED held
Next == \E j \in Jobs : Start(j) \/ Open(j) \/ Expire(j) \/ Forget(j) \/ Close(j)
Spec == Init /\ [][Next]_vars

NotTooMany == Cardinality({j \in Jobs : job[j] = "open"}) <= MaxOpen
(* A job that waits always gets a place again: two stopped jobs never block each other for good. *)
NoDeadEnd == (\E j \in Jobs : job[j] \in {"new", "stopped"}) => \E j \in Jobs : ENABLED (Start(j) \/ Open(j) \/ Forget(j) \/ Close(j))
(* Control: must be violated, or the model never resumes a stopped job beside an open draft. *)
NeverStoppedBesideOpen == ~\E j, k \in Jobs : job[j] = "stopped" /\ ~held[j] /\ job[k] = "open"
=============================================================================
