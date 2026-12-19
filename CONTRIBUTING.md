# Contributing

Issues and pull requests are welcome. The maintainer sets the roadmap and decides which changes to accept. Discuss large changes before starting work.

## Tests

The full suite runs on Linux and needs GNU coreutils `timeout` and `nice` on PATH. On macOS, install coreutils and add its `gnubin` directory to PATH so `timeout` resolves. The full suite also starts `bubblewrap` sandboxes, so it needs a Linux host where `bwrap` can create user namespaces; a nested container or macOS cannot run those segments. `npm run test:sandbox` runs the subset that works inside such a confined environment; it is not evidence for the full suite. See [execution and evidence](docs/operations.md#execution-capability-and-check-evidence).

Use Node.js 24 or newer. From the repository root, run:

```sh
npm ci --ignore-scripts
DALAN_HOST_CHECKS=0 npm test
```

`DALAN_HOST_CHECKS=0` turns host checks off by default; tests that exercise host checks may still turn them on.

Install `strace` on Linux for affected testing. Use `npm test -- --full` to run every segment serially. See [pull request feedback](docs/test-suite-isolation.md#pull-request-feedback) for how the runner chooses and checks affected segments.

For concurrent runs, use a separate Git worktree and a separate short `TMPDIR` for each run (for example `/tmp/s-a-$$` and `/tmp/s-b-$$`). The temporary directory must exist before the run starts. Unix socket paths must fit within 107 bytes. Each test owns its temporary homes, databases, listeners, and host-check systemd units; installed dependencies and the toolchain may be shared read-only. Host-check resource ceilings apply per check, so concurrent runs add their resource use together.

When running the installed Gozar journey on its own, point `TMPDIR` at a short, existing, writable directory on disk, especially if the isolated `HOME` is deeply nested. The journey creates and removes its own fixture directory under that temporary root.

New HTTP fixtures should bind port `0` and read the listening port. A fixture that must write its URL before starting a child should use `reservedPort({ start })` from `src/test-support/port.mjs` and report an actual bind failure with `error.code = 'EADDRINUSE'`; the helper then retries setup on another port. Calling `reservedPort()` without a startup callback only supplies a candidate, which can be taken before the listener binds. Tests that deliberately exercise a named or occupied port must retain that behavior rather than silently changing ports.

Some upgrade tests also run against the source of releases from before Dalan was public. Maintainers keep those archives outside the repository and set `DALAN_PREPUBLIC_FIXTURES` to their directory; without it, those tests skip with the reason "pre-public release fixtures not present".

## Changes

Keep each pull request to one change. For a bug fix, add a failing test first, then fix the bug. Run the tests and state in the pull request which passed, failed, or could not run.

Add reviewed pull requests to the merge queue. GitHub runs the required checks on the combined changes in each merge group against the latest target branch before merging.

Do not include secrets or real hosts in fixtures, logs, issues, or pull requests. Use example.com and RFC 5737 documentation addresses such as 192.0.2.1, 198.51.100.1, and 203.0.113.1.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

### Preparing a release in GitHub

Run **Release** on `main` with a stable version (no `v`) and the full release
candidate commit SHA. The workflow prepares one release branch and opens one PR.
Review its changelog and complete the release crosswalk and evidence from real
observations. Merge the PR yourself, then run **Release** again with the same
inputs. That run checks the merged release and tags its exact merge commit.
The existing **Publish** workflow tests and publishes the tag; a tag does not
by itself mean npm publication succeeded. It is safe to resume after an
interruption: check the workflow summary for the PR, merge commit, and tag.

For one-time setup, install a dedicated GitHub App on this repository with
Contents and Pull requests write permissions. Set `RELEASE_APP_ID` and
`RELEASE_APP_PRIVATE_KEY` in the protected `release` Actions environment.
Keep normal main-branch review protections and don't give the App a bypass.
The App token is necessary because a tag pushed with `GITHUB_TOKEN` would not
start the existing Publish workflow.
