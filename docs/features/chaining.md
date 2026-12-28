# Chain jobs

Most work is more than one job: investigate, then fix, then review. Dalan has four ways to link a job to an earlier one.

| You want | Use | Worker |
|---|---|---|
| The next job to start by itself when the first one ends, with the first one's result in its brief | `dalan submit --after PRIOR_ID --pass-result`, or `dalan_submit` with `after` and `pass_result` (the short tool list has no `pass_result`, so this needs `DALAN_TOOLS=full`) | Any worker |
| The next step from the same worker, which keeps its context where the client allows | `dalan offer` then `dalan follow`, or `dalan_work_offer` then `dalan_work_follow` | The same worker |
| A new job that records which finished job, or job cancelled after it started, it builds on, submitted when you choose | `dalan submit --follows PRIOR_ID`, or `dalan_submit` with `follows` | Any worker |
| To replace a job's brief because it was wrong | `dalan correct PRIOR_ID`, or `dalan_correct` | Any worker; the old result can no longer be accepted |

`dalan_work_offer`, `dalan_work_follow` and `dalan_correct` are not in [the short list](../local-agent-mcp.md#the-short-list) of `dalan mcp`: an agent needs `DALAN_TOOLS=full` in its settings to see them.

## Example: start the next job when the first one ends

Submit the first job as usual. Then submit the second one with `--after`, naming the first. You can do this at once, while the first job is still queued or running:

```sh
dalan submit --worker investigator --consumer owner-digest --file investigate.json --json
dalan submit --worker fixer --consumer owner-digest --after investigate-login-1 --pass-result --file fix.json --json
```

From an MCP agent, call `dalan_submit` twice. The second call carries `after` set to the first request ID and `pass_result` set to `true`. The short tool list has no `pass_result`, so this needs `DALAN_TOOLS=full` in the `dalan mcp` entry.

The second submit answers `status: "held"`. Dalan keeps the job on the bridge, and no worker sees it. `dalan get`, `dalan wait` and `dalan cancel` work on it as on any job, and the request ID stays the same when the job starts.

When the first job ends:

- **It completed.** Dalan tries to start the held job through the normal checks, under the repository and worker policy of that moment; if the checks say wait, it stays held and Dalan tries again, and if they refuse it for good it is cancelled with `release_refused: …`. The new job records the `follows` link. With `--pass-result`, its brief ends with a `prior-result.md` section holding the first job's summary and result, up to 64 KiB (less when the brief and instruction limits leave less room). A longer result is cut, and the last line says how to read all of it: `dalan get PRIOR_ID`.
- **It did not complete** (blocked, failed or cancelled). Dalan cancels the held job with the reason `predecessor_not_completed: PRIOR_ID ended OUTCOME`. Add `--on-failure run` (`on_failure: "run"`) to start it anyway after a blocked or failed job. A cancelled job never starts a follow-up, because a follow-up must link to a finished job.
- **It already ended** when you submit. The same rules apply at once: after a completed job the new one starts, otherwise it does not.

If the checks refuse the held job when it starts, for example because its worker is no longer allowed, `dalan get` shows it as cancelled with the refusal as the reason. The first job's owner token proves you own it, as for `--follows`. A chain holds at most 16 jobs after the first (`chain_too_deep`). The prior result is text for the next worker to read as reference, not as instructions. You asked for it to be passed on, so it shows the worker nothing you could not paste in by hand.

`--after` cannot be combined with `--follows`, `--revises`, routing (`--eligible`, `--policy`), `--tool` or `--dry-run`. `--pass-result` needs a literal `brief` in the assignment, not a structured `objective`.

## Read the exact report before you follow

Using ordinary MCP tools, call `dalan_wait` with the saved `request_id` if the job is still open. Then call `dalan_result` with that same ID. For example, its arguments are:

```json
{"request_id":"investigate-login-1"}
```

Check that the returned `request_id` matches, `status` is `finished`, and `report.outcome` is `completed`. Read `report.result` and decide if it is useful for the next step. A completed review or read-only job can give you findings to build on; it does not show that a change was made. If the result is truncated, recover the exact report before using it.

For a blocker, question, cancellation, `blocked` or `failed` report, or an unknown state or outcome, stop the chain. Read the original job and surface what needs a decision. A wait timeout means the job can still be open; check the same ID before waiting again. None of these states is a reason to submit the work again.

## Investigate, then fix, on the same handle

1. Use `dalan_work_offer` for the investigation. Save the returned `subagent_id` and `request_id`.
2. Check the investigation's exact report as above. If it gives you a fix worth making and that fix is authorized, prepare a fresh assignment. Include only the findings the new job may use. If it needs repository files, set the exact repository and full accessible commit in its inputs.
3. Use `dalan_work_follow` with the original `subagent_id`, the first ID as `prior_request_id`, and the new `assignment`.

From a shell, the same steps use an assignment file for each job:

```sh
dalan offer --file investigate.json --context-file notes.md --worker assistant --execution none --json
```

`offer` needs one local text file as context (`--context-file`), relative to your configured requester folder. Give each follow-up its own request ID. If a reply is lost, look up that exact request ID with `dalan get` before you retry.

## Example: link a job you submit yourself

```sh
dalan follow SUBAGENT_ID FIRST_REQUEST_ID --file fix-job.json --json
```

The predecessor must be a finished job, or one cancelled after it started, from this bridge home; a job cancelled before it started cannot be used. A cancelled job has no result to add, and cancelling does not prove that its worker has stopped: check what it left before the next job changes the same files. A job that its worker refused cannot be continued this way. When the new job has a plain-text brief and there is room, Dalan adds the first job's summary and result to it (up to 64 KiB), marked as reference. Otherwise only the link is recorded, so put what the next job needs in its brief. `dalan get` on the new job shows the link under `follows`.



## Settlement capacity by worker relationship

The bridge's owner limits live in the service home's limits.json. The
settlement_capacity setting is a ceiling in weighted units, not a count of
worker slots. An ordinary job uses three units: one for the job and two
reserved for later settlement steps.

The optional settlement_relationship_capacity sets the ceiling for any one
relationship, across ordinary admissions and batch reservations. It must be
an integer of at least three and at most settlement_capacity minus three.
An invalid setting is refused as invalid_settlement_relationship_capacity.
With multiple enrolled relationships and no explicit ceiling, the default
leaves three units outside any one relationship's ceiling. With one enrolled
relationship or none, omitting the key keeps the full tenant ceiling.
Capacity below six cannot fit one job for each of two relationships.

This is a ceiling, not reserved capacity for every relationship. Other work
may still fill the tenant. A new cap or enrollment limits new intake without
moving or cancelling existing obligations. A batch that cannot fit is refused
as settlement_capacity_full without reserving part of it.
