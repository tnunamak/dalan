# A host check can mount one prepared, read-only companion repository (design, 12-08)

## Problem
Conformance checks in data-connect, personal-server-ts and uu-api need the PDPP suite at a pinned commit (3fe23437 or a72a061e, named in each repo's `suite.env`) with its dependencies installed. The host-check sandbox has no network, git or pnpm, and a check can mount only the checkout under test plus its own prepared dependencies. Dot's builds in those repos therefore come back unverified.

## Prior art
- `docs/design/pnpm-prepared-dependencies.md` (this repo, 11-26) and the divan entry `sandboxing/fast-untrusted-jobs-should-reuse-verified-immutable-dependencies-before-warm-machines-or-memory-snapshots`: prepare once on the host with network, freeze, validate, key by content identity, run offline and read-only. This is how the bridge already treats check inputs. CI systems with setup scripts (Codex, Copilot, Devin, Jules) and Nix follow the same shape: fetch with network once, freeze, run offline.
- The existing npm, Go and pnpm preparers already publish verified trees under an identity key and mount them read-only at fixed paths.

## Decision
Add one optional field to a check in `checks.json`: `companions`, a list of `{name, repo, pin, deps}`.
- `repo` must already be on the worker's allowed-repository list. Nothing new is trusted.
- `pin` says where the commit comes from, never a free value: `{file, key}` is read from the checkout's pinned base commit (for example `conformance/suite.env`, key `PDPP_SUITE_COMMIT`), or `{sha}` is a literal full SHA written by the owner in `checks.json`. A worker's edit of the pin file is not seen, the same rule that already applies to the lockfile.
- `deps` is `null`, `npm` or `pnpm`, and reuses the existing preparer unchanged.
- Preparation is explicit, on the host, with network: `dalan prepare-deps --companion NAME` in the checkout. It exports the tree of `repo` at the exact SHA from the bridge mirror, prepares its dependencies with the existing preparer, freezes and validates it, and publishes it under the identity `sha256(repo, sha, dependency lock hashes, runtime)`. One entry serves every check and every job that names the same repo and SHA. The existing prune keeps the store bounded.
- Running a check mounts each companion tree read-only at `/companions/NAME` and sets `DALAN_COMPANION_NAME=/companions/NAME` for the check. The sandbox is otherwise unchanged: no network, no git, no pnpm, same host budget.
- Fail closed: a companion that is not prepared makes the check refuse with the existing `dependencies_unprepared` code, naming the companion and the command that prepares it. A missing pin file or key, a repo not on the allowed list, or an unsupported dependency feature refuses at offer time.

## What this does not change
No gate is loosened. Secret and credential path filters apply to the exported tree as they do to a checkout. A worker cannot choose the companion, its commit or its mount path. No new network access exists inside the sandbox.

## Expect it to work because
1. Every hard part exists on main: mirror export at an exact SHA, in-child preparation, freeze, validate, identity-keyed publish, read-only mounts at fixed paths, the pinned-base rule and the prune. The new code only names a second source for those same steps.
2. Likeliest-wrong assumption: the PDPP suite's conformance run works offline once its dependencies are installed with scripts skipped. Settle it first and cheaply: hand-assemble the suite tree at one pinned SHA, mount it, and run one real `conformance/test.sh` through the bridge sandbox before relying on the code.
3. Size: about 120 lines in the preparer wiring, 40 in the mount list, 30 in offer validation, tests with a fixture companion repo, and docs.
