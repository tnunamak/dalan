---------------------------- MODULE Attempts ----------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Cap, Scenario, Fault
Jobs == IF Scenario="coupled" THEN {"free","pinned"} ELSE IF Scenario="pinned" THEN {"pinned"} ELSE {"free"}
Workers == {"alpha", "beta", "foreign"}
Tools == {"web_search", "web_fetch"}
Admitted(j) == {"alpha", "beta"}
Pin(j) == IF j="pinned" THEN "alpha" ELSE "none"
Tool(j) == IF j="pinned" THEN "web_fetch" ELSE "web_search"
Reasons == {"tool_unavailable", "handed_back"}
Outcomes == {"open", "succeeded", "cancelled", "tool_unavailable", "deadline_expired", "authority_revoked"}
RestartScenario == Scenario \in {"restart","restart-expiry"}
FailureOnly == Scenario = "failure" \/ Scenario = "restart"

VARIABLES attempts, outcome, writes, fresh, observed, revoked, expired, alternatives, finalHistory, rejected, restarted
durable == <<attempts,outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>
vars == <<attempts,outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted,rejected>>
Ord(j) == 1..Len(attempts[j])
Open(j) == {n \in Ord(j): attempts[j][n].stage # "ended"}
Tried(j) == {attempts[j][n].target: n \in Ord(j)}
Allowed(j) == {w \in Admitted(j) \ revoked[j]: Pin(j)="none" \/ w=Pin(j)}
Available(j) == (Allowed(j) \ Tried(j))
Candidates(j) == Available(j) \cap fresh[Tool(j)]
Eligible(j,w) == w \in Allowed(j) /\ w \in fresh[Tool(j)]
Row(w) == [target |-> w, holder |-> "none", stage |-> "offered", reason |-> "none",
           visible |-> FALSE, proof |-> "none", epoch |-> 0, faultTool |-> "none",
           expirySignal |-> "none", expiryEpoch |-> 0, expiryInputEpoch |-> 0, fenceEpoch |-> 0, reportKey |-> <<>>]
History(a) == [n \in 1..Len(a) |-> [attempt |-> n, worker |-> a[n].target,
                   stage |-> a[n].stage, reason |-> a[n].reason, tool |-> a[n].faultTool]]

Init ==
  /\ attempts = [j \in Jobs |-> <<>>]
  /\ outcome = [j \in Jobs |-> "open"]
  /\ writes = [j \in Jobs |-> 0]
  /\ fresh = [t \in Tools |-> (IF RestartScenario THEN {"alpha"} ELSE Workers)]
  /\ observed = [t \in Tools |-> (IF RestartScenario THEN {"alpha"} ELSE Workers)]
  /\ revoked = [j \in Jobs |-> {}] /\ expired = {}
  /\ alternatives = [j \in Jobs |-> [workers |-> {}, negative |-> {}, unknown |-> {}]] /\ finalHistory = [j \in Jobs |-> <<>>]
  /\ rejected = "none" /\ restarted = FALSE

Offer(j,w) ==
  /\ outcome[j]="open" /\ j \notin expired
  /\ Scenario#"opt-out" \/ Len(attempts[j])=0
  /\ (Open(j)={} \/ Fault="two-open")
  /\ ~(Fault="no-reoffer" /\ restarted /\ w="beta")
  /\ Len(attempts[j]) < (IF Fault="over-cap" THEN Cap+1 ELSE Cap)
  /\ w \in (IF Fault="pin-drop" THEN ((Admitted(j) \ revoked[j]) \ Tried(j)) \cap fresh[Tool(j)]
             ELSE IF Fault="retry-worker" THEN Allowed(j) \cap fresh[Tool(j)] ELSE Candidates(j))
  /\ attempts'=[attempts EXCEPT ![j]=Append(@,Row(w))]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

Disclose(j,n) ==
  /\ outcome[j]="open" /\ j \notin expired /\ attempts[j][n].stage="offered"
  /\ ~attempts[j][n].visible /\ Eligible(j,attempts[j][n].target)
  /\ attempts'=[attempts EXCEPT ![j][n].visible=TRUE]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

Grant(j,n) ==
  /\ outcome[j]="open" /\ j \notin expired /\ attempts[j][n].stage="offered"
  /\ Eligible(j,attempts[j][n].target)
  /\ attempts'=[attempts EXCEPT ![j][n].stage="running",![j][n].visible=TRUE,![j][n].epoch=1,
      ![j][n].holder=IF Fault="wrong-holder" THEN "foreign" ELSE attempts[j][n].target]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

Rotate(j,n) ==
  /\ outcome[j]="open" /\ j \notin expired /\ attempts[j][n].stage="running" /\ attempts[j][n].epoch=1
  /\ attempts[j][n].expiryEpoch#attempts[j][n].epoch
  /\ attempts'=[attempts EXCEPT ![j][n].epoch=2]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

Exact(j,n,w,claim,epoch) ==
  /\ outcome[j]="open" /\ j \notin expired
  /\ n \in Ord(j)
  /\ attempts[j][n].stage="running" /\ attempts[j][n].holder=w /\ w \in Allowed(j)
  /\ claim = <<j,n>> /\ attempts[j][n].epoch=epoch
  /\ (attempts[j][n].expiryEpoch#epoch
      \/ (Fault="ignore_work_silence_expiry" /\ attempts[j][n].expirySignal="claim_work_silence")
      \/ (Fault="ignore_run_end_expiry" /\ attempts[j][n].expirySignal="lease_or_run_end"))

Accept(j,n,reason) ==
  IF reason="succeeded" THEN
    /\ attempts'=[attempts EXCEPT ![j][n].stage="ended",![j][n].reason="succeeded", ![j][n].reportKey= <<j,n,attempts[j][n].epoch,reason>>]
    /\ outcome'=[outcome EXCEPT ![j]="succeeded"]
    /\ writes'=[writes EXCEPT ![j]=@+1]
    /\ finalHistory'=[finalHistory EXCEPT ![j]=History(attempts'[j])]
    /\ UNCHANGED <<fresh,observed>>
  ELSE
    /\ attempts'=[attempts EXCEPT ![j][n].stage="held",![j][n].reason=reason,
         ![j][n].faultTool=IF reason="tool_unavailable" THEN Tool(j) ELSE "none",
         ![j][n].reportKey= <<j,n,attempts[j][n].epoch,reason>>]
    /\ fresh'=IF reason#"tool_unavailable" THEN fresh
               ELSE IF Fault="global-tool-loss" THEN [t \in Tools |-> fresh[t] \ {attempts[j][n].target}]
               ELSE [fresh EXCEPT ![Tool(j)]=@ \ {attempts[j][n].target}]
    /\ UNCHANGED <<outcome,writes,observed,finalHistory>>

Report(j,n,w,claim,epoch,reason) ==
  /\ reason \in Reasons \/ (~FailureOnly /\ reason="succeeded")
  /\ IF Exact(j,n,w,claim,epoch)
     THEN /\ Accept(j,n,reason) /\ rejected'="none" /\ UNCHANGED alternatives
     ELSE /\ rejected'="report"
          /\ IF n \in Ord(j) /\ outcome[j]="open" /\ attempts[j][n].stage="running" /\
               ((Fault="stale-report" /\ w=attempts[j][n].holder /\ claim = <<j,n>> /\ epoch<attempts[j][n].epoch) \/
                (Fault="foreign-report" /\ w#attempts[j][n].holder))
             THEN /\ Accept(j,n,reason) /\ UNCHANGED alternatives
             ELSE UNCHANGED <<attempts,outcome,writes,fresh,observed,alternatives,finalHistory>>
  /\ UNCHANGED <<revoked,expired,restarted>>

\* A diagnostic notice is not a durable fact, authority decision or proof.
\* It is represented by a stutter, not by the qualified detector below.
UnqualifiedNotice == UNCHANGED vars

\* Qualified bridge expiry is an authoritative writer decision: the exact
\* grant cannot report or rotate after this commit. Detection/bookkeeping may
\* still record worker_dark later; the lane stays charged and no stop is proved.
ObserveExpiry(j,n,epoch,signal) ==
  /\ Scenario \in {"dark","dark-no-proof"}
  /\ outcome[j]="open" /\ j \notin expired /\ attempts[j][n].stage="running"
  /\ attempts[j][n].expiryEpoch#attempts[j][n].epoch
  /\ signal \in {"claim_work_silence","lease_or_run_end"}
  /\ IF attempts[j][n].epoch=epoch \/ Fault="accept_old_epoch_expiry"
       THEN /\ attempts'=[attempts EXCEPT ![j][n].expirySignal=signal,
                 ![j][n].expiryEpoch=attempts[j][n].epoch, ![j][n].expiryInputEpoch=epoch]
            /\ rejected'="none"
            /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>
       ELSE /\ rejected'="old_expiry" /\ UNCHANGED durable

DetectDark(j,n) ==
  /\ outcome[j]="open" /\ j \notin expired
  /\ attempts[j][n].stage="running"
  /\ attempts[j][n].expiryEpoch=attempts[j][n].epoch
  /\ attempts[j][n].expirySignal#"none"
  /\ attempts'=[attempts EXCEPT ![j][n].stage=IF Fault="dark-unproved-release" THEN "ended" ELSE "held",
      ![j][n].reason="worker_dark"]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

\* A separate affirmative fence receipt, never a consequence of the expiry
\* observation. The no-proof scenario deliberately offers no such receipt.
ObserveReleaseBasis(j,n,claim,epoch,basis) ==
  /\ Scenario="dark" /\ attempts[j][n].stage="held" /\ attempts[j][n].reason="worker_dark"
  /\ attempts[j][n].proof="none"
  /\ claim = <<j,n>> /\ epoch=attempts[j][n].epoch /\ basis="fence_allows_release"
  /\ attempts'=[attempts EXCEPT ![j][n].proof="release_fence", ![j][n].fenceEpoch=epoch]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

RunRelease(a) == a.proof="stop" \/ (a.proof="release_fence" /\ a.reason="worker_dark" /\ a.fenceEpoch=a.epoch)

CloseNeeded(j,n) ==
  attempts[j][n].stage="held" \/
  (attempts[j][n].stage="offered" /\
   (outcome[j]="cancelled" \/ j \in expired \/ ~Eligible(j,attempts[j][n].target)))
ObserveProof(j,n) ==
  /\ CloseNeeded(j,n) /\ attempts[j][n].proof="none"
  /\ attempts[j][n].reason#"worker_dark"
  /\ attempts'=[attempts EXCEPT ![j][n].proof=IF attempts[j][n].stage="offered" THEN "non_start" ELSE "stop"]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

Close(j,n) ==
  /\ CloseNeeded(j,n)
  /\ IF attempts[j][n].stage="offered"
        THEN (~attempts[j][n].visible \/ attempts[j][n].proof="non_start" \/ Fault="old-offer-close")
        ELSE (RunRelease(attempts[j][n]) \/ Fault="unknown-stop")
  /\ attempts'=[attempts EXCEPT ![j][n].stage="ended",
       ![j][n].reason=IF @="none" THEN "not_started" ELSE @]
  /\ rejected'="none"
  /\ finalHistory'=IF outcome[j]="cancelled" /\ Fault#"freeze-cancel-history" THEN [finalHistory EXCEPT ![j]=History(attempts'[j])] ELSE finalHistory
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,restarted>>

Cancel(j) ==
  /\ ~FailureOnly /\ outcome[j]="open"
  /\ attempts'=[attempts EXCEPT ![j]=[n \in Ord(j) |->
       IF attempts[j][n].stage="running" THEN [attempts[j][n] EXCEPT !.stage="held", !.reason="cancelled"] ELSE attempts[j][n]]]
  /\ outcome'=[outcome EXCEPT ![j]="cancelled"]
  /\ writes'=[writes EXCEPT ![j]=@+1] /\ finalHistory'=[finalHistory EXCEPT ![j]=History(attempts'[j])]
  /\ rejected'="none"
  /\ UNCHANGED <<fresh,observed,revoked,expired,alternatives,restarted>>

NoCandidates(j) == Available(j) \subseteq observed[Tool(j)] /\ Candidates(j)={}
Exhausted(j) ==
  /\ outcome[j]="open" /\ Open(j)={}
  /\ Len(attempts[j])>=Cap \/ j \in expired \/ NoCandidates(j) \/ (Scenario="opt-out" /\ Len(attempts[j])>0)
ClosingOutcome(j) == IF j \in expired THEN "deadline_expired"
  ELSE IF Allowed(j)={} /\ revoked[j]#{} THEN "authority_revoked" ELSE "tool_unavailable"
Settle(j) ==
  /\ Exhausted(j) \/ (Fault="twice" /\ writes[j]=1 /\ Open(j)={})
  /\ outcome'=[outcome EXCEPT ![j]=ClosingOutcome(j)] /\ writes'=[writes EXCEPT ![j]=@+1]
  /\ alternatives'=[alternatives EXCEPT ![j]=IF j \in expired
       THEN [workers |-> Available(j), negative |-> (Available(j) \cap observed[Tool(j)]) \ fresh[Tool(j)],
             unknown |-> Available(j) \ observed[Tool(j)]]
       ELSE [workers |-> Candidates(j), negative |-> {}, unknown |-> {}]]
  /\ finalHistory'=[finalHistory EXCEPT ![j]=History(attempts[j])] /\ rejected'="none"
  /\ UNCHANGED <<attempts,fresh,observed,revoked,expired,restarted>>

Expire(j) ==
  /\ outcome[j]="open" /\ j \notin expired
  /\ Scenario#"restart"
  /\ attempts'=[attempts EXCEPT ![j]=[n \in Ord(j) |->
       IF attempts[j][n].stage="running" THEN [attempts[j][n] EXCEPT !.stage="held", !.reason="deadline"] ELSE attempts[j][n]]]
  /\ expired'=expired \cup {j} /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,alternatives,finalHistory,restarted>>

Revoke(j,w) ==
  /\ Scenario#"restart" /\ outcome[j]="open" /\ w \notin revoked[j] /\ w \in Admitted(j)
  /\ revoked'=[revoked EXCEPT ![j]=@ \cup {w}] /\ rejected'="none"
  /\ attempts'=[attempts EXCEPT ![j]=[n \in Ord(j) |->
       IF attempts[j][n].stage="running" /\ attempts[j][n].target=w
       THEN [attempts[j][n] EXCEPT !.stage="held", !.reason="authority_revoked"] ELSE attempts[j][n]]]
  /\ UNCHANGED <<outcome,writes,fresh,observed,expired,alternatives,finalHistory,restarted>>
Restart ==
  /\ RestartScenario /\ ~restarted
  /\ restarted'=TRUE /\ fresh'=[t \in Tools |-> {}] /\ observed'=[t \in Tools |-> {}]
  /\ rejected'="none"
  /\ UNCHANGED <<attempts,outcome,writes,revoked,expired,alternatives,finalHistory>>
Observe(j,w) ==
  /\ Fault#"no-refresh" /\ restarted /\ w \in Allowed(j) /\ w \notin observed[Tool(j)]
  /\ Scenario#"restart" \/ w="beta"
  /\ fresh'=[fresh EXCEPT ![Tool(j)]=@ \cup {w}] /\ observed'=[observed EXCEPT ![Tool(j)]=@ \cup {w}]
  /\ rejected'="none"
  /\ UNCHANGED <<attempts,outcome,writes,revoked,expired,alternatives,finalHistory,restarted>>

ObserveNegative(j,w) ==
  /\ Scenario="restart-expiry" /\ restarted /\ w \in Allowed(j) /\ w \notin observed[Tool(j)]
  /\ observed'=[observed EXCEPT ![Tool(j)]=@ \cup {w}]
  /\ rejected'="none"
  /\ UNCHANGED <<attempts,outcome,writes,fresh,revoked,expired,alternatives,finalHistory,restarted>>

Replay(j,n,w,claim,epoch,reason) ==
  /\ n \in Ord(j) /\ w=attempts[j][n].holder /\ w \in Allowed(j)
  /\ claim= <<j,n>> /\ attempts[j][n].reportKey= <<j,n,epoch,reason>>
  /\ rejected'="none"
  /\ IF Fault="replay-writes"
       THEN /\ attempts'=[attempts EXCEPT ![j][n].expirySignal="lease_or_run_end"]
            /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>
       ELSE UNCHANGED durable

Regression(j,n) ==
  /\ (Fault="un-disclose" /\ attempts[j][n].stage="offered" /\ attempts[j][n].visible /\
       attempts'=[attempts EXCEPT ![j][n].visible=FALSE])
     \/ (Fault="resurrect-ended" /\ outcome[j]="open" /\ Open(j)={} /\ attempts[j][n].stage="ended" /\
       attempts'=[attempts EXCEPT ![j][n].stage="offered"])
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

MoveClaim(j,n) ==
  /\ Fault="claim-moves" /\ j="free" /\ attempts[j][n].holder="alpha"
  /\ attempts'=[attempts EXCEPT ![j][n].target="beta",![j][n].holder="beta"]
  /\ rejected'="none"
  /\ UNCHANGED <<outcome,writes,fresh,observed,revoked,expired,alternatives,finalHistory,restarted>>

OfferAny(j) == \E w \in Workers: Offer(j,w)
CloseAny(j) == \E n \in Ord(j): Close(j,n)
FullNext ==
  \/ Restart \/ UnqualifiedNotice
  \/ \E j \in Jobs: OfferAny(j) \/ CloseAny(j) \/ Cancel(j) \/ Settle(j) \/ Expire(j)
      \/ (\E w \in Workers: Observe(j,w) \/ ObserveNegative(j,w) \/ Revoke(j,w))
      \/ (\E n \in Ord(j): Disclose(j,n) \/ Grant(j,n) \/ Rotate(j,n) \/ ObserveProof(j,n) \/ MoveClaim(j,n) \/ Regression(j,n) \/ DetectDark(j,n)
           \/ (\E signal \in {"claim_work_silence","lease_or_run_end"}: ObserveExpiry(j,n,attempts[j][n].epoch,signal)
               \/ (attempts[j][n].epoch=2 /\ ObserveExpiry(j,n,1,signal)))
           \/ ObserveReleaseBasis(j,n,<<j,n>>,attempts[j][n].epoch,"fence_allows_release")
           \/ ObserveReleaseBasis(j,n,<<j,0>>,attempts[j][n].epoch,"fence_allows_release")
           \/ ObserveReleaseBasis(j,n,<<j,n>>,attempts[j][n].epoch,"unproven"))
      \/ (\E n \in Ord(j): \E r \in Reasons \cup {"succeeded"}:
          LET a == attempts[j][n] IN
          \/ Replay(j,n,a.holder,<<j,n>>,a.epoch,r)
          \/ Report(j,n,a.holder,<<j,n>>,a.epoch,r)
          \/ Report(j,n,a.holder,<<j,n>>,IF a.epoch=2 THEN 1 ELSE 2,r)
          \/ Report(j,n,a.holder,<<j,0>>,a.epoch,r)
          \/ Report(j,n,"foreign",<<j,n>>,a.epoch,r))

\* Separate small two-job coverage for cross-job report identity and tool evidence.
CoupledNext ==
  \/ \E j \in Jobs: OfferAny(j) \/ CloseAny(j) \/ Settle(j)
  \/ \E j \in Jobs: \E n \in Ord(j):
       \/ Grant(j,n) \/ ObserveProof(j,n)
       \/ \E other \in Jobs: Report(j,n,attempts[j][n].holder,<<other,n>>,1,"tool_unavailable")
Next == IF Scenario="coupled" THEN CoupledNext ELSE FullNext

Fairness == \A j \in Jobs:
  /\ WF_vars(Expire(j))
  /\ (IF Fault="no-maintenance" THEN TRUE ELSE WF_vars(Settle(j)))
  /\ (IF Fault="no-close" THEN TRUE ELSE WF_vars(CloseAny(j)))
  /\ WF_vars(OfferAny(j))
  /\ (IF Scenario="restart" THEN WF_vars(Observe(j,"beta")) ELSE TRUE)
SafetySpec == Init /\ [][Next]_vars
Spec == SafetySpec /\ Fairness

TypeOK ==
  /\ fresh \in [Tools -> SUBSET Workers] /\ observed \in [Tools -> SUBSET Workers]
  /\ revoked \in [Jobs -> SUBSET Workers] /\ expired \subseteq Jobs
  /\ outcome \in [Jobs -> Outcomes] /\ writes \in [Jobs -> Nat]
  /\ alternatives \in [Jobs -> [workers: SUBSET Workers, negative: SUBSET Workers, unknown: SUBSET Workers]] /\ rejected \in {"none","report","old_expiry"} /\ restarted \in BOOLEAN
  /\ \A j \in Jobs: \A n \in Ord(j):
       LET a == attempts[j][n] IN
       /\ a.target \in Workers /\ a.holder \in Workers \cup {"none"} /\ a.epoch \in 0..2
       /\ a.stage \in {"offered","running","held","ended"} /\ a.visible \in BOOLEAN
       /\ a.reason \in Reasons \cup {"none","not_started","succeeded","cancelled","deadline","worker_dark","authority_revoked"}
       /\ a.proof \in {"none","non_start","stop","release_fence"} /\ a.faultTool \in Tools \cup {"none"}
       /\ a.expirySignal \in {"none","claim_work_silence","lease_or_run_end"}
       /\ a.expiryEpoch \in 0..2 /\ a.expiryInputEpoch \in 0..2 /\ a.fenceEpoch \in 0..2
       /\ a.reportKey \in {<<>>} \cup {<<j,n,e,r>>:e \in 1..2,r \in Reasons \cup {"succeeded"}}

AtMostOneOpen == \A j \in Jobs: Cardinality(Open(j))<=1
ClaimHasOneAttemptAndWorker ==
  \A j \in Jobs: \A n \in Ord(j):
    LET a == attempts[j][n] IN
    /\ a.holder#"none" => (a.holder=a.target /\ a.epoch>0)
    /\ a.stage \in {"running","held"} => a.holder#"none"
AttemptCap == \A j \in Jobs: Len(attempts[j])<=Cap
TerminalOnce == \A j \in Jobs:
  /\ writes[j]=(IF outcome[j]="open" THEN 0 ELSE 1)
  /\ outcome[j] \in {"succeeded","tool_unavailable","deadline_expired","authority_revoked"} => Open(j)={}
  /\ outcome[j]="cancelled" => (\A n \in Open(j): attempts[j][n].stage#"running")
PinStable == \A j \in Jobs:
  /\ Tried(j) \subseteq Admitted(j)
  /\ Pin(j)#"none" => Tried(j) \subseteq {Pin(j)}
AlternativesWithinAdmission == \A j \in Jobs:
  alternatives[j].workers \subseteq (Admitted(j) \ Tried(j))
HistoryVisible == \A j \in Jobs:
  outcome[j]#"open" => finalHistory[j]=History(attempts[j])
NoUnprovedRelease ==
  \A j \in Jobs: \A n \in Ord(j):
    LET a == attempts[j][n] IN
    a.stage="ended" /\ a.reason#"succeeded" =>
      (IF a.holder#"none" THEN RunRelease(a) ELSE (~a.visible \/ a.proof="non_start"))
ClaimStep == \A j \in Jobs: \A n \in Ord(j):
  /\ n \in 1..Len(attempts'[j])
  /\ attempts'[j][n].target=attempts[j][n].target
  /\ attempts[j][n].holder#"none" => attempts'[j][n].holder=attempts[j][n].holder
SnapshotStep == \A j \in Jobs:
  (outcome[j]="open" /\ outcome'[j]#"open") =>
    /\ finalHistory'[j]=History(attempts'[j])
    /\ outcome'[j]="tool_unavailable" => alternatives'[j].workers=Candidates(j)
TriedOnce == \A j \in Jobs: Cardinality(Tried(j))=Len(attempts[j])
AttemptFactsMonotone == [][(\A j \in Jobs: \A n \in Ord(j):
  /\ attempts[j][n].visible => attempts'[j][n].visible
  /\ attempts[j][n].stage="ended" => attempts'[j][n]=attempts[j][n])]_vars
\* There is exactly one replayable key per row. The Replay guard rejects every
\* other tuple, so instantiate the property with that key rather than enumerating
\* a Cartesian product of impossible replays for every checked edge.
ReplayReadStep == \A j \in Jobs: \A n \in Ord(j):
  LET a == attempts[j][n] IN
  IF Len(a.reportKey)=4 THEN
    Replay(j,n,a.holder,<<j,n>>,a.reportKey[3],a.reportKey[4]) => UNCHANGED durable
  ELSE TRUE
ReplayReadsOnly == [][ReplayReadStep]_vars
ClaimNeverMoves == [][ClaimStep]_vars
LateReportNoWrite == [][rejected'#"none" => UNCHANGED durable]_vars
ExactTerminalSnapshot == [][SnapshotStep]_vars
ToolEvidenceStep == \A j \in Jobs: \A n \in Ord(j):
  (attempts[j][n].stage="running" /\ attempts'[j][n].stage="held" /\
   attempts'[j][n].reason="tool_unavailable") =>
    (\A t \in Tools \ {Tool(j)}: fresh'[t]=fresh[t])
ToolIndependence == [][ToolEvidenceStep]_vars

SafeExpired(j) == outcome[j]="open" /\ j \in expired /\ Open(j)#{}
  /\ (\A n \in Open(j): IF attempts[j][n].stage="offered"
          THEN (~attempts[j][n].visible \/ attempts[j][n].proof="non_start") ELSE RunRelease(attempts[j][n]))
FailedAttemptsTerminate == \A j \in Jobs:
  (FailureOnly /\ (Exhausted(j) \/ SafeExpired(j))) ~> (outcome[j] \in {"tool_unavailable","deadline_expired","authority_revoked"})
RestartReady(j) == restarted /\ outcome[j]="open" /\ Open(j)={} /\ "alpha" \in Tried(j)
  /\ "beta" \in Candidates(j) /\ Len(attempts[j])<Cap
\* The restart scenario supplies a current-generation beta fixture and keeps the
\* original deadline open for this bounded witness; no external proof fairness elsewhere.
RecoveryFixtureReady(j) == Scenario="restart" /\ restarted /\ outcome[j]="open" /\ Open(j)={}
  /\ "beta" \in Available(j) /\ Len(attempts[j])<Cap
  /\ (\E n \in Ord(j): attempts[j][n].target="alpha" /\ attempts[j][n].reason \in Reasons)
PostRestartProgress == \A j \in Jobs: (RestartReady(j) \/ RecoveryFixtureReady(j)) ~> ("beta" \in Tried(j))
PostRestartHandoverUnreachable == ~ (restarted /\ "alpha" \in Tried("free") /\
  (\E n \in Ord("free"): attempts["free"][n].holder="beta"))
DarkHeldUnreachable == ~(\E j \in Jobs: \E n \in Ord(j):
  attempts[j][n].stage="held" /\ attempts[j][n].reason="worker_dark" /\ attempts[j][n].proof="none")
ExactDarkRelease == \A j \in Jobs: \A n \in Ord(j):
  LET a == attempts[j][n] IN
  (a.reason="worker_dark" /\ a.stage="ended") =>
    (a.expirySignal#"none" /\ a.expiryEpoch=a.epoch /\ a.fenceEpoch=a.epoch /\ a.epoch>0)
DarkExpiryHeldUnreachable == ~(\E j \in Jobs: j \in expired /\
  (\E n \in Ord(j): attempts[j][n].stage="held" /\ attempts[j][n].reason="worker_dark" /\ attempts[j][n].proof="none"))
DarkSuccessorUnreachable == ~(\E j \in Jobs: \E n,m \in Ord(j):
  n<m /\ attempts[j][n].stage="ended" /\ attempts[j][n].reason="worker_dark" /\ attempts[j][n].proof="release_fence" /\
  attempts[j][n].fenceEpoch=attempts[j][n].epoch /\ attempts[j][m].holder="beta")
RestartDeadlineWitness == ~(\E j \in Jobs: restarted /\ j \in expired /\ revoked[j]#{} /\
  outcome[j]="deadline_expired" /\ "beta" \in alternatives[j].negative)
RestartUnobservedDeadlineWitness == ~(\E j \in Jobs: restarted /\ outcome[j]="deadline_expired" /\
  alternatives[j].unknown#{})
ExactExpiryInput == \A j \in Jobs: \A n \in Ord(j):
  LET a == attempts[j][n] IN a.expiryEpoch>0 => a.expiryEpoch=a.expiryInputEpoch
ExpiredGrantCannotSucceed == \A j \in Jobs: \A n \in Ord(j):
  LET a == attempts[j][n] IN a.reason="succeeded" => a.expiryEpoch#a.epoch
ExpiryKeepsChargeWithoutProof == \A j \in Jobs: \A n \in Ord(j):
  LET a == attempts[j][n] IN
  (a.expiryEpoch=a.epoch /\ a.epoch>0 /\ a.proof="none") => a.stage#"ended"
DeadlineSnapshotStep == \A j \in Jobs:
  /\ (outcome[j]="deadline_expired") => alternatives'[j]=alternatives[j]
  /\ (outcome[j]="open" /\ outcome'[j]="deadline_expired") =>
       /\ alternatives'[j].workers=Available(j)
       /\ alternatives'[j].negative=(Available(j) \cap observed[Tool(j)]) \ fresh[Tool(j)]
       /\ alternatives'[j].unknown=Available(j) \ observed[Tool(j)]
DeadlineSnapshotImmutable == [][DeadlineSnapshotStep]_vars
WorkSilenceHeldWitness == ~(\E j \in Jobs: \E n \in Ord(j):
  LET a == attempts[j][n] IN a.expirySignal="claim_work_silence" /\ a.reason="worker_dark"
                           /\ a.stage="held" /\ a.proof="none")
RunEndHeldWitness == ~(\E j \in Jobs: \E n \in Ord(j):
  LET a == attempts[j][n] IN a.expirySignal="lease_or_run_end" /\ a.reason="worker_dark"
                           /\ a.stage="held" /\ a.proof="none")
OldEpochExpiryRejectedWitness == ~(rejected="old_expiry")
OptOutNoHandover == Scenario="opt-out" => \A j \in Jobs: Len(attempts[j])<=1
OptOutAlphaWitness == ~(\E j \in Jobs: Scenario="opt-out" /\ \E n \in Ord(j): attempts[j][n].holder="alpha")
OptOutBetaWitness == ~(\E j \in Jobs: Scenario="opt-out" /\ \E n \in Ord(j): attempts[j][n].holder="beta")
CancelledDrainWitness == ~(\E j \in Jobs: outcome[j]="cancelled" /\ Open(j)={} /\
  \E n \in Ord(j): attempts[j][n].stage="ended" /\ attempts[j][n].holder#"none")
=============================================================================
