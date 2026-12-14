# Chain jobs

Most work is more than one job: investigate, then fix, then review. Dalan gives you two ways to link a job to an earlier one.

| You want | Use | Worker |
|---|---|---|
| The next step from the same worker, which keeps its context where the client allows | `dalan offer` then `dalan follow`, or `dalan_work_offer` then `dalan_work_follow` | The same worker |
| A new job that records which finished job it builds on | `dalan submit --follows PRIOR_ID`, or `dalan_submit` with `follows` | Any eligible worker |
| To replace a job's brief because it was wrong | `dalan correct PRIOR_ID`, or `dalan_correct` | Any eligible worker; the old result can no longer be accepted |

`--follows` records history. It does not copy the report, give the next worker access to a file or artifact, accept a result, or apply a patch. Dalan does not start the next job when the first finishes.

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

Use the [read-only shell check](../cookbook/05-chain-two-tasks.md#read-the-exact-report-first) with the ID that offer returns. After reviewing the result and approving the next scope, run:

```sh
dalan follow SUBAGENT_ID FIRST_REQUEST_ID --file fix-job.json --json
```

`offer` needs a local text file as context, relative to your configured requester folder. The follow-up file has its own `request_id` and explicitly states its `execution_scope`; use `implementation` only for an authorized change. The inline `follow --brief` form is for a read-only answer.

## Link a new job without reusing the handle

Use `dalan submit --follows FIRST_REQUEST_ID` or ordinary `dalan_submit` with `follows` set to the saved first ID. The predecessor must be finished and owned by this bridge home. Give the new assignment a separate ID. If it needs exact bytes, pin an accessible commit or an independently authorized artifact reference as shown in the [cookbook](../cookbook/05-chain-two-tasks.md).

If a submit, offer, or follow reply is lost, check the exact ID of **that attempt** in the same bridge home with `dalan get ID --peek --json` or `dalan_result`. An unclear read or missing receipt does not prove that nothing was queued. Do not automatically retry or invent a replacement ID.

