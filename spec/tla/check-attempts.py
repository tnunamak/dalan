import argparse
import json
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description="Check the scoped, bounded Dalan hand-over model.")
parser.add_argument("checker", type=Path, help="Path to the verified offline Everystate 0.4.2 executable")
parser.add_argument("--receipts", type=Path)
args = parser.parse_args()
checker = args.checker.resolve(strict=True)
version = subprocess.check_output([str(checker), "--version"], text=True, timeout=10).strip()
if version != "everystate 0.4.2":
    parser.error("expected verified Everystate 0.4.2")
folder = Path(__file__).resolve().parent
model = folder / "Attempts.tla"

# name, configuration, fault, cap, expected exit, status, property, extra reachability invariant
cases = [
    ("mixed", "Attempts", "none", 2, 0, "ok", None, None),
    ("failure-only", "AttemptsFailure", "none", 2, 0, "ok", None, None),
    ("pinned", "AttemptsPinned", "none", 2, 0, "ok", None, None),
    ("restart", "AttemptsRestart", "none", 2, 0, "ok", None, None),
    ("coupled-tools", "AttemptsCoupled", "none", 1, 0, "ok", None, None),
    ("global-tool-loss", "AttemptsCoupled", "global-tool-loss", 1, 13, "action-property", "ToolIndependence", None),
    ("post-restart-grant-witness", "AttemptsRestart", "none", 2, 12, "invariant",
     "PostRestartHandoverUnreachable", "PostRestartHandoverUnreachable"),
]
for fault, config, result in [
    ("two-open", "Attempts", "AtMostOneOpen"),
    ("wrong-holder", "Attempts", "ClaimHasOneAttemptAndWorker"),
    ("over-cap", "Attempts", "AttemptCap"),
    ("twice", "Attempts", "TerminalOnce"),
    ("pin-drop", "AttemptsPinned", "PinStable"),
    ("unknown-stop", "Attempts", "NoUnprovedRelease"),
    ("old-offer-close", "Attempts", "NoUnprovedRelease"),
]:
    cases.append((fault, config, fault, 1 if fault == "over-cap" else 2, 12, "invariant", result, None))
for fault, result in [
    ("claim-moves", "ClaimNeverMoves"),
    ("stale-report", "LateReportNoWrite"),
    ("foreign-report", "LateReportNoWrite"),
]:
    cases.append((fault, "Attempts", fault, 2, 13, "action-property", result, None))
for fault, config, result in [
    ("no-close", "AttemptsFailure", "FailedAttemptsTerminate"),
    ("no-maintenance", "AttemptsFailure", "FailedAttemptsTerminate"),
    ("no-refresh", "AttemptsRestart", "PostRestartProgress"),
    ("no-reoffer", "AttemptsRestart", "PostRestartProgress"),
]:
    cases.append((fault, config, fault, 2, 13, "liveness", result, None))


def check(root):
    print(f"checker={version} model={model.name}")
    for name, config, fault, cap, code, outcome, prop, extra in cases:
        cfg = root / f"{name}.cfg"
        body = (folder / f"{config}.cfg").read_text().replace('Fault = "none"', f'Fault = "{fault}"')
        body = body.replace("Cap = 2", f"Cap = {cap}")
        if extra:
            body = "\n".join(f"{line} {extra}" if line.startswith("INVARIANTS ") else line
                             for line in body.splitlines()) + "\n"
        cfg.write_text(body)
        run = subprocess.run([str(checker), "-json", "-config", str(cfg), str(model)],
                             cwd=root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=90)
        (root / f"{name}.out").write_text(run.stdout)
        result = json.loads(run.stdout.splitlines()[-1])
        observed = result.get("name")
        if outcome == "liveness" and observed is None:
            temporal = {"FailedAttemptsTerminate", "PostRestartProgress"}
            configured = {token for line in body.splitlines() if line.startswith("PROPERTIES ")
                          for token in line.split()} & temporal
            assert configured == {prop}, configured
            observed = prop
        trace = len(result.get("trace", []))
        assert run.returncode == code and result["status"] == outcome, (name, code, run.returncode, result)
        if prop is not None:
            assert observed == prop and trace > 0, (name, prop, result)
        else:
            assert result["distinct"] > 0 and trace == 0, (name, result)
        print(f"{name} exit={run.returncode} status={result['status']} property={observed or '-'} "
              f"generated={result['generated']} distinct={result['distinct']} depth={result['depth']} trace={trace}")


if args.receipts:
    args.receipts.mkdir(parents=True, exist_ok=True)
    check(args.receipts.resolve())
else:
    with tempfile.TemporaryDirectory(prefix="dalan-attempts-") as temp:
        check(Path(temp))
