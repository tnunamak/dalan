# Checks for any language: setup and toolchains

A check runs in a sandbox with no network, and so does the older `install_argv` step before it. A Node.js or Go repository gets its dependencies from Dalan's own preparers. Every other repository gets them from the check's `setup` command. The owner's check definition in `checks.json` declares it:

```json
{
  "argv": ["uv", "run", "--offline", "--frozen", "pytest", "-q"],
  "setup": { "argv": ["uv", "sync", "--frozen"], "inputs": ["pyproject.toml", "uv.lock"] },
  "host_budget": { "cpu_ms": 900000, "wall_ms": 1200000, "memory_bytes": 6442450944, "processes": 512, "disk_write_bytes": 2147483648, "output_bytes": 262144 }
}
```

`dalan checks enable OWNER/REPO` writes a definition like this for Python, Rust, Java, Ruby and .NET repositories. See [tested results](tested-results.md).

## What setup does

- **When it runs.** The first time a check needs it. It runs again only when its key changes.
- **Where it runs.** In the same sandbox and resource budget as the check, with three differences:
  - It can reach public internet addresses, but not this machine, the local network, a tailnet or a cloud metadata address (see Security).
  - It runs on the job's base commit, not on the worker's changes.
  - `/cache` is kept after it ends.
- **What a check sees.** Later checks see that `/cache` read-only, through a copy-on-write layer. A check can write there, but its writes disappear when it ends, and the stored copy never changes.
- **The key.** The repository, the base-commit bytes of the files in `inputs`, the setup command, the toolchain the sandbox uses, and the operating system release. Change any of them and setup runs again. `inputs` must list 1 to 16 files: the manifests and lock files setup reads. Two repositories never share an environment.
- **A job that edits an input.** If a job changes a file listed in `inputs`, its checks are refused with `dependencies_changed_by_job`. The prepared environment would not match the files under test. If the bridge cannot compare an input with the base commit (for example, the job put a link in its place), the check is refused with `setup_input_unverified`.
- **Built-in package preparation.** This also checks local package archives referenced by the lock and workspace manifests. Go workspaces (`go.work`) and pnpm settings files such as `.npmrc` and `.pnpmfile.*` may be unsupported. A missing prepared environment is different from a change to a named dependency input; read the check's reason before asking the owner to prepare anything.
- **Disk.** Each prepared environment may hold at most 8 GiB. Setup is stopped as soon as it writes more, and nothing is stored. `dalan prepare-deps --prune [--keep N]` removes old environments, together with the npm and Go stores. It keeps the newest N for each repository and inputs, 4 by default.
- **Repository copies.** Dalan aims to keep all cached repository copies together below 8 GiB, the same size as one prepared environment. It removes the oldest unused copies first. Copies used by jobs, checks, or downloads stay, as do copies used in the last ten minutes; the total can remain above the limit while they are needed. Dalan measures disk usage at most once every six hours per copy, so the limit responds to growth after the next measurement.
- **When setup fails.** The check reports `dependencies_install_failed` with the last 2 KiB of setup output, and nothing is stored.
- **Where entries live.** Under `~/.dot-bridge/prepared-env` in the bridge's home.

The sandbox points each package manager at `/cache`, so whatever setup installs is where the check looks for it:

| Variable | Value |
|---|---|
| `UV_CACHE_DIR`, `UV_PROJECT_ENVIRONMENT`, `UV_PYTHON_INSTALL_DIR` | `/cache/uv`, `/cache/venv`, `/cache/uv-python` |
| `PIP_CACHE_DIR` | `/cache/pip` |
| `CARGO_HOME` | `/cache/cargo` |
| `GOMODCACHE` | `/cache/go/pkg/mod` |
| `MAVEN_OPTS` | `-Dmaven.repo.local=/cache/m2` |
| `GRADLE_USER_HOME` | `/cache/gradle` |
| `BUNDLE_PATH` | `/cache/bundle` |
| `NUGET_PACKAGES`, `DOTNET_CLI_HOME` | `/cache/nuget`, `/cache/dotnet` |

## A check that selects no tests

A check that picks its tests at run time, for example only the test files a change touched, can find none. Declare `"no_tests_exit_code": N` (1 to 124) on the check and make the command exit with N in that case: Dalan then reports the run as not run with reason `no_tests_selected` and keeps its output, instead of a failed test. Dalan never infers this from output; without the declaration, any non-zero exit is a failure.

## A check that runs only the tests a change touched

The sandbox has no git history, and file times do not show what changed: on a busy computer one checkout can spread over seconds. So Dalan gives every check the list. `DALAN_CHANGED_FILES` names a read-only file with a JSON array of the paths the change adds, edits or deletes, relative to the repository root. A path in the list may no longer exist. If Dalan could not work out the change, the variable is not set. The command picks its tests from the list, and exits with its `no_tests_exit_code` when there are none.

This works for the owner's `verification_plan` and for `run_check`. Paths can hold any character, also `(`, `[` and spaces, so pass them on as separate arguments; `node --test` reads `[` in an argument as a pattern.

## A build that may change only some files

A build whose `scope_paths` name only part of the repository can read and change only those paths. Its tests often import files outside them, and the worker can make a check print any file it reads. So by default the bridge refuses such a build when it would run checks on this machine (`scope_paths_read_isolation_unavailable`).

To let those builds run their checks, set `"check_read_scope": "repository"` on the repository's entry in `checks.json`, next to its `checks`:

```json
{ "owner/name": { "check_read_scope": "repository", "checks": { "default": { "argv": ["npm", "test"] } } } }
```

The checks of a narrowed build then read the whole checkout at the job's base commit, and the build can still change only its `scope_paths`. Treat this as giving the worker read access to the whole repository. Sensitive files stay withheld either way: hard-sensitive files and the paths in your `sensitive_paths` policy. Any other value, or no value, keeps the refusal. The setting never widens a read-only job.

## Toolchains

The sandbox sees `/usr`, `/lib` and `/etc/alternatives`, so it finds any command installed there. For any other command that a check or setup names (`uv`, `cargo`, `mvn`), the bridge searches `DALAN_TOOL_PATH` and then its own `PATH`. It then makes that command visible, read-only:

- **mise and rustup shims** are replaced by the real binary they select for the repository. They read only the base commit's tool version files (`.tool-versions`, `mise.toml`, `rust-toolchain.toml` and similar), never files a job changed.
- **A binary inside a versioned toolchain directory** brings the whole directory, at the same path, with its `bin` on `PATH`. This covers a mise install, a rustup toolchain, an SDKMAN or asdf candidate, a pyenv version, `~/.dotnet`, `/opt/NAME` and `/usr/local/go`.
- **Any other binary**, such as a single `uv` in `~/.local/bin`, is placed alone in the sandbox's `bin` directory.

Nothing else from the owner's home directory is visible. When a command cannot be found, the check is refused with `toolchain_missing` and the command's name.

No check or setup ever sees your GitHub login (the gh login that Dalan publishes with) or your home directory itself. Before a run starts, the bridge looks at every directory the sandbox would mount. If one of them is your home directory, a parent of it, or holds the gh login, the check does not run. It is reported as not run with `credential_isolation_unavailable`, never as passed or failed.

Owner verification (the owner host re-running its checks on a worker's finished change) runs with no file masks in this version. If the repository tracks a file marked sensitive, either a hard-sensitive file such as a private-key fixture or a path in your sensitive-paths policy, owner verification does not run. It is reported as not run with `owner_verification_sensitive_paths_present`. To let it run, remove those files from the tree, or remove a path from your sensitive-paths policy if it isn't secret. If the worker ran a check that completed on the change it delivered, the result says you can rely on that check instead. A repository-wide read grant does not change this.

`dalan checks enable` stores your shell's `PATH` as `DALAN_TOOL_PATH` in the bridge service environment. If you install a toolchain later, run `dalan checks enable` again, or add its directory to that variable.

## Security

Setup runs code with network access: build backends, dependency build scripts and Maven or Gradle plugins. That code is the repository at the job's base commit and its locked dependencies. Only the owner's own agents can submit a job and choose its base commit, and they can already run that code on this machine. The worker cannot change it: a job that edits an input is refused.

Setup still gets much less than the owner's own `uv sync` or `cargo fetch`:

- **No owner files.** It has an isolated home directory and no credentials. Sensitive paths stay masked. Of the owner's `/etc` it sees only CA certificates; its user entry is a made-up `worker`.
- **Public addresses only.** Setup runs in its own network namespace from pasta, the rootless network tool that Podman uses. Its traffic leaves through ordinary sockets of this machine.
  - The machine's own loopback services are not mapped.
  - The private ranges are blackhole routes: 10/8, 172.16/12 and 192.168/16, 100.64/10 (carrier-grade NAT, which includes tailnets), 169.254/16 (link-local, which includes cloud metadata), and IPv6 unique-local and link-local addresses.
  - DNS goes through pasta's forwarder to this machine's resolver.
  - So setup can reach package registries, but not a database on localhost, a router, a NAS or a tailnet peer.
- **Opt-in.** Setup runs only when the owner's check definition declares it.

Setup needs `pasta` (the `passt` package) and `ip` (`iproute2`). Without them, setup is refused with `setup_network_unavailable`, and nothing runs. To install them on Debian or Ubuntu, run `sudo apt install passt iproute2`. On Fedora, run `sudo dnf install passt iproute`.

Design: [any client, any repository](../design/any-client-any-repo.md), Design 1.
