# Chain two tasks: the second uses the first one's result

Use this when the next job depends on the first job's findings. Keep the original `request_id` and run these commands in the same bridge home.

## Read the exact report first

If the first job is open, `dalan wait FIRST_REQUEST_ID` can wait for an update. A finished wait is not a successful report. Run this read-only check with `jq` installed, replacing the example ID with the exact ID you saved:

```sh
first_id=investigate-login-1
if job=$(dalan get "$first_id" --peek --json); then
  printf '%s\n' "$job" | jq -r --arg id "$first_id" '
    if .request_id != $id then
      "Stop: the result did not match the saved request ID."
    elif .status != "finished" or .report.outcome != "completed" then
      "Stop: job \(.status // "unknown"), report \(.report.outcome // "missing")."
    else
      (if .review == true or .assignment.execution_scope == "read-only" then
        "Review or read-only findings. No change is implied."
      else
        "Completed report. Nothing is accepted or applied by this check."
      end),
      (.report.result // "No result text. Stop and inspect the exact report.")
    end'
else
  printf '%s\n' 'Stop: the exact request could not be read.'
fi
```

For a blocker, cancellation, failed report, missing or unknown outcome, or unanswered question, leave the chain at this read-only step and show what needs attention. For a timeout, inspect or wait on the same job. If the first job only reviewed work, use its findings only after review; a new implementation job needs its own approval and scope.

## Link a separately authorized second job

Give `second-job.json` a fresh, stable `request_id` and include only the context the next worker is authorized to use. If it needs bytes:

- **Repository files:** put an exact, usable input such as `{"github_repo":"OWNER/REPO","base_sha":"FULL_ACCESSIBLE_COMMIT_SHA"}` in `inputs`. A branch, short SHA in prose, private checkout, or unapplied patch is not that input.
- **An artifact:** identify the sealed artifact by its original request ID, artifact ID, and recorded SHA-256, and verify that the next worker already has an approved way to read those exact bytes. If it cannot, stop at the report and resolve access with the owner. Do not treat the reference itself as a share.

Only once the result is useful, the needed input is available, and the follow-up is authorized, submit the new job. This example is a read-only follow-up; `second-job.json` declares `"execution_scope": "read-only"`:

```sh
dalan submit --worker WORKER --execution none --deliver none --follows "$first_id" --file second-job.json --json
```

`--follows` requires a finished predecessor from this bridge home and cannot be combined with `--eligible`, `--policy`, or `--revises`. The link records the history; it does not copy a result, widen permissions, record acceptance, or apply changes.

If the second submit's reply is lost, read its own saved ID with `dalan get SECOND_REQUEST_ID --peek --json` in the same home before considering a retry. If that ID already exists, use it. If you still cannot establish whether it was queued, stop rather than sending again under either the same or a new ID.

In a local MCP client, use `dalan_result` to read the first report. In the next `dalan_submit` call, pass the first ID in the top-level `follows` field and use a fresh `assignment.request_id`. Copy only the approved details the next worker needs into `assignment.brief`.

## Correcting instead of continuing: `--revises`

When the second job replaces a wrong result rather than building on it, use a correction:

```sh
dalan correct FIRST_REQUEST_ID --file second-job.json
```

`dalan correct` runs `dalan submit --revises FIRST_REQUEST_ID`. It cancels nothing: a worker still on the first job is told, and the first job's result can no longer be accepted or applied.

## Keeping the same subagent handle

The continuing-work route keeps one named subagent across jobs ([requester guide](../local-agent-requester.md)):

- `dalan follow SUBAGENT_ID PRIOR_REQUEST_ID --file second-job.json --json` (CLI) or `dalan_work_follow` (MCP) starts the next request on the same handle. Use the saved IDs from the earlier offer and a distinct request ID for the follow-up. Check the earlier report first.
- `dalan correct-active SUBAGENT_ID PRIOR_REQUEST_ID ...` / `dalan_work_correct` replaces active work: the bridge revokes the earlier grant when it queues the correction.

`dalan get` on the new job shows `follows`. Check the new job's own report before deciding whether it was useful.
