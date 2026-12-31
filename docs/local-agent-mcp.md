# Use Dalan from a local agent (`dalan mcp`)

`dalan mcp` is a local MCP server on standard input and output. It lets an agent on the bridge computer ([Claude Code](clients/claude-code.md), [Codex CLI](clients/codex-cli.md), [Cursor](clients/cursor.md), [Claude Desktop](clients/claude-desktop.md), [Gemini CLI](clients/gemini-cli.md), [VS Code Copilot](clients/vscode-copilot.md), [Zed](clients/zed.md), [Windsurf](clients/windsurf.md), [OpenCode](clients/opencode.md)) hand off a job and read the result as tool calls, without shell commands. It is not the worker endpoint: workers and ChatGPT connect to the bridge over HTTP as described in [connect any worker](worker-clients.md).

## Tools

| Tool | Does | Read-only |
| --- | --- | --- |
| `dalan_submit` | Queues an assignment, like `dalan submit`. Returns the `request_id` and the bridge verdict. A `clarify` or `reject` verdict comes back as an error result with its reasons. Optional: `worker`, `tools` (names of saved host tools; needs `worker`; see `dalan_tools`), `execution`, `dry_run`, `queue_anyway`, `refuse_defer`. Set `follows` to a finished predecessor owned by this bridge home to link the new job without copying the earlier result. | no |
| `dalan_forecast` | Returns admission verdict, reasons, and available queue or worker estimates without queuing or reserving a job. Pass `assignment`, with optional `worker` and `execution`. CLI equivalent: `dalan forecast`. | yes |
| `dalan_correct` | Queues a new job that corrects an earlier job you submitted, like `dalan submit --revises`. Pass `revises` (the earlier request_id) and `assignment`. The earlier job is not cancelled, but its result can no longer be accepted. | no |
| `dalan_jobs` | Find jobs you asked for in earlier sessions using the same private bridge home. Returns a redacted preview, ID, state, worker and creation time. Optional `limit` (default 15, maximum 50) and `filter`. CLI: `dalan recent-jobs [--limit N] [--filter TEXT] [--json]`. | yes |
| `dalan_inbox` | Lists finished results you have not read, and open questions, for every job in this bridge home, including jobs an earlier session submitted. Optional `since` (`Nh`, `Nd`, an RFC3339 time or `all`; default `7d`). It marks nothing read; `dalan_result` does. CLI: `dalan inbox --all --since 7d --json`. | yes |
| `dalan_cancel` | Cancels a queued job, or asks the worker on a claimed job to stop, like `dalan cancel`. Find the request ID with `dalan_jobs` if needed. Optional `reason`. | no |
| `dalan_accept` | Records your verdict on a finished job, like `dalan accept` or `dalan reject`. Pass `request_id` and `verdict` (`accept` or `reject`); optional `note`. | no |
| `dalan_note` | Adds an owner note to a job you submitted that is still open, like `dalan note`. Pass `request_id` and `text` (at most 4096 UTF-8 bytes). A note does not answer a question. If a reply is uncertain, read the job’s notes before trying another write. | no |
| `dalan_tell` | Queue a worker-inbox message, like `dalan tell`. Pass `text` and optionally `worker` or `request_id` (the CLI's `--work` option). A repeated call can send another message. | no |
| `dalan_untell` | Withdraw an unacknowledged message, like `dalan untell`. Pass the `message_id` from `dalan_tell`, optionally with `worker`. It does not cancel a job. | no |
| `dalan_wait` | Waits for a finished report, question, blocker, cancellation, worker break or timeout. The MCP tool’s `timeout_seconds` defaults to 120 and is capped at 1,800, or lower for a client whose own limit is shorter. If your client stops the call earlier, use a shorter wait or `dalan_result` with the same request ID. A timeout returns `status: timeout` and does not cancel the job. | yes |
| `dalan_result` | Returns the job state and, once finished, the report. Secrets are redacted. Output over 32 KiB is cut at 32 KiB and ends with a note on how to read the rest. | yes |
| `dalan_artifact` | Returns the exact sealed bytes of one artifact listed in a job's result. Pass `request_id` and `artifact_id`. The bytes are checked against the listed sha256; an artifact that is not listed is refused, and one over 512 KiB is refused with the `dalan artifact` command to fetch it as a file. For a listed artifact, a refusal says whether Dalan was too slow (call again) or the file is no longer the sealed one (do not use it). When the file looks like it holds a secret, the refusal (`artifact_held`) names the file of the patch, the line, the reason and what to ask the worker. | yes |
| `dalan_questions` | Lists identified questions for a job. Pass `id` (the request_id). Human-only questions require operator action. | yes |
| `dalan_answer` | Answers a question through the answer journal. Pass `id`, `question_id` and `text`. Exact retries reuse the saved attempt; different text is refused. Cannot answer human-only questions with owner authority alone. | no |
| `dalan_tools` | Lists the host tools the owner saved with `dalan tool save` (`dalan tool saved --json`): name, class, description. Pass a name in `dalan_submit` `tools` (with `worker`) to attach it. | yes |
| `dalan_publish` | Previews or opens a finished job's patch as a draft pull request from a local clone, like `dalan materialize`. Pass `request_id` and `dir` (absolute path of the clone). `dry_run` defaults to true (preview only); with `dry_run` false it publishes only under a standing grant and returns the PR URL. The call gives up after 90 seconds; a draft may still have been opened, so look before calling again. The job must have asked for it at hand-over (`publication` and `base_ref`). It never approves: with a `per_pr` policy nothing is published in this version. | no |
| `dalan_status` | Returns `dalan status --json`. | yes |

Recent jobs searches the 80 latest private local receipts; jobs without a receipt are not listed. The bridge verifies each receipt and never returns an unowned job, a full brief, or a receipt capability. Reading a list does not authorize or perform cancellation.

The job tools run the matching `dalan` command with `--json`, so receipts, assignment checks and verdicts are the same as on the command line. Failures are tool results with `isError: true` and a message; they never end the server. Only protocol messages go to standard output; logs go to standard error.

On the CLI, use `dalan submit --follows REQUEST_ID` for the same link. It cannot be combined with `--eligible`, `--policy`, or `--revises`.

## The short list

Your agent sees eleven tools: `dalan_submit`, `dalan_wait`, `dalan_result`, `dalan_questions`, `dalan_answer`, `dalan_inbox`, `dalan_jobs`, `dalan_cancel`, `dalan_publish`, `dalan_status` and `dalan_more`. To show all the tools below, set `DALAN_TOOLS` to `full` in the environment of `dalan mcp`, in your agent's settings, and restart the agent. Up to version 0.9.119 an entry without the setting showed all tools.

`dalan_more` lists the other tools, says how to use one, and runs one with the same checks as a direct call. It reads, or adds a note or a message to a job (a message only with the job's `request_id`). It does not send or cancel a job, answer a question, remove a message or record a verdict: it says which tool or command does that, and for a verdict it tells the agent to ask you.

The packaged `@dalan` agents need the full list, and the settings that come with them ask for it. `dalan setup --client` does the same for OpenCode and VS Code Copilot when the packaged agent is in your user agents folder.

**If you installed an agent package of Dalan before version 0.9.120,** its `dalan` entry has no `DALAN_TOOLS`, so the agent loses the tools for work in several rounds until you renew it:

- **Codex.** For an installed service, [register the local plugin once](service-setup.md#keep-the-local-plugin-up-to-date). Codex saves a copy. Run the refresh command in `dalan status` when that copy falls behind. `dalan status` shows the installed version and the version of the source. If you added the entry to Codex's settings yourself, add `DALAN_TOOLS = "full"` to its `env`.
- **Amp, Copilot, Cursor, Factory, Goose, Kiro, OpenCode and Pi.** `dalan service update` does not change these. Add `DALAN_TOOLS=full` to the environment of the `dalan` entry yourself, and restart the agent.
- **Claude Code.** A plugin that is installed already keeps the full list. An entry that you added by hand with `claude mcp add` shows the short list; `dalan_delegate` needs `DALAN_TOOLS=full` in it.

A session that `dalan wake` resumes gets the full list.

## Results after you close the session

A job keeps running after the session that submitted it ends. Its result stays in the bridge home until you read it. The server instructions ask the agent to call `dalan_inbox` once at session start, so a new session in any MCP client finds results that an earlier session asked for. Reading one with `dalan_result` marks it read. See [results that nobody has read](operations.md#results-that-nobody-has-read) for reminders and what stays.

For a client that can run a command when a session starts, run `dalan inbox --notice`. It names unread messages from your remote agents, and prints one line about finished jobs that no earlier notice or inbox list has shown, or nothing. Each job is named at most once, even when two sessions start together. The Dalan Claude Code plugin does this with a `SessionStart` hook and shows the line to you and to Claude.

Unless you turn it on, nothing starts a session for you: Dalan does not resume an idle or closed session on its own, because that would spend your model quota without your asking. In Claude Code you can opt in with `dalan wake on` (setup in the [Claude Code guide](clients/claude-code.md)): a job you handed over from a session then resumes that session once, after it has ended (if still busy when the result arrives, Dalan checks again within its existing wake window), with a short message naming the job (at most 2 per chain, and 4 per session and 8 in all per day; `return_to: "none"` on a job opts it out; an MCP submit cannot wait. When Dalan cannot bring the result back into the session, for example in a trial, a `dalan_submit` that names neither `consumer` nor `return_to` is taken with the `owner-digest` consumer, and its reply says to read the result with `dalan_wait` or `dalan_result`; a `dalan_submit` with `return_to: "none"` and this session as consumer is refused as `consumer_unreachable`; `dalan_work_offer` with `return_to: "none"` names its own subagent as consumer and is not affected; `dalan status --json` shows the switch and the last wake). In Claude Code, `dalan_delegate` (below) lets Claude Code itself start a turn when a job finishes in an idle session. [Design note](design/result-return.md).
## Versions

An assignment (the job you submit) carries `schema_version`; `dalan_submit` fills in 1 when it is missing. This bridge accepts the versions in `supported_assignment_versions`; today that is `[1, 2]`. Read the list before you submit, from any of these:

- the `dalan_status` tool, or `dalan status --json`, or `GET /status` on the admin socket: `supported_assignment_versions` and `version` (the Dalan release);
- `dalan --version --json`: `{"supported_assignment_versions":[1,2],"version":"..."}`.

If you send another version, the bridge refuses the job, queues nothing and returns code `assignment_version_unsupported` with `supported_versions`, `sent_version`, `dalan_version` and a `fix`. For a version older than the bridge accepts, or a missing one sent to the bridge directly, the fix is to send a supported version. For a newer version, the fix is to update the bridge with `dalan service update`, or to send a supported version. The refusal is HTTP 400 on `/submit` and the policy submit route, and an error result on `dalan_work_offer`, `dalan_work_follow`, `dalan_work_correct` and `dalan_submit`. A client should branch on `code`, not on the message text.

This version is Dalan's job format. It is not the MCP protocol version, which the MCP `initialize` handshake negotiates on its own.

## Continuing work

For one job, use `dalan_submit`. For work with several rounds on one handle, use `dalan_work_offer` to get durable work IDs, `dalan_work_recover` to reconnect, and `dalan_work_artifact` to read a sealed artifact. Use `dalan_work_follow` or `dalan_work_correct` for the next job on that handle, and `dalan_work_questions` and `dalan_work_answer` for clarifications. `dalan_work_withdraw` withdraws only work that has not been accepted. `dalan_work_use` records what you did with a finished result (accepted, applied, useful_no_change, useful_negative or not_useful) and returns a receipt; the same use again returns the original.

To continue a finished job, use `dalan_result` to read the predecessor, then submit a new assignment with its own `request_id` and the predecessor’s ID in `follows`. The bridge records the link, and adds the earlier summary and result to a plain-text brief when there is room (up to 64 KiB). Say in the brief which of it the next worker should act on. See [chaining two jobs](cookbook/05-chain-two-tasks.md).

## Notes and messages

Note and message text may start with a dash. If a tell call loses its reply, check before sending it again; tell is not idempotent.

## Delegate with MCP Tasks

On MCP revision `2026-07-28`, `dalan_delegate` accepts the same assignment, worker, execution and scope fields as `dalan_submit`. Use `dalan_forecast` for a preview. The client declares `io.modelcontextprotocol/tasks` in the tool call and gets a task handle after Dalan queues the job. Dalan refuses a delegation call without the extension before submitting anything.

The host uses `tasks/get` for status and the finished report, and `tasks/cancel` to withdraw work that no worker has accepted yet. If a worker already accepted the job, `tasks/cancel` does not cancel it: the reply says so and names the two choices, wait for the result or withdraw it with `dalan_cancel`. Form-capable hosts can show a worker's clarification and return the answer through `tasks/update`; an answer the bridge did not apply, such as one that arrived after the question closed, is an error, not an acknowledgement. A declined form ends the question (a job parked on it ends blocked). A dismissed form leaves the question open; use `dalan_questions` and `dalan_answer` to return to it. Human-only decisions still go through the bridge operator.

Keep the host's task handle and the assignment's `request_id`. The bridge owns the job, so it can finish while the stdio process is offline. A new process in the same bridge home can resolve the task handle while the job and its owner receipt are available. You can also recover the report with `dalan_result` and the request ID.

## When the worker asks a question

If `dalan_wait` reports a waiting question, call `dalan_questions` with the job's `id`. Show the question to the person and ask for their answer; do not invent one. Send their reply with `dalan_answer`, using that same `id`, the returned `question_id` and their answer as `text`, then call `dalan_wait` again with `request_id`. Keep the same bridge home and request ID; do not submit another job.

If the question is marked human-only, stop and ask the person to take the required operator action instead. Owner authority alone cannot answer it. After the person confirms the action, call `dalan_wait` again. If there is only a blocker and no identified question, use `dalan_result` to show it and wait for its resolution. Questions and blockers do not authorize scope changes, spending, access grants or new result destinations.

An answer may start with a dash. Answers are journaled before sending. Resending the exact same answer to the same question is safe: it reuses the saved attempt rather than sending a second answer. After a lost reply, the same envelope may be retried; a different second answer is refused. Keep the same `DALAN_HOME` and journal. On an error, read `dalan_questions`/`dalan_result` to reconcile before retrying; do not change the text or delete the journal to bypass a refusal.

## Access

The server has the access of the user who starts it: it reaches the bridge through the local admin socket, as the CLI does. It opens no network port and has no separate credential. Do not run it for someone you would not give `dalan` to. For a service made by `dalan service install`, `dalan mcp` finds the remembered service home, so you set nothing. For a `dalan try` bridge or a bridge you started by hand, set `DALAN_HOME` in this MCP server's environment to the exact home of the running bridge, using the Home line that the running trial printed. A local `dalan try` prints `$HOME/.local/share/dalan-trial`; a public trial prints its own home. A trial home is not the CLI's normal default, and `dalan mcp` does not stop to ask which home you meant.

## Other clients

Each client below has a profile in one table, so setup and the wire behavior match what that client supports. `dalan setup --client NAME` prints the entry for its settings file, and `--write` merges it without touching your other servers (not for Codex CLI, which uses TOML). `dalan mcp --client NAME` is what that entry runs. The [client matrix](clients/README.md) compares them.

| Client | `NAME` | Quickstart |
|---|---|---|
| Claude Desktop | `claude-desktop` | [Claude Desktop](clients/claude-desktop.md) |
| Cursor | `cursor` | [Cursor](clients/cursor.md) |
| Gemini CLI | `gemini-cli` | [Gemini CLI](clients/gemini-cli.md) |
| VS Code with GitHub Copilot | `vscode-copilot` | [VS Code Copilot](clients/vscode-copilot.md) |
| Zed | `zed` | [Zed](clients/zed.md) |
| Windsurf | `windsurf` | [Windsurf](clients/windsurf.md) |
| OpenCode | `opencode` | [OpenCode](clients/opencode.md) |

## Claude Code

For a service made by `dalan service install`:

```sh
claude mcp add --scope user dalan -- "$(command -v dalan)" mcp
```

For a `dalan try` bridge, add its home as an override. This example uses the home of a local `dalan try`; for a public trial, use the Home line your running bridge printed:

```sh
claude mcp add --scope user dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- "$(command -v dalan)" mcp
```

Keep `--scope user`. Without it, Claude Code registers the server for the current project only, and a session in another directory does not see it. `dalan mcp` needs Node 24 or newer (`node --version`).

### Background delegation in Claude Code

In an interactive terminal on Claude Code 2.1.332 or newer, ask Claude to delegate to your hosted worker using `dalan_delegate`. Keep the MCP runtime on its default v2 settings. The call appears in `/tasks` after submission. Claude Code follows it in the background and starts a turn with the result if the conversation is idle. Pressing `x` on the task cancels it only before a worker takes it; once taken, withdraw it with `dalan_cancel` — the worker may still finish computing. To recover a task after exiting, resume the same Claude Code session with the same Dalan server name and bridge home. [Claude Code MCP Tasks](https://code.claude.com/docs/en/mcp#mcp-tasks-that-run-on-the-server)

### Optional local resume adapter

The local resume adapter is off by default. In Claude Code, explicitly opt in with `dalan wake on`; busy terminal sessions are checked again within the existing wake window. Other harnesses remain an opt-in building block. Its address is `resume:<harness>:<session-id>`. A bridge must explicitly bind it to its own home and a session it can verify, and the owner must supply a command for that specific harness. Each real harness command must be qualified separately; no commands are built in. An owner wrapper receives the session, prompt and effect ID as separate arguments, using the whole-argument placeholders `{session_id}`, `{prompt}` and `{effect_id}`. Dalan does not run a shell. To confirm acceptance, the wrapper must exit zero and return a JSON receipt on stdout containing `state: "delivered"`, the exact `session_id` and the exact `effect_id`. A zero exit alone is not an acknowledgment.

If the session cannot be verified, its command is missing, or delivery is muted, the work stays available in the inbox. If a send cannot be confirmed, Dalan does not try another wake automatically; recover the original request from the inbox instead. Without an explicit opt-in and a verified requesting session binding the MCP offer path uses inbox delivery.

## After a pairing that stopped part way

If a client stopped during pairing (a crash, a closed window), the worker name already has an active connection, and approving the retry fails with "already has an active connection". Approve the new code with `--replace`:

```sh
dalan connect approve CODE --worker W --replace
```

`--replace` ends the old connection for worker `W`. The new connection receives every queued and future job for `W`, including briefs you approved before the switch. Use it only for a code you started yourself.

## Codex CLI

Run `dalan setup --client codex-cli` to print a local stdio snippet. It does not change your configuration. See the [Codex CLI quickstart](clients/codex-cli.md) for non-overwriting setup, plain-tool delegation and capability limits.

### Background delegation in Codex

Copy [dalan-requester.toml](examples/dalan-requester.toml) to `~/.codex/agents/dalan-requester.toml`. The example asks for a 300-second wait; the [Codex MCP setup](clients/codex-cli.md#2-add-only-the-dalan-entry) shows how to set the client timeout to allow it. Ask Codex to spawn `dalan_requester` for the requested hosted job. The native subagent submits the work and holds a wait while the parent continues.

For a completion that starts a new turn in an idle parent, start Codex CLI 0.174.0 with its opt-in agent wake feature:

```sh
codex --enable multi_agent_v2 --enable wake_on_agent_messages
```

Without the wake feature, ask the parent to use Codex's native `wait_agent` for the child. Either way, the parent gets the result from the subagent without checking Dalan repeatedly. Stopping the subagent ends its wait. To withdraw the job itself, ask Codex to call `dalan_cancel` with its request ID. If you close the Codex session, the job can finish and its result remains available through `dalan_result`. [Codex custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents#custom-agents), [Codex 0.174.0 idle completion test](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/tests/suite/scenarios.rs#L1957)
