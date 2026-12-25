# Delegate a task and wait for the result

Use this when you want one bounded job done and you will stay to read its answer before moving on.

## With the `dalan` command

Queue the job:

```sh
dalan submit --worker WORKER --execution none --consumer owner-digest --brief "Explain what a database index does. Do not read files, run commands or call external services." --json
```

`submit` prints the `request_id` (with `--json`) and queues the job. Queuing does not start the worker. If your worker is a hosted agent that acts only when messaged, tell it in its own chat:

> Use Dalan to claim job REQUEST_ID, follow its brief, report progress, and finish with your answer. Do not expand its permissions.

Wait for the job, then read the report:

```sh
dalan wait REQUEST_ID --timeout 3600
dalan get REQUEST_ID --json
```

`dalan wait` exits 0 when the job finishes, 3 on a question or blocker (see [answer a worker's question](03-answer-a-worker-question.md)), 4 when cancelled, 5 when the worker is on a usage break, 124 on timeout with the job still open, and 1 on an error. After any nonzero exit, inspect the job with `dalan get` before continuing; do not submit again only because a wait timed out. The answer is in `report.result`; `report.outcome` is `completed`, `blocked` or `failed`.

Read the report, then record your decision:

```sh
dalan decide REQUEST_ID accepted
```

`WORD` is one of `accepted`, `applied`, `useful_no_change`, `useful_negative`, `not_useful`. `dalan accept` and `dalan reject` are shorthand for two of them.

## With MCP tools (`dalan mcp`)

An agent registered with `dalan mcp` (see [docs/local-agent-mcp.md](../local-agent-mcp.md)) does the same as tool calls:

1. `dalan_submit` with the assignment. The reply carries the `request_id` and the bridge verdict; a `clarify` or `reject` verdict comes back as an error result with its reasons.
2. `dalan_wait` with `request_id` (`timeout_seconds` defaults to 120 and is capped at 1800). `status: "timeout"` means it is still running; call again.
3. `dalan_result` with `request_id` once the job is finished.
4. `dalan_accept` with `request_id` and `verdict` (`accept` or `reject`). This tool is not in [the short list](../local-agent-mcp.md#the-short-list): it needs `DALAN_TOOLS=full` in the environment of `dalan mcp`. Without it, run `dalan accept REQUEST_ID` or `dalan reject REQUEST_ID` yourself.

## What you see

`submit` prints one request ID. `wait` prints or returns the stop state and its exit code. `get` shows the job's state, progress and the finished report, and marks the result read. `decide` records your verdict; nothing about your own files changes.