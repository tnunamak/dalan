---------------------------- MODULE W1 ----------------------------
\* Bounded model of the Dalan v3 W1 credit domain: one pool with cap K, one or two
\* tenants (two: hard partitions C_t, sum(C_t) <= K), one fairness domain per tenant
\* with an H,H,H,L pointer and FIFO service sequence, grants that count as exposed
\* from the grant transaction, a stop that is proved safe or stays unknown, one
\* retirement with an immutable decision, held resume, and a discovery scan with a
\* high-water mark.  Scenario selects the actions in play (to keep each check small);
\* Fault names one deliberate break (a mutant).  Fault "none" is the design.
\* Amendment 1: with one tenant, C_t = K and the one owner makes the one decision
\* (an audit record says this is not independent approval); with two tenants the
\* model abstracts the two role approvals into the single Retire step.
EXTENDS Naturals, Integers, FiniteSets
CONSTANTS Scenario, Fault, Tenancy
VARIABLES phase, seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe,
          dec, linked, rel, retiredCnt, cooled, grantSeq, badOrder,
          cur, hw, active, lastHw, npos, seen

core == <<phase, seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe,
          dec, linked, rel, retiredCnt, cooled, grantSeq, badOrder>>
scan == <<cur, hw, active, lastHw, npos, seen>>
vars == <<core, scan>>

K == 2
Jobs == 1..5
Tenants == IF Tenancy = "one" THEN {1} ELSE {1, 2}
TenantOf(j) == IF Tenancy = "one" THEN 1 ELSE IF j <= 3 THEN 1 ELSE 2
Cap(t) == IF Tenancy = "one" THEN K ELSE 1
ClassOf(j) == IF j \in {2, 5} THEN "L" ELSE "H"
Ring(p) == IF p = 3 THEN "L" ELSE "H"          \* H,H,H,L
Phases == {"queued", "granted", "held", "unknown", "retired", "done"}
Charged == {"granted", "held", "unknown"}
M == 2                                          \* scan window size, S = 1
Target == 5

GrantOn  == Scenario \in {"alloc", "exposure", "retire", "held", "all"}
RetryOn  == Scenario \in {"alloc", "exposure", "held", "all"}
UnknownOn == Scenario \in {"exposure", "retire", "all"}
HeldOn   == Scenario \in {"held", "all"}
ScanOn   == Scenario = "scan"

Init ==
  /\ phase = [j \in Jobs |-> "queued"] /\ seq = [j \in Jobs |-> j] /\ nextSeq = 6
  /\ epoch = [j \in Jobs |-> 0] /\ seat = [j \in Jobs |-> 0]
  /\ ptr = [t \in Tenants |-> 0] /\ lastIdx = [t \in Tenants |-> -1]
  /\ exposed = [j \in Jobs |-> FALSE] /\ effects = [j \in Jobs |-> {}] /\ safe = [j \in Jobs |-> {}]
  /\ dec = [j \in Jobs |-> {}] /\ linked = [j \in Jobs |-> FALSE] /\ rel = [j \in Jobs |-> 0]
  /\ retiredCnt = 0 /\ cooled = [j \in Jobs |-> FALSE] /\ grantSeq = [j \in Jobs |-> 0]
  /\ badOrder = FALSE
  /\ cur = 1 /\ hw = 0 /\ active = FALSE /\ lastHw = 0 /\ npos = 3 /\ seen = {}

Used(t) == Cardinality({j \in Jobs : seat[j] = t})
Total == Cardinality({j \in Jobs : seat[j] # 0})
Pool(t) == IF Fault = "cross-tenant" THEN Jobs ELSE {j \in Jobs : TenantOf(j) = t}
Cand(t, c) == {j \in Pool(t) : phase[j] = "queued" /\ ClassOf(j) = c}
Offsets(t) == {o \in 0..3 : Cand(t, Ring((ptr[t] + o) % 4)) # {}}
Room(t) == IF Fault = "borrow" THEN Total < K ELSE Used(t) < Cap(t)

\* Store.claim / chooser: one grant in one transaction: charge the seat, mark exposed,
\* issue the effect for the new epoch, move the pointer to (served index + 1) mod 4.
Grant(t) ==
  /\ GrantOn /\ Room(t) /\ Offsets(t) # {}
  /\ LET o == CHOOSE x \in Offsets(t) : \A y \in Offsets(t) : x <= y
         p == (ptr[t] + o) % 4
         S == Cand(t, Ring(p))
     IN \E j \in S :
          /\ epoch[j] < 2
          /\ (Fault = "jump-queue" \/ \A k \in S : seq[j] <= seq[k])
          /\ badOrder' = (badOrder \/ ~(\A k \in S : seq[j] <= seq[k]))
          /\ phase' = [phase EXCEPT ![j] = "granted"]
          /\ epoch' = [epoch EXCEPT ![j] = @ + 1]
          /\ seat' = [seat EXCEPT ![j] = IF Fault = "uncharged" THEN 0 ELSE t]
          /\ exposed' = [exposed EXCEPT ![j] = TRUE]
          /\ effects' = [effects EXCEPT ![j] = @ \cup {epoch[j] + 1}]
          /\ grantSeq' = [grantSeq EXCEPT ![j] = seq[j]]
          /\ ptr' = [ptr EXCEPT ![t] = IF Fault = "pointer-plus-one" THEN (@ + 1) % 4 ELSE (p + 1) % 4]
          /\ lastIdx' = [lastIdx EXCEPT ![t] = p]
  /\ UNCHANGED <<seq, nextSeq, safe, dec, linked, rel, retiredCnt, cooled, scan>>

\* A mutant: the pointer moves with no committed grant.
EmptyAdvance(t) ==
  /\ Fault = "empty-advances" /\ Cand(t, Ring(ptr[t])) = {}
  /\ ptr' = [ptr EXCEPT ![t] = (@ + 1) % 4]
  /\ UNCHANGED <<phase, seq, nextSeq, epoch, seat, lastIdx, exposed, effects, safe, dec, linked,
                 rel, retiredCnt, cooled, grantSeq, badOrder, scan>>

\* Proved release of an exposed grant (qualified no-start/stop evidence): the seat frees.
Finish(j) ==
  /\ RetryOn /\ phase[j] = "granted"
  /\ phase' = [phase EXCEPT ![j] = "done"] /\ seat' = [seat EXCEPT ![j] = 0]
  /\ safe' = [safe EXCEPT ![j] = @ \cup {epoch[j]}]
  /\ UNCHANGED <<seq, nextSeq, epoch, ptr, lastIdx, exposed, effects, dec, linked, rel, retiredCnt,
                 cooled, grantSeq, badOrder, scan>>

\* Proved release plus a newly authorized attempt: takes a NEW tail service sequence.
Retry(j) ==
  /\ RetryOn /\ phase[j] = "granted" /\ epoch[j] = 1
  /\ LET ns == IF Fault = "retry-restores-head" THEN seq[j] ELSE nextSeq IN
       /\ seq' = [seq EXCEPT ![j] = ns]
       /\ nextSeq' = IF Fault = "retry-restores-head" THEN nextSeq ELSE nextSeq + 1
       /\ badOrder' = (badOrder \/ \E k \in Jobs : TenantOf(k) = TenantOf(j) /\ phase[k] = "queued" /\ seq[k] > ns)
  /\ phase' = [phase EXCEPT ![j] = "queued"] /\ seat' = [seat EXCEPT ![j] = 0]
  /\ safe' = [safe EXCEPT ![j] = @ \cup {epoch[j]}]
  /\ UNCHANGED <<epoch, ptr, lastIdx, exposed, effects, dec, linked, rel, retiredCnt, cooled, grantSeq, scan>>

\* Held work: park for an answer, then resume under the same exact grant.  No debit,
\* no pointer move, no new service sequence, no chooser.
Park(j) ==
  /\ HeldOn /\ phase[j] = "granted"
  /\ phase' = [phase EXCEPT ![j] = "held"]
  /\ UNCHANGED <<seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe, dec, linked, rel,
                 retiredCnt, cooled, grantSeq, badOrder, scan>>
Resume(j) ==
  /\ HeldOn /\ phase[j] = "held"
  /\ phase' = [phase EXCEPT ![j] = "granted"]
  /\ ptr' = IF Fault = "resume-consumes-pointer"
            THEN [ptr EXCEPT ![TenantOf(j)] = (@ + 1) % 4] ELSE ptr
  /\ seq' = IF Fault = "resume-moves-tail" THEN [seq EXCEPT ![j] = nextSeq] ELSE seq
  /\ nextSeq' = IF Fault = "resume-moves-tail" THEN nextSeq + 1 ELSE nextSeq
  /\ UNCHANGED <<epoch, seat, lastIdx, exposed, effects, safe, dec, linked, rel, retiredCnt, cooled,
                 grantSeq, badOrder, scan>>

\* Stop unproven at the deadline: terminal execution_unknown, the charge stays counted.
StopUnknown(j) ==
  /\ UnknownOn /\ phase[j] = "granted"
  /\ phase' = [phase EXCEPT ![j] = "unknown"]
  /\ UNCHANGED <<seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe, dec, linked, rel,
                 retiredCnt, cooled, grantSeq, badOrder, scan>>
Cool(j) ==
  /\ UnknownOn /\ phase[j] = "unknown" /\ ~cooled[j]
  /\ cooled' = [cooled EXCEPT ![j] = TRUE]
  /\ UNCHANGED <<phase, seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe, dec, linked,
                 rel, retiredCnt, grantSeq, badOrder, scan>>
\* The original decision cutoff passes with the debt retained.
Retain(j) ==
  /\ UnknownOn /\ phase[j] = "unknown" /\ dec[j] = {}
  /\ dec' = [dec EXCEPT ![j] = {"retained"}]
  /\ UNCHANGED <<phase, seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe, linked, rel,
                 retiredCnt, cooled, grantSeq, badOrder, scan>>
Budget == retiredCnt < 1 \/ Fault = "over-budget"
\* retired_risk_accepted: release exactly this one seat once; the old lineage stays fenced.
Retire(j) ==
  /\ UnknownOn /\ phase[j] = "unknown" /\ cooled[j] /\ Budget
  /\ dec[j] = {} \/ (Fault = "late-consent-rewrites" /\ dec[j] = {"retained"})
  /\ dec' = [dec EXCEPT ![j] = @ \cup {"retired"}]
  /\ phase' = [phase EXCEPT ![j] = "retired"] /\ seat' = [seat EXCEPT ![j] = 0]
  /\ rel' = [rel EXCEPT ![j] = @ + 1] /\ retiredCnt' = retiredCnt + 1
  /\ UNCHANGED <<seq, nextSeq, epoch, ptr, lastIdx, exposed, effects, safe, linked, cooled, grantSeq,
                 badOrder, scan>>
\* A fresh linked re-review after a retained decision: its own record, same budget.
LinkedReview(j) ==
  /\ UnknownOn /\ phase[j] = "unknown" /\ cooled[j] /\ dec[j] = {"retained"} /\ ~linked[j] /\ Budget
  /\ linked' = [linked EXCEPT ![j] = TRUE]
  /\ phase' = [phase EXCEPT ![j] = "retired"] /\ seat' = [seat EXCEPT ![j] = 0]
  /\ rel' = [rel EXCEPT ![j] = @ + 1] /\ retiredCnt' = retiredCnt + 1
  /\ UNCHANGED <<seq, nextSeq, epoch, ptr, lastIdx, exposed, effects, safe, dec, cooled, grantSeq,
                 badOrder, scan>>
\* Mutants: replay releases again; expiry or alias rotation clears the debt.
Replay(j) ==
  /\ Fault = "double-release" /\ phase[j] = "retired"
  /\ rel' = [rel EXCEPT ![j] = @ + 1]
  /\ UNCHANGED <<phase, seq, nextSeq, epoch, seat, ptr, lastIdx, exposed, effects, safe, dec, linked,
                 retiredCnt, cooled, grantSeq, badOrder, scan>>
Expire(j) ==
  /\ Fault \in {"auto-expire", "rotate-clears-debt"} /\ phase[j] = "unknown"
  /\ seat' = [seat EXCEPT ![j] = 0]
  /\ phase' = IF Fault = "auto-expire" THEN [phase EXCEPT ![j] = "done"] ELSE phase
  /\ UNCHANGED <<seq, nextSeq, epoch, ptr, lastIdx, exposed, effects, safe, dec, linked, rel,
                 retiredCnt, cooled, grantSeq, badOrder, scan>>
\* Mutants: an unknown or retired lineage re-enters the queue.
Reissue(j) ==
  /\ \/ (Fault = "reissue-unknown" /\ phase[j] = "unknown")
     \/ (Fault = "reissue-retired" /\ phase[j] = "retired")
  /\ phase' = [phase EXCEPT ![j] = "queued"] /\ seat' = [seat EXCEPT ![j] = 0]
  /\ seq' = [seq EXCEPT ![j] = nextSeq] /\ nextSeq' = nextSeq + 1
  /\ UNCHANGED <<epoch, ptr, lastIdx, exposed, effects, safe, dec, linked, rel, retiredCnt, cooled,
                 grantSeq, badOrder, scan>>

\* Discovery: persisted cursor, high-water mark per pass, windows of at most M positions
\* that always advance at least S = 1.  Positions 1..3 hold nothing eligible, the target
\* sits beyond the first window, and churn adds it after the first pass may have started.
Churn ==
  /\ ScanOn /\ npos < Target /\ npos' = npos + 1
  /\ UNCHANGED <<core, cur, hw, active, lastHw, seen>>
StartPass ==       \* fair maintenance: begin the next pass once the last one is done
  /\ ScanOn /\ ~active /\ npos > lastHw
  /\ hw' = npos /\ lastHw' = npos /\ cur' = 1 /\ active' = TRUE
  /\ UNCHANGED <<core, npos, seen>>
ScanStep ==
  /\ ScanOn /\ active /\ cur <= hw
  /\ LET size == IF Fault = "no-progress" THEN 0 ELSE IF hw - cur + 1 < M THEN hw - cur + 1 ELSE M
         win == cur..(cur + size - 1)
         nc == IF Fault = "restart-first-window" /\ Target \notin win THEN 1 ELSE cur + size
     IN /\ seen' = seen \cup win /\ cur' = nc /\ active' = (nc <= hw)
  /\ UNCHANGED <<core, hw, lastHw, npos>>

Next ==
  \/ \E t \in Tenants : Grant(t) \/ EmptyAdvance(t)
  \/ \E j \in Jobs : Finish(j) \/ Retry(j) \/ Park(j) \/ Resume(j) \/ StopUnknown(j) \/ Cool(j)
                      \/ Retain(j) \/ Retire(j) \/ LinkedReview(j) \/ Replay(j) \/ Expire(j)
                      \/ Reissue(j)
  \/ Churn \/ StartPass \/ ScanStep

Spec == Init /\ [][Next]_vars /\ WF_vars(StartPass) /\ WF_vars(ScanStep)

TypeOK ==
  /\ phase \in [Jobs -> Phases] /\ seat \in [Jobs -> 0..2] /\ epoch \in [Jobs -> 0..2]
  /\ ptr \in [Tenants -> 0..3] /\ nextSeq \in 6..12 /\ retiredCnt \in 0..3

\* One grant, one counted seat of the job's own tenant, within C_t and K, exposed from
\* the grant transaction.
W1NoUnchargedOrCrossTenantGrant ==
  /\ \A t \in Tenants : Used(t) <= Cap(t)
  /\ Total <= K
  /\ \A j \in Jobs : phase[j] \in Charged => (seat[j] = TenantOf(j) /\ exposed[j])
  /\ \A j \in Jobs : seat[j] # 0 => phase[j] \in Charged

\* An earlier exposed epoch that is not proved safe blocks any effect at a later epoch.
W1ExposedEarlierEpochNeverReissuesEffect ==
  \A j \in Jobs : \A e1, e2 \in effects[j] : e1 < e2 => e1 \in safe[j]

\* One decision per charge, one release, one retirement per pool allowance; an unknown
\* charge frees only through that decision or a proof.
W1OneRetirementAndImmutableDecision ==
  /\ \A j \in Jobs : Cardinality(dec[j]) <= 1 /\ rel[j] <= 1
  /\ retiredCnt <= 1
  /\ \A j \in Jobs : phase[j] = "retired" => ("retired" \in dec[j] \/ linked[j])
  /\ \A j \in Jobs : phase[j] = "unknown" => seat[j] = TenantOf(j)
  /\ \A j \in Jobs : phase[j] = "done" => epoch[j] \in safe[j]

\* Order: FIFO inside a class, a retry joins the tail, the pointer is exactly served
\* index + 1 and moves only with a committed grant, held resume changes none of it.
W1ScopedHeldResumePreservesOrder ==
  /\ ~badOrder
  /\ \A t \in Tenants : ptr[t] = (lastIdx[t] + 1) % 4
  /\ \A j \in Jobs : phase[j] \in {"granted", "held"} => seq[j] = grantSeq[j]

\* Given fair StartPass/ScanStep, a target that exists is eventually examined.
W1BoundedScanProgressGivenFairMaintenance == [](npos >= Target => <>(Target \in seen))
=======================================================================
