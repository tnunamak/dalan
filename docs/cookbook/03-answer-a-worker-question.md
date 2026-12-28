# Answer a worker's question during a job

Use this when a running job stops because the worker needs a decision from you, instead of guessing.

## What happens

`dalan wait` exits 3 when the worker asked a question or reported a blocker. On a worker connection that lists `ask_question`, ask with the current claim ID and a stable `question_id`. On an ordinary job, asking ends that run at once; after your answer, a new run takes the job and reads the answer. Answer within 72 hours, or before the job's own deadline if sooner, or the job ends as blocked. A legacy `QUESTION:` progress note is different: it has no `question_id` and does not end the run.

## With the `dalan` command

List the job's questions — old, answered ones are listed too; the open one you can answer carries an `answer_command`:

```sh
dalan questions REQUEST_ID --json
```

Answer an identified question with its `question_id` from that listing:

```sh
dalan answer REQUEST_ID QUESTION_ID "Use the staging database, not production." --json
```

Then wait on the same job again — do not submit a replacement. By default `dalan wait` gives up after 300 seconds, `dalan wait --drained` after 1,740, and `dalan_wait` after 120; exit 124 (or `status: "timeout"`) means the job is still open, so wait again.

```sh
dalan wait REQUEST_ID
```

For a plain `QUESTION:` or `BLOCKED:` progress note that is not an identified question, reply with an owner note instead:

```sh
dalan note REQUEST_ID "Use the staging database." --json
```

If `dalan questions` marks a question human-only, owner authority cannot answer it: take the required operator action yourself, then run `dalan wait` again. If there is only a blocker and no identified question, run `dalan get REQUEST_ID --json`, read the blocker, and resolve it before waiting again.

An identified answer is saved and queues a wake for an eligible subscribed worker; that is not proof the worker started. A polling worker reads it on its next run, under a new claim.

## With MCP tools (`dalan mcp`)

1. `dalan_wait` reports a waiting question.
2. `dalan_questions` with the job's `id`. Show the question to the person; do not invent an answer.
3. `dalan_answer` with `id`, the returned `question_id` and their reply as `text`.
4. `dalan_wait` again with the same `request_id`.

## Rules and what you see

- An answer that starts with a dash goes in on standard input: `dalan answer REQUEST_ID QUESTION_ID --stdin`.
- The answer is journaled before sending. Resending the exact same answer to the same question is safe; different second text is refused. Reconcile with `dalan questions` or `dalan get` before retrying after an error.
- A question is not permission to change the job's scope, spend money, grant access or move results elsewhere.
- For a legacy progress note or extra context, use `dalan note` or the ordinary MCP tool `dalan_note` with `request_id` and `text`. Notes are not identified answers. An answer, and each note, is at most 4,096 UTF-8 bytes; all notes on one job together at most 16,384 bytes.

You see the question text and its `question_id` from `dalan questions`, an acknowledgment from `dalan answer`, and then the job moving on: `dalan wait` returns the next stop state, usually the finished report.