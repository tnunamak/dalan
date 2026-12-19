#!/usr/bin/env python3
"""Verify bounded Amendment 14 model extensions using Everystate 0.4.2."""
import argparse
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CASES = {}


def case(model, label, invariants, *, fault="none", route=None, spec="Spec",
         prop=None, expected=None, actions=()):
    cfg = [f"SPECIFICATION {spec}", f'CONSTANT Fault = "{fault}"']
    if route:
        cfg += [f'CONSTANT Route = "{route}"']
    cfg += [f"INVARIANT {inv}" for inv in invariants]
    if prop:
        cfg += [f"PROPERTY {prop}"]
    CASES[(model, label)] = ("\n".join(cfg) + "\n", expected, actions)


def target(model, name, invariant, *actions, fault="none", route=None):
    case(model, name, [invariant], fault=fault, route=route,
         expected=(12, "invariant", invariant), actions=actions)


acq = "ExecutorAcquisitionReplay"
case(acq, "safety", ["CanonicalReceiptPersists", "ReplayReturnsCanonicalReceipt",
                     "ReplayPreservesAuthority", "AtMostOneGrant", "ConflictRejected"])
for fault, check in {
    "lose_receipt_on_restart": "CanonicalReceiptPersists",
    "wrong_receipt": "ReplayReturnsCanonicalReceipt",
    "reopen_authority": "ReplayPreservesAuthority",
    "replay_spends_grant": "AtMostOneGrant",
    "accept_conflicting_request": "ConflictRejected",
}.items():
    target(acq, fault, check, fault=fault)
target(acq, "witness_replay", "NoPostCloseRestartReplayWitness",
       "Commit", "ReleaseAuthority", "Crash", "Restart", "Replay", "Replay")
target(acq, "witness_conflict", "NoConflictWitness", "Commit", "ConflictingRetry")

ws = "ExecutorWorkspaceReclaim"
case(ws, "safety", ["ExactWorkspaceOnly", "RequiredGatesAtRemoval", "AckAfterVerifiedRemoval",
                    "PostCleanupReadyAfterProbe", "NoSuccessorWithoutExactBasis"])
for fault, check in {
    "skip_custody": "RequiredGatesAtRemoval",
    "skip_retention": "RequiredGatesAtRemoval",
    "skip_verified_reader": "RequiredGatesAtRemoval",
    "skip_identity_recheck": "ExactWorkspaceOnly",
    "ack_before_verified_absence": "AckAfterVerifiedRemoval",
    "ready_without_reprobe": "PostCleanupReadyAfterProbe",
}.items():
    target(ws, fault, check, fault=fault)
target(ws, "witness_crash", "NoCrashRecoveryWitness", "Unlink", "Crash", "Restart",
       "VerifyAbsence", "Acknowledge", "ProbeDisk", "ReportReady")
target(ws, "witness_wrong_generation_held", "NoWrongGenerationHeldWitness",
       "BeginRemoval", "ReplaceDirectory")
target(ws, "witness_pending_use", "NoIsolatedPendingUseWitness", "TakeUse", "Seal")
target(ws, "witness_retained_reader", "NoIsolatedRetainedReaderWitness", "OpenReader")
target(ws, "witness_successor_without_stop", "NoSuccessorBeforeLocalStopWitness",
       "AcceptExactReleaseBasis", "GrantSuccessor")

admission = "ExecutorAdmissionBoundary"
for route, entry in {
    "exact": "ExactEntry", "batch": "BatchEntry", "scheduled": "ScheduledEntry",
    "handoff": "HandoffEntry", "finish_exchange": "FinishExchangeEntry",
}.items():
    case(admission, route + "_safety", ["OnlyQualifiedCommittedGrant",
         "OnlyAuthenticFreshObservation", "RefusalPreservesQueueAndCapacity"], route=route)
    target(admission, route + "_bypass", "OnlyQualifiedCommittedGrant",
           "Plan", entry, fault=route, route=route)
    target(admission, route + "_success", "NoBoundGrantWitness", "Plan", entry, route=route)
    target(admission, route + "_refuse", "NoRecheckedRefusalWitness",
           "Plan", "Replace", entry, route=route)
for fault in ["trust_old_plan", "fit_uses_wall"]:
    target(admission, fault, "OnlyQualifiedCommittedGrant", fault=fault, route="exact")
for fault in ["trust_stale_observation", "trust_unauthenticated", "trust_old_same_binding"]:
    target(admission, fault, "OnlyAuthenticFreshObservation", fault=fault, route="exact")
target(admission, "witness_recovery", "NoRecoveryObservationWitness",
       "Probe", "DiskFails", "DiskRecovers", "Probe", "AcceptObservation", "Plan",
       "ExactEntry", route="exact")

chooser = "ExecutorChooserProgress"
progress = "CompatibleTailProgress"
case(chooser, "fair", ["HeadRetainsPosition"], prop=progress)
case(chooser, "block_on_head", ["HeadRetainsPosition"], prop=progress, fault="block_on_head",
     expected=(13, "liveness", progress), actions=("OfferTail",))
case(chooser, "unfair", ["HeadRetainsPosition"], spec="SpecWithoutFairness", prop=progress,
     expected=(13, "liveness", progress), actions=("OfferTail",))
target(chooser, "witness_skip", "NoSkipWitness", "OfferTail", "Choose")



recovery = "ExecutorRecoveryAdmission"
case(recovery, "safety", ["OnlyGrantAfterVerifiedSuccess", "OnlyFreshPlanCanGrant",
                          "RefusalKeepsQueueAndOneCredit"])
target(recovery, "grant_after_failed_probe", "OnlyGrantAfterVerifiedSuccess",
       "CleanupAck", "RefuseOldPlan", "FailedProbe", "TryFailedProbe",
       fault="grant_after_failed_probe")
target(recovery, "grant_after_inconclusive_probe", "OnlyGrantAfterVerifiedSuccess",
       "CleanupAck", "RefuseOldPlan", "InconclusiveProbe", "TryInconclusiveProbe",
       fault="grant_after_inconclusive_probe")
target(recovery, "reuse_refused_plan", "OnlyFreshPlanCanGrant",
       "PlanOriginal", "RefuseOldPlan", "ObserveNewSuccess", "WriterGrant",
       fault="reuse_refused_plan")
target(recovery, "witness_ordered_recovery", "NoOrderedRecoveryWitness",
       "ObserveOriginal", "PlanOriginal", "BeginCleanup", "CleanupAck",
       "RefuseOldPlan", "FailedProbe", "TryFailedProbe", "InconclusiveProbe",
       "TryInconclusiveProbe", "ObserveNewSuccess", "PlanFresh", "WriterGrant")

changing = "ExecutorChangingChooser"
dynamic_progress = "ContinuouslyEligibleTailProgress"
case(changing, "safety", ["FreshEligibilityAtGrant", "HeadKeepsOrderAndCredit"], prop=dynamic_progress)
target(changing, "chooser_trusts_old_eligibility", "FreshEligibilityAtGrant",
       "PlanHead", "Invalidate", "RejectInvalidPlan", fault="chooser_trusts_old_eligibility")
case(changing, "chooser_blocks_recovered_tail", ["HeadKeepsOrderAndCredit"],
     prop=dynamic_progress, fault="chooser_blocks_recovered_tail",
     expected=(13, "liveness", dynamic_progress),
     actions=("PlanHead", "Invalidate", "RejectInvalidPlan", "TailRecovers"))
target(changing, "witness_changing_eligibility", "NoChangingEligibilityWitness",
       "PlanHead", "Invalidate", "RejectInvalidPlan", "TailRecovers", "ChooseTail")

two_epoch = "ExecutorTwoEpochReceipts"
case(two_epoch, "safety", ["SeparateExactReceipts", "OldReplayCannotReopenAuthority",
                           "ExactReleaseBeforeSuccessor"])
target(two_epoch, "swap_epoch_receipts", "SeparateExactReceipts", "CommitSuccessor",
       "Crash", "Restart", fault="swap_epoch_receipts")
target(two_epoch, "reopen_old_epoch", "OldReplayCannotReopenAuthority",
       "CommitSuccessor", "Crash", "Restart", "ReplayOriginal", fault="reopen_old_epoch")
target(two_epoch, "accept_wrong_release_epoch", "ExactReleaseBeforeSuccessor",
       "CommitOriginal", "ReleaseOriginal", fault="accept_wrong_release_epoch")
target(two_epoch, "witness_two_epochs", "NoTwoEpochReplayWitness",
       "CommitOriginal", "LoseOriginalReply", "ReleaseOriginal", "CommitSuccessor",
       "LoseSuccessorReply", "Crash", "Restart", "ReplayOriginal", "ReplaySuccessor")

def verify(checker, receipts):
    receipts.mkdir(parents=True, exist_ok=True)
    if any(receipts.iterdir()):
        raise SystemExit("receipt directory must be empty")
    for (model, label), (config, expected, actions) in CASES.items():
        stem = model + "_" + label
        cfg = receipts / (stem + ".cfg")
        cfg.write_text(config)
        run = subprocess.run(
            checker + ["-json", "-deadlock", "-config", str(cfg), model + ".tla"],
            cwd=ROOT, timeout=45, text=True, capture_output=True)
        (receipts / (stem + ".json")).write_text(run.stdout)
        report = json.loads(run.stdout)
        actual = (run.returncode, report.get("status"), report.get("name"))
        if actual != (expected or (0, "ok", None)):
            raise SystemExit(f"{stem}: unexpected result {actual}: {report} {run.stderr}")
        trace = report.get("trace", [])
        if expected and not trace:
            raise SystemExit(f"{stem}: missing counterexample trace")
        trace_actions = iter(step.get("action") for step in trace)
        for required in actions:
            if required not in trace_actions:
                raise SystemExit(f"{stem}: missing ordered action {required}: {trace}")
        if expected and expected[0] == 13 and "loopTo" not in report:
            raise SystemExit(f"{stem}: missing liveness loop")
        print(stem, actual[1], actual[2] or "-", report["distinct"], report["generated"], len(trace))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--checker", nargs="+", required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    args = parser.parse_args()
    verify(args.checker, args.receipts.resolve())
