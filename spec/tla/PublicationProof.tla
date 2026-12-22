---------------------------- MODULE PublicationProof ----------------------------
(* Amendment 15: the Store issues the publication proof, per job, from its own records.
   One finished job, publishers that can crash and start again, and a forge whose answer can be lost.
   One action is one indivisible step in the code:
     Reserve   Store.publication.reserve   (one Store transaction, asks the issuer)
     Check     Store.publication.check     (one Store transaction, asks the issuer, immediately before the send)
     Send      git push / gh pr create     (the forge applies it or not; the answer arrives or is lost)
     Settle    Store.publication.settle    (the outcome of the one send)
     Lapse     the sweep: a claim that was never settled becomes uncertain
     ReadBack  the read of the forge that resolves an uncertain stage *)
EXTENDS Naturals, FiniteSets

CONSTANTS Publishers,   \* processes that may publish the same job at the same time
          MaxWithdraw,  \* bound on changes of the owner's or the job's records
          MaxCrash,
          SkipCheck,    \* mutant: send without the check
          TrustReserve, \* mutant: the proof of reserve is reused at check
          BlindRetry,   \* mutant: an uncertain stage is sent again without a read-back
          ForgeUnique   \* the forge refuses a second branch of the same name and a second pull request for the same head and base

Stages == {"branch", "draft"}
Facts == {"permission", "relationship", "job", "report"}

VARIABLES fact,      \* fact[f]: true while the Store's records and the owner's files say yes
          stage,     \* the ledger row: none, or [s |-> stage, st |-> free|claimed|sent_unknown|observed]
          claim,     \* publisher that holds the claim, or "none"
          pc,        \* pc[p]: idle, reserved, checked, sent
          reply,     \* reply[p]: what the publisher heard from the forge: none, ok, lost
          forge,     \* forge[s]: how many branches / pull requests exist for this job
          valid,     \* history: every write was made with all facts true at its check
          target,    \* target[p]: the stage that p holds or held a claim for
          waswith, crashes

vars == <<fact, stage, claim, pc, reply, forge, valid, waswith, crashes, target>>

Proof == \A f \in Facts : fact[f]
Next1(s) == IF s = "branch" THEN "draft" ELSE "done"

Init == /\ fact = [f \in Facts |-> TRUE]
        /\ stage = [s |-> "branch", st |-> "free"]
        /\ claim = "none"
        /\ pc = [p \in Publishers |-> "idle"]
        /\ reply = [p \in Publishers |-> "none"]
        /\ forge = [s \in Stages |-> 0]
        /\ valid = TRUE
        /\ target = [p \in Publishers |-> "branch"]
        /\ waswith = 0 /\ crashes = 0

(* The owner ends the permission or the relationship, the job is cancelled or replaced, a new report arrives.
   The owner can give a permission back; a job that was cancelled or replaced stays so. *)
Withdraw(f) == /\ waswith < MaxWithdraw /\ fact[f]
               /\ fact' = [fact EXCEPT ![f] = FALSE] /\ waswith' = waswith + 1
               /\ UNCHANGED <<stage, claim, pc, reply, forge, valid, crashes, target>>
GiveBack == /\ ~fact["permission"] /\ waswith < MaxWithdraw
            /\ fact' = [fact EXCEPT !["permission"] = TRUE] /\ waswith' = waswith + 1
            /\ UNCHANGED <<stage, claim, pc, reply, forge, valid, crashes, target>>

Reserve(p) == /\ pc[p] = "idle" /\ claim = "none" /\ stage.s \in Stages
              /\ \/ stage.st = "free"
                 \/ BlindRetry /\ stage.st = "sent_unknown"
              /\ Proof
              /\ stage' = [stage EXCEPT !.st = "claimed"] /\ claim' = p
              /\ pc' = [pc EXCEPT ![p] = "reserved"] /\ target' = [target EXCEPT ![p] = stage.s]
              /\ UNCHANGED <<fact, reply, forge, valid, waswith, crashes>>

Check(p) == /\ pc[p] = "reserved" /\ claim = p
            /\ (Proof \/ TrustReserve)
            /\ pc' = [pc EXCEPT ![p] = "checked"]
            /\ valid' = (valid /\ Proof)
            /\ UNCHANGED <<fact, stage, claim, reply, forge, waswith, crashes, target>>

(* A refused check ends this attempt with nothing sent; the owner's claim is released as not sent. *)
Refused(p) == /\ pc[p] = "reserved" /\ claim = p /\ ~Proof /\ ~TrustReserve
              /\ pc' = [pc EXCEPT ![p] = "idle"] /\ claim' = "none"
              /\ stage' = [stage EXCEPT !.st = "free"]
              /\ UNCHANGED <<fact, reply, forge, valid, waswith, crashes, target>>

Send(p) == /\ \/ pc[p] = "checked"
              \/ SkipCheck /\ pc[p] = "reserved"
           /\ valid' = (valid /\ (pc[p] = "checked" \/ Proof))
           /\ \E applied \in (IF ForgeUnique /\ forge[target[p]] > 0 THEN {FALSE} ELSE BOOLEAN), heard \in BOOLEAN :
                 /\ forge' = IF applied THEN [forge EXCEPT ![target[p]] = @ + 1] ELSE forge
                 /\ reply' = [reply EXCEPT ![p] = IF applied /\ heard THEN "ok" ELSE "lost"]
           /\ pc' = [pc EXCEPT ![p] = "sent"]
           /\ UNCHANGED <<fact, stage, claim, waswith, crashes, target>>

(* A settle after the lapse is refused by the Store and changes nothing. *)
LateSettle(p) == /\ pc[p] \in {"sent", "reserved"} /\ claim # p
                 /\ pc' = [pc EXCEPT ![p] = "idle"] /\ reply' = [reply EXCEPT ![p] = "none"]
                 /\ UNCHANGED <<fact, stage, claim, forge, valid, waswith, crashes, target>>
Settle(p) == /\ pc[p] = "sent" /\ claim = p
             /\ stage' = IF reply[p] = "ok" THEN [s |-> Next1(stage.s), st |-> "free"]
                                            ELSE [stage EXCEPT !.st = "sent_unknown"]
             /\ claim' = "none" /\ pc' = [pc EXCEPT ![p] = "idle"]
             /\ reply' = [reply EXCEPT ![p] = "none"]
             /\ UNCHANGED <<fact, forge, valid, waswith, crashes, target>>

(* The publisher or the computer stops. Its claim stays in the Store and lapses to uncertain. *)
Crash(p) == /\ crashes < MaxCrash /\ pc[p] # "idle"
            /\ pc' = [pc EXCEPT ![p] = "idle"] /\ reply' = [reply EXCEPT ![p] = "none"]
            /\ crashes' = crashes + 1
            /\ UNCHANGED <<fact, stage, claim, forge, valid, waswith, target>>
(* A paused publisher looks the same as a dead one: its claim lapses by time and it may still send afterwards. *)
Lapse == /\ claim # "none"
         /\ stage' = [stage EXCEPT !.st = "sent_unknown"] /\ claim' = "none"
         /\ UNCHANGED <<fact, pc, reply, forge, valid, waswith, crashes, target>>

(* Reads need no proof. What is there is adopted; what is proved absent may be sent again. *)
ReadBack == /\ stage.st = "sent_unknown" /\ claim = "none"
            /\ stage' = IF forge[stage.s] > 0 THEN [s |-> Next1(stage.s), st |-> "free"]
                                              ELSE [stage EXCEPT !.st = "free"]
            /\ UNCHANGED <<fact, claim, pc, reply, forge, valid, waswith, crashes, target>>

Next == \/ \E f \in Facts : Withdraw(f)
        \/ GiveBack \/ Lapse \/ ReadBack
        \/ \E p \in Publishers : Reserve(p) \/ Check(p) \/ Refused(p) \/ Send(p) \/ Settle(p) \/ LateSettle(p) \/ Crash(p)
Spec == Init /\ [][Next]_vars

TypeOK == /\ stage.s \in Stages \cup {"done"} /\ stage.st \in {"free", "claimed", "sent_unknown"}
          /\ claim \in Publishers \cup {"none"}
          /\ \A s \in Stages : forge[s] \in 0..3
ProofAtEveryWrite == valid
OneOfEach == \A s \in Stages : forge[s] <= 1
DraftNeedsBranch == forge["draft"] > 0 => forge["branch"] > 0
(* Controls: each of these must be violated, or the model cannot reach the case it is about. *)
NeverPublished == forge["draft"] = 0
NeverStoppedHalfway == ~(forge["branch"] = 1 /\ forge["draft"] = 0 /\ ~Proof /\ claim = "none" /\ stage.s = "draft")
=============================================================================
