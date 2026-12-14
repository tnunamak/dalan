# Questions and messages

A worker can stop and ask. You can tell a worker something while it works. Both go through Dalan, so nothing is lost when the worker's chat ends or your agent restarts.

## The worker asks a question

The worker asks with `ask_question` (on catalogs that offer it) or with a `progress` note that starts with `QUESTION:`. The job stays claimed, and `dalan wait` returns exit code 3.

Answer from a shell:

```sh
dalan questions REQUEST_ID
dalan answer REQUEST_ID QUESTION_ID "Use the staging database, not production."
dalan wait REQUEST_ID
```

Answer from an MCP agent: `dalan_wait` reports the waiting question, then call `dalan_questions`, `dalan_answer` and `dalan_wait` again. For work started with `dalan_work_offer`, use `dalan_work_questions` and `dalan_work_answer`.

Several questions can be open at once; answer each by its ID. A question marked for a person (for example, a sign-in or a payment) needs you, not your agent.

A question does not pause the worker's time limit. A worker that runs on a schedule sees the answer on its next run.

## Send a note to a running job

A note goes to one job. The worker sees it in `get`, and `list_pending` lists jobs with unread notes under `attention`.

```sh
dalan note REQUEST_ID "Skip the flaky integration test; it is tracked separately."
```

A note is up to 4 KiB.

## Send a message to a worker

A message goes to the worker's inbox, not to a job. Link it to open work with `--work`.

```sh
dalan tell --worker assistant "Pause new database migrations until Monday."
dalan tell --worker assistant --work REQUEST_ID "The base commit moved; rebase onto main before you finish."
```

The worker sees the message in `list_pending`, reads it with `get`, and confirms it with `ack_message`. To withdraw a message it has not read, run `dalan untell MESSAGE_ID`.

## The worker tells you

- `progress` notes appear in `dalan get REQUEST_ID`. Notes that start with `BLOCKED:` or `QUESTION:` are flagged for you.
- `notify_owner` sends you a short alert, if you configured an alert route. Run `dalan doctor` to see whether one is set.
- `dalan inbox --all` lists jobs and messages that need you.

## Where each client stands

The CLI does everything on this page. MCP requesters can do the same: `dalan_questions` and `dalan_answer` for questions, `dalan_note` for a note, `dalan_tell` and `dalan_untell` for worker messages. See the [requester matrix](../clients/README.md).
