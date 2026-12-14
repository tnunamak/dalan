# Answer a worker's question during a job

Use this when a running job stops because the worker needs a decision from you, instead of guessing.

## What happens

`dalan wait` exits 3 when the worker asks a question or reports a blocker. A worker can open an identified question with `ask_question`. Some workers instead send a plain `QUESTION:` or `BLOCKED:` progress note. The job stays open either way.

## With the `dalan` command

Find the open questions:

```sh
dalan questions REQUEST_ID --json
```

Answer an identified question with its `question_id` from that listing:

```sh
dalan answer REQUEST_ID QUESTION_ID "Use the one-sentence version." --json
```

Then wait on the same job again — do not submit a replacement:

```sh
dalan wait REQUEST_ID
```

For a plain progress note with no `question_id`, an owner note can reply to the worker. It does not answer an identified question or complete an operator action:

```sh
dalan note REQUEST_ID "Use the one-sentence version." --json
```

If `dalan questions` marks a question human-only, owner authority cannot answer it: take the required operator action yourself, then run `dalan wait` again. If there is only a blocker and no identified question, run `dalan get REQUEST_ID --json`, read the blocker, and resolve it before waiting again.

## With MCP tools (`dalan mcp`)

1. `dalan_wait` reports a waiting question.
2. `dalan_questions` with the job's `id`. Show the question to the person; do not invent an answer.
3. `dalan_answer` with `id`, the returned `question_id` and their reply as `text`.
4. `dalan_wait` again with the same `request_id`.

## Rules and what you see

- Answers starting with a dash are refused; rephrase so the answer does not start with one.
- The answer is journaled before sending. Resending the exact same answer to the same question is safe; different second text is refused. Reconcile with `dalan questions` or `dalan get` before retrying after an error.
- A question is not permission to change the job's scope, spend money, grant access or move results elsewhere.
- `dalan note` accepts at most 4096 UTF-8 bytes per note.

You see the question text and its `question_id` from `dalan questions`, an acknowledgment from `dalan answer`, and then the job moving on: `dalan wait` returns the next stop state, usually the finished report.