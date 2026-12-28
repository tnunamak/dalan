---
name: verify-dalan
description: Prove Dalan's main user journeys through the real command on throwaway data. A first start, connecting a worker, sending a job and getting its patch, what the screens say, cancelling and correcting, refusals, the tools for agents, a slow computer, work in several rounds, drafts on GitHub, and keeping jobs over an update. Use when a change affects something a person or an agent sees or does in Dalan.
---

**This recipe checks that the main paths work. It does not replace looking at the page that was changed.** So do both: run the journeys, then open what you changed, at phone and desktop size (for text in a terminal: in a narrow and a wide window), and compare it with the version before.

## Launch

From the repository root, with Node.js 24 or newer, npm, Git and Python 3:

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py all --evidence-dir artifacts/verify-dalan
```

Each journey packs this checkout, installs the package into a new folder and starts `dalan try --local` with its own home, state and port. No account, model or public address is used, and your own Dalan isn't read or changed. Every journey needs the network, because npm gets the packages that Dalan depends on; `update-keeps-jobs` also gets the last released Dalan. A network error reported by npm or a timeout during network-dependent package acquisition makes the journey BLOCKED before its first claim; a package-installation error that is not a network error remains FAIL.

## Doctor

- The folder for temporary files must have a short path, because Dalan's socket lies in it. Set `TMPDIR` to a short folder when the start fails with `EINVAL` or `home fits the Unix socket path limit`.
- Nobody but you may write to that folder (`mkdir -m 700`). Otherwise Dalan refuses to prepare a change there, and `from-patch-to-pull-request` fails with `check_receipt_absent`.
- `BLOCKED` means that the journey couldn't be driven to its claim. It is not a pass. The command exits with 2, and with 1 after a `FAIL`.
- Behind a proxy, set `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` as usual. The script gives them to npm and to nothing else.
- No journey can run on this computer? Then say so, and say what stands in for it: the automatic tests of the changed code, run and named, and the changed screen or words read next to the version before. Name what stays unproven.
- `offline` checks only the script's own comparisons. It doesn't start Dalan, so it proves nothing about the product.

## Drive

See [the feature map in `.agents/skills/verify-dalan/features/README.md`](../../../.agents/skills/verify-dalan/features/README.md). The map also lists what no journey covers. Each journey runs alone, with its name in place of `all`. Allow one to three minutes for each. It runs on Linux only. For a change to words or states on a screen, start with `screens-tell-what-matters`. For a change to a tool for agents, start with `an-agent-asks`.

Don't add `--unconfined`: the worker must run in its normal confinement. The script approves a connection only when both of its own terminals show the same code.

## What this doesn't prove

The worker is a small program, not a model. The rare situations on the screens come from a changed answer, not from a bridge that has really got into them. GitHub is a stand-in too: the drafts, their checks and the merge are its answers. Hosted workers, a public address, and the installed background service with its own update command aren't driven.

## Evidence & cleanup

Each journey writes the arguments, exit code and output of its commands into a new folder below the evidence folder. The output of the connection step is left out, and codes, tokens and keys elsewhere are blanked by pattern: look through the folder before you give it to anybody. The script stops only its own processes and removes its own folder. The evidence stays.

When a user journey changes, change its feature file and its claims in the same commit, and break the journey once to see the claim fail.
