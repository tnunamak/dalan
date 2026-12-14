# Dalan

Hand a whole task from the agent you work with to another agent, and get the exact result back.

You ask your coding agent (Claude Code, Codex CLI, Cursor, or any MCP client) to delegate a job. Dalan queues it on your computer. A worker agent picks it up: a hosted agent such as ChatGPT, Claude, or Muse, or an agent you run yourself. The worker reports progress, can ask you questions, and finishes with a report or a patch. You review the result before anything touches your code, and you can publish an accepted patch as a draft pull request.

Dalan does not run a model and does not start any agent. It is the bridge between the agents you already have.

## Who it is for

- **Developers with more agent capacity than attention.** You pay for ChatGPT, Claude, or another hosted agent, and its time goes unused while you work in your editor. Dalan puts that agent to work on investigations, reviews, and patches.
- **Teams that want delegation with control.** A worker sees only the repositories you grant, works at a commit you pin, and returns a patch you review. Nothing is applied or published until you say so.
- **Builders of agent workflows.** Any MCP client can send work, and any MCP client can do work. You can chain jobs, message a running worker, answer its questions, and give it tools that run on your computer.

## How it works

```text
 your coding agent ──(MCP or CLI)──►  Dalan on your computer  ◄──(MCP over HTTPS)── worker agent
   (the requester)                   queue, grants, results           (ChatGPT, Claude, Muse, ...)
```

1. The **requester** (your agent, or you at a terminal) submits a job: a brief, an optional repository and commit, and what you expect back.
2. **Dalan** stores the job and checks it against what the worker may do.
3. The **worker** connects to Dalan over MCP, claims the job, does the work, and finishes with a report or a patch.
4. You or your agent read the result, accept or reject it, apply the patch, or publish it as a draft pull request.

<a id="quickstart"></a>

## Quickstart

<a id="install-the-cli"></a>

### 1. Install

- **macOS or Linux:** Open a terminal. Install [Node.js](https://nodejs.org) 24 or later, with npm.
- **Windows:** Dalan does not run natively on Windows. Open a Linux distribution under WSL (Windows Subsystem for Linux), install Node.js 24 or later and npm **inside that distribution**, and run the commands below there. Do not use Windows Node.js, PowerShell or Command Prompt for these steps.

```sh
node --version
npm --version
npm install -g @tnunamak/dalan
dalan --version
```

If npm installs successfully but `dalan` is not found, add npm's executable directory to your shell's PATH:

```sh
export PATH="$(npm prefix -g)/bin:$PATH"
dalan --version
```

Keep that PATH change in your shell's startup file if new terminals need it. If npm reports a permissions error, use a user-owned Node installation or install into your own prefix instead of running Dalan as root:

```sh
npm install -g --prefix "$HOME/.local" @tnunamak/dalan
export PATH="$HOME/.local/bin:$PATH"
dalan --version
```

#### Verify the install with a local first job

```sh
dalan try --local </dev/null
```

Look for `Self-check passed` and then `Stopped.` Dalan starts a private loopback bridge, submits a text job to its built-in demo worker, reads the finished report and stops. The check needs no agent account or public route. If Git and Python are available, it also checks a temporary synthetic repository; neither is needed for the text job. To keep the local bridge open for your own worker, omit `</dev/null` and stop it later with Ctrl-C.

### 2. Try it in one command

To try Dalan with a hosted agent such as ChatGPT, Claude, or Muse, use an interactive terminal and an agent account that allows custom MCP connectors:

```sh
dalan try --public
```

To try it with an agent on this computer (Claude Code, Codex CLI, or opencode), with no public address:

```sh
dalan try --local
```

Follow the terminal: add the connector it prints to your agent, approve only the sign-in code that matches, and paste the prompt it gives you into the agent's chat. Success is a report that comes back to your terminal.

A trial is temporary. It grants no access to your repositories, and the public trial ends after three hours at most. Keep private code and secrets out of it. Ctrl-C stops it. If you used `--home DIR`, rerun with the same `--home DIR` to clean up a route that did not close.

<a id="expose-your-bridge"></a>

### 3. Install Dalan for real and connect a worker

The lasting setup runs Dalan as a user service and connects one worker. This example names the worker `assistant`. If you plan repository jobs, add `--enable-workspace` to `dalan service install`. Workspace access cannot be turned on later for the same service.

If you tried the trial first, [save any reports you want to keep](docs/service-setup.md) and stop the trial with Ctrl-C. Use a fresh service home and sign in again; do not reuse the trial home. If you exported the trial’s `DALAN_HOME`, unset it first:

```sh
unset DALAN_HOME
```

On Linux, including WSL, the service requires a running systemd user manager. If that is not available, use the [foreground trial](#verify-the-install-with-a-local-first-job) instead. See [service prerequisites](docs/service-setup.md#owner-setup).

```sh
dalan service install --worker assistant
dalan connect start --worker assistant
```

A hosted worker reaches Dalan over a public HTTPS address. The install asks which route to use and shows what each one offers. For a lasting connection, pick a route that stays up, such as your own HTTPS address; free tunnel routes can end with the session. See [service setup](docs/service-setup.md).

Add the private connector URL that Dalan prints to your agent's MCP settings and start its sign-in. Compare the code your agent's browser shows with the code here:

```sh
dalan connect pending
```

Approve only the expected connection. Compare the code, worker name and redirect from the browser with the pending attempt. For a hosted browser callback:

```sh
dalan connect approve CODE --worker assistant
```

A native callback also needs `--confirm-redirect URI`. Review the full redirect as described in [native worker setup](docs/worker-clients.md); the flag catches a typo, not an unexpected client. Keep the connector URL and codes private.

Before submitting, ask the worker client to call `list_pending` without claiming anything. A queue reply, even if empty, shows that this client can read the bridge. Pairing alone does not. See [service readiness](docs/service-setup.md#verify-the-first-job-in-four-steps).

<a id="send-jobs-from-your-local-agent"></a>

### 4. Connect your coding agent as the requester

Your coding agent is the requester: it sends the job and reads the result. The worker from step 3 claims and runs the job. On the bridge computer pick one path:

- **Shell:** Use `dalan submit`, `wait`, `get` and `decide`. No MCP setup is needed. See [instructions for a shell agent](docs/local-agent-requester.md#instructions-to-paste).
- **Local MCP:** Use [`dalan mcp`](docs/local-agent-mcp.md) over stdio, not the private worker URL. An installed service uses its remembered home. For a trial or a manually started bridge, set the client's `DALAN_HOME` to the same absolute bridge home as the shell, or use `dalan setup --client NAME --home ABSOLUTE_BRIDGE_HOME`.

For a supported client, `dalan setup --client NAME` prints the entry. For Cursor, this merges it without changing your other servers:

```sh
dalan setup --client cursor --write
```

Follow the [requester client matrix](docs/clients/README.md) for other clients. For `codex-cli`, omit `--write` and merge the printed TOML by hand. For another client that supports local stdio, add its equivalent of this entry:

```json
{ "mcpServers": { "dalan": { "command": "dalan", "args": ["mcp"] } } }
```

Reload your local MCP client and call `dalan_status`. Confirm that it sees the same bridge and worker as `dalan status --json` before submitting. If the client cannot find `dalan`, set its command to the absolute path from `command -v dalan`.

## Give your connected agent a job

Send a first job that needs no repository:

```sh
dalan submit --worker assistant --execution none --deliver none --brief "Explain what a database index does. Do not read files, run commands or call external services."
```

`--execution none` disables Dalan host execution for this job. `--deliver none` stores the result for you to read without pushing it elsewhere. Save the returned request ID. Use it to claim, wait and read. If you chose MCP, use your [client guide's first-job example](docs/clients/README.md) instead of submitting the same job twice.

Queuing a job does not start the worker. Unless your worker runs on a schedule, send it this message in its chat, with your request ID:

> Use Dalan to claim job REQUEST_ID, follow its brief, report progress, and finish with your answer. Do not expand its permissions.

For a worker that runs on its own, `dalan worker prompt assistant` prints standing instructions to paste into its schedule or instructions. See [waking a worker](docs/pull-workers.md).

### 5. Get the result

```sh
dalan wait REQUEST_ID
dalan get REQUEST_ID --json
```

The answer is in `report.result`, and the outcome in `report.outcome`. A blocked or failed outcome is not an answer. `wait` waits up to 300 seconds by default. Its exit code tells you what happened: 0 finished, 3 the worker has a question or a blocker, 4 cancelled, 5 the worker is on a usage break, 124 still running. A timeout does not mean the job failed, so do not submit it again; wait again.

If the result is useful, record that:

```sh
dalan decide REQUEST_ID accepted
```

Accepting records your review. It does not change any files.

From an MCP requester, the same steps are `dalan_submit`, `dalan_wait`, `dalan_result` and `dalan_accept`. Next, try [answering a worker's question](docs/cookbook/03-answer-a-worker-question.md) or [chaining jobs](docs/cookbook/05-chain-two-tasks.md).

<a id="separate-repository-assignment"></a>

## Repository jobs and pull requests

The text job shows that the bridge can return a report. Repository access is separate. On the bridge computer you need Git, Python 3.8 or newer and a GitHub credential that can read the repository. The service must have been installed with `--enable-workspace`. Repeating install with that flag or granting a repository cannot turn it on for an existing service. If it is off, stop here; the [manual loopback recipe](docs/manual-setup.md#owner-and-requester-setup) uses a different home, not a service upgrade.

Grant only the repository you want the worker to read and check the list. Replace `assistant` if you connected a different worker:

```sh
dalan worker allow assistant OWNER/REPO
dalan worker list assistant --json
```

Save this as `repository-job.json`. Replace `NEW_REQUEST_ID` with a fresh `req_` plus UUID, `OWNER/REPO` with the granted repository, and `FULL_PUSHED_COMMIT_SHA` with the full 40-character SHA of a pushed commit that contains `README.md`.

```json
{
  "schema_version": 1,
  "request_id": "NEW_REQUEST_ID",
  "brief": "Read README.md at the pinned commit and summarize this repository. Do not edit files, run commands or call external services.",
  "inputs": [{ "github_repo": "OWNER/REPO", "base_sha": "FULL_PUSHED_COMMIT_SHA" }],
  "execution_scope": "read-only",
  "scope_paths": ["README.md"],
  "expected_output": "A short summary based only on README.md."
}
```

Run the first command to preview without queuing a job. Run the second only if Dalan admits the assignment.

```sh
dalan submit --worker assistant --execution none --deliver none --file repository-job.json --dry-run
dalan submit --worker assistant --execution none --deliver none --file repository-job.json --json
```

Save the returned ID and ask the worker to claim it if it does not poll automatically. Use `dalan wait REQUEST_ID` and `dalan get REQUEST_ID --json` with that ID. This job returns a report, not a patch. The trial's synthetic repository does not give access to yours.

### Apply or publish a patch

A separately authorized job can return a patch. Review it before applying it to your clone:

```sh
dalan apply REQUEST_ID --dir PATH
```

Or publish it as a draft pull request on a new branch `dalan/REQUEST_ID`. Preview first:

```sh
dalan materialize REQUEST_ID --dir PATH --dry-run
dalan materialize REQUEST_ID --dir PATH --approve
```

Dalan never merges and never replaces an existing branch. Publishing needs a publication grant; see [publish a pull request](docs/features/publish-pr.md).

Remove access when the worker no longer needs it:

```sh
dalan worker deny assistant OWNER/REPO
```

<a id="support-matrix"></a>
<a id="connect-your-own-worker"></a>

## Works with the agents you have

**Requesters**, the agents that send work: Claude Code, T3 Code, Codex CLI, Cursor, Gemini CLI, VS Code Copilot, Claude Desktop, Windsurf, Zed, OpenCode, and any MCP client. The [requester client matrix](docs/clients/README.md) shows what each one gets and how it degrades.

**Workers**, the agents that do work: any agent that speaks MCP over HTTPS with OAuth sign-in.

| Worker | Guide |
|---|---|
| ChatGPT | [ChatGPT](docs/workers/chatgpt.md) |
| Claude on the web or desktop | [Claude](docs/workers/claude-chat.md) |
| Muse | [Muse](docs/workers/muse.md) |
| Gemini | [Gemini](docs/workers/gemini.md) |
| An agent you run yourself (Claude Code, Codex CLI, opencode, your own code) | [Self-hosted](docs/workers/self-hosted.md) |
| Any other MCP client | [Worker guide](docs/workers/README.md) |

## What else you can do

| Feature | What it does | Guide |
|---|---|---|
| Questions | The worker asks; you or your agent answer; the job continues. | [Questions and messages](docs/features/messaging.md) |
| Messaging | Send a note to a running job, or a message to a worker. | [Questions and messages](docs/features/messaging.md) |
| Chaining | Follow one job with another, on the same worker or a new one. | [Chain jobs](docs/features/chaining.md) |
| Host tools | Give a worker a tool that runs a command on your computer, such as a test suite. | [Host tool calls](docs/features/host-tools.md) |
| Pull requests | Publish an accepted patch as a draft pull request. | [Publish a pull request](docs/features/publish-pr.md) |
| Corrections | Replace a job's brief; the old result can no longer be accepted. | `dalan correct --help` |

<a id="next-steps"></a>

## Next steps

- Connect your coding agent: [requester clients](docs/clients/README.md).
- Connect another worker: [worker guides](docs/workers/README.md).
- Recipes for common tasks: [cookbook](docs/cookbook/README.md).
- Run the service, back it up, and upgrade it: [service setup](docs/service-setup.md) and [operations](docs/operations.md).
- Every option in one place: [setup reference](docs/setup-reference.md) and [usage](docs/usage.md).

## Reference

Replace `REQUEST_ID` with a job's ID.

| Need | Command or guide |
| --- | --- |
| Command help | `dalan help --all` |
| Bridge and queue state | `dalan status --json` |
| Jobs and messages that need you, across all requesters (last 72 hours) | `dalan inbox --all` |
| A full job record | `dalan get REQUEST_ID --json` |
| Cancel a job | `dalan cancel REQUEST_ID` |
| Host diagnostics | `dalan doctor --json` |
| File locations | `dalan paths --json` |
| Upgrade | [Service updates](docs/service-setup.md#service-updates); older installs: [upgrade guide](docs/dalan-upgrade.md) |
| Back up and roll back | [Operations](docs/operations.md#upgrade-and-rollback) |
| Release changes | [Changelog](CHANGELOG.md) |
| Report a security issue | [Security](SECURITY.md) |

Automatic updates are on by default. An update that changes the tools your worker sees waits for your approval, and each connected client then needs a refresh.

When you ask for help, share the failing step and the error. Never share connector URLs, pairing codes or credentials.

Licensed under Apache-2.0.
