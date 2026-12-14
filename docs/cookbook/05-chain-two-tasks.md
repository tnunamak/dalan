# Chain two tasks: the second uses the first one's result

Use this when the next job depends on what the previous job found: a survey before a change, a diagnosis before a fix. Dalan starts the second job when the first ends and hands it the first one's result.

## Chain them with `--after` and `--pass-result`

Submit the first job ([the first recipe](01-delegate-and-wait.md)), then submit the second at once, naming the first:

```sh
dalan submit --worker WORKER --execution none --deliver none --file first-job.json --json
dalan submit --worker WORKER --execution none --deliver none --after FIRST_REQUEST_ID --pass-result --file second-job.json --json
```

From an MCP agent, call `dalan_submit` for the first job, then again for the second with `after` set to the first request ID and `pass_result` set to `true`.

The second submit answers `status: "held"`. No worker sees the job yet. Then wait for the chain to run:

```sh
dalan wait SECOND_REQUEST_ID
dalan get SECOND_REQUEST_ID --json
```

`dalan wait` on the held job keeps waiting through the release and returns when the second job finishes.

What happens when the first job ends:

- **Completed:** the second job is submitted through the normal checks and records `follows` the first job. With `--pass-result`, its brief ends with a `prior-result.md` section: the first job's summary and result, up to 64 KiB, cut with a marker line that names `dalan get FIRST_REQUEST_ID` when it is longer.
- **Blocked, failed or cancelled:** the second job is cancelled with `predecessor_not_completed: FIRST_REQUEST_ID ended OUTCOME`. Add `--on-failure run` to run it anyway after a blocked or failed job.
- **Already ended when you submit:** the second job starts at once.

`dalan cancel SECOND_REQUEST_ID` cancels a held job. Rules: the second job must be a new request ID, the first job must come from this bridge home, a chain holds at most 16 jobs after the first, and `--after` cannot be combined with `--follows`, `--revises`, routing, `--tool` or `--dry-run`. `--pass-result` needs a literal `brief` in the assignment.

## Only record the link: `--follows`

When you want to submit the second job yourself after reading the first report, use `--follows` with a finished predecessor:

```sh
dalan get FIRST_REQUEST_ID --json
dalan submit --worker WORKER --execution none --deliver none --follows FIRST_REQUEST_ID --file second-job.json --json
```

`--follows` refuses a predecessor that is not finished. It records the link and copies nothing: put what the second job needs into its brief yourself. It cannot be combined with routing (`--eligible`, `--policy`) or with `--revises`.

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

`submit --after` prints one request ID and `status: "held"` (or `queued` when the first job had ended). `get` on the held job shows `after`, the first job's ID. After release, `get` shows `follows` and the normal job state. `dalan correct` prints the new request ID, and `dalan get FIRST_REQUEST_ID` then shows its result as no longer acceptable.
