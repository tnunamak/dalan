# Questions and messages

A worker can stop and ask. You can tell a worker something while it works. Both go through Dalan, so nothing is lost when the worker's chat ends or your agent restarts.

## The worker asks a question

When a worker needs an answer, it uses `ask_question` if its tools offer it. Dalan shows the question in `dalan questions`, returns exit code 3 from `dalan wait` and [calls your agent](#a-remote-agent-writes-to-you) if you allowed that.

A `progress` note starting with `QUESTION:` or `BLOCKED:` can also stop a wait. It leaves the job claimed and creates no question to answer. The reply tells the worker that the note calls nobody and how to ask. If the worker cannot go on or ask, it can finish with outcome `blocked`.

Answer from a shell:

```sh
dalan questions REQUEST_ID
dalan answer REQUEST_ID QUESTION_ID "Use the staging database, not production."
dalan wait REQUEST_ID
```

Answer from an MCP agent: `dalan_wait` reports the waiting question, then call `dalan_questions`, `dalan_answer` and `dalan_wait` again. For work started with `dalan_work_offer`, use `dalan_work_questions` and `dalan_work_answer`.

Several questions can be open at once; answer each by its ID. A question marked for a person (for example, a sign-in or a payment) needs you, not your agent.

On an ordinary job, asking ends that run at once; after your answer, a new run takes the job and reads the answer. Answer within 72 hours, or before the job's own deadline if sooner, or the job ends as blocked.

## Send a note to a running job

A note goes to one job. The worker sees it in `get`, and `list_pending` lists jobs with unread notes under `attention`.

```sh
dalan note REQUEST_ID "Skip the flaky integration test; it is tracked separately."
```

A note is up to 4 KiB, 16 KiB in all per job.

## Send a message to a worker

A message goes to the worker's inbox, not to a job. Link it to open work with `--work`.

```sh
dalan tell --worker assistant "Pause new database migrations until Monday."
dalan tell --worker assistant --work REQUEST_ID "The base commit moved; rebase onto main before you finish."
```

The worker sees the message in `list_pending`, reads it with `get`, and confirms it with `ack_message`. To withdraw a message it has not read, run `dalan untell MESSAGE_ID`.

## The worker tells you

- `progress` notes appear in `dalan get REQUEST_ID`. Notes that start with `BLOCKED:` or `QUESTION:` are flagged for you.
- `notify_owner` sends you a message at any time, about a job or without one. See the next section.
- `dalan inbox --all` lists jobs and messages that need you.

## A remote agent writes to you

A result, a question and a message from a remote agent all wait on one list, and Dalan tells the coding agent that they belong to.

- **A note about a job** (`notify_owner` with `about`) goes to the agent that sent the job.
- **A message without a job** goes to the agent that you used last, if Dalan knows it. If it does not, the message is on your own list.

In a chat, ask in your own words: "Tell my coding agent that the release can wait until Monday." ChatGPT, Muse or another connected agent then leaves that message for you. It can hold 1000 characters. It needs no job and no special right, because it reaches only you.

### When your agent hears of it

| Your agent | While it works | While it rests | After you closed it |
| --- | --- | --- | --- |
| Claude Code with the Dalan plugin | in the running turn | Dalan starts a turn | Dalan carries the session on in the background (`claude agents` shows it) |
| Codex | after the running turn | Dalan starts a turn | when you open the session again |
| OpenCode | after the running turn | Dalan starts a turn | Dalan carries the session on |
| T3 Code thread | in the running turn | Dalan starts a turn | a thread does not close |
| Cursor, Gemini CLI, VS Code Copilot, Windsurf, Zed, Claude Desktop | with the next answer from Dalan | the same | in the next session |
| Your own script or orchestrator | `dalan listen` ends and prints what waits | the same | with the next `dalan` command |

Dalan starts an agent only after your yes. Setup asks once, after the first remote agent is connected. Change it at any time:

```sh
dalan wake on       # Dalan may start a resting agent
dalan wake off      # it starts none; your agent hears of what waits at its next turn
dalan wake status
```

A message starts the agent at once, a question or a result after two minutes. Results that end within ten minutes share a start. Each start uses your own plan: at most 20 a day for one agent and 100 in all. A message without a job to a T3 Code thread has other limits: the number of the remote agent that sent it ([below](#what-the-remote-agent-is-told)) and the one for all remote agents together ([how](../attention-recovery.md)). A thing starts an agent once, never twice. After that it is only named again: on the first day with each turn or answer, then once a day, until somebody has read it. The line names the message and who wrote it, never its words. A message that nobody has read for 30 minutes is on your own list too (`dalan status`).

If a job expires in the queue, Dalan tells the sender that it ended. A final refusal also comes back to the sender. Cancelling your own job starts no turn. A job sent with `--deliver none` or `return_to: "none"` starts no turn for its sender, including when it waited for another job with `--after`. If nobody has read its result after a day, it is named once in the daily message to your own thread, if you have one.

During a long turn each Dalan MCP tool reply checks what still waits, even with the Claude Code plugin. As with command replies, unread results and open questions appear after ten minutes. A failed check leaves the tool reply intact.

A job follows its session or T3 Code thread. A change of account in the same thread keeps the job. Opening another session in the same folder does not establish who sent a job. Use `dalan inbox` to find work from other sessions.

### Choose who gets messages

```sh
dalan messages             # who gets them, whether that agent is there now, and what waits
dalan messages to here     # always the agent that runs this command
dalan messages to last     # the one you used last (the default)
dalan messages to nobody   # you read them yourself
```

You can also say it to the agent: "Messages from my phone should come to you." The choice is a client and its folder, or a T3 Code thread, so a new session there hears what waits. If you use T3 Code, choose the thread once: T3 Code does not tell Dalan where you typed last. If Dalan knows several of your agents but not which one you used last, it starts none and names the message in each of them until one answers it.

An existing `worker_notes_thread_id` or `owner_thread_id` in `limits.json` still counts, until you choose with `dalan messages to`.

### Read and answer

```sh
dalan get amsg_ID
dalan tell --reply amsg_ID "Yes, take the second one."
```

An agent without a shell uses `dalan_inbox`, `dalan_result` with the message ID, and `dalan_tell` with `reply_to`. The remote agent gets the answer in `list_pending`, with the ID of its own message as `in_reply_to`. An agent with a standing connection is called for it. An ordinary ChatGPT chat cannot be started from outside: ask there "Did my agent answer?".

A message that was handed over and that nobody answered stays in `dalan messages` for 30 days. Close it with `dalan messages close amsg_ID`.

### What the remote agent is told

Dalan saves the message first. The agent learns what became of it, and can ask again with `get` and the message's ID:

| State | Meaning |
| --- | --- |
| `handed_over` | Your agent asked for the text and Dalan sent it, or you opened or answered it. Dalan cannot see whether it was read. |
| `called` | Dalan called your agent. It has not opened the message yet. |
| `waiting` | Nobody was called. The note says why, for example: that agent is closed, or you have not allowed Dalan to start agents. |

One agent can start somebody six times a day, or as often as you write in `agent_messages_per_day` ([how](../attention-recovery.md)). One start names everything that waits from it. After that its messages wait on the list. After 50 unread messages from one agent a new one is refused, with the time to try again, and is not saved.

What an agent writes is information, not an instruction, and it never counts as your approval. Dalan marks each of its lines with `>`.

## Where each client stands

The CLI does everything on this page. MCP requesters can do the same: `dalan_questions` and `dalan_answer` for questions, `dalan_note` for a note, `dalan_tell` and `dalan_untell` for worker messages. The choice of who gets messages, and the yes to starting agents, are commands. See the [requester matrix](../clients/README.md).
