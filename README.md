# Dalan

**Let your coding agent hand a job to another agent, and get the finished work back.**

Dalan is a small open-source program on your own computer. You tell Claude Code "have another agent fix this". opencode, ChatGPT, Muse or a second Claude Code does it on its own account, and the fix comes back to your session.

<picture>
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/demo-phone.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/demo.gif" width="100%" alt="Two terminals. In the first, a person asks Claude Code to have another agent fix a failing test. In the second, another Claude Code, which Dalan started, takes the job and sends back a patch. The first Claude Code applies the patch and all three tests pass.">
</picture>

<sub>A real run on a small example project. Waits are sped up; the clock shows the real time. <a href="docs/demo.md">How it was recorded</a></sub>

Try it. This needs [Node.js](https://nodejs.org) 24 or newer on macOS or Linux, and nothing else: no account, no install.

```sh
npx @tnunamak/dalan try --local
```

The first time, npx asks whether it may download Dalan. About 20 seconds later you see `✔ Self-check passed`: a built-in demo agent took a job and sent back its report. Leave it running and [connect your own agents](#connect-your-own-worker), or press Ctrl-C to stop. Jobs about code use what you have pushed to GitHub, in a public or private repository.

**Where your code goes:** Dalan has no server of its own and no accounts: the other agent connects to Dalan on your computer. Dalan gives it the jobs you send and the repositories you allow, one by one; the company behind that agent sees what it reads. An answer or a patch comes back. Dalan changes nothing in your files until you, or your agent for you, apply the patch. [More on what it can see and do](#what-the-other-agent-can-see-and-do).

## Why you might want it

- **Your usage runs out by Wednesday.** The other agent you pay for has done nothing all week.
- **The agent that wrote the code says the code is fine.** Ask one that did not write it.
- **A half-hour job has taken over your session.** Hand it off and keep working.

<a id="connect-your-own-worker"></a>
<a id="quickstart"></a>

## Use it with your own agents

About five minutes. Keep `npx @tnunamak/dalan try --local` running in one terminal. These steps use Claude Code for both parts; [other agents](#other-agents) work the same way.

**1. Start the agent that will do the jobs.** In a second terminal:

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker run local -- claude -p --permission-mode acceptEdits
```

Both terminals now show a code. If it is the same, answer `y` in the first one to let this agent in. The agent then does a small first job, and the first terminal shows its report: answer `y` to accept it. From now on Dalan starts the agent by itself for each job, in a new folder, one job at a time. You can watch it work in the second terminal. [More about this command](docs/worker-run.md).

**2. Connect the agent you work in.** In a third terminal, in your project:

```sh
claude mcp add dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- npx -y @tnunamak/dalan mcp
```

**3. Hand over a job.** Start `claude` there and say:

> Use Dalan to have another agent explain what a database index does, in two sentences. Show me its answer.

The other agent starts, and its answer comes back to your session.

**Next: a change to your own code.** Allow one repository, then ask for the change:

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker allow local OWNER/REPO
```

> npm test fails. Have another agent fix it with Dalan, then apply its patch and run the tests. Answer in one line.

The other agent starts from what is on GitHub, so push first. Started as in step 1, Claude Code can edit files but not run your tests, so your own agent runs them.

<a id="other-agents"></a>

<details>
<summary><b>Other agents that can do the jobs</b>: opencode, ChatGPT, Claude, Muse</summary>

<br>

**On this computer.** Put the agent's own command after the two dashes in step 1:

| Agent | Command |
|---|---|
| Claude Code | `claude -p --permission-mode acceptEdits` |
| opencode | `opencode run --auto`; with opencode 2, `opencode run --standalone --auto` |

The agent uses its own account and limits. opencode's free models have a daily limit. If the agent stops at once with an error, such as a used-up limit, Dalan puts the job back, stops and shows you the error.

**In the cloud.** These sign in to Dalan over the internet, so Dalan needs a public address:

| Agent | What it needs | Steps |
|---|---|---|
| ChatGPT | A plan with custom connectors | [ChatGPT](docs/workers/chatgpt.md) |
| Claude, web or desktop | A plan with custom connectors | [Claude](docs/workers/claude-chat.md) |
| Muse | Remote MCP connections | [Muse](docs/workers/muse.md) |
| Anything else that speaks MCP | See the guide | [Any agent](docs/workers/README.md) |

For a first try, this opens a temporary address and shows you the terms before it asks:

```sh
npx @tnunamak/dalan try --public
```

It closes after three hours at most. The relay that provides the address can read what passes through it, so keep private code out of this trial.

</details>

<details>
<summary><b>Other places you can ask from</b>: a terminal, Codex CLI, Cursor, Gemini CLI, VS Code, Zed and more</summary>

<br>

A terminal, for the trial above and a repository you allowed above. Leave out `--change` to ask for an answer instead of a patch:

```sh
export DALAN_HOME="$HOME/.local/share/dalan-trial"
npx @tnunamak/dalan submit --repo OWNER/REPO --change --brief "Fix the typos in README.md"
```

It prints a request ID. When the other terminal says `done`, read the result. Run `apply` in your own copy of the repository to put the patch there:

```sh
npx @tnunamak/dalan get REQUEST_ID
npx @tnunamak/dalan apply REQUEST_ID
```

Codex CLI, for the trial above:

```sh
codex mcp add dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- npx -y @tnunamak/dalan mcp
```

Any other agent that supports MCP: put this in its MCP settings, with your own home folder. [Find yours](docs/clients/README.md) for the exact file.

```json
{ "mcpServers": { "dalan": {
  "command": "npx", "args": ["-y", "@tnunamak/dalan", "mcp"],
  "env": { "DALAN_HOME": "/Users/YOU/.local/share/dalan-trial" }
} } }
```

</details>

**To keep it.** The trial stops when you close it. [Install Dalan as a background service](docs/getting-started.md) when you want it there every day. Then remove the trial from the agent that you work in, or it goes on asking the stopped trial: `claude mcp remove dalan --scope local` in the project where you added it, or `codex mcp remove dalan`.

**To leave.** After a trial, stop it and delete `~/.local/share/dalan-trial`. For the service, run `dalan service uninstall`: it stops Dalan and moves your jobs and settings to `~/.local/share/dalan-service.removed-<date>`. Delete that folder to erase them ([everything that can be left](docs/operations.md#remove-an-installation)). What another agent has read stays with the company behind it.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-dark.svg">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-light.svg" width="100%" alt="Your agent sends a job to Dalan on your computer. The other agent picks the job up from Dalan and sends the result back to it. Your agent collects the result, and you decide whether to use it.">
</picture>

Dalan is a small program on your computer that sits between the two agents. It keeps the list of jobs, checks what the other agent may read, and holds the result until you use it. It contains no AI model. One Dalan serves one person. Two people run two.

## What the other agent can see and do

| It can | It cannot, through Dalan |
|---|---|
| Read the text of the jobs you send | Read a repository you have not allowed |
| Read files in the repositories you allow, except files with a usual name for secrets, such as `.env` | See changes you have not pushed, unless your agent puts them in the job |
| Send back a report or a patch | Change your files: you or your agent apply the patch |
| Ask you a question, if it is an agent in the cloud, such as ChatGPT | Merge anything, ever |
| On Linux, have Dalan run your tests, if you turn that on | Have Dalan run any other command, unless you add it |

**Secrets in a repository.** Dalan withholds files with the usual names for secrets, such as `.env`, `prod.env`, `terraform.tfvars` or `serviceAccountKey.json`. In the files it does pass on, it hides the passwords and keys that it recognizes. Both work from a [list of names and shapes](docs/usage.md#what-counts-as-sensitive), so a secret with another name or shape can be read. Keep secrets out of the repository.

An agent on your own computer is not locked in. It can do what it can do when you start it yourself; Dalan limits only what goes through Dalan. And every program that runs as you can use your Dalan as you.

## What does not work yet

- **On a Mac, Dalan does not test the change.** The result says what the other agent reports, which is not a check by Dalan. Run the tests yourself, or have your own agent run them, as in the recording. On Linux you can [have Dalan run them](docs/features/tested-results.md).
- **Dalan cannot start an agent in the cloud.** You tell Claude to take the next job. ChatGPT and Muse can be woken, with extra setup.
- **Cloud agents need a public address that stays the same** for daily use. [What that takes](docs/service-setup.md#how-your-bridge-gets-a-public-address).
- **An agent that Dalan starts cannot stop halfway to ask you something.** It ends with its question, and you send the job again with the answer.
- **Code must be on GitHub, and pushed.** Windows needs WSL.
- Dalan is young (0.9), and one person maintains it.

## Is something else a better fit?

| You want | Look at |
|---|---|
| One vendor's agent that starts at once in the cloud | [Codex cloud](https://learn.chatgpt.com/docs/cloud), [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [Copilot cloud agent](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/about-cloud-agent). Much less setup. |
| Helpers inside the tool you already use | Its subagents. No setup at all. |
| Only Claude Code to Codex, on one computer | [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc) |
| To drive several agents side by side yourself | [Claude Squad](https://github.com/smtg-ai/claude-squad) |
| Your agent to hand work to a different agent, also one in ChatGPT or on another computer, with you deciding what it may read | Dalan |

<a id="next-steps"></a>

## Where to go next

- [Getting started](docs/getting-started.md): the lasting setup, jobs on your repositories, patches and pull requests
- [Recipes](docs/cookbook/README.md): answer a question, chain two jobs, publish a pull request
- [What runs where](docs/compatibility.md): Linux, macOS and WSL
- [Troubleshooting](docs/cookbook/08-troubleshooting.md)

Stuck, or something here is wrong? [Open an issue](https://github.com/tnunamak/dalan/issues/new/choose) with the step and the message you saw. Leave out connector addresses and codes; they are private. For a security problem, see [SECURITY.md](SECURITY.md). To help build Dalan, see [CONTRIBUTING.md](CONTRIBUTING.md).

Apache-2.0
