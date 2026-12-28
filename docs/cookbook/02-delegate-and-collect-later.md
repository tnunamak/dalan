# Delegate, keep working, and collect the result later

Use this when the job can run in the background while you continue your own work, and you will pick the result up when it lands.

## With the `dalan` command

Submit without waiting:

```sh
dalan submit --worker WORKER --execution none --consumer owner-digest --brief "Summarize the tradeoffs of a message queue versus a work queue." --json
```

If the answer is `clarify` (exit 3) or `reject` (exit 2), nothing was queued; fix it and send again. A `defer` answer does queue the job, unless you added `--refuse-defer`. Keep your `request_id`. Come back whenever you like:

```sh
dalan inbox
dalan get REQUEST_ID --consumer owner-digest --json
```

`dalan inbox` lists what needs you: finished results you have not read, open questions, undecided results and bridge-cancelled jobs, by default for the last 72 hours. Outside an agent session, `dalan inbox --all` lists every producer's jobs on this bridge home. `dalan get` on a finished job prints the report and, with `--consumer owner-digest`, marks it read.

### Wait for one job, or wait for room to refill

- **One job:** `dalan wait REQUEST_ID` blocks until the job stops, needs attention, or times out. See [the first recipe](01-delegate-and-wait.md) for exit codes.
- **Room to refill:** `dalan wait --drained` normally exits at zero claimed jobs and **at most one queued job** for the producer, when refilling is allowed. Check `in_flight.queued` and `in_flight.claimed` in the JSON. If one job is queued already when the wait starts, it waits for a job to finish rather than immediately exiting to refill.

For zero queued and zero claimed jobs, use both limits:

```sh
dalan wait --drained --producer-thread PRODUCER_ID --max-claimed 0 --max-queued 0
```

Use the producer ID that submitted the jobs. Inside the same Claude Code or Codex session, omit `--producer-thread` to use that session's ID. This looks at the producer's readable jobs, not a snapshot of your batch. If the JSON lists IDs under `unknown`, check them separately; zero in flight does not mean those jobs finished.

The command prints one JSON line. Exit 0 (`drained`) means the selected limits were met. Exit 3 (`attention`) means a new blocker or question; 5 (`worker_break`) and 6 (`paused`) do not mean the queue is empty. By default `dalan wait` gives up after 300 seconds, `dalan wait --drained` after 1,740, and `dalan_wait` after 120; exit 124 (or `status: "timeout"`) means the job is still open, so wait again. An existing pause, break, or throttle hold can delay the refill signal.

For an exact batch, keep its request IDs and check each with `dalan get REQUEST_ID --consumer owner-digest --json` or wait on each ID. A terminal job may be cancelled or have a blocked or failed report. Review the outcome and patch before recording a decision, even when nothing is queued or claimed.

If you lose the request ID, `dalan recent-jobs` finds recent jobs you submitted from this bridge home — 15 by default, up to 50 with `--limit N`.

## With MCP tools (`dalan mcp`)

- `dalan_submit` queues the job and returns — a `clarify` or `reject` verdict queues nothing; do not wait in the same turn.
- Later, `dalan_wait` and `dalan_result` with the `request_id`, or `dalan_jobs` to find the job again if you lost the ID.

The continuing-work tools are built for this pattern ([docs/local-agent-requester.md](../local-agent-requester.md)):

- `dalan_work_offer` submits and returns durable work IDs (`subagent_id` and `request_id`) immediately, without waiting.
- `dalan_work_recover` with both IDs reads the job back after your session ended; with only `subagent_id` it lists the jobs on the handle.

The two `dalan_work` tools are not in [the short list](../local-agent-mcp.md#the-short-list): to call them directly, set `DALAN_TOOLS=full` in the environment of `dalan mcp`.

## What you see

The submit prints one request ID and nothing else happens on your screen. When you check later, `inbox` lists the finished job under `finished_unread`, and `get` prints its state and report. `wait --drained` prints one JSON line naming the stop state.