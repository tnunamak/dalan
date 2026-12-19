import argparse
import json
import tempfile
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser(description="Check the bounded Dalan commitment model.")
parser.add_argument("checker", type=Path, help="Path to a verified everystate 0.4.2 binary")
parser.add_argument("--receipts", type=Path, help="Write per-configuration evidence to this directory")
parser.add_argument("--suite", choices=("commitment", "attempts"), default="commitment")
args = parser.parse_args()
checker = args.checker.resolve(strict=True)
version = subprocess.check_output([str(checker), "--version"], text=True, timeout=10)
if "0.4.2" not in version.split():
    parser.error("expected everystate 0.4.2")
spec = Path(__file__).resolve().with_name("Commitment.tla")

specs = {
    "submit": ["SubmitOnce"],
    "acquire": ["CapacityBound", "WithdrawalWins", "StableAcquisition"],
    "effects": ["MediatedFence", "EffectOnce", "TruthfulStop", "AuthoritativeResult"],
    "transport": ["WireEra", "WireLeavesWork", "AuthoritativeResult"],
    "services": ["FullLaneControl", "TruthfulStop", "AuthoritativeResult"],
}
mutants = {
    "submit": {"duplicate-submit":"SubmitOnce", "original-ignores-retry":"SubmitOnce",
               "claim-missing-submit":"SubmitOnce"},
    "acquire": {"ignore-quota":"CapacityBound", "withdraw-race":"WithdrawalWins", "top-up":"StableAcquisition",
                "replay-to-peer":"StableAcquisition", "omit-denied-slot":"StableAcquisition",
                "drop-ended-grant":"StableAcquisition", "slide-replay-deadline":"StableAcquisition",
                "revive-ended-on-replay":"StableAcquisition"},
    "effects": {"skip-fence":"MediatedFence", "effect-key-is-epoch":"EffectOnce",
                "rebind-effect-receipt":"EffectOnce", "undo-effect":"TruthfulStop",
                "invent-stop":"TruthfulStop", "stale-finish":"AuthoritativeResult"},
    "transport": {"cancel-legacy-on-close":"WireEra", "cancel-resumable-on-close":"WireEra",
                  "ignore-request-close":"WireEra", "ignore-explicit-cancel":"WireEra",
                  "cancel-work-on-close":"WireLeavesWork"},
    "services": {"block-existing":"FullLaneControl", "block-stop-revoke":"FullLaneControl",
                 "stale-finish":"AuthoritativeResult", "stop-overwrites-finish":"AuthoritativeResult"},
}

def run(root, scenario, fault, expected, lanes=1):
    name = f"{scenario}.{fault}" + (f".lanes-{lanes}" if lanes != 1 else "")
    cfg = root / f"{name}.cfg"
    cfg.write_text(
        f'INIT Init\nNEXT Next\nCONSTANTS\n  Scenario = "{scenario}"\n'
        f'  Fault = "{fault}"\n  LaneLimit = {lanes}\n'
        f'INVARIANTS TypeOK {" ".join(specs[scenario])}\nCHECK_DEADLOCK FALSE\n'
    )
    res = subprocess.run(
        [str(checker), "-json", "-config", str(cfg), str(spec)], text=True,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=root, timeout=45,
    )
    (root / f"{name}.out").write_text(res.stdout)
    try:
        result = json.loads(res.stdout.splitlines()[-1])
    except (ValueError, IndexError):
        raise RuntimeError(f"{name}: incorrect JSON, exit {res.returncode}\n{res.stdout}") from None
    print(f"{name} exit={res.returncode} status={result.get('status')} name={result.get('name')}"
          f" states={result.get('distinct', result.get('distinctStates'))}"
          f" trace={len(result.get('trace', []))}")
    if expected is None:
        assert res.returncode == 0 and result["status"] == "ok", result
    else:
        assert res.returncode == 12 and result["name"] == expected, result

def check_all(root):
    for scenario in specs:
        run(root, scenario, "none", None)
        for fault, expected in mutants[scenario].items():
            run(root, scenario, fault, expected)

    # Cover a full two-grant prefix and loss of both grant replies.
    run(root, "acquire", "none", None, lanes=2)


def check_attempts(root):
    folder = spec.parent
    model = folder / "Attempts.tla"
    tests = [
        ("mixed", "Attempts.cfg", "none", 2, 0, "ok", None),
        ("failure-only", "AttemptsFailure.cfg", "none", 2, 0, "ok", None),
        ("two-open", "Attempts.cfg", "two-open", 2, 12, "invariant", "AtMostOneOpen"),
        ("wrong-holder", "Attempts.cfg", "wrong-holder", 2, 12, "invariant", "ClaimHasOneAttemptAndWorker"),
        ("over-cap", "Attempts.cfg", "over-cap", 1, 12, "invariant", "AttemptCap"),
        ("twice", "Attempts.cfg", "twice", 2, 12, "invariant", "TerminalOnce"),
        ("pin-drifts", "Attempts.cfg", "pin-drifts", 2, 12, "invariant", "PinStable"),
        ("unknown-stop", "Attempts.cfg", "unknown-stop", 2, 12, "invariant", "NoUnprovedRelease"),
        ("claim-moves", "Attempts.cfg", "claim-moves", 2, 13, "action-property", "ClaimNeverMoves"),
        ("late-writes", "Attempts.cfg", "late-writes", 2, 13, "action-property", "LateReportNoWrite"),
        ("no-maintenance", "AttemptsFailure.cfg", "no-maintenance", 2, 13, "liveness", None),
    ]
    print(f"checker={version.strip()} model=Attempts.tla")
    for name, template, fault, cap, exit_code, expected, prop in tests:
        config = root / f"attempts.{name}.cfg"
        config.write_text((folder / template).read_text().replace('Fault = "none"', f'Fault = "{fault}"')
                          .replace("Cap = 2", f"Cap = {cap}"))
        res = subprocess.run([str(checker), "-json", "-config", str(config), str(model)], text=True,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=root, timeout=45)
        (root / f"attempts.{name}.out").write_text(res.stdout)
        result = json.loads(res.stdout.splitlines()[-1])
        observed = result.get("name")
        if expected == "liveness":
            # This version does not name the failed temporal formula in JSON.
            assert (folder / template).read_text().count("FailedAttemptsTerminate") == 1
            observed = "FailedAttemptsTerminate"
        print(f"{name} exit={res.returncode} status={result.get('status')} "
              f"property={observed or '-'} generated={result.get('generated')} distinct={result.get('distinct')} "
              f"depth={result.get('depth')} trace={len(result.get('trace', []))}")
        assert res.returncode == exit_code and result["status"] == expected, result
        if prop is not None:
            assert observed == prop, result



run_suite = check_attempts if args.suite == "attempts" else check_all

if args.receipts:
    args.receipts.mkdir(parents=True, exist_ok=True)
    run_suite(args.receipts.resolve())
else:
    with tempfile.TemporaryDirectory(prefix="dalan-commitment-") as folder:
        run_suite(Path(folder))
