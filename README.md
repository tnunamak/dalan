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

Not sure your system can run everything? See [what runs where](docs/compatibility.md) for Linux, macOS and Windows (WSL).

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

The lasting setup runs Dalan as a user service and connects one worker. This example names the worker `assistant`. Repository jobs are off until you turn them on. Add `--enable-workspace` to `dalan service install` now, or run `dalan service workspace on` later; that keeps your data and workers.

If you tried the trial first, [save any reports you want to keep](docs/service-setup.md) and stop the trial with Ctrl-C. Use a fresh service home and sign in again; do not reuse the trial home. If you exported the trial’s `DALAN_HOME`, unset it first:

```sh
unset DALAN_HOME
```

On Linux, including WSL, the service requires a running systemd user manager. If that is not available, use the [foreground trial](#2-try-it-in-one-command) instead. See [service prerequisites](docs/service-setup.md#owner-setup).

**If your agent runs on this computer** (Claude Code, Codex CLI, opencode), it needs no public address and no account:

```sh
dalan service install --worker assistant --local
dalan connect start --worker assistant
```

**If your agent is hosted** (ChatGPT, Claude, Muse), it reaches Dalan over a public HTTPS address:

```sh
dalan service install --worker assistant
dalan connect start --worker assistant
```

The install first says that programs running under your own account on this computer can reach Dalan's owner key, and asks you to accept that: answer `y` to go on. `connect start` then opens a sign-in window for 10 minutes. It prints the window's settings as JSON; without an error, the window is open. Run it again if the time is over.

For a hosted agent, the install shows each route it can use and asks before it opens one. A computer behind a home router needs one of two things first: a provider that keeps your address the same (the install names one with a free plan, and [this list](https://github.com/tnunamak/gozar/blob/main/docs/providers.md) says what each needs), or an HTTPS address you already run. The free addresses that `dalan try --public` uses end with the trial. See [service setup](docs/service-setup.md#how-your-bridge-gets-a-public-address).

The install writes the private connector URL to a file and prints the file's path. Read it, add it to your agent's MCP settings and start the agent's sign-in:

```sh
cat ~/.local/share/dalan-service/resource-url
```

Compare the code your agent's browser page shows with the code here:

```sh
dalan connect pending
```

Only if they match, approve it. For a hosted agent, run this with your code:

```sh
dalan connect approve CODE --worker assistant
```

For an agent on this computer, copy the command that `pending` prints after `APPROVE`: it also names the address the code goes back to, and the short form is refused. Each time, Dalan then asks you to type a few characters it shows; that is your approval.

Keep the connector URL and pairing codes private. Worker-specific steps are in the [worker guides](docs/workers/README.md).

<a id="send-jobs-from-your-local-agent"></a>

### 4. Connect your coding agent as the requester

You can skip this until after your first result: the first job below is sent from your terminal.

Any agent that can run a shell command can use the `dalan` CLI directly. An agent that speaks MCP can use Dalan's local tools. For Cursor, Claude Desktop, Gemini CLI, VS Code Copilot, Zed, Windsurf, OpenCode and Codex CLI, one command prints the exact entry for that client's settings file, and `--write` merges it without touching your other servers:

```sh
dalan setup --client cursor --write
```

Replace `cursor` with `claude-desktop`, `gemini-cli`, `vscode-copilot`, `zed`, `windsurf` or `opencode`. For `codex-cli`, leave off `--write` and paste the printed TOML by hand. For another MCP client that supports local stdio, add this server to its MCP settings:

```json
{ "mcpServers": { "dalan": { "command": "dalan", "args": ["mcp"] } } }
```

The agent gets `dalan_submit`, `dalan_wait`, `dalan_result`, `dalan_questions`, `dalan_answer` and more. The [requester client matrix](docs/clients/README.md) shows what each client supports and links its setup guide.

## Give your connected agent a job

Send a first job that needs no repository:

```sh
dalan submit --worker assistant --execution none --consumer owner-digest --wait --brief "Explain what a database index does. Do not read files, run commands or call external services."
```

`--execution none` lets the job run no commands on your computer. `--consumer owner-digest` says you read the result yourself; inside a Claude Code or Codex session leave it out and that session is the consumer, because every job names who takes its result in and a job with no consumer is refused (until 0.9.84, a job in the older format is still sent, with a warning). `--wait` keeps the command running and prints the result here when the worker finishes. Dalan first prints a request ID.

Paste the line that starts with `Send your worker:` into the worker's chat. This is the one thing you tell the worker: a hosted chat agent acts only when someone messages it, so Dalan cannot start it from outside. If your worker runs on a schedule, skip it; `dalan worker prompt assistant` prints standing instructions for the schedule. See [waking a worker](docs/pull-workers.md).

### 5. Get the result

`dalan submit --wait` ends with the result as one line of JSON; the answer in it is `report_result`. To read it as text, or if you stopped waiting, run:

```sh
dalan wait REQUEST_ID
dalan get REQUEST_ID
```

With `--json`, `get` prints the full record: the answer is in `report.result`, and the outcome in `report.outcome`. A blocked or failed outcome is not an answer. `wait` waits up to 300 seconds by default. Its exit code tells you what happened: 0 finished, 3 the worker has a question or a blocker (`dalan get REQUEST_ID` shows it and the command that answers it), 4 cancelled, 5 the worker is on a usage break, 124 still running. A timeout does not mean the job failed, so do not submit it again; wait again.

If the result is useful, record that:

```sh
dalan decide REQUEST_ID accepted
```

Accepting records your review. It does not change any files.

From an MCP requester, the same steps are `dalan_submit`, `dalan_wait`, `dalan_result` and `dalan_accept`.

After the first report, try [answering a worker's question](docs/cookbook/03-answer-a-worker-question.md) or [chaining two jobs](docs/cookbook/05-chain-two-tasks.md).

<a id="separate-repository-assignment"></a>

## Repository jobs and pull requests

The text-only job shows that the connection works. Repository access is a separate grant. Use the same installed service and connected worker. You need Git and Python 3.8 or newer on the bridge computer. A private repository also needs a GitHub credential that can read it (`gh auth login`).

Turn repository tools on once. This restarts the service and keeps your workers and jobs. Then refresh the connector in a hosted worker so it sees the new tools:

```sh
dalan service workspace on
```

Grant just the repository you want the worker to read:

```sh
dalan worker allow assistant OWNER/REPO
dalan worker list assistant --json
```

Replace `assistant` if you used a different worker name. Confirm the repository list before submitting. Save the example as `repository-job.json` and fill in three things:

- `request_id`: a name you make up for this one job, 8 to 128 letters, digits, `_` or `-`. Every job needs a new one: sending the same file again returns the earlier job and starts nothing.
- `github_repo`: your repository.
- `base_sha`: the commit the worker starts from. It must be on GitHub. In your clone, `git fetch && git rev-parse origin/HEAD` prints the newest one of the default branch.

`scope_paths` names a file that exists at that commit. The job reads only that file and returns a report, not a patch.

```json
{
  "schema_version": 1,
  "request_id": "repo_readme_example_1",
  "brief": "Read README.md at the pinned commit and explain what this repository does. Do not edit anything, run commands, or call external services.",
  "inputs": [
    { "github_repo": "OWNER/REPO", "base_sha": "FULL_PUSHED_COMMIT_SHA" }
  ],
  "execution_scope": "read-only",
  "scope_paths": ["README.md"],
  "expected_output": "A short explanation based only on README.md."
}
```

Preview admission without queuing, then submit if Dalan admits the job:

```sh
dalan submit --worker assistant --execution none --consumer owner-digest --file repository-job.json --dry-run
dalan submit --worker assistant --execution none --consumer owner-digest --file repository-job.json --json
```

Save the returned request ID. If your worker does not poll on its own, ask it to claim that ID as above. Use `dalan wait REQUEST_ID` and `dalan get REQUEST_ID --json` to read the report. This example neither edits the repository nor runs checks. The trial's sample repository does not grant access to your repository.

### Ask for a change

The same grant lets a job return a patch. Save this as `change-job.json`, with your repository, its commit and a new `request_id` as above. `"execution_scope": "implementation"` lets the worker change files, and `scope_paths` names the only files the patch may touch:

```json
{
  "schema_version": 1,
  "request_id": "first_change_1",
  "brief": "Fix the typos in README.md. Change nothing else.",
  "inputs": [
    { "github_repo": "OWNER/REPO", "base_sha": "FULL_PUSHED_COMMIT_SHA" }
  ],
  "execution_scope": "implementation",
  "scope_paths": ["README.md"],
  "expected_output": "A patch to README.md."
}
```

```sh
dalan submit --worker assistant --execution none --consumer owner-digest --file change-job.json --wait
```

`--execution none` means no tests run on your computer. To get changes back tested, [turn on tested results](docs/features/tested-results.md).

### Apply or publish a patch

The patch stays with Dalan until you apply it. `PATH` is your clone of that repository, without uncommitted changes in the files the patch touches. Apply the patch, then look at it with `git diff`:

```sh
dalan apply REQUEST_ID --dir PATH
```

Or preview publication as a draft pull request on a new branch:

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
| Tested results | Let jobs on a repository run its tests on your computer, so results come back tested. | [Turn on tested results](docs/features/tested-results.md) |
| Pull requests | Publish an accepted patch as a draft pull request. | [Publish a pull request](docs/features/publish-pr.md) |
| Steward | Publish finished patches, send fixes for failing checks and record merges on a schedule. | [Steward](docs/features/steward.md) |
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

Automatic updates are off in a new install; turn them on with `dalan service auto-update on`. An update that changes the tools your worker sees waits for your approval, and each connected client then needs a refresh.

When you ask for help, share the failing step and the error. Never share connector URLs, pairing codes or credentials.

Licensed under Apache-2.0.
