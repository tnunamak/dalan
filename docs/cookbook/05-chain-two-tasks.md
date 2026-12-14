# Chain two tasks: the second uses the first one's result

Use this when the next job depends on what the previous job found — a survey before a change, a diagnosis before a fix.

## Link the jobs with `--follows`

Finish the first job and read its report ([the first recipe](01-delegate-and-wait.md)):

```sh
dalan wait FIRST_REQUEST_ID
dalan get FIRST_REQUEST_ID --json
```

Submit the second job with `--follows`, naming the finished predecessor:

```sh
dalan submit --worker WORKER --execution none --deliver none --follows FIRST_REQUEST_ID --file second-job.json --json
```

Rules, from the command's own checks:

- The predecessor must be finished; `--follows` refuses anything else.
- The predecessor's result is **not copied** into the new job. Put what the second job needs into its brief or assignment yourself — paste or summarize the relevant part of `report.result`.
- `--follows` cannot be combined with routing (`--eligible`, `--policy`) or with `--revises`.

The link records that the second job continues the first. Give `second-job.json` a fresh `request_id`. Use the ID returned by this second submission to ask the worker to claim it, wait and read the result.

In local MCP, use `dalan_result` for the first report and `dalan_submit` for the new job. Put the first ID in the top-level `follows` and use a fresh `assignment.request_id`. Include only the approved details the worker needs in the new brief; Dalan does not copy the earlier report.

## Correcting instead of continuing: `--revises`

When the second job replaces a wrong result rather than building on it, use a correction:

```sh
dalan correct FIRST_REQUEST_ID --file second-job.json
```

`dalan correct` runs `dalan submit --revises FIRST_REQUEST_ID`. It cancels nothing: a worker still on the first job is told, and the first job's result can no longer be accepted or applied.

## Keeping the same subagent handle

The continuing-work route keeps one named subagent across jobs ([docs/local-agent-requester.md](../local-agent-requester.md)):

- `dalan follow SUBAGENT_ID PRIOR_REQUEST_ID --file second-job.json --json` (CLI) or `dalan_work_follow` (MCP) offers a new request on the same handle after an identified predecessor. Use the subagent and request IDs the earlier offer printed, and a distinct request ID for the follow-up.
- `dalan correct-active SUBAGENT_ID PRIOR_REQUEST_ID ...` / `dalan_work_correct` replaces active work: the bridge revokes the earlier grant when it queues the correction.

## What you see

`submit --follows` prints one new request ID. `get` on either job shows its own state; the lifecycle record shows the second job as following the first. `dalan correct` prints the new request ID, and `dalan get FIRST_REQUEST_ID` then shows its result as no longer acceptable.