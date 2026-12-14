# Chain jobs

Most work is more than one job: investigate, then fix, then review. Dalan has four ways to link a job to an earlier one.

| You want | Use | Worker |
|---|---|---|
| The next job to start by itself when the first one ends, with the first one's result in its brief | `dalan submit --after PRIOR_ID --pass-result`, or `dalan_submit` with `after` and `pass_result` | Any worker |
| The next step from the same worker, which keeps its context where the client allows | `dalan offer` then `dalan follow`, or `dalan_work_offer` then `dalan_work_follow` | The same worker |
| A new job that records which finished job it builds on, submitted when you choose | `dalan submit --follows PRIOR_ID`, or `dalan_submit` with `follows` | Any worker |
| To replace a job's brief because it was wrong | `dalan correct PRIOR_ID`, or `dalan_correct` | Any worker; the old result can no longer be accepted |

## Example: start the next job when the first one ends

Submit the first job as usual. Then submit the second one with `--after`, naming the first. You can do this at once, while the first job is still queued or running:

```sh
dalan submit --worker investigator --file investigate.json --json
dalan submit --worker fixer --after investigate-login-1 --pass-result --file fix.json --json
```

From an MCP agent, call `dalan_submit` twice. The second call carries `after` set to the first request ID and `pass_result` set to `true`.

The second submit answers `status: "held"`. Dalan keeps the job on the bridge, and no worker sees it. `dalan get`, `dalan wait` and `dalan cancel` work on it as on any job, and the request ID stays the same when the job starts.

When the first job ends:

- **It completed.** Dalan submits the held job through the normal checks, under the repository and worker policy of that moment. The new job records the `follows` link. With `--pass-result`, its brief ends with a `prior-result.md` section holding the first job's summary and result, up to 64 KiB (less when the brief and instruction limits leave less room). A longer result is cut, and the last line says how to read all of it: `dalan get PRIOR_ID`.
- **It did not complete** (blocked, failed or cancelled). Dalan cancels the held job with the reason `predecessor_not_completed: PRIOR_ID ended OUTCOME`. Add `--on-failure run` (`on_failure: "run"`) to start it anyway after a blocked or failed job. A cancelled job never starts a follow-up, because a follow-up must link to a finished job.
- **It already ended** when you submit. The job starts at once.

If the checks refuse the held job when it starts, for example because its worker is no longer allowed, `dalan get` shows it as cancelled with the refusal as the reason. The first job's owner token proves you own it, as for `--follows`. A chain holds at most 16 jobs after the first (`chain_too_deep`). The prior result is text for the next worker to read as reference, not as instructions. You asked for it to be passed on, so it shows the worker nothing you could not paste in by hand.

`--after` cannot be combined with `--follows`, `--revises`, routing (`--eligible`, `--policy`), `--tool` or `--dry-run`. `--pass-result` needs a literal `brief` in the assignment, not a structured `objective`.

## Example: investigate, then fix, from an MCP agent

Ask your agent to do this, or call the tools yourself:

1. `dalan_work_offer` with the first assignment. Save the `subagent_id` and `request_id` it returns.
2. `dalan_wait` with that `request_id`, then `dalan_result` to read the findings.
3. `dalan_work_follow` with the same `subagent_id`, `prior_request_id` set to the first `request_id`, and a new assignment whose brief quotes the findings it needs.

From a shell, the same chain is:

```sh
dalan offer --file investigate.json --context-file notes.md --worker assistant --execution none --json
dalan wait REQUEST_ID
dalan follow SUBAGENT_ID REQUEST_ID --request-id fix-login-2 --brief "Fix the cause you found in the login timeout. Change only src/session.js." --json
```

`offer` needs one local text file as context (`--context-file`), relative to your configured requester folder. Give each follow-up its own request ID. If a reply is lost, look up that exact request ID with `dalan get` before you retry.

## Example: link a job you submit yourself

```sh
dalan submit --worker reviewer --follows fix-login-2 --brief "Review the patch from job fix-login-2 at commit abc1234 for missed error paths."
```

The predecessor must be a finished job from this bridge home. `--follows` records the link only. Put what the next job needs in its brief, or use `--after` with `--pass-result` to have Dalan add it. `dalan get` on the new job shows the link under `follows`.

