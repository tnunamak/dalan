# Delegate a task and wait for the result

Use this when you want one bounded job done and you will stay to read its answer before moving on.

## With the `dalan` command

Queue the job:

```sh
dalan submit --worker WORKER --execution none --consumer owner-digest --brief "Explain what a database index does. Do not read files, run commands or call external services." --json
```

`submit` prints the `request_id` (with `--json`) and queues the job. If the answer is `clarify` (exit 3) or `reject` (exit 2), nothing was queued; fix it and send again. A `defer` answer does queue the job, unless you added `--refuse-defer`. Queuing does not start the worker. If your worker is a hosted agent that acts only when messaged, tell it in its own chat:

> Use Dalan to claim job REQUEST_ID, follow its brief, report progress, and finish with your answer. Do not expand its permissions.

Wait for the job, then read the report:

```sh
dalan wait REQUEST_ID --timeout 3600
dalan get REQUEST_ID --consumer owner-digest --json
```

`dalan wait` exits 0 when the job finishes, 3 on a question or blocker (see [answer a worker's question](03-answer-a-worker-question.md)), 4 when cancelled, 5 when the worker is on a usage break, and 1 on an error. By default `dalan wait` gives up after 300 seconds, `dalan wait --drained` after 1,740, and `dalan_wait` after 120; exit 124 (or `status: "timeout"`) means the job is still open, so wait again. After any nonzero exit, inspect the job with `dalan get` before continuing; do not submit again only because a wait timed out. The answer is in `report.result`; `report.outcome` is `completed`, `blocked`, `failed` or `refused_by_provider` (the worker's provider refused the job).

Read the report, then record your decision:

```sh
dalan decide REQUEST_ID accepted
```

`WORD` is one of `accepted`, `applied`, `useful_no_change`, `useful_negative`, `not_useful`. `dalan accept` and `dalan reject` are shorthand for two of them.

## With MCP tools (`dalan mcp`)

An agent registered with `dalan mcp` (see [docs/local-agent-mcp.md](../local-agent-mcp.md)) does the same as tool calls:

1. `dalan_submit` with `brief` (and `repo` if the job is about one) — on the short list these are top-level fields, not an `assignment`. The reply carries the `request_id` and the bridge verdict; a `clarify` or `reject` verdict comes back as an error result with its reasons.
2. `dalan_wait` with `request_id` (`timeout_seconds` is capped at 1800).
3. `dalan_result` with `request_id` once the job is finished.
4. `dalan_accept` with `request_id` and `verdict` (`accept` or `reject`). This tool is not in [the short list](../local-agent-mcp.md#the-short-list): it needs `DALAN_TOOLS=full` in the environment of `dalan mcp`. Without it, run `dalan accept REQUEST_ID` or `dalan reject REQUEST_ID` yourself.

## What you see

`submit` prints one request ID. `wait` prints or returns the stop state and its exit code. `get` shows the job's state, progress and the finished report, and, with `--consumer owner-digest`, marks the result read. `decide` records your verdict; nothing about your own files changes.