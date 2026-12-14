# A host check can mount one prepared, read-only companion repository (design, 12-08)

## Problem
Conformance checks in data-connect, personal-server-ts and uu-api need the PDPP suite at a pinned commit (3fe23437 or a72a061e, named in each repo's `suite.env`) with its dependencies installed. The host-check sandbox has no network, git or pnpm, and a check can mount only the checkout under test plus its own prepared dependencies. The worker's builds in those repos therefore come back unverified.

## Prior art
- `docs/design/pnpm-prepared-dependencies.md` (this repo, 11-26) and the divan entry `sandboxing/fast-untrusted-jobs-should-reuse-verified-immutable-dependencies-before-warm-machines-or-memory-snapshots`: prepare once on the host with network, freeze, validate, key by content identity, run offline and read-only. This is how the bridge already treats check inputs. CI systems with setup scripts (Codex, Copilot, Devin, Jules) and Nix follow the same shape: fetch with network once, freeze, run offline.
- The existing npm, Go and pnpm preparers already publish verified trees under an identity key and mount them read-only at fixed paths.

## Decision
Add one optional `companion` field to a registered check. If it is absent, the check behaves as before.

Read the companion definition only from the owner-authorized check definition pinned to the job's base commit or a sealed owner offer bound to that base and check ID. This includes `name`, `repo`, `pin` (including a literal SHA) and `deps`. Admission verifies the binding and the offer's definition digest if using that route.
Admission and preparation resolve that same immutable definition and pin; neither reads the worker's tree, patch, or a dirty checkout. The preparation command may use the checkout to select the repository, not as a source of the definition or pin.

- If present, the field is exactly one object, not a list. Its `name` must match `^[a-z][a-z0-9_]{0,31}$` as written, without normalization. Reject a list, an invalid name or an unknown field at offer time, before preparation or mounting.
- `repo` must already be on the worker's allowed-repository list and authorized for this job's registered check; declaring a companion grants no access. `{file, key}` reads the pin from the job's exact base commit (for example `conformance/suite.env`, key `PDPP_SUITE_COMMIT`). The alternative `{sha}` is a literal full commit SHA from the same pinned owner definition. Read the companion's dependency lock inputs only from its resolved exact commit. Missing or invalid pins, unauthorized repositories and unsupported dependency features refuse at offer time.
- `deps` is `null`, `npm` or `pnpm`. Host preparation is explicit: `dalan prepare-deps --companion NAME` uses the validated name and immutable offer binding for that check. Export the exact companion commit from the mirror, prepare its dependencies with the declared mode, then filter, freeze and validate the tree before publishing it. The existing prune keeps the store bounded.

The store key is SHA-256 over the UTF-8 compact JSON encoding of this fixed-order tuple: `["dalan-companion-v1", repo, commit, deps_mode, lock_inputs, preparer_version, secret_filter_version, platform, runtime]`. Encode `repo` as its canonical repository ID, `commit` and lock digests as full lowercase hex, and `deps_mode` as JSON `null` or the exact string `npm` or `pnpm`. Encode `lock_inputs` as path/digest arrays ordered by the UTF-8 bytes of the repository-relative paths. The preparer and secret-filter versions identify the exact preparation implementation and filter policy; change the corresponding version whenever its behavior changes.
`platform` includes OS, architecture and ABI; `runtime` records the exact runtime and package-manager versions. Encode these as ordered arrays `[os, arch, abi]` and `[runtime_name, runtime_version, package_manager_name, package_manager_version]`, with JSON `null` for inapplicable package-manager fields only. No absent fields or implicit defaults.
Reuse requires an exact identity match and current authorization; otherwise report `dependencies_unprepared`, never a partial match. The refusal names the validated companion and the preparation command.

Mount that single tree read-only at `/companions/<name>` and set the fixed variable `DALAN_COMPANION_PATH=/companions/<name>`. There is no name-to-variable conversion. The sandbox is otherwise unchanged: no network, no git, no pnpm, same host budget.

## What this does not change
No gate is loosened. Secret and credential path filters apply to the exported tree as they do to a checkout. A worker cannot choose the companion, its commit or its mount path. No new network access exists inside the sandbox.

## Expect it to work because
1. Every hard part exists on main: mirror export at an exact SHA, in-child preparation, freeze, validate, identity-keyed publish, read-only mounts at fixed paths, the pinned-base rule and the prune. The new code only names a second source for those same steps.
2. Likeliest-wrong assumption: the PDPP suite's conformance run works offline once its dependencies are installed with scripts skipped. Settle it first and cheaply: hand-assemble the suite tree at one pinned SHA, mount it, and run one real `conformance/test.sh` through the bridge sandbox before relying on the code.
3. Size: about 120 lines in the preparer wiring, 40 in the mount list, 30 in offer validation, tests with a fixture companion repo, and docs.
