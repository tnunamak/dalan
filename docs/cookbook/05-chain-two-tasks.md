# Chain two tasks: the second uses the first one's result

Use this when the next job depends on what the previous job found: a survey before a change, a diagnosis before a fix. Dalan tries to start the second job when the first ends and hands it the first one's result.

## Chain them with `--after` and `--pass-result`

Submit the first job ([the first recipe](01-delegate-and-wait.md)), then submit the second at once, naming the first:

```sh
dalan submit --worker WORKER --execution none --consumer owner-digest --file first-job.json --json
dalan submit --worker WORKER --execution none --consumer owner-digest --after FIRST_REQUEST_ID --pass-result --file second-job.json --json
```

From an MCP agent, call `dalan_submit` for the first job, then again for the second with `after` set to the first request ID and `pass_result` set to `true`. The short tool list has no `pass_result`, so this needs `DALAN_TOOLS=full` in the `dalan mcp` entry.

While the first job is still open, the second submit answers `status: "held"`. No worker sees the job yet. Then wait for the chain to run:

```sh
dalan wait SECOND_REQUEST_ID
dalan get SECOND_REQUEST_ID --json
```

`dalan wait` on the held job keeps waiting through the release and returns at the second job's next stop: finished, a question or blocker (exit 3), cancelled (4) or a worker's break (5). It stops waiting after 300 seconds unless you give `--timeout SECONDS`; the jobs go on, so run it again.

What happens when the first job ends:

- **Completed:** Dalan tries to start the second job through the normal checks; if the checks say wait, it stays held and Dalan tries again, and if they refuse it for good it is cancelled with `release_refused: …`. When it starts, it records `follows` the first job. With `--pass-result`, its brief ends with a `prior-result.md` section: the first job's summary and result, only as much as fits in the space your second text leaves (at most 64 KiB), cut with a marker line that names `dalan get FIRST_REQUEST_ID` when it is longer.
- **Blocked, failed or cancelled:** the second job is cancelled with `predecessor_not_completed: FIRST_REQUEST_ID ended OUTCOME`. Add `--on-failure run` to run it anyway after a blocked or failed job.
- **Already ended when you submit:** the same rules apply at once: the second job is submitted now, or cancelled.

`dalan cancel SECOND_REQUEST_ID` cancels a held job. Rules: the second job must be a new request ID, the first job must come from this bridge home, a chain holds at most 16 jobs after the first, and `--after` cannot be combined with `--follows`, `--revises`, routing, `--tool` or `--dry-run`. `--pass-result` needs a literal `brief` in the assignment.

## Submit the second job yourself: `--follows`

When you want to submit the second job yourself after reading the first report, use `--follows` with a finished predecessor, or one cancelled after it started; a job cancelled before it started cannot be used:

```sh
dalan get FIRST_REQUEST_ID --json
dalan submit --worker WORKER --execution none --consumer owner-digest --follows FIRST_REQUEST_ID --file second-job.json --json
```

`--follows` refuses a predecessor that has not ended, and one that its worker refused. When the second job has a plain-text brief and there is room, Dalan adds the first job's summary and result to it (up to 64 KiB). Otherwise only the link is recorded, so put what the second job needs into its brief yourself. It cannot be combined with routing (`--eligible`, `--policy`) or with `--revises`.

## Chain by hand: read the exact report first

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
dalan submit --worker WORKER --execution none --consumer owner-digest --follows "$first_id" --file second-job.json --json
```

`--follows` requires a finished predecessor, or one cancelled after it started, from this bridge home and cannot be combined with `--eligible`, `--policy`, or `--revises`. The link records the history. The first result is added to a plain-text brief when there is room; the link does not widen permissions, record acceptance, or apply changes.

If the second submit's reply is lost, read its own saved ID with `dalan get SECOND_REQUEST_ID --peek --json` in the same home before considering a retry. If that ID already exists, use it. If you still cannot establish whether it was queued, stop rather than sending again under either the same or a new ID.

In a local MCP client, use `dalan_result` to read the first report. In the next `dalan_submit` call, pass the first ID in the top-level `follows` field and use a fresh `assignment.request_id` (full list; on the short list use top-level `brief`/`repo`). Dalan adds the first result to a plain-text brief when there is room, so say in `assignment.brief` which part of it you approved. If the next worker must not see the first result, submit without `follows`.

## Correcting instead of continuing: `--revises`

When the second job replaces a wrong result rather than building on it, use a correction:

```sh
dalan correct FIRST_REQUEST_ID --file second-job.json
```

`dalan correct` runs `dalan submit --revises FIRST_REQUEST_ID`. It cancels nothing: a worker still on the first job is told, and the first job's result can no longer be accepted or applied. A first job that already ended with a patch cannot be corrected this way: decide that patch instead.

## Keeping the same subagent handle

The continuing-work route keeps one named subagent across jobs ([requester guide](../local-agent-requester.md)):

- `dalan follow SUBAGENT_ID PRIOR_REQUEST_ID --file second-job.json --json` (CLI) or `dalan_work_follow` (MCP) starts the next request on the same handle. Use the saved IDs from the earlier offer and a distinct request ID for the follow-up. Check the earlier report first.
- `dalan correct-active SUBAGENT_ID PRIOR_REQUEST_ID ...` / `dalan_work_correct` replaces active work: the bridge revokes the earlier grant when it queues the correction.

`dalan get` on the new job shows `follows`. Check the new job's own report before deciding whether it was useful.

## What you see

`submit --after` prints one request ID and `status: "held"` (or `queued` when the first job had already completed). `get` on the held job shows `after`, the first job's ID. After release, `get` shows `follows` and the normal job state. `dalan correct` prints the new request ID, and `dalan get FIRST_REQUEST_ID` then shows its result as no longer acceptable.
