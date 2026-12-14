# Chain two tasks: the second uses the first one's result

Use this when the next job depends on what the previous job found — a survey before a change, a diagnosis before a fix.

## Link the jobs with `--follows`

Finish the first job and read its report ([the first recipe](01-delegate-and-wait.md)). Replace `FIRST_REQUEST_ID` in both commands with the first job’s ID:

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

The link records that the second job continues the first, so the history and metrics show the pair. Give `second-job.json` a fresh `request_id`. Save the ID returned by this submit, then prompt the worker, wait, and read the result using that second ID.

In a local MCP client, use `dalan_result` to read the first report. In the next `dalan_submit` call, pass the first ID in the top-level `follows` field and use a fresh `assignment.request_id`. Copy only the approved details the next worker needs into `assignment.brief`.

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