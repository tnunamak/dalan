# Getting started: keep Dalan running

The [README](../README.md) has the short way. This guide has the same steps with every detail: Dalan runs in the background, one agent is connected to it, and your coding agent hands it work by itself. It then covers jobs on your repositories, patches and pull requests.

Want to look first, without installing anything for good? [Try it on an example project](#try-the-example).

One Dalan serves one person. Two people run two.

Two words used here: the **requester** is the agent (or you, at a terminal) that sends a job. The **worker** is the agent that does it.

<a id="quickstart"></a>

## Set it up

<a id="install-the-cli"></a>

### 1. Install

- **macOS or Linux:** Open a terminal. Install [Node.js](https://nodejs.org) 24 or later, with npm.
- **Windows:** Dalan does not run natively on Windows. Open a Linux distribution under WSL (Windows Subsystem for Linux), install Node.js 24 or later and npm **inside that distribution**, and run the commands below there. Do not use Windows Node.js, PowerShell or Command Prompt for these steps.

For jobs on repositories, Git and Python 3.8 or newer must be available as `git` and `python3` on Dalan’s PATH. On macOS, its background service sees the Node executable’s directory, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` and `/bin`, rather than your shell’s PATH. On Linux the service sees the Node executable’s directory, `/usr/local/bin`, `/usr/bin` and `/bin`, so `git`, `python3`, and `gh` for private repositories must be in one of those. The text-only self-check works without Git or Python.

```sh
node --version
npm --version
npm install -g @tnunamak/dalan
dalan --version
```

Not sure your system can run everything? See [what runs where](compatibility.md) for Linux, macOS and Windows (WSL).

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

If a trial is still running, stop it with Ctrl-C first.

```sh
unset DALAN_HOME
dalan try --local </dev/null
```

Look for `✔ Self-check passed`, then `Stopped. Trial home kept at ~/.local/share/dalan-trial`. The bridge stops and Dalan's own test files are removed, but that trial home and its job history stay. Dalan starts a private loopback bridge, submits a text job to its built-in demo worker, reads the finished report and stops. The check needs no agent account or public route. If Git and Python are available, it also checks a temporary synthetic repository; neither is needed for the text job. To keep the local bridge open for your own worker, omit `</dev/null` and stop it later with Ctrl-C.

### 2. Try it in one command

Step 2 is optional. Skip to step 3 for the lasting setup. To try Dalan with a hosted agent such as ChatGPT, Claude, or Muse, use an interactive terminal and an agent account that allows custom MCP connectors:

```sh
dalan try --public
```

To try it with an agent on this computer (opencode or Claude Code), with no public address:

```sh
dalan try --local
```

With `--local`, leave that terminal running. Open a second terminal and run the `dalan worker run local -- ...` line it prints; for another agent, put that agent's command after the `--`. Codex CLI can send the jobs of a trial, but that line cannot start it to do them, because it gets no sign-in there: [connect it by hand](worker-clients.md#native-cli-worker-codex-cli). With `--public`, follow the terminal: add the connector it prints to your agent, approve only the sign-in code that matches, and paste the prompt it gives you into the agent's chat. Success is a report that comes back to your terminal.

A trial is temporary. It grants no access to your repositories, and the public trial ends after three hours at most. Keep private code and secrets out of it. Ctrl-C stops it. If you used `--home DIR`, rerun with the same `--home DIR` to clean up a route that did not close.

<a id="expose-your-bridge"></a>

### 3. Install Dalan for real and connect a worker

The lasting setup runs Dalan as a user service and connects one worker. This example names the worker `assistant`. If you already chose `muse`, `chatgpt` or another name, use it in place of `assistant` throughout. Repository jobs are off until you turn them on. Add `--enable-workspace` to `dalan service install` now, or run `dalan service workspace on` later; that keeps your data and workers.

If you tried the trial first, [save any reports you want to keep](service-setup.md) and stop the trial with Ctrl-C. Use a fresh service home and sign in again; do not reuse the trial home. If you exported the trial’s `DALAN_HOME`, unset it first:

```sh
unset DALAN_HOME
```

On Linux, including WSL, the service requires a running systemd user manager. See [service prerequisites](service-setup.md#owner-setup).

**Without a systemd user manager,** skip both `dalan service install` commands and use the trial with a local agent for the steps below instead:

- Terminal 1: run `dalan try --local` and leave it open.
- Terminal 2: run the `dalan worker run local -- ...` line it prints, and leave that open too.
- Every other terminal: run `export DALAN_HOME="$HOME/.local/share/dalan-trial"` first, before any `dalan` command.
- Use worker `local` wherever a step below says `assistant` (for example `dalan worker allow local OWNER/REPO`), and skip `dalan service workspace on`: repository tools are already on in the trial.

This lasts only while both trial terminals stay open.

The install first says that programs running under your own account on this computer can use Dalan as you, and asks you to accept that: answer `y` to go on.

**If your agent runs on this computer** (Claude Code, opencode), it needs no public address and no account. Install Claude Code or opencode first; [the example below](#try-the-example) shows the opencode install. Run `opencode --version` to see which version you have. Two commands are enough. The first installs Dalan:

```sh
dalan service install --worker assistant --local
```

The second lets Dalan start your agent for each job. The agent can then run any command on this computer as you, without asking, so that it can run the project's tests; read [Let Dalan start your agent for each job](worker-run.md) first. Leave it running in a terminal, and type the six characters it asks for once:

```sh
dalan worker run assistant -- claude -p --allowedTools Bash --permission-mode acceptEdits
```

For opencode 2 the command after `--` is `opencode run --standalone --auto`; for opencode 1 leave out `--standalone`. **On a Mac, use opencode 2:** opencode 1 may not finish its job there, and can use many gigabytes of memory. After a restart of the computer, start the second command again; it does not ask again while its sign-in lasts. Then go on with [step 4](#send-jobs-from-your-local-agent).

**If your agent is hosted** (ChatGPT, Claude, Muse), it reaches Dalan over a public HTTPS address:

```sh
dalan service install --worker assistant
```

The install shows each route it can use and asks before it opens one. A computer behind a home router needs one of two things: a provider that keeps your address the same, or an HTTPS address you already run. The install offers to set up a provider that is free for personal use and needs an account ([what each provider needs](https://github.com/tnunamak/gozar/blob/main/docs/providers.md)). The free addresses that `dalan try --public` uses end with the trial. See [service setup](service-setup.md#how-your-bridge-gets-a-public-address).

Then stay at this computer and run:

```sh
dalan connect --worker assistant
```

It prints an address that ends in `/mcp`, and waits. The address holds no secret. [Add it to your agent as **Dalan**](whole-repositories.md#connect). The agent opens a Dalan page with a code. Type the code in the terminal, read which app asks, and type `yes`. You have ten minutes. If the time runs out, run the command again and start the sign-in again in the app.

**If an agent on this computer signs in to Dalan by itself** (Codex CLI, for example), install with `--local`. Open the sign-in, and add the connector URL from this file to the agent:

```sh
dalan connect start --worker assistant
cat ~/.local/share/dalan-service/resource-url
```

When the agent's page shows a code, compare it with the one here:

```sh
dalan connect pending
```

Only if they match, approve it with your code:

```sh
dalan connect approve CODE --worker assistant
```

For a program on this computer, copy the command that `pending` prints after `APPROVE`: it also names the address the code goes back to, and the short form is refused. Type the six characters in parentheses at the prompt. See [local worker clients](worker-clients.md).

Keep the code private, and the private link if you use one. The address that `dalan connect --worker NAME` prints is no secret. Worker-specific steps are in the [worker guides](workers/README.md).

<a id="send-jobs-from-your-local-agent"></a>

### 4. Connect your coding agent as the requester

You can skip this until after your first result: the first job below is sent from your terminal.

**Claude Code** gets a plugin. With it, Claude Code hands out whole tasks by itself, without being told to use Dalan:

```sh
claude plugin install dalan --marketplace tnunamak/dalan
```

It does so in each repository that a worker may use, so allow yours: [`dalan worker allow`](#separate-repository-assignment). More: [Claude Code](clients/claude-code.md).

Any other agent that can run a shell command can use the `dalan` CLI directly. An agent that speaks MCP can use Dalan's local tools.

**If you added a trial of Dalan to this agent before,** remove that entry first, or the agent goes on asking the stopped trial. For Claude Code, run `claude mcp remove dalan --scope local` in the project where you added it. For Codex CLI, run `codex mcp remove dalan`.

For Cursor, Claude Desktop, Gemini CLI, VS Code Copilot, Zed, Windsurf, OpenCode and Codex CLI, one command prints the exact entry for that client's settings file, and `--write` merges it without touching your other servers:

```sh
dalan setup --client cursor --write
```

Replace `cursor` with `claude-desktop`, `gemini-cli`, `vscode-copilot`, `zed`, `windsurf` or `opencode`. For `codex-cli`, leave off `--write` and paste the printed TOML by hand. For another MCP client that supports local stdio, add this server to its MCP settings:

```json
{ "mcpServers": { "dalan": { "command": "dalan", "args": ["mcp"] } } }
```

The agent gets `dalan_submit`, `dalan_wait`, `dalan_result`, `dalan_questions`, `dalan_answer` and more. The [requester client matrix](clients/README.md) shows what each client supports and links its setup guide.

## Give your connected agent a job

Send a first job that needs no repository:

```sh
dalan submit --worker assistant --execution none --consumer owner-digest --wait --brief "Explain what a database index does. Do not read files, run commands or call external services."
```

`--execution none` skips Dalan's checks on your computer. The worker can still run commands: on a computer of its own, or on yours if you started it with [`dalan worker run`](worker-run.md). The brief above asks it not to. `--consumer owner-digest` says you read the result yourself. In a terminal that is the default. Inside a Claude Code or Codex session, leave it out and that session takes the result. `--wait` keeps the command running and prints the result here when the worker finishes. It waits up to 300 seconds by default; add `--timeout 3600` to wait up to an hour. A timeout only stops the terminal from waiting; five minutes is less than the nominal 15-minute Muse interval. It does not cancel the job. Dalan first prints a request ID; check that same ID before waiting again.

If `dalan worker run` is running, it takes the job by itself. Otherwise paste the line that starts with `Send your worker:` into the worker's chat. For manual ChatGPT pickup, tell it "Take the next Dalan job." A submitted job can stay queued until a worker checks and claims it. You can also [ask Muse to look for jobs by itself](workers/muse.md#let-muse-check-by-itself), but a scheduled check may run late. If your worker is already checking on a schedule, you need not send the manual prompt; `dalan worker prompt assistant` prints standing instructions for the schedule. See [waking a worker](pull-workers.md).

### 5. Get the result

`dalan submit --wait` prints the answer if the job finishes before the wait ends. For a program (the output is no terminal, or `--json`) it is one line of JSON with the answer in `report_result`. If you stopped waiting, or to read it again, run:

```sh
dalan wait REQUEST_ID
dalan get REQUEST_ID
```

With `--json`, `get` prints the full record: the answer is in `report.result`, and the outcome in `report.outcome`. A blocked or failed outcome is not an answer. `wait` waits up to 300 seconds by default. Its exit code tells you what happened: 0 finished, 1 an error, 3 the worker has a question or a blocker (`dalan get REQUEST_ID` shows it and the command that answers it), 4 cancelled, 5 the worker is on a usage break, 124 still running. A timeout does not mean the job failed, so do not submit it again; wait again.

If the result is useful, record that:

```sh
dalan decide REQUEST_ID accepted
```

Accepting records your review. It does not change any files.

From an MCP requester, the same steps are `dalan_submit`, `dalan_wait` and `dalan_result`. The short list of tools has no `dalan_accept`: record your verdict with `dalan accept REQUEST_ID`.

After the first report, try [answering a worker's question](cookbook/03-answer-a-worker-question.md) or [chaining two jobs](cookbook/05-chain-two-tasks.md).

<a id="separate-repository-assignment"></a>

## Repository jobs and pull requests

The text-only job shows that the connection works. Repository access is a separate grant. Use the same installed service (or trial) and connected worker. This section needs the repository on GitHub: create it there and push the branch first. A repository that exists only on this computer cannot be used here. You need Git and Python 3.8 or newer on the bridge computer. A private repository also needs the GitHub CLI, signed in on the bridge computer with an account that can read it (`gh auth login`). An SSH key alone is not enough.

Turn repository tools on once. This restarts the service and keeps your workers and jobs. Leave `dalan worker run` running in its terminal; it reconnects by itself. In a hosted worker, refresh or reconnect the Dalan connector so it reloads its tool list before you submit:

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
- `base_sha`: the commit the worker starts from. It must be on GitHub. In your clone, `git fetch && git rev-parse origin/main` prints the newest commit on the pushed `main` branch; use your pushed branch's name if it is not `main`.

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

Preview admission without queuing, then submit if Dalan admits the job. The first download can take longer than two minutes. The preview waits without sending a job; submit waits and reports progress. If you interrupt either command, run it again with the same file: the download resumes and the same `request_id` does not make a second job. See [first download](mirror-fetch.md#first-download).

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
dalan submit --worker assistant --consumer owner-digest --file change-job.json --wait
```

The worker changes files, may run tests on its own machine, and hands in a patch. Ask for [the command, exit code and output](features/reading-results.md#test-output) in the brief. Leave `--execution` out. On Linux, an approved check for this repository then runs on your computer only when the job's scope lets the check read the whole repository (for example `scope_paths: ["."]`), or when you have widened that repository's check read scope. With `scope_paths: ["README.md"]` as above, Dalan instead warns that the patch is untested. `--execution none` only skips Dalan's checks there; it does not stop the worker from running commands. If no command may run at all, say so in the brief. To get changes back tested by Dalan, [turn on tested results](features/tested-results.md).

### Apply or publish a patch

A patch that nobody has read stays with Dalan; see [what is kept](operations.md#results-that-nobody-has-read). `PATH` is your clone of that repository, without uncommitted changes in the files the patch touches. Its HEAD must contain the job's `base_sha`: be on the pushed branch the job started from, or a later commit on it. Apply the patch, then look at it with `git diff`:

```sh
dalan apply REQUEST_ID --dir PATH
```

For this job, open the pull request yourself. Dalan can also publish a patch as a draft pull request, but not this one: the job must ask for it when you send it (`--publication draft --base BRANCH`), its tests must have passed on your computer (Linux only), and Dalan needs your publication permission and a GitHub login of its own. See [publish a pull request](features/publish-pr.md). Dalan never merges and never replaces an existing branch.

Remove access when the worker no longer needs it:

```sh
dalan worker deny assistant OWNER/REPO
```

<a id="try-the-example"></a>

## Try it on an example project

**This needs no Muse, no ChatGPT and no public web address.** Two of three tests in a small example shop fail. Claude Code hands them to [opencode](https://opencode.ai), a coding agent, and in the end all three pass. opencode uses a free model on the internet, whose provider can read the example.

You need:

- **Claude Code,** signed in with your own account. Or use [only opencode](#only-opencode). Dalan itself needs no account
- **macOS or Linux.** On Windows, use WSL.
- **[Node.js](https://nodejs.org) 24 or newer, and Git**
- **On Linux, `bubblewrap`,** which keeps opencode away from your other files. On Ubuntu: `sudo apt install bubblewrap`

You need a second and a third terminal window. Do you only want to see Dalan run? Step 1 is enough, without Claude Code or opencode.

**1. Start Dalan** and leave it running. If npm asks whether to install it, type `y`. If you installed Dalan already, you can type `dalan` in place of `npx @tnunamak/dalan` in all these steps.

```sh
npx @tnunamak/dalan try --local
```

After some seconds it says `✔ Self-check passed`: a small test agent took a job and brought it back. Then it waits for your agent. To stop here, press Ctrl-C and [remove the trial](#remove-the-trial).

**2. In a second terminal, let opencode wait for jobs.** The first line installs it. An older executable may still be first on your PATH, even after a successful global install. Check `opencode --version` before using the worker command below: it is for opencode 2; for opencode 1, leave out `--standalone`.

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
opencode --version
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker run local -- opencode run --standalone --auto
```

**If both terminals show the same code, it is your own program that asks to come in: type `y` in the first one.** If the codes differ, type `n`. opencode answers a one-line test job; type `y` again to accept it. The first terminal then names a next command of its own. You don't need it: go on with step 3 here.

**3. In a third terminal, open Claude Code in the example.** Say yes when it asks whether you trust the folder.

```sh
cd ~/.local/share/dalan-trial/example
claude mcp add dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- npx -y @tnunamak/dalan mcp
claude
```

Then say:

> npm test fails. Have another agent fix it with Dalan.

**All three tests pass** when Claude Code has put the fix in.

<a id="remove-the-trial"></a>

**To remove the trial:**

1. Press Ctrl-C in the first two terminals, and close Claude Code.
2. If you did step 3, go to the example's folder and run `claude mcp remove dalan --scope local`.
3. Delete the trial's folder: `rm -rf ~/.local/share/dalan-trial`

**Do you want to keep using Dalan?** Remove the trial as above, then [set it up](../README.md#quickstart). The lasting one starts empty and takes nothing over from the trial.

<details>
<summary>Something looks different?</summary>

<br>

- **The folder.** The first line of step 1 names the trial's folder. If it is not `~/.local/share/dalan-trial`, use yours in the commands.
- **The tests pass before the fix.** The example is from an earlier trial. Remove that trial as described above, and start again.
- **The first terminal shows a line for Claude Code.** It did not find opencode yet. Use the lines of step 2.
- **The installation stops with `EEXIST`.** Another executable may already own that path. Check the version your shell finds before choosing which installed binary to keep. For opencode 1, use the worker command without `--standalone`; for opencode 2, keep that flag.
- **The free model has reached its limit.** Everyone behind the same internet address shares it. The second terminal says so, and shows the line that lets another agent do the job. After you run that line, tell Claude Code: "The runner is back. Wait for the job again." If the job had already come back as blocked, ask for the fix again.
- **Claude Code asks before it uses Dalan.** Allow it. To see the fix first, add to your request: "Show me the fix before you put it in."

Without `--standalone`, Dalan cannot stop opencode 2.

</details>

<details>
<summary>What can opencode see and change?</summary>

<br>

With `--auto`, opencode works without asking you. Dalan keeps it in its job's folder: it cannot change your other files or read your home folder. If your computer can't do that, Dalan says so and asks you before anything runs. opencode can still use the network, and servers on this computer. The provider of its free model can read the example. [More](worker-run.md#in-a-trial-the-agent-is-kept-in-its-jobs-folder)

</details>

<a id="only-opencode"></a>

<details>
<summary>You work in opencode, not in Claude Code?</summary>

<br>

In step 3, run this in the place of the two `claude` lines, then start `opencode` and say the same. Have 4 GB of memory free, because opencode then runs twice: once to ask, and once to do the job.

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan setup --client opencode --write
```

The command writes the current OpenCode 2 settings as `mcp.servers.dalan`. If you use an older OpenCode whose settings expect `mcp.dalan`, move only the generated Dalan entry up one level, as shown in the [OpenCode client guide](clients/opencode.md); restart OpenCode (including its background service, if running).

To take Dalan out again, remove that Dalan entry from `$XDG_CONFIG_HOME/opencode/opencode.json` (default `~/.config/opencode/opencode.json`), leaving the other servers as they are.

</details>

To have an agent in the cloud do the same job, see [Connect Muse or ChatGPT](connect-muse-or-chatgpt.md).

## Stop everything

Press Ctrl-C in the `dalan worker run` terminal to stop the runner. In the trial, Ctrl-C in both trial terminals stops everything. Dalan has no `service stop` command. To stop the installed service for good, run `dalan service uninstall`: it stops and removes the service and its update timer, and moves your data to a folder beside the old one whose name ends in `.removed-` and the date. To stop it only for now, see [restart a service and check its state](operations.md#restart-a-service-and-check-its-state).

## What else you can do

| Feature | What it does | Guide |
|---|---|---|
| Questions | The worker asks; you or your agent answer; the job continues. A worker that `dalan worker run` starts cannot ask. | [Questions and messages](features/messaging.md) |
| Messaging | Send a note to a running job, or a message to a worker. A worker that `dalan worker run` starts gets no notes sent after it began. | [Questions and messages](features/messaging.md) |
| Chaining | Follow one job with another, on the same worker or a new one. | [Chain jobs](features/chaining.md) |
| Host tools | Give a worker a tool that runs a command on your computer, such as a test suite. | [Host tool calls](features/host-tools.md) |
| Tested results | Let jobs on a repository run its tests on your computer, so results come back tested. | [Turn on tested results](features/tested-results.md) |
| Pull requests | Publish an accepted patch as a draft pull request. | [Publish a pull request](features/publish-pr.md) |
| Steward | Publish finished patches on a schedule and note what became of their pull requests. | [Steward](features/steward.md) |
| Corrections | Replace a job's brief; the old result can no longer be accepted. | `dalan correct --help` |

<a id="next-steps"></a>

## Next steps

- Connect your coding agent: [requester clients](clients/README.md).
- Connect another worker: [worker guides](workers/README.md).
- Recipes for common tasks: [cookbook](cookbook/README.md).
- Run the service, back it up, and upgrade it: [service setup](service-setup.md) and [operations](operations.md).
- Every option in one place: [setup reference](setup-reference.md) and [usage](usage.md).

## Reference

Replace `REQUEST_ID` with a job's ID.

| Need | Command or guide |
| --- | --- |
| Command help | `dalan help --all` |
| Bridge and queue state | `dalan status --json` |
| Disk space that Dalan uses, with its three largest parts (measured every hour) | `dalan status` |
| Jobs and messages that need you, across all requesters (last 72 hours) | `dalan inbox --all` |
| A full job record | `dalan get REQUEST_ID --json` |
| Cancel a job | `dalan cancel REQUEST_ID` |
| Host diagnostics | `dalan doctor --json` |
| File locations | `dalan paths --json` |
| Upgrade | [Service updates](service-setup.md#service-updates); older installs: [upgrade guide](dalan-upgrade.md) |
| Back up and roll back | [Operations](operations.md#upgrade-and-rollback) |
| Release changes | [Changelog](../CHANGELOG.md) |
| Report a security issue | [Security](../SECURITY.md) |

Automatic updates are off in a new install; turn them on with `dalan service auto-update on`. An update that changes the tools your worker sees waits for your approval, and each connected client then needs a refresh.

When you ask for help, share the failing step and the error. Never share connector URLs, pairing codes or credentials.

