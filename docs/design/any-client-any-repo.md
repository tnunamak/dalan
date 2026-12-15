# Any client, any repository: the design changes that close the gaps

Status: adopted 2026-12-14 for build. Base: `origin/main` at release 0.9.76.

## What a user can do after this

Someone who has never used Dalan installs it from the docs, connects whichever agent they use (Claude Code, Codex CLI, Gemini CLI, Cursor, Claude Desktop, VS Code, Zed, Windsurf, OpenCode, T3 Code or another MCP client), and connects a hosted worker. Then, from that agent alone, they can:

- hand off work on a repository in Python, Rust, Go, Java, Ruby, .NET or JavaScript and get the result back with that repository's tests run;
- let the worker run tools on their computer that they saved in advance;
- run a second job automatically when the first finishes, with the first job's result passed to the second;
- publish an accepted patch as a pull request.

Each refusal they meet names what to do next.

## Why: the gaps, with evidence

The gap audit of 2026-12-14 read the code at 0.9.76. The rows below are the design-level gaps. Smaller doc and wording gaps are fixed without a design change.

| Gap | Evidence |
|---|---|
| Only npm, pnpm and Go repositories get their dependencies prepared. The check sandbox has no network, so a Python, Rust, Java, Ruby or .NET check fails or never runs. | `src/workspace.mjs#prepareDependencies` handles three ecosystems. `src/host-budget-storage.py` always passes `--unshare-net`. |
| To get tested results, an owner hand-edits three files (`checks.json`, `host-check-allowlist.json` and the service environment) with exact modes and budgets. | `docs/operations.md`, "Host checks are off by default". The live owner has about 40 hand-made backups of these files. |
| An MCP client cannot give a worker host tools. `dalan_submit` has no tools field, and a per-job tool needs the owner key. | `src/mcp-stdio.mjs#submitProperties`; `src/server.mjs`, `attach_requires_owner`. |
| Chaining records a link only. The next job does not get the earlier result, and nothing starts it when the first job finishes. | `docs/features/chaining.md`: "Dalan does not copy one job's result into the next job." |
| An MCP client cannot publish a pull request. | `docs/features/publish-pr.md` uses only `dalan materialize`. |
| A worker name that was not chosen at install cannot be added later. | `src/service.mjs` refuses a changed `--worker` set, and `src/as.mjs` rejects unknown names. |

## Principles

1. **The owner grants and the agent chooses.** An agent never gets more authority than the owner gave it. The owner says once what may run; agents pick among those things by name. This is how MCP servers work (the user registers them, the model picks), and how GitHub Actions uses environments and reusable workflows (the workflow names them, the repository owner defines them).
2. **Trust the base commit, not the worker's edits.** Dependencies are prepared only from the pinned base commit's manifests and lockfiles. A job that changes them is refused with `dependencies_changed_by_job`, as now.
3. **Setup gets network and the tests do not.** This is the model of hosted coding agents: Codex cloud runs a setup script with internet access, then turns the internet off for the agent. GitHub Copilot's coding agent runs `copilot-setup-steps` before the agent. Dalan runs a networked setup once for each lockfile digest, saves what it produced, and runs every check offline against that saved copy.
4. **One mechanism per concern.** There is one prepare path for every ecosystem. The npm, pnpm and Go preparers stay as they are, because they work and run no repository code. New ecosystems use the general path and do not each get a preparer of their own.
5. **A refusal names the next command.** This follows the one-record error model in the research corpus (`ux-writing/error-messages-should-be-one-typed-record…`): what went wrong, whether a retry is safe, and the action that fixes it.

## Design 1: prepared environments for any ecosystem

An owner check may now declare `setup`:

```json
{"argv": ["uv", "run", "--offline", "--frozen", "pytest", "-q"],
 "setup": {"argv": ["uv", "sync", "--frozen"], "inputs": ["pyproject.toml", "uv.lock"]},
 "host_budget": { ... }}
```

- `setup.argv` runs in the same bubblewrap sandbox and resource envelope as a check, with three differences. The network reaches public addresses only (see the security argument). The source is the pinned base commit, never the worker's candidate. `/cache` is a host staging directory instead of tmpfs.
- `setup.inputs` lists the files whose base-commit bytes form the cache key, together with `setup.argv` and the toolchain identity. When a job changes any of them, the check is refused with `dependencies_changed_by_job`.
- When setup succeeds, the staging directory is validated (no special files, no files of another user, no setuid bits, at most 8 GiB) and stored in the prepared store as `prepared-env/<key>`. Concurrent first uses of a key share one setup run. A check then mounts it at `/cache` as an overlay lower layer, which no sandbox writes to. Reads come from the frozen tree and writes go to the sandbox's tmpfs, so tools that write lock files into their cache still work, and the stored tree never changes.
- Ecosystem environment variables already point into `/cache`: `UV_CACHE_DIR`, `CARGO_HOME`, `GOMODCACHE`. Add `UV_PROJECT_ENVIRONMENT=/cache/venv`, `PIP_CACHE_DIR`, `MAVEN_OPTS=-Dmaven.repo.local=/cache/m2`, `GRADLE_USER_HOME=/cache/gradle`, `BUNDLE_PATH=/cache/bundle` and `NUGET_PACKAGES=/cache/nuget`. Then a virtual environment or package store created during setup is the one the check uses.
- Setup runs once for each key, the first time a check needs it, in the same way as the existing Go and npm cold preparation. It runs before the check's own envelope starts. When setup fails, the check reports `dependencies_install_failed` with the last 2 KiB of setup output, and nothing is published.
- Toolchains: the sandbox sees `/usr`, plus `/budget/bin`. For each binary that a check or setup names and that is not in `/usr/bin`, the bridge resolves it on the service's PATH and binds the real file read-only into `/budget/bin`. For rustup and mise shims, it binds the active toolchain directory instead (`rustc --print sysroot`, `go env GOROOT`) and adds its `bin` to PATH. The toolchain identity in the cache key is the realpath and version of each binary.

Default checks for each ecosystem, from detection (`src/projects.mjs#detectFromFiles`), when the owner enables a repository:

| Repository has | setup | check |
|---|---|---|
| `uv.lock` | `uv sync --frozen` | `uv run --offline --frozen pytest -q` |
| `pyproject.toml` or `requirements*.txt`, without `uv.lock` | `python3 -m venv /cache/venv && /cache/venv/bin/pip install -r REQS [-e .]` | `/cache/venv/bin/python -m pytest -q` |
| `Cargo.toml` | `cargo fetch` (`--locked` when `Cargo.lock` exists) | `cargo test --offline` |
| `go.mod` | the existing Go preparer | `go test ./...` |
| `pom.xml` | `mvn -B dependency:go-offline` | `mvn -B -o test` |
| `build.gradle(.kts)` with `gradlew` | `./gradlew --no-daemon dependencies` | `./gradlew --no-daemon --offline test` |
| `Gemfile.lock` | `bundle install` | `bundle exec rake test` or `rspec`, whichever the repository uses |
| `*.sln` or `*.csproj` | `dotnet restore` | `dotnet test --no-restore` |
| `package.json` | the existing npm or pnpm preparer | as today |
| `Makefile` with `test:` | none | `make test` |

Security argument. Setup runs code with network, which is new: the npm preparer passes `--ignore-scripts`, and the Go preparer only downloads. The principals are:

- **The owner.** Writes the setup commands in `checks.json`, directly or through `dalan checks enable`, which shows them first.
- **Requesters.** The owner's own agents, which reach the bridge only through the owner's local socket. They choose the base commit, but they can already run any code on this machine as the owner, so choosing the base gives them nothing new.
- **Hosted workers.** They cannot change setup inputs (a candidate change is refused before setup runs) and cannot choose the base.
- **Repository and dependency authors.** Their code (build backends, build scripts, plugins) is what setup runs.

The owner's own `uv sync` runs the same code with full access to the owner's files, credentials and network. Setup is narrower on each axis:

- **Files.** It has no host files except read-only system directories and named toolchains, an isolated home, no credentials, and masked sensitive paths.
- **Network.** It reaches public addresses only. It runs in a pasta network namespace (the rootless network that Podman uses) with host loopback unmapped. RFC 1918, 100.64/10 (tailnets), 169.254/16 (cloud metadata) and the IPv6 unique-local and link-local ranges are blackhole routes. A test proves that setup cannot connect to a listener on the host. Without pasta and iproute2, setup is refused with `setup_network_unavailable`.

Residual risk: dependency code can still send data to a public address, as it can in the owner's own install. Setup holds no secrets to send. Prior art runs setup on a disposable cloud VM with egress policy (Codex cloud setup scripts, Copilot's `copilot-setup-steps`). On the owner's machine, the closest match is Nix's fixed-output derivations, which get the network inside the Nix sandbox.

## Design 2: `dalan checks enable OWNER/REPO`

This command turns three hand edits into one step. It detects the repository's default check from a local mirror or a clone, prints the check and setup it will add, and then, after confirmation (`--yes` skips the prompt), writes:

- the `checks.json` entry, with a default `host_budget` of 15 min CPU, 20 min wall time, 6 GiB memory, 512 processes, 2 GiB disk and 256 KiB output;
- the allowlist pair;
- `DALAN_HOST_CHECKS=1` in the service environment, when `dalan doctor` finds the Linux prerequisites.

It also handles `--check ID --argv ... [--setup ...]` for a custom check, `dalan checks list`, and `dalan checks disable OWNER/REPO [ID]`. File writes keep the existing rules: mode 0600, owner uid, an atomic rename and a backup of the previous file. On macOS and Windows it says that host checks need Linux and writes nothing.

## Design 3: saved host tools that any agent can attach by name

- The owner saves a tool once with `dalan tool save --file TOOL.json`. The bridge validates it with the same validator that `--tool FILE` uses. It is stored at `<config>/dalan/tools/NAME.json` (mode 0600, owner uid). `dalan tool saved` lists the saved tools and `dalan tool unsave NAME` removes one.
- A requester attaches saved tools by name: `dalan submit --worker W --use-tool NAME` (repeatable), or `dalan_submit` with `tools: ["NAME"]`. The bridge resolves the names from the owner's saved tools at submit time. It needs no owner key, because the owner's saving the tool is the grant. Inline definitions and file paths stay owner-key-only, as now.
- The grant is never wider than an owner-key attach: one job, the job's named worker only, ending with the job (at most 30 days). A saved tool may carry `saved_limits` (`workers`, `repos`, `expires_at`), which are checked at submit and on every call. `unsave`, or saving a new definition under the same name, revokes the copies attached to queued, held and running jobs at once, because the grant is checked on every call (authority-matrix: possession of a name does not authorize a call). Saves, unsaves, attaches and calls are audited. The hosted worker chooses arguments only within the tool's schema, as for inline tools.
- Everything after attach is unchanged: the tool is scoped to the claim, runs go through `call_tool_write`, `run_follow` and `run_files`, and the existing limits apply.

## Design 4: chaining that passes results and starts the next job

- `dalan submit --after PRIOR_ID [--pass-result] [--on-failure run|cancel]`, or `dalan_submit` with `after` and `pass_result`. The prior job must belong to the same requester (its owner token proves this, as for `--follows`). It may be queued, claimed or finished.
- When the prior job is not yet finished, the bridge stores the full submit request as a held follow-up and returns `status: "held"` with the request ID. The held job is not listed to workers. `dalan get`, `dalan cancel` and `dalan_wait` work on it.
- When the prior job finishes with outcome `completed`, the bridge replays the stored submit through the normal admission path, so the current policy applies at release. With `--pass-result`, the follow-up's brief gets the prior report's summary and result appended as a fenced `prior-result.md` section, marked as the prior worker's output, cut to the room the brief limit leaves and ending with the `dalan get PRIOR_ID` command for the full text. A repository job keeps exactly one input, so the result goes into the brief, not into `inputs`. Release is a 500 ms indexed poll, not a per-path hook. It covers every way a job can end, including a restart, and a failed release leaves the row held for the next pass. Every follow-up records the `follows` link. With any other outcome, the follow-up is cancelled with reason `predecessor_not_completed: PRIOR_ID ended OUTCOME`, unless it was submitted with `--on-failure run`.
- Passing a result to another worker is safe because the requester who owns both jobs asked for it explicitly. It discloses nothing that requester could not paste in by hand. Prior art: GitHub Actions `needs` with job outputs, and Airflow XCom.
- Chains are acyclic by construction, because the prior job must already exist. The maximum depth is 16. A released follow-up goes through current admission, so it gets only the tools and publish rights it carried at submit, under the grants in force at release. A cancelled prior never releases its follow-up.

## Design 5: publish from any client

`dalan_publish` with `request_id`, `dir` and `dry_run` (default `true`) runs the same code as `dalan materialize`. So it has the same bindings:

- **Caller.** It must hold the job's owner receipt in this bridge home.
- **Patch.** Only the sealed patch is published, with its digest and the job pin re-checked before the push and again before the draft.
- **Destination.** `dir` needs exactly one push remote that matches the job's repository. The commit is built from the pinned base in a detached worktree, so the state of the checkout cannot leak in.
- **Draft only, once per job.** The PR is a draft. The branch `dalan/REQUEST_ID` cannot be overwritten, and a replay returns the same draft.
- **Audit.** One line with the patch digest and the draft URL.

The real control is the owner's standing grant, not `dry_run`. Without `dry_run`, it publishes only when a standing grant in `materialize.json` covers the repository. A `per_pr` grant needs the owner, so the tool returns `owner_approval_required` with the exact `dalan materialize ID --dir DIR --approve` command. Every publish failure includes git's or `gh`'s own error text and the fix. Examples: `gh auth login` when gh is not signed in; `git remote set-url --push origin git@github.com:OWNER/REPO.git` when no push URL matches; and, for a host other than github.com, `forge_unsupported: apply with dalan apply ID and push yourself`.

## Design 6: add a worker after install

`dalan worker add NAME` adds the name to `workers.json`, keeping a backup and an audit line. It enrolls the worker's relationship and tells the running service to reload its worker set. With no reload endpoint, it prints the single restart command. `dalan worker remove NAME` reverses it; it never waits for that worker's claims, which are fenced. Then `dalan connect start --worker NAME` works for any name added this way.

## Review response

An independent design review (job `dalan-gap1214-review-design-any-client`) found three P1s: the setup network reached the owner's own services; a saved tool had no limits and no revocation; and publishing was not bound to a caller, a patch and a destination. The text above resolves each one in the design and in its PR. Its P2s, and what was decided:

- **Cache key inputs are owner-declared.** Kept. The defaults from `dalan checks enable` list each ecosystem's lock and manifest files, and the owner can add more. A missed input makes the cache stale but cannot widen access: a stale environment fails the check, and it is never a way out of the sandbox.
- **Setup budget and store growth.** Setup uses the check's own budget. Each environment may hold at most 8 GiB, and `dalan prepare-deps --prune` removes old ones together with the npm and Go stores.
- **Default-table overpromise.** The ecosystems proved end to end are uv, pip, cargo, Go and npm. The Maven, Gradle, Bundler and .NET defaults are listed as untested in `docs/features/tested-results.md` until a fixture proves them. A missing toolchain is named at enable time and at check time (`toolchain_missing`).
- **`checks enable` turns host checks on globally.** Host checks were already allowed only per repository and check (the allowlist pair). The global switch only lets those pairs run, and `enable` prints it.
- **Result passing as an injection channel.** The prior result is fenced and labelled as the prior worker's output. A follow-up gains no tools or rights beyond what its own submit carried.
- **No single view of standing grants.** Not built here. Tracked as a follow-up: one `dalan grants` view.

## What does not change

- Merge, publish and grant rules.
- The npm, pnpm and Go preparers.
- The trust boundary for inline per-job tools.
- The offline rule for every check run.
- Windows remains supported through WSL. Host checks and host tools remain Linux-only, so a macOS bridge refuses them, and every refusal now says so first.
