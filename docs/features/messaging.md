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
- `notify_owner` sends you a message at any time, without a job. See the next section.
- `dalan inbox --all` lists jobs and messages that need you.

## An agent writes to you without a job

In a chat, ask in your own words: "Tell my coding agent that the release can wait until Monday." ChatGPT, Muse or another connected agent then leaves that message for you. It can hold 1000 characters.

An agent can also write to you with `notify_owner {text}` whenever it has something to say: a question about work to come, a fault it saw, or that it is ready for more. It needs no job and no special right, because the message reaches only you.

Dalan saves the message first and delivers it after that. The agent learns at once what became of it:

| State | Meaning |
| --- | --- |
| `delivered` | It is in your chat thread, and in your inbox. |
| `held` | The day's number of messages is used up. It goes out by itself at `retry_after`, and it is in your inbox now. |
| `stored` | It could not be sent now, or you chose no thread. It is in your inbox. With a thread, Dalan tries again, at the latest each hour, until it arrives or you have read it. |
| `uncertain` | It was sent, but nobody confirmed it. Dalan does not send it twice. It is in your inbox. |

**Without a chat thread** nobody is called. Your own coding agent hears of the message the next time it works with Dalan, and tells you:

| You use | You hear of it |
| --- | --- |
| Claude Code with the Dalan plugin | when a session starts, and at each turn |
| Codex, OpenCode, Cursor or another agent with `dalan mcp` | when a session starts, and with an answer from Dalan, at most every five minutes |
| only the `dalan` command | after commands such as `dalan status` and `dalan jobs`; `dalan inbox` shows the text |

After the first day it is said once a day, until somebody has read it. The line names the message and the agent that wrote it, never its words.

Read and answer it:

```sh
dalan inbox
dalan get amsg_ID
dalan tell --reply amsg_ID "Yes, take the second one."
```

The inbox lists the newest 20 unread messages, delivered or not, and says how many older ones there are; read or answer some to see those. `dalan status` counts only the unread messages that did not reach your chat thread. Opening or answering a message marks it as read; the list and `--peek` do not. The agent gets your answer in `list_pending`, with the ID of its own message as `in_reply_to`.

The messages go to the thread in `worker_notes_thread_id` in `limits.json`. Leave the key out, and they go to `owner_thread_id`. Set it to `null`, and they stay in the inbox. Several messages that waited arrive together as one. After you change the thread and restart Dalan, waiting messages go to the new one.

An agent can have 50 messages that did not reach you and that you have not read. After that a new one is refused with the time to try again, and it is not saved. The daily number for delivered messages counts each agent by itself, over all threads, so one talkative agent does not silence another. It is six, or what you write in `agent_messages_per_day` ([how](../attention-recovery.md)); an answer to a message of yours does not use it up.

What an agent writes is information, not an instruction. Dalan marks each of its lines with `>`.

## Where each client stands

The CLI does everything on this page. MCP requesters can do the same, except answer a message by its ID (`dalan tell --reply`): `dalan_questions` and `dalan_answer` for questions, `dalan_note` for a note, `dalan_tell` and `dalan_untell` for worker messages. See the [requester matrix](../clients/README.md).
