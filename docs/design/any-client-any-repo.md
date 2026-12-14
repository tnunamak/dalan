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

- `setup.argv` runs in the same bubblewrap sandbox and resource envelope as a check, with three differences. The network is on. The source is the pinned base commit, never the worker's candidate. `/cache` is a host staging directory instead of tmpfs.
- `setup.inputs` lists the files whose base-commit bytes form the cache key, together with `setup.argv` and the toolchain identity. When a job changes any of them, the check is refused with `dependencies_changed_by_job`.
- When setup succeeds, the staging directory is frozen read-only and stored in the prepared store as `prepared-env/<key>`. A check then mounts it at `/cache` as an overlay. Reads come from the frozen tree and writes go to the sandbox's tmpfs, so tools that write lock files into their cache still work, and the stored tree never changes.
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

Security argument. Setup runs code with network, which is new: the npm preparer passes `--ignore-scripts` and the Go preparer only downloads. The code it runs is the owner's repository at the pinned base commit and that commit's locked dependencies. That is the code the owner's own CI already runs with network. The worker cannot add to it, because candidate changes to setup inputs are refused before setup runs. The sandbox holds no host files except the read-only system directories and named toolchains. It has an isolated home, no credentials, and the masked sensitive paths stay masked. Setup is opt-in for each repository and check: it runs only when an owner check declares `setup`, and `dalan checks enable` (Design 2) shows the exact commands before it writes them.

## Design 2: `dalan checks enable OWNER/REPO`

This command turns three hand edits into one step. It detects the repository's default check from a local mirror or a clone, prints the check and setup it will add, and then, after confirmation (`--yes` skips the prompt), writes:

- the `checks.json` entry, with a default `host_budget` of 15 min CPU, 20 min wall time, 6 GiB memory, 512 processes, 2 GiB disk and 256 KiB output;
- the allowlist pair;
- `DALAN_HOST_CHECKS=1` in the service environment, when `dalan doctor` finds the Linux prerequisites.

It also handles `--check ID --argv ... [--setup ...]` for a custom check, `dalan checks list`, and `dalan checks disable OWNER/REPO [ID]`. File writes keep the existing rules: mode 0600, owner uid, an atomic rename and a backup of the previous file. On macOS and Windows it says that host checks need Linux and writes nothing.

## Design 3: saved host tools that any agent can attach by name

- The owner saves a tool once with `dalan tool save --file TOOL.json`. The bridge validates it with the same validator that `--tool FILE` uses. It is stored at `<config>/dalan/tools/NAME.json` (mode 0600, owner uid). `dalan tool saved` lists the saved tools and `dalan tool unsave NAME` removes one.
- A requester attaches saved tools by name: `dalan submit --worker W --use-tool NAME` (repeatable), or `dalan_submit` with `tools: ["NAME"]`. The bridge resolves the names from the owner's saved tools at submit time. It needs no owner key, because the owner's saving the tool is the grant. Inline definitions and file paths stay owner-key-only, as now.
- Everything after attach is unchanged: the tool is scoped to the claim, runs go through `call_tool_write`, `run_follow` and `run_files`, and the existing limits apply.

## Design 4: chaining that passes results and starts the next job

- `dalan submit --after PRIOR_ID [--pass-result] [--on-failure run|cancel]`, or `dalan_submit` with `after` and `pass_result`. The prior job must belong to the same requester (its owner token proves this, as for `--follows`). It may be queued, claimed or finished.
- When the prior job is not yet finished, the bridge stores the full submit request as a held follow-up and returns `status: "held"` with the request ID. The held job is not listed to workers. `dalan get`, `dalan cancel` and `dalan_wait` work on it.
- When the prior job finishes with outcome `completed`, the bridge replays the stored submit through the normal admission path, so the current policy applies at release. With `--pass-result`, the follow-up's assignment gets the prior report's summary and result as a text input, `prior-result.md`, of up to 64 KiB, truncated with a marker and the `dalan result PRIOR_ID` command for the full text. Every follow-up records the `follows` link. With any other outcome, the follow-up is cancelled with reason `predecessor_not_completed: PRIOR_ID ended OUTCOME`, unless it was submitted with `--on-failure run`.
- Passing a result to another worker is safe because the requester who owns both jobs asked for it explicitly. It discloses nothing that requester could not paste in by hand. Prior art: GitHub Actions `needs` with job outputs, and Airflow XCom.
- Chains are acyclic by construction, because the prior job must already exist. The maximum depth is 16.

## Design 5: publish from any client

`dalan_publish` with `request_id`, `dir` and `dry_run` (default `true`) runs the same code as `dalan materialize`. Without `dry_run`, it publishes only when a standing grant in `materialize.json` covers the repository. A `per_pr` grant needs the owner, so the tool returns `owner_approval_required` with the exact `dalan materialize ID --dir DIR --approve` command. Every publish failure includes git's or `gh`'s own error text and the fix. Examples: `gh auth login` when gh is not signed in; `git remote set-url --push origin git@github.com:OWNER/REPO.git` when no push URL matches; and, for a host other than github.com, `forge_unsupported: apply with dalan apply ID and push yourself`.

## Design 6: add a worker after install

`dalan worker add NAME` adds the name to `workers.json`, keeping a backup and an audit line. It enrolls the worker's relationship and tells the running service to reload its worker set. With no reload endpoint, it prints the single restart command. `dalan worker remove NAME` reverses it, but refuses while that worker holds claims. Then `dalan connect start --worker NAME` works for any name added this way.

## What does not change

- Merge, publish and grant rules.
- The npm, pnpm and Go preparers.
- The trust boundary for inline per-job tools.
- The offline rule for every check run.
- Windows remains supported through WSL. macOS host checks and host tools remain Linux-only, and every refusal now says so first.
