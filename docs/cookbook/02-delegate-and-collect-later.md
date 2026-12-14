# Delegate, keep working, and collect the result later

Use this when the job can run in the background while you continue your own work, and you will pick the result up when it lands.

## With the `dalan` command

Submit without waiting:

```sh
dalan submit --worker WORKER --execution none --deliver none --brief "Summarize the tradeoffs of a message queue versus a work queue." --json
```

Keep your `request_id`. Come back whenever you like:

```sh
dalan inbox
dalan get REQUEST_ID --json
```

`dalan inbox` lists what needs you: finished results you have not read, open questions, undecided results and bridge-cancelled jobs, by default for the last 72 hours. Outside an agent session, `dalan inbox --all` lists every producer's jobs on this bridge home. `dalan get` on a finished job prints the report and marks it read.

Two ways to be told instead of checking:

- `dalan wait REQUEST_ID` blocks until the job stops (see [the first recipe](01-delegate-and-wait.md) for exit codes).
- `dalan wait --drained` waits until all of one producer's jobs have settled. It prints one JSON line and exits 0 (`drained`), 3 (`attention`: a new blocker or question), 5 (`worker_break`), 6 (`paused`), 124 (timeout) and so on. Pass `--producer-thread ID` outside an agent session; inside a Claude Code or Codex session the producer comes from the session.

If you lose the request ID, `dalan recent-jobs` finds recent jobs you submitted from this bridge home.

## With MCP tools (`dalan mcp`)

- `dalan_submit` queues the job and returns; do not wait in the same turn.
- Later, `dalan_wait` and `dalan_result` with the `request_id`, or `dalan_jobs` to find the job again if you lost the ID.

The continuing-work tools are built for this pattern ([docs/local-agent-requester.md](../local-agent-requester.md)):

- `dalan_work_offer` submits and returns durable work IDs (`subagent_id` and `request_id`) immediately, without waiting.
- `dalan_work_recover` with both IDs reads the job back after your session ended; with only `subagent_id` it lists the jobs on the handle.

## What you see

The submit prints one request ID and nothing else happens on your screen. When you check later, `inbox` lists the finished job under `finished_unread`, and `get` prints its state and report. `wait --drained` prints one JSON line naming the stop state.