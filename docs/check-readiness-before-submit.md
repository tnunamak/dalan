# Host check readiness before submit

To see it without sending a job, add `--dry-run --json` to the `dalan submit` command you would send; nothing is stored. It can report `check_readiness.host_check_observation` for its exact repository, base commit and repository-wide scope. Look under `checks` for the registered check ID or the job's `named/1` through `named/8` selectors. The list stops at 64 checks, so a check past the first 64 is left out.

| Status | What was observed |
| --- | --- |
| `prerequisites_observed` | The check is registered and current host policy permits it. Its declared static prerequisites were observed. |
| `host_unavailable` | A worker or none execution mode does not run the check on the bridge host. This does not describe what the worker can run independently. |
| `prerequisite_absent` | A required binary, lockfile, or supported runtime prerequisite was observed to be absent or insufficient. |
| `not_observed` | No reliable readiness observation was made, for example because scope or host policy prevented it, the checkout was newly prepared, a path was not a pinned regular file, or the check declares setup or a readiness command that was not run. |

This result always has `test_result: "not_run"`. It does not approve a check, execute setup, lend tools, change a submission's refusal, or predict a passing test. Recheck after any change to the pin, scope, host, or check definition.

See [setup reference](setup-reference.md) for the bridge's execution modes and existing host-check controls.
