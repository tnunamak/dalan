# Turn on tested results for a repository

A worker can run tests on its own computer and send you [the output](reading-results.md#test-output). On Linux, you can also let Dalan run your tests here before a patch comes back. On a Mac, review the patch and run your own tests.

Check the [Linux requirements](../compatibility.md#what-host-checks-need-on-linux) with `dalan doctor`. Then choose the repository and check the test command Dalan proposes:

```sh
dalan checks enable OWNER/REPO --dir ~/code/REPO
```

Dalan reads the repository, shows the commands it will use and the limits it will apply, and asks `y/N`. Pass `--yes` to skip the question (you need it when there is no terminal). It then writes two owner files and, on Linux, turns host checks on for the installed service. It prints the restart command to run. Then it runs the repository's tests once on the code as it is committed, for at most ten minutes, and says if they pass. If they fail there, repair the tests, name another command or turn the check off. If the bridge keeps its own copy of the repository, `--dir` is optional.

A pass during setup covers the committed code only. A job that allows access to [only a few files](../getting-started.md#ask-for-a-change) can skip the check. Read the `Tests:` line in `dalan get REQUEST_ID` for each patch.

## What it detects

| The repository root has | Setup (runs with network, once per dependency change) | Test command |
|---|---|---|
| `uv.lock` | `uv sync --frozen` | `uv run --offline --frozen pytest -q` |
| `pyproject.toml` or `requirements*.txt`, no `uv.lock` | a virtual environment in `/cache/venv` with `pytest`, then `pip install -r requirements.txt` (and `requirements-dev.txt`, `-e .` when the project can be installed, and its extras and dependency groups named `test`, `tests`, `testing` or `dev`) | `/cache/venv/bin/python -m pytest -q` |
| `Cargo.toml` | `cargo fetch` (`--locked` with `Cargo.lock`) | `cargo test --offline` |
| `go.mod` | none; Dalan's Go preparer downloads modules | `go test ./...` |
| `pom.xml` | `mvn -B dependency:go-offline` | `mvn -B -o test` |
| `build.gradle` or `build.gradle.kts`, with `gradlew` | `./gradlew --no-daemon dependencies` | `./gradlew --no-daemon --offline test` |
| `Gemfile.lock` | `bundle install` | `bundle exec rake test` if the `Rakefile` has a test task, else `bundle exec rspec` if `spec/` exists |
| `*.sln` or `*.csproj` | `dotnet restore` | `dotnet test --no-restore` |
| `package.json` with a test script, and `package-lock.json` or `pnpm-lock.yaml` | none; the existing npm or pnpm preparer | `npm test` or `pnpm test` |
| `package.json` with a test script, no such lock file | `npm install --ignore-scripts` in `/cache/npm`, so versions are not pinned | `npm test`, with those packages linked into `node_modules` |
| `Makefile` with a `test:` target | none | `make test` |

A JavaScript repository whose test script calls `bun`, `deno`, `yarn` or `pnpm`, or that has workspaces, needs a lock file or a command of your own.

Some tools need more packages than the setup step fetched. For example, Maven's `dependency:go-offline` can miss test plugins. If such a check fails offline, give it a setup command that fetches what the test needs (see "A different command" below). You can run the tests once during setup.

The setup step lists its input files (manifests and lock files). If a job changes one of them, the check is refused, because the job could otherwise change what setup runs. The test command runs without network.

## A different command

```sh
dalan checks enable OWNER/REPO --check unit \
  --argv '["pytest","-q","tests/unit"]' \
  --setup '{"argv":["uv","sync","--frozen"],"inputs":["pyproject.toml","uv.lock"]}'
```

`--inputs a,b` replaces the setup input list. `--check ID` names the check (the default is `default`).

## Look and undo

```sh
dalan checks list
dalan checks disable OWNER/REPO [ID]
```

`disable` removes the allowlist pair and the check entry. Each write keeps a timestamped backup next to the file (`checks.json.bak-…`; the five newest are kept). Both files are owner-only (mode 0600).

## Files it writes

- `checks.json`: the check, with `argv`, an optional `setup` (`argv` and `inputs`), and a `host_budget` of 15 min CPU, 20 min wall time, 6 GiB memory, 512 processes, 2 GiB disk writes and 256 KiB output. Edit the file to change a limit.
- `host-check-allowlist.json`: the `(repo, check_id)` pair that permits the check to run.
- On Linux, a systemd drop-in for the bridge service (`20-dalan-checks.conf`, mode 0600) that sets `DALAN_HOST_CHECKS=1` and `DALAN_TOOL_PATH`, your current PATH reduced to safe directories, so the service finds tools such as `uv` and `cargo`. Dalan prints the restart command, or runs it when you pass `--yes`.

See [execution setup](../operations.md#execution-capability-and-check-evidence) for the sandbox and prerequisites, and run `dalan doctor` to check this computer.

When a job is back, see [reading and deciding a result](reading-results.md).
