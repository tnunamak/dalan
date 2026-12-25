# Dalan

**Let Claude Code hand work to Muse or ChatGPT.**

Claude Code is stuck on a bug, or your Claude limit is nearly used up. Tell it to give the job to [Muse](https://muse.ai), Meta's agent, or to ChatGPT in a Business, Enterprise or Edu workspace. They work on their own computers in the cloud and on the plan you have with them. You tell that agent to take the job, and if it finds a fix, that comes back into your terminal.

Dalan is the small open-source program on your computer that carries the job over and the result back. There is no API key, and Dalan never sees your password. It works beside a coding agent on a Mac or Linux computer. Without Muse or ChatGPT, [opencode can do the jobs](#other-agents).

<picture>
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse.gif" width="100%" alt="Two windows. Left, a person asks Claude Code to have Muse fix a failing test. Right, Dalan reports on the job: queued, taken by Muse, finished. Claude Code puts the fix in, and all three tests pass.">
</picture>

<sub>A real run on a small example project, with an installed Dalan that Muse was already connected to. The waiting is sped up; the clock shows the real time. <a href="docs/demo.md">How it was recorded</a></sub>

**What you can ask for:**

- **A fix when Claude is stuck.** "You've tried this test three times. Have Muse fix it with Dalan."
- **A second opinion.** "Have Muse review this change with Dalan before I merge it." A model from another company starts fresh.
- **Work that goes on without Claude.** Out of Claude until Thursday? [Send jobs from a terminal](#ask-from-somewhere-else) and read the results there.

<a id="quickstart"></a>

## First, check that Dalan works here

Dalan runs beside a coding agent on your own computer, such as Claude Code or opencode. The Muse or ChatGPT app alone is not enough. You need macOS or Linux (on Windows, use WSL) and [Node.js](https://nodejs.org) 24 or newer. This check takes about 20 seconds, with no account and no install.

```sh
npx @tnunamak/dalan try --local
```

The first time, npx asks whether it may download Dalan. `✔ Self-check passed` means that a job went out to a small built-in demo agent and its report came back. No AI took part, and nothing left your computer. Now choose who does your first job:

- **You work in Claude Code and have Muse, or ChatGPT in a Business, Enterprise or Edu workspace:** press Ctrl-C and go to the next section.
- **Anyone else:** leave it running and [start with opencode](#other-agents), another agent on this computer. It needs no account, no sign-in and no public address. Plan for about 5 minutes to a fix that passes its tests, and 4 GB of free memory if you also work in opencode.

<a id="connect-your-own-worker"></a>
<a id="next-steps"></a>

## Connect Muse or ChatGPT and get a failing test fixed

> **What we have tried:** Muse and ChatGPT do jobs every day on the maintainer's [installed Dalan](#keep-it-for-whole-repositories). This short trial has not yet been done from start to finish with either of them, and on a Mac only with a stand-in for the agent. If a step looks different for you, [tell us](https://github.com/tnunamak/dalan/issues/new/choose).

You need:

- Claude Code
- Muse, which Meta doesn't offer everywhere yet, or a ChatGPT workspace where you may add custom MCP servers, which connect it to outside tools. OpenAI [names](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) Business, for owners and admins, and Enterprise and Edu, if your admin allows it.
- a project without secrets, such as the example that Dalan brings along. The trial uses a free temporary web address from an outside service, and in most cases that service could read or change what passes through it. Dalan names the service and says this before you agree.

**1. Start Dalan.** It says who can read the temporary address and how to close it, and asks `Use this route?` Type `y`, and within half a minute it prints a private link. An agent gets in only with this link and after you approve its code. Leave this terminal open.

```sh
npx @tnunamak/dalan try --public --home ~/dalan-trial
```

**2. Add the link to the other agent.**

- In Muse, ask in a chat: "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan Trial. Ask me for the URL in a form." Put the link in the form, not in the chat. Tell Muse that you are done, then press Connect on the card.
- In ChatGPT, in a browser: open [Plugins](https://chatgpt.com/plugins), then **+ → Add custom MCP server**. Accept the warning and choose **Create as a plugin**. Name it `Dalan Trial`, paste the link, and choose OAuth if you are asked how to sign in.

In both cases, your browser then opens a page with a code, and your terminal shows one too. If the two are the same, type `y` in the terminal. If they differ, type `n` and start the sign-in again.

The terminal now prints a message with a small test job. Paste it into a new chat with that agent; in ChatGPT, first type `@` and choose Dalan Trial. If the agent asks whether it may use Dalan, allow it. When the agent's report appears in the terminal, the two are connected; type `y` to accept it.

**3. Ask from Claude Code.** Open a second terminal. The trial has put the small shop from the picture in its folder. Two of its three tests fail. Start Claude Code with Dalan there, and give it the request below. It collects the files itself.

```sh
cd ~/dalan-trial/example
claude mcp add dalan --env DALAN_HOME="$HOME/dalan-trial" -- npx -y @tnunamak/dalan mcp
claude
```

> npm test fails. Have Muse fix it with Dalan.

With ChatGPT, say ChatGPT instead of Muse. If Claude Code is set to ask before it uses a tool, it asks about four times for one job (counted with version 2.1.358). The question for "Submit a job" shows the text that goes out.

When Claude Code has sent the job and waits, go back to the chat with Muse or ChatGPT and say:

> Take the next Dalan job.

The fix arrives in Claude Code, which puts it in and runs the tests. To look at it first, add to your request: "Show me the fix before you put it in." In the film, Muse needed 84 seconds; yours can take longer. If Muse hands the job back, send it again.

The same works in a project of your own. Run the `claude mcp add` line in its folder first, and pick a small problem: your request and the files that Claude Code adds must fit in 16 KB. For a second opinion, ask: "Have Muse review my uncommitted change with Dalan. Send the diff as text."

**To stop,** press Ctrl-C in the first terminal, which closes the address. It also closes by itself after three hours. In each folder where you added Dalan, run `claude mcp remove dalan --scope local`. Then delete `~/dalan-trial`, and remove Dalan Trial from Muse or ChatGPT. To try again later, do all of that first: the link is new each time.

<a id="other-agents"></a>

## Or use another agent on this computer

Dalan can also start an agent that you have installed, such as [opencode](https://opencode.ai) (`npm install -g opencode-ai`). Here nobody has to say "take the next job": Dalan starts the agent for each one.

**Before you start:** this agent has no sandbox. With `--auto`, opencode does everything that your opencode settings do not forbid, without asking. So do not send it jobs that hold text from people you do not trust, such as an issue that a stranger wrote.

**1. Let opencode do the jobs.** Keep `npx @tnunamak/dalan try --local` running in one terminal. In a second one:

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker run local -- opencode run --auto
```

With opencode 2, write `opencode run --standalone --auto`. Both terminals now show a code. If it is the same, answer `y` in the first one. opencode then does a small first job; answer `y` to accept its report. Without an account, opencode uses a free model on the internet, so keep private code out of this trial.

**2. Connect the agent you work in.** In a third terminal, go to the small shop that the trial brings along, where two of three tests fail:

```sh
cd ~/.local/share/dalan-trial/example
```

For Claude Code, run this there:

```sh
claude mcp add dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- npx -y @tnunamak/dalan mcp
```

If you work in opencode, run this instead. For other agents, see [the list](docs/clients/README.md).

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan setup --client opencode --write
```

**3. Hand over the fix.** Start `claude` or `opencode` there and say:

> npm test fails. Have another agent fix it with Dalan.

Your agent puts the answer in and runs the tests again. The same works in a small project of your own.

To leave this trial, press Ctrl-C in the first two terminals. Take Dalan out of the agent you connected: for Claude Code, run `claude mcp remove dalan --scope local` in the `example` folder; for opencode, delete the `dalan` entry in `~/.config/opencode/opencode.json`. Then delete `~/.local/share/dalan-trial`.

<details>
<summary><b>For a whole repository</b>, and for other agents</summary>

<br>

<picture>
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/demo-phone.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/demo.gif" width="100%" alt="Two terminals. In the first, a person asks Claude Code to have another agent fix a failing test. In the second, opencode, which Dalan started, takes the job and sends back a patch. Claude Code applies the patch and all three tests pass.">
</picture>

You need git and Python 3.8 or newer, and the code must be pushed to GitHub. Allow the repository, then ask for the change in your copy of it:

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker allow local OWNER/REPO
```

[More about `worker run`, and other agents](docs/worker-run.md)

</details>

## Keep it, for whole repositories

The trial with Muse or ChatGPT sends only the text that Claude Code puts in the job. Once installed, Dalan runs in the background, and the other agent can read the repositories you allow and send back a patch. That takes longer. On the maintainer's setup, half of the jobs that asked for a patch to a repository came back within 5 minutes from ChatGPT and within about 45 from Muse. Some ended without a patch.

<details>
<summary><b>Install it, in five steps</b></summary>

<br>

These steps are for Muse. For ChatGPT, type `chatgpt` wherever a command says `muse`.

**1. Get a web address that stays the same.** If you have none, start with step 2: the installer then changes nothing and prints your choices. [How this works](docs/service-setup.md#how-your-bridge-gets-a-public-address)

**2. Install Dalan.** The installer asks you to accept that any program you run on this computer can use Dalan, and then to approve the address from step 1. `--enable-workspace` lets the other agent work on repositories you allow. On Linux, Dalan needs systemd.

```sh
npm install -g @tnunamak/dalan
dalan service install --worker muse --enable-workspace
```

**3. Connect Muse.** The first command allows a sign-in for the next ten minutes. The second prints your private link. Within that time, add it to Muse as in step 2 of the trial, but name it `Dalan`. You approve it differently, as shown below.

```sh
dalan connect start --worker muse
cat ~/.local/share/dalan-service/resource-url
```

Muse opens a page with a code. Run `dalan connect pending` and look for the same code. If the code is not there, start this step again. If it is, run the second command with that code in place of `CODE`, and type what it asks for.

```sh
dalan connect pending
dalan connect approve CODE --worker muse
```

**4. Allow a repository.** Write its name as on GitHub, for example `you/shop`. A fix starts from code that is on GitHub, so commit and push first. You need Git and Python 3.8 or newer. A private repository also needs the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

```sh
dalan worker allow muse OWNER/REPO
```

**5. Connect Claude Code,** for all your projects. If you did the trial and have not removed it yet, first remove it as described above.

```sh
claude mcp add --scope user dalan -- "$(command -v dalan)" mcp
```

Now ask for a fix, and tell Muse to take the next Dalan job.

To remove Dalan, run these, and remove Dalan from Muse or ChatGPT. The first command asks whether to remove the public address; answer `y`. It also moves your jobs and private keys to a folder and prints its name. Delete that folder if you no longer want them.

```sh
dalan service uninstall
claude mcp remove --scope user dalan
npm uninstall -g @tnunamak/dalan
```

</details>

[Getting started](docs/getting-started.md) has the same steps in more detail, and says how Dalan can open a draft pull request from a patch.

<a id="ask-from-somewhere-else"></a>

<details>
<summary><b>Ask from somewhere else</b>: a terminal, Codex CLI, Cursor, Gemini CLI, VS Code or Zed</summary>

<br>

From a terminal, with the installed version. Leave out `--change` to ask for an answer instead of a patch:

```sh
dalan submit --worker muse --repo you/shop --change --brief "Fix the failing cart test"
```

Then tell Muse to take the next Dalan job. `dalan inbox` lists what came back, `dalan get ID` shows it, and `dalan apply ID` puts the patch into your copy of the repository.

[Codex CLI, Cursor, Gemini CLI, VS Code, Zed and others](docs/clients/README.md) work as well. To take a trial out of Codex CLI again, run `codex mcp remove dalan`.

</details>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-dark.svg">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-light.svg" width="100%" alt="Claude Code sends a job to Dalan on your computer. Muse or ChatGPT takes the job from Dalan and sends the result back to it. Claude Code collects the result, and you decide whether to use it.">
</picture>

Dalan keeps the list of jobs, checks what the other agent may read, and holds the result until you use it. It contains no AI model. One Dalan serves one person. Two people run two.

**Who starts Muse or ChatGPT?** You do, by telling it to take the next job. Dalan cannot start an agent in the cloud.

**Where does your code go?** Dalan has no server of its own, and nothing you send goes to its makers. What the other agent reads goes to the company behind it, such as Meta or OpenAI, as if you had pasted it into the chat. With opencode, it goes to the provider of the model that opencode uses. In the trial, the service that gives you the temporary address could in most cases read or change it too.

## What the other agent can see and do

| It can | It cannot, through Dalan |
|---|---|
| Read the text of the jobs you send | Read a repository you have not allowed |
| Read files in the repositories you allow, except files with a usual name for secrets, such as `.env` | See changes you have not pushed, unless your agent puts them in the job |
| Send back a report or a patch | Change your files: you or your agent apply the patch |
| Ask you a question, if it is an agent in the cloud, such as ChatGPT | Merge anything, ever |
| On Linux, have Dalan run your tests, if you turn that on | Have Dalan run any other command, unless you add it |

**Secrets in a repository.** Dalan withholds files with the usual names for secrets, such as `.env`, `prod.env`, `terraform.tfvars` or `serviceAccountKey.json`. In the files it does pass on, it hides the passwords and keys that it recognizes. Both work from a [list of names and shapes](docs/usage.md#what-counts-as-sensitive), so a secret with another name or shape can be read. Keep secrets out of the repository.

Treat a result like a pull request from someone you don't know: once it is applied, its code runs with your rights when the tests run. And every program that runs as you can use your Dalan as you.

## Limits

- Your computer must be on and online while the other agent works.
- Muse often hands a long job back unfinished, so give it small ones.
- **On a Mac,** patches arrive untested, so run your tests after you apply one. On Linux, Dalan can [run them first](docs/features/tested-results.md). The install and the first steps are tested on Macs with a stand-in for the agent; a run with a real signed-in agent on a Mac is still to be done.
- For whole repositories, the code must be on GitHub, and pushed.
- Dalan uses the custom connectors that Muse and ChatGPT offer. We have not asked Meta or OpenAI about it; their terms apply.
- Dalan is at version 0.9, and one person maintains it.
- If you only want more Claude inside Claude Code, its own subagents are simpler. If you only want Codex from Claude Code, look at the [Codex plugin](https://github.com/openai/codex-plugin-cc).

## Where to go next

[Getting started](docs/getting-started.md) · [Recipes](docs/cookbook/README.md) · [All agents that can take jobs](docs/workers/README.md) · [What runs where](docs/compatibility.md) · [Troubleshooting](docs/cookbook/08-troubleshooting.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Stuck, or something here is wrong? [Open an issue](https://github.com/tnunamak/dalan/issues/new/choose) with the step and the message you saw. Leave out connector addresses and codes; they are private.

Apache-2.0
