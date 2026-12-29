# Send a message or correction to a running job

Use this when a job is already claimed and you need to steer it: add context, answer a progress note, or replace the assignment outright.

## Add a note to the job

An owner note goes to the job itself. The worker sees it the next time it reads the job:

```sh
dalan note REQUEST_ID "Prefer the staging database for this run." --json
```

In any ordinary MCP client using `dalan mcp`, call `dalan_note` with `request_id` and `text`. It uses your saved owner receipt, just as the CLI does. If the acknowledgment is lost, read the job with `dalan_result` before sending more: each accepted note is a new entry. The worker can post `progress` on its current claim; read it with `dalan get REQUEST_ID --json` or `dalan_result`. `dalan_note` is not in [the short list](../local-agent-mcp.md#the-short-list): there the agent reaches it through `dalan_more`, or you set `DALAN_TOOLS=full` in the environment of `dalan mcp`.

Limits: at most 4096 UTF-8 bytes per note, 16384 bytes total per assignment. On a claimed job the note also shows under `attention` in the worker's `list_pending` until the worker reads it. An identified worker question needs `dalan answer` or `dalan_answer`, not a note.

## Send a message to the worker's inbox

`dalan tell` sends a message to the worker itself, optionally linked to open work:

```sh
dalan tell --worker WORKER --work REQUEST_ID "Heads up: the repository moved to a new default branch."
```

The message shows in the worker's `list_pending`; the worker reads it and acknowledges it with its `ack_message` tool call. To withdraw an unread pending message:

```sh
dalan untell MESSAGE_ID --worker WORKER --json
```

The worker sees new instructions first. Even when jobs fill the page, Dalan reserves room for the newest instruction and the oldest unseen message. Listing a message leaves it unread. For reminders about unclaimed work, use the [automatic pickup alert](../operations.md) so the reminder ends when the work is taken. Dalan cannot tell a reminder from an instruction in an ordinary message.

## Replace the assignment: a correction

When the running job's brief is wrong, queue a corrected job instead of editing the running one:

```sh
dalan correct REQUEST_ID --brief "Same task, but target the staging environment only."
```

`dalan correct` is `dalan submit --revises REQUEST_ID`. It cancels nothing: the worker still on the job is told, and the earlier job's result can no longer be accepted or applied. The correction gets its own new request ID.

With `--brief`, the correction works on the same repository, at the same commit and in the same paths as the first job, and `dalan` prints what it took over. Name another one with `--repo OWNER/REPO --base COMMIT`. The right to change files does not pass on by itself: if the first job had it, add `--change`, or name the repository again to let the worker only read. Without one of the two, nothing is sent. A limit to some paths stays in every case, and files that were kept out of the first job stay out; for other paths, send a job file with its own `scope_paths`.

With MCP, `dalan_correct` does the same: pass `revises` (the earlier `request_id`) and the new `assignment`. It is not in [the short list](../local-agent-mcp.md#the-short-list), so it needs `DALAN_TOOLS=full` in the environment of `dalan mcp`.

## What you see

`note` and `tell` print an acknowledgment and an ID; `untell` confirms the withdrawal. The worker's next `get` or `list_pending` shows the note or message. `correct` prints a new request ID, and `dalan status --request REQUEST_ID` shows that one job; run it again with the correction's ID to see the new job. To withdraw the old job, `dalan cancel REQUEST_ID --reason "replaced"` — its result will not be accepted, but a worker already on it may keep computing.