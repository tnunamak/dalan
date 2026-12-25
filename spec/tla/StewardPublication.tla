------------------------- MODULE StewardPublication -------------------------
(* The steward's own record on top of the publication ledger of PublicationProof.tla: one finished job, one steward pass at a time (pass.lock),
   and a computer that can stop between any two steps. The ledger itself, two publishers and withdrawn proofs are modelled there.
   One action is one indivisible step in the code:
     Begin, Freeze   src/steward.mjs#publishOne: the publish row, then recordPrepared (publication_prepared) before the first write
     Resume          src/steward.mjs#resumePrepared: materialize is entered again with the frozen candidate
     Look            src/patch-apply.mjs#materialize: reads the ledger row and the forge, and adopts what is there
     Claim           Store.publication.reserve and check: asks the proof, which reads the owner's auto_draft setting and the requester's
                     decision again
     Send            git push / gh pr create: applied or not, answer heard or lost
     Settle          src/steward.mjs#recoverPrepared: the row ends from the ledger's receipt
     Leave           src/steward.mjs#recoverPrepared: decided after the branch and before the draft, so the branch stays and the owner is told
     Bound           the ledger's 15 minutes are over: nothing is sent any more *)
EXTENDS Naturals

CONSTANTS MaxStop,
          ForgeUnique,   \* the forge refuses a second branch of one name and a second pull request for one head and base
          BlindResume,   \* mutant: a resumed pass sends again without looking
          LateFreeze,    \* mutant: the candidate is recorded only after the branch was sent
          NoResume,      \* mutant (0.9.123): a stopped pass is only read back, never finished
          TrustAdmission, \* mutant: the setting is read when the job is handed over and not again
          Named,         \* the requester asked for the draft by name, so the owner's setting plays no part
          DecisionAtStart \* mutant: the requester's decision is read when a publication starts and not before each write

Effects == {"branch", "draft"}
VARIABLES setting,  \* the owner's key names this job's branch now
          decided,  \* the requester applied, declined or let go of the result
          wanted,   \* history: no write was allowed after a decision
          rec,      \* the steward's record of the job: none, intent, frozen, done, patch, left, owner
          led,      \* the ledger row: next effect to send, and whether an earlier send of it is unknown
          pc,       \* the pass: idle, freeze, look, claim, send, settle
          forge, valid, stops, changes, over
vars == <<setting, decided, wanted, rec, led, pc, forge, valid, stops, changes, over>>

After(e) == IF e = "branch" THEN "draft" ELSE "all"
Ended == {"done", "patch", "left", "owner"}
Asked == setting \/ Named
(* What the proof answers now (src/publication-proof.mjs). *)
Permit == (Asked \/ TrustAdmission) /\ (~decided \/ DecisionAtStart)

Init == /\ setting = TRUE /\ decided = FALSE /\ wanted = TRUE /\ rec = "none" /\ pc = "idle" /\ valid = TRUE
        /\ led = [next |-> "branch", unknown |-> FALSE, rows |-> FALSE]
        /\ forge = [e \in Effects |-> 0] /\ stops = 0 /\ changes = 0 /\ over = FALSE

Change == /\ changes < 2 /\ setting' = ~setting /\ changes' = changes + 1
          /\ UNCHANGED <<decided, wanted, rec, led, pc, forge, valid, stops, over>>
(* A decision can come at any moment, and the requester can take it back (accepted). *)
Decide == /\ changes < 2 /\ decided' = ~decided /\ changes' = changes + 1
          /\ UNCHANGED <<setting, wanted, rec, led, pc, forge, valid, stops, over>>
Stop == /\ pc # "idle" /\ stops < MaxStop /\ pc' = "idle" /\ stops' = stops + 1
        /\ led' = IF pc = "send" THEN [led EXCEPT !.unknown = TRUE] ELSE led
        /\ UNCHANGED <<setting, decided, wanted, rec, forge, valid, changes, over>>

(* The pass itself reads the setting and the decision before it starts; out or decided means the job stays a patch for good. *)
Begin == /\ pc = "idle" /\ rec \in {"none", "intent"}
         /\ IF Asked /\ ~decided THEN rec' = "intent" /\ pc' = IF LateFreeze THEN "look" ELSE "freeze"
                       ELSE rec' = "patch" /\ pc' = "idle"
         /\ UNCHANGED <<setting, decided, wanted, led, forge, valid, stops, changes, over>>
Freeze == /\ pc = "freeze" /\ rec' = "frozen" /\ pc' = "look"
          /\ UNCHANGED <<setting, decided, wanted, led, forge, valid, stops, changes, over>>
Leaves == /\ pc = "idle" /\ rec = "frozen" /\ decided /\ ~over /\ ~DecisionAtStart
          /\ led.next # "all" /\ led.unknown = (led.next = "branch")
Leave == /\ Leaves /\ rec' = "left"
         /\ UNCHANGED <<setting, decided, wanted, led, pc, forge, valid, stops, changes, over>>
(* The proof is asked before the forge is looked at. A no ends the pass: a patch when nothing was reserved, else the bound decides. *)
Resume == /\ pc = "idle" /\ rec = "frozen" /\ ~over /\ ~NoResume /\ ~Leaves
          /\ IF Permit THEN pc' = "look" /\ UNCHANGED rec ELSE UNCHANGED pc /\ rec' = IF led.rows THEN rec ELSE "patch"
          /\ UNCHANGED <<setting, decided, wanted, led, forge, valid, stops, changes, over>>

(* An unknown send is adopted when the forge shows it, and otherwise never repeated: the pass ends and the bound decides. *)
Look == /\ pc = "look"
        /\ IF led.next = "all" THEN pc' = "settle" /\ UNCHANGED led
           ELSE IF BlindResume THEN pc' = "claim" /\ led' = [led EXCEPT !.unknown = FALSE]
           ELSE IF led.unknown THEN IF forge[led.next] > 0 THEN led' = [led EXCEPT !.next = After(@), !.unknown = FALSE] /\ pc' = "look"
                                                           ELSE pc' = "idle" /\ UNCHANGED led
           ELSE pc' = "claim" /\ UNCHANGED led
        /\ UNCHANGED <<setting, decided, wanted, rec, forge, valid, stops, changes, over>>
Claim == /\ pc = "claim"
         /\ IF Permit /\ ~over
              THEN pc' = "send" /\ led' = [led EXCEPT !.rows = TRUE] /\ valid' = (valid /\ Asked) /\ wanted' = (wanted /\ ~decided) /\ UNCHANGED rec
              ELSE pc' = "idle" /\ UNCHANGED <<led, valid, wanted>> /\ rec' = IF led.rows \/ over THEN rec ELSE "patch"
         /\ UNCHANGED <<setting, decided, forge, stops, changes, over>>
Send == /\ pc = "send"
        /\ \E applied \in (IF ForgeUnique /\ forge[led.next] > 0 THEN {FALSE} ELSE BOOLEAN), heard \in BOOLEAN :
             /\ forge' = IF applied THEN [forge EXCEPT ![led.next] = @ + 1] ELSE forge
             /\ led' = IF applied /\ heard THEN [led EXCEPT !.next = After(@)] ELSE [led EXCEPT !.unknown = TRUE]
        /\ pc' = "look" /\ rec' = IF LateFreeze THEN rec ELSE "frozen"
        /\ UNCHANGED <<setting, decided, wanted, valid, stops, changes, over>>
Settle == /\ pc = "settle" /\ rec' = "done" /\ pc' = "idle"
          /\ UNCHANGED <<setting, decided, wanted, led, forge, valid, stops, changes, over>>
(* Reading back needs no pass in progress and no permission. *)
ReadBack == /\ pc = "idle" /\ rec = "frozen" /\ (led.next = "all" \/ over)
            /\ rec' = IF led.next = "all" THEN "done" ELSE "owner"
            /\ UNCHANGED <<setting, decided, wanted, led, pc, forge, valid, stops, changes, over>>
Bound == /\ led.rows /\ ~over /\ pc = "idle" /\ over' = TRUE
         /\ UNCHANGED <<setting, decided, wanted, rec, led, pc, forge, valid, stops, changes>>

Pass == Begin \/ Freeze \/ Leave \/ Resume \/ Look \/ Claim \/ Send \/ Settle \/ ReadBack
Next == Pass \/ Change \/ Decide \/ Stop \/ Bound
Spec == Init /\ [][Next]_vars /\ WF_vars(Pass) /\ SF_vars(Bound)

TypeOK == /\ rec \in {"none", "intent", "frozen"} \cup Ended /\ pc \in {"idle", "freeze", "look", "claim", "send", "settle"}
          /\ led.next \in Effects \cup {"all"} /\ \A e \in Effects : forge[e] \in 0..3
OneOfEach == \A e \in Effects : forge[e] <= 1
SettingAtEveryWrite == valid
NoWriteAfterDecision == wanted
(* The owner is told that there is no draft and that the branch is there (or may be, when its push was not answered). *)
LeftHasNoDraft == rec = "left" => forge["draft"] = 0 /\ (forge["branch"] = 1 \/ led.unknown)
DoneIsOneDraft == rec = "done" => forge["draft"] = 1
(* A job the steward calls a plain patch left nothing on the forge. *)
PatchIsSilent == rec = "patch" => forge["branch"] = 0 /\ forge["draft"] = 0
EveryJobEnds == <>[](rec \in Ended)
(* Controls: each must be violated, or the model never reaches its case. *)
NeverLeft == rec # "left"
NeverResumedToDone == ~(rec = "done" /\ stops > 0 /\ led.rows)
NeverStoppedBetween == ~(pc = "idle" /\ rec = "frozen" /\ forge["branch"] = 1 /\ forge["draft"] = 0)
(* A stop between the branch and the draft, with time left, the setting on and no decision, is always finished by a later pass. Violated by NoResume. *)
StoppedHalfway == rec = "frozen" /\ pc = "idle" /\ led.next = "draft" /\ ~led.unknown /\ Asked /\ ~decided /\ ~over
CanFinish == StoppedHalfway => ENABLED Resume
=============================================================================
