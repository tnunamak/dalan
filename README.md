# Dalan

**Let Claude Code hand work to Muse or ChatGPT, and get the result back in your terminal.**

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone-dark.png">
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone.png">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-dark.png">
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse.png">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone-dark.gif">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone.gif">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-dark.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse.gif" width="100%" alt="Three steps. 1. In a terminal, two of three tests fail, and Claude Code is told: Have Muse fix it with Dalan. 2. In Muse's own app, Muse takes the job and says that the tests pass. 3. Back in the terminal, all three tests are green.">
</picture>

<sub>A real run on a small example project, without the waiting. <a href="docs/demo.md">How it was recorded</a></sub>

Claude Code is stuck on a bug, or you want a second opinion before you merge. Say "Have Muse fix it with Dalan" or "Have ChatGPT review it with Dalan," and tell that agent to take the job. Claude Code sends your request and the files it needs, and gets the answer back. If it is a fix, Claude Code puts it in and runs the tests.

Dalan is an open-source program on your computer that carries the job there and the answer back. ChatGPT and [Muse](https://muse.ai), Meta's AI agent, work under the accounts that you already have with them. You need no API key, and you copy nothing between windows.

**Try it on your own computer first.** You don't need Muse or ChatGPT for that, only Claude Code, Git and [Node.js](https://nodejs.org) 24 or newer, on macOS, Linux or WSL:

```sh
npx @tnunamak/dalan try --local
```

[**The next two steps**](#quickstart) · [Connect Muse or ChatGPT](#connect-your-own-worker)

## When it helps

- **Claude Code keeps failing on a bug.** "Have Muse fix it with Dalan."
- **You want other eyes on a change.** "Have ChatGPT review my uncommitted change with Dalan before I merge it."
- **Claude has reached its limit.** Send the job [from a terminal](docs/whole-repositories.md#from-a-terminal), and Muse or ChatGPT does it. Claude's limit stays as it is.

**Claude Code's own sub-agents are all Claude, and for that you don't need Dalan.** Dalan reaches the agents that Claude Code can't start: those of other companies, in their own apps, under your own accounts.

<a id="other-agents"></a>

## Works with

| | Does jobs | Sends jobs |
|---|:---:|:---:|
| **[Muse](docs/workers/muse.md)** (Meta) | ✔ | |
| **[ChatGPT](docs/workers/chatgpt.md)** (OpenAI) | ✔ | |
| **[Claude Duet](docs/workers/claude-chat.md)** (Anthropic's cloud agent) | ✔ | |
| **[Claude Code](docs/clients/claude-code.md)** | ✔ | ✔ |
| **[Codex CLI](docs/clients/codex-cli.md)** | guide | ✔ |
| **[opencode](docs/clients/opencode.md)** | ✔ | guide |
| **Gemini** | [guide](docs/workers/gemini.md) | [guide](docs/clients/gemini-cli.md) |

✔ = has done real jobs. "Guide" = it should work, and we have not seen it do a real job yet. [Cursor, VS Code, Zed and others](docs/clients/README.md) can send jobs too, and [any agent that supports MCP](docs/workers/README.md) can do them.

<a id="quickstart"></a>

## Try it on your computer first

**This needs no Muse, no ChatGPT and no public web address.** Two of three tests in a small example shop fail. Claude Code hands them to [opencode](https://opencode.ai), a coding agent, and in the end all three pass. opencode uses a free model on the internet, whose provider can read the example.

You need:

- **Claude Code**
- **macOS or Linux.** On Windows, use WSL.
- **[Node.js](https://nodejs.org) 24 or newer, and Git**
- **On Linux, `bubblewrap`,** which keeps opencode away from your other files. On Ubuntu: `sudo apt install bubblewrap`

**1. Start Dalan** and leave it running. If npm asks whether to install it, type `y`.

```sh
npx @tnunamak/dalan try --local
```

**2. In a second terminal, let opencode wait for jobs.** The first line installs it.

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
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

**All three tests pass** when Claude Code has put the fix in. In our runs this took less than two minutes.

**To remove the trial:**

1. Press Ctrl-C in the first two terminals, and close Claude Code.
2. In the example's folder, run `claude mcp remove dalan --scope local`.
3. Delete the folder `~/.local/share/dalan-trial`.

<details>
<summary>Something looks different?</summary>

<br>

- **The folder.** The first line of step 1 names the trial's folder. If it is not `~/.local/share/dalan-trial`, use yours in the commands.
- **The tests pass before the fix.** The example is from an earlier trial. Remove that trial as described above, and start again.
- **The first terminal shows a line for Claude Code.** It did not find opencode yet. Use the lines of step 2.
- **The installation stops with `EEXIST`.** You have opencode 1. Remove it with `npm uninstall -g opencode-ai` and run the line again. Or keep it, and run only the second line, without `--standalone`.
- **The free model has reached its limit.** Everyone behind the same internet address shares it. The second terminal says so, and shows the line that lets another agent do the job. After you run that line, tell Claude Code: "The runner is back. Wait for the job again." If the job had already come back as blocked, ask for the fix again.
- **Claude Code asks before it uses Dalan.** Allow it. To see the fix first, add to your request: "Show me the fix before you put it in."

Without `--standalone`, Dalan cannot stop opencode 2.

</details>

<details>
<summary>What can opencode see and change?</summary>

<br>

With `--auto`, opencode works without asking you. Dalan keeps it in its job's folder: it cannot change your other files or read your home folder. If your computer can't do that, Dalan says so and asks you before anything runs. opencode can still use the network, and servers on this computer. The provider of its free model can read the example. [More](docs/worker-run.md#in-a-trial-the-agent-is-kept-in-its-jobs-folder)

</details>

<details>
<summary>You work in opencode, not in Claude Code?</summary>

<br>

In step 3, run this in the place of the two `claude` lines, then start `opencode` and say the same. Have 4 GB of memory free, because opencode then runs twice: once to ask, and once to do the job.

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan setup --client opencode --write
```

To take Dalan out again, delete the `dalan` entry in `~/.config/opencode/opencode.json`.

</details>

<a id="connect-your-own-worker"></a><a id="next-steps"></a>

## Connect Muse or ChatGPT

**[Connect it step by step](docs/connect-muse-or-chatgpt.md)**

- **Muse:** Meta does not offer it in every country yet. We know of no limit on how long a job may take.
- **ChatGPT: a personal plan works for us,** but we can't promise it for every one. OpenAI's help page names only Business, Enterprise and Edu for [custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
- **Nothing starts until you tell Muse or ChatGPT: "Take the next Dalan job."** Dalan can't start them. You can [set Muse up once](docs/workers/muse.md#let-muse-check-by-itself) to look for jobs by itself.
- **They reach your computer through a web address. Dalan can open a free one, for up to three hours.** It names the outside service behind it and asks you first. An agent gets in only after you approve its code.

We work this way every day, but with a Dalan that has been installed for longer. **Nobody has yet followed the short guide from start to finish** with a real Muse or ChatGPT. If a step looks different for you, please [tell us](https://github.com/tnunamak/dalan/issues/new/choose).

## Use it on your own repositories

**Muse or ChatGPT reads only the GitHub repositories you allow, and sends back a patch.** For this you install Dalan, and it runs in the background. [Set it up for whole repositories](docs/whole-repositories.md)

## Where your code goes

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-phone-dark.svg">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-phone-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-dark.svg">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-light.svg" width="100%" alt="Claude Code sends a job to Dalan on your computer. Muse or ChatGPT takes the job from Dalan and sends the result back to it. Claude Code collects the result, and you decide whether to use it.">
</picture>

- **To the company behind the other agent,** such as Meta or OpenAI, as if you had pasted it into the chat. With opencode, it goes to the provider of the free model.
- **Not to Dalan's makers.** Dalan never sees your password for Muse or ChatGPT, and it has no server of its own.
- **Through an outside service, if you use the temporary web address. In most cases, it could read or change what passes through.**
- **Nothing in the cloud can change your files. Read a fix like a pull request from a stranger.** It comes back as text, and Claude Code puts it in. To read it before that, add to your request: "Show me the fix before you put it in."

[What the other agent can see and do](docs/whole-repositories.md#what-the-other-agent-can-see-and-do)

## Good to know

- **Leave your computer on and online** while Muse or ChatGPT works.
- **Version 0.9, one maintainer.** On a Mac, the trial is tested with a script in the place of opencode, and not yet with real agents.
- **Independent.** Muse belongs to Meta, ChatGPT to OpenAI and Claude to Anthropic. Dalan uses the custom connectors that they offer; we have not asked them about it, and their terms apply.

**Stuck?** See [Troubleshooting](docs/cookbook/08-troubleshooting.md), or [open an issue](https://github.com/tnunamak/dalan/issues/new/choose) with the step and the message you saw. Leave out private links and codes.

[Getting started](docs/getting-started.md) · [Recipes](docs/cookbook/README.md) · [What runs where](docs/compatibility.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · Apache-2.0
