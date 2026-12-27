# Workers

A worker is the agent that does the work. Any agent can be a Dalan worker if it can:

1. **Connect to an MCP server over HTTPS** (or over `http://127.0.0.1` on the same computer).
2. **Sign in with OAuth.** Dalan has its own sign-in. The client registers itself, you compare a code, and you approve it with `dalan connect approve`.
3. **Call tools.** The worker uses `list_pending`, `claim`, `get`, `progress` and `finish`.

Hosted chat agents, coding CLIs and your own programs all qualify. Dalan does not pay for the worker, and it starts one only when you use [`dalan worker run`](../worker-run.md) on this computer. The worker uses its own account and limits.

## Pick a guide

| Worker | Runs where | Starts work how | Guide |
|---|---|---|---|
| ChatGPT | OpenAI's cloud | A message in its chat, or Dalan's wake event | [ChatGPT](chatgpt.md) |
| Claude Duet, or a Claude chat (claude.ai, Claude Desktop) | Anthropic's cloud | A message in its chat; Claude Duet also by a scheduled task | [Claude](claude-chat.md) |
| Muse | Meta's cloud | A recurring task that you ask for once (worked on one account), or a wake hook | [Muse](muse.md) |
| Gemini | Google's cloud, or Gemini CLI on a computer | A message, or a scheduled CLI run | [Gemini](gemini.md) |
| Another hosted agent | The agent's cloud | Whatever the agent offers | [Other hosted agents](other-hosted-agents.md) |
| Claude Code, Codex CLI, opencode, or your own program | A computer you control | A prompt, a schedule, a loop, or `dalan worker run` | [Self-hosted](self-hosted.md) |

## Connect any worker

On the bridge computer, open a pairing window for a worker name:

```sh
dalan connect start --worker NAME
```

In the worker's client, add a custom MCP server (some apps call it a connector) with the private connector URL. Install prints only the path of the file that holds it (`Connector URL (keep private): in …/resource-url`). Read it on the bridge computer with `cat ~/.local/share/dalan-service/resource-url` (use the `Home:` path install printed if you chose a different home). Do not share it. Start the client's sign-in. Then, on the bridge computer:

```sh
dalan connect pending
dalan connect approve CODE --worker NAME
```

Approve only when the code matches the one on the sign-in page and the worker name is right. A client on your own computer also needs `--confirm-redirect` with the redirect that `pending` shows. To disconnect a worker, run `dalan connect revoke NAME`.

## Add a worker

`dalan service install --worker NAME` names the workers when you install. To add one later, without reinstalling:

```sh
dalan worker add NAME
```

Names are lowercase letters, digits, `-` and `_`, up to 32 characters, starting with a letter. The command adds `NAME` to `workers.json` with no repository access, keeps the previous file as `workers.json.bak`, writes an audit line, and prints the one command that restarts your service so it takes effect (`systemctl --user restart UNIT.service` on Linux, a `launchctl kickstart -k` command on macOS). After the restart, run `dalan connect start --worker NAME` and the steps above. Grant repositories with `dalan worker allow NAME OWNER/REPO`.

`dalan service install --worker a --worker b` on an existing home also adds names that are missing. It refuses a worker set that leaves one out, because that would drop the worker and its repository grants.

To remove a worker, run `dalan worker remove NAME`. It removes the worker and its repository grants, revokes its connection, ends its wake address, and prints the restart command. Removal never waits for the worker's jobs: a queued job for it settles `worker_authority_revoked`, and a job it has claimed is fenced with the same reason, so every later call on that claim is refused. A fence is not proof that the worker stopped, so the job's lane stays charged, and the reply says so. The fence frees the lane only when all of these hold: the service is running when you remove the worker, and the job is not a protocol job and holds no tool that acts outside Dalan. Unless the worker's record says `unmediated_effects: false`, the release is recorded with a warning that the stopped run may still push to GitHub. A job that cannot be settled now stays as it was and is listed in the reply; a service restart retries it. You cannot remove the only worker.

## How a worker finds work

Queuing a job does not start the worker, unless `dalan worker run` is waiting for it. Otherwise something must start a run that checks Dalan:

| Way | How | Good for |
|---|---|---|
| A message | You paste the job prompt into the worker's chat. | Trying it out; occasional jobs |
| A schedule | The worker's own scheduled task runs the standing prompt. | Hosted agents that offer schedules |
| A wake signal | A small script checks `dalan connect signal-token`'s URL and starts a run when there is work. | Workers you can start from a script |
| A wake event | Dalan sends a signed `assignment.available` event to a worker that subscribed. | Clients that support MCP event subscriptions |

Each run does the same loop: `list_pending`, `claim`, `get`, work, `progress`, `finish`. Claim only work you can start now: take one eligible batch up to your concurrency and start every grant at once. Before you claim more, post progress on each job you hold with no work on it yet, finish it or `release` it: when the owner sets a start window for the worker, the bridge refuses a new claim while you hold one with no work on it past that window ([details](../pull-workers.md)). Print the standing instructions for a worker and paste them into its schedule or system prompt:

```sh
dalan worker prompt NAME
```

For Muse, `dalan worker prompt NAME --for muse` prints a complete text to paste once; it also asks Muse to set up the schedule, which has worked on one account.

Details: [waking a worker](../pull-workers.md).

## What a worker can do

| Worker tools | What they do | Needs |
|---|---|---|
| `list_pending`, `claim`, `get`, `progress`, `release`, `finish` | Find, claim, report and finish jobs | Always |
| `ack_message` | Confirm a message you sent with `dalan tell` | Always |
| `list_files`, `read_file`, `apply_patch`, `run_check`, `workspace_result`, `artifact_chunk` | Work on a repository at a pinned commit, run your checks, attach files | `--enable-workspace` and `dalan worker allow NAME OWNER/REPO` |
| `list_tools`, `call_tool_read`, `call_tool_write` | Call tools you give it, such as a command on your computer | A tool attached to the job or granted to the worker ([host tools](../features/host-tools.md)) |
| `notify_owner` | [Write to you without a job](../features/messaging.md#an-agent-writes-to-you-without-a-job) | Nothing; to get it in a chat thread, set the thread |

Through Dalan, a worker sees only the repositories, tools and jobs you grant. An agent that runs on your computer can also read what your account can read, including credentials.

## Limits to plan for

- **Run length.** Many hosted agents end a run after a few minutes, and end a single tool call sooner. Keep jobs small, or let the worker save progress and resume in its next run. If a client always stops at a fixed time, set it in `limits.json` as `worker_run_cap_ms` (see the [worker client guide](../worker-clients.md#hosted-clients-with-a-fixed-run-limit)).
- **Account limits.** Each worker uses its own plan's usage. When a worker reports a usage break, `dalan wait` exits with code 5.
- **Checks on macOS.** Running a repository's tests on the bridge computer needs Linux. On macOS, these checks are not available: a change comes back untested, or tested by the worker with `--execution worker`.

More: [connect a worker client](../worker-clients.md) has exact steps for Claude Code, Codex CLI and opencode, and the rules for any client.
