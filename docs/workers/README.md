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
| Muse | Meta's cloud | A recurring task that you ask for once, or a wake hook | [Muse](muse.md) |
| Gemini | Google's cloud, or Gemini CLI on a computer | A message, or a scheduled CLI run | [Gemini](gemini.md) |
| Another hosted agent | The agent's cloud | Whatever the agent offers | [Other hosted agents](other-hosted-agents.md) |
| Claude Code, Codex CLI, opencode, or your own program | A computer you control | A prompt, a schedule, a loop, or `dalan worker run` | [Self-hosted](self-hosted.md) |

## Connect any worker

**1. Start at the computer where Dalan runs.** In a terminal there:

```sh
dalan connect --worker NAME
```

It adds a worker of that name if there is none, prints an address that ends in `/mcp`, and waits. The address is no secret, so you can paste it into a chat. The code of step 3 is one.

**2. Give the address to your agent.** In its settings, add a custom MCP server (some apps call it a connector) with OAuth. Or ask in a chat: "Add a remote MCP server with OAuth. Name it Dalan. The address is ADDRESS."

**3. Type the code.** The agent opens a Dalan page that shows a code. Type it in the terminal. Dalan shows which app asks and what it may do. Type `yes` if you started this sign-in. You have ten minutes. If the time runs out, run the command again and start the sign-in again in the app.

**4. Let it work.** A new worker sees no repository until you allow one, also when your first agent already may: `dalan worker allow NAME OWNER/REPO`. Then [tell it how to find work](#how-a-worker-finds-work). For Muse, paste the text that the command printed.

Agents that are connected already go on working meanwhile, and nothing needs a restart. In another account, the connector can have the name Dalan too. Use another name for a second account of the same product. To disconnect one worker, run `dalan connect revoke NAME`; the others stay connected.

Workers that were connected with the private link (`https://HOST/<secret>/mcp`) go on working. You don't need to connect them again. [What protects the address](../design/ordinary-address.md).

### Connect from your phone

The code goes into a terminal on the computer. If a coding agent works for you on that computer, you can let it pass the code on. Allow it once, in a terminal:

```sh
dalan connect agents on
```

Then ask that agent: "Connect my Muse to Dalan as worker muse-two." It gives you the address for the app. When the page shows the code, send the code to that agent. This works for a new worker only. Dalan refuses it for one that was connected before. It is a guard against mistakes, not against a program that means harm: [what it protects](../design/ordinary-address.md#may-an-agent-approve). `dalan connect agents off` ends this.

## Add a worker

`dalan service install --worker NAME` names the workers when you install. To add one later, without reinstalling:

```sh
dalan worker add NAME
```

If you connect it right away, you don't need this: `dalan connect --worker NAME` adds the worker too, without a restart.

Names are lowercase letters, digits, `-` and `_`, up to 32 characters, starting with a letter. The command adds `NAME` to `workers.json` with no repository access, keeps the previous file as `workers.json.bak`, writes an audit line, and prints the one command that restarts your service so it takes effect (`systemctl --user restart UNIT.service` on Linux, a `launchctl kickstart -k` command on macOS). After the restart, connect it with the steps above. Grant repositories with `dalan worker allow NAME OWNER/REPO`.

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

For Muse, `dalan worker prompt NAME --for muse` prints a complete text to paste once; it also asks Muse to set up the schedule.

Details: [waking a worker](../pull-workers.md).

## What a worker can do

| Worker tools | What they do | Needs |
|---|---|---|
| `list_pending`, `claim`, `get`, `progress`, `release`, `finish` | Find, claim, report and finish jobs | Always |
| `ack_message` | Confirm a message you sent with `dalan tell` | Always |
| `list_files`, `read_file`, `apply_patch`, `run_check`, `workspace_result`, `artifact_chunk` | Work on a repository at a pinned commit, run your checks, attach files | `--enable-workspace` and `dalan worker allow NAME OWNER/REPO` |
| `list_tools`, `call_tool_read`, `call_tool_write` | Call tools you give it, such as a command on your computer | A tool attached to the job or granted to the worker ([host tools](../features/host-tools.md)) |
| `notify_owner` | [Write to you](../features/messaging.md#a-remote-agent-writes-to-you) | Nothing; to get it in a chat thread, set the thread |

Through Dalan, a worker sees only the repositories, tools and jobs you grant. An agent that runs on your computer can also read what your account can read, including credentials.

## Limits to plan for

- **Run length.** Many hosted agents end a run after a few minutes, and end a single tool call sooner. Keep jobs small, or let the worker save progress and resume in its next run. If a client always stops at a fixed time, set it in `limits.json` as `worker_run_cap_ms` (see the [worker client guide](../worker-clients.md#hosted-clients-with-a-fixed-run-limit)).
- **Account limits.** Each worker uses its own plan's usage. When a worker reports a usage break, `dalan wait` exits with code 5.
- **Checks on macOS.** Running a repository's tests on the bridge computer needs Linux. On macOS, these checks are not available: a change comes back untested, or tested by the worker with `--execution worker`.

More: [connect a worker client](../worker-clients.md) has exact steps for Claude Code, Codex CLI and opencode, and the rules for any client.
