#!/usr/bin/env python3
"""Run the inert executor readiness/reclaim model and verify named falsifiers."""
import argparse
import json
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("--checker", nargs="+", required=True)
parser.add_argument("--receipts", type=Path, required=True)
args = parser.parse_args()
args.receipts.mkdir(parents=True, exist_ok=True)
if any(args.receipts.iterdir()):
    parser.error("--receipts must be empty")

cases = {
    "": None,
    "Stale": "ReadyAtCommittedGrant",
    "Race": "ReadyAtCommittedGrant",
    "CleanupBasis": "NoCleanupWithoutReleaseBasis",
    "Stop": "NoCleanupWithoutPositiveStop",
    "Use": "NoCleanupWithPendingUse",
    "Basis": "NoSuccessorBeforeBasis",
    "Replay": "ReplayIsReadOnly",
    "Witness": "DoNotReachCombinedWitness",
    "NoPendingUseWitness": "NoPendingUseWitness",
    "NoSeparateBasisWitness": "NoSeparateBasisWitness",
    "NoRefusedRaceWitness": "NoRefusedRaceWitness",
    "NoReplayPreservedWitness": "NoReplayPreservedWitness",
}
for suffix, expected in cases.items():
    config = "ExecutorReadiness" + suffix + ".cfg"
    result = subprocess.run(args.checker + ["-json", "-deadlock", "-config", config, "ExecutorReadiness.tla"],
                            cwd=root, text=True, capture_output=True, timeout=45)
    receipt = json.loads(result.stdout)
    if expected is None:
        assert result.returncode == 0 and receipt.get("status") == "ok", (config, receipt, result.stderr)
    else:
        assert result.returncode == 12 and receipt.get("status") == "invariant", (config, receipt, result.stderr)
        assert receipt.get("name") == expected and receipt.get("trace"), (config, receipt)
    (args.receipts / (config + ".json")).write_text(result.stdout)
    print(config, receipt.get("name") or "passed", receipt["distinct"], receipt["generated"],
          len(receipt.get("trace", [])))
