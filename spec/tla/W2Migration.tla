---------------------------- MODULE W2Migration ----------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLE s

\* Owner, installation and incarnation/worker epoch remain part of the scope.
Scopes == {1,2} \X {1,2} \X {1,2}
Modes == {"opaque", "permit"}
Keys == {"legacy", "replacement"}

Init == \E route \in Scopes, mode \in Modes:
  s = [route |-> route, mode |-> mode, online |-> TRUE, cuts |-> 0,
       terminal |-> FALSE, legacy |-> FALSE, mapped |-> FALSE, key |-> "legacy",
       attention |-> FALSE, ack |-> FALSE, released |-> FALSE, successor |-> FALSE]

TypeOK == s \in [route : Scopes, mode : Modes, online : BOOLEAN, cuts : 0..2,
       terminal : BOOLEAN, legacy : BOOLEAN, mapped : BOOLEAN, key : Keys,
       attention : BOOLEAN, ack : BOOLEAN, released : BOOLEAN, successor : BOOLEAN]

CommitTerminal == /\ s.online /\ ~s.terminal
                  /\ s' = [s EXCEPT !.terminal = TRUE]
RecordUnknownLegacy == /\ s.online /\ s.terminal /\ ~s.legacy
                       /\ s' = [s EXCEPT !.legacy = TRUE, !.attention = TRUE]
Migrate == /\ s.online /\ s.legacy /\ ~s.mapped
           /\ s' = [s EXCEPT !.mapped = TRUE,
               !.key = IF Fault = "GiveLegacyEffectNewKey" THEN "replacement" ELSE @,
               !.attention = IF Fault = "DropUnresolvedLegacyAttention" THEN FALSE ELSE @]
Readback(route, key) == /\ s.online /\ s.mapped /\ s.mode = "permit" /\ ~s.ack
                        /\ route = s.route /\ key = "legacy" /\ key = s.key
                        /\ s' = [s EXCEPT !.ack = TRUE]
CloseAttention == /\ s.online /\ s.ack /\ s.attention
                  /\ s' = [s EXCEPT !.attention = FALSE]
ProveRelease == /\ s.online /\ s.terminal /\ ~s.released
                /\ s' = [s EXCEPT !.released = TRUE]
ReuseCredit == /\ s.online /\ s.terminal /\ s.released /\ ~s.successor
               /\ (Fault # "AckBlocksReleasedWorker" \/ ~s.legacy \/ s.ack)
               /\ s' = [s EXCEPT !.successor = TRUE]
Crash == /\ s.online /\ s.cuts < 2
         /\ s' = [s EXCEPT !.online = FALSE, !.cuts = @ + 1]
Restart == /\ ~s.online /\ s' = [s EXCEPT !.online = TRUE]

LegacyKeyStable == s.mapped => s.key = "legacy"
PendingAttentionRetained == (s.legacy /\ ~s.ack) => s.attention
ReleasedCreditIndependent == (s.online /\ s.terminal /\ s.released /\ ~s.successor)
                             => ENABLED ReuseCredit

Next == \/ CommitTerminal \/ RecordUnknownLegacy \/ Migrate
        \/ \E route \in Scopes, key \in Keys: Readback(route,key)
        \/ CloseAttention \/ ProveRelease \/ ReuseCredit \/ Crash \/ Restart
=============================================================================
