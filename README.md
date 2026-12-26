# Dalan

**Let Claude Code hand work to Muse or ChatGPT, and get the result back in your terminal.**

Claude Code is stuck on a bug, or you want a second opinion before you merge. Say "Have Muse fix it with Dalan," and tell [Muse](https://muse.ai), Meta's AI agent, to take the job. Claude Code sends your request and the files it needs, gets the fix back, puts it in and runs the tests.

Dalan is an open-source program on your computer that passes the job on and brings the answer back. Muse or ChatGPT works under the account that you already have, so you need no API key and copy nothing between windows.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone-dark.png">
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone.png">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-dark.png">
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse.png">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone-dark.gif">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone.gif">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-dark.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse.gif" width="100%" alt="Three steps, one window at a time. 1. In Claude Code, two of three tests fail, and the person types: Have Muse fix it with Dalan. 2. In Muse's own chat window, Muse takes the job and reports the fix. 3. Back in Claude Code, the fix is in and all three tests are green.">
</picture>

<sub>A real run on a small example project, with the waiting sped up. <a href="docs/demo.md">How it was recorded</a></sub>

## What you can say to Claude Code

- "You've tried this test three times. Have Muse fix it with Dalan."
- "Have ChatGPT review my uncommitted change with Dalan before I merge it."

When Claude has reached its limit, you can send a job [from a terminal](docs/whole-repositories.md#from-a-terminal) and read the result there.

<a id="other-agents"></a>

## Works with

| | Does jobs | Sends jobs |
|---|:---:|:---:|
| **[Muse](docs/workers/muse.md)** (Meta) | ✔ | |
| **[ChatGPT](docs/workers/chatgpt.md)** (OpenAI) | ✔ | |
| **[Claude Duet](docs/workers/claude-chat.md)** (Anthropic's cloud agent) | ✔ | |
| **[Claude Code](docs/clients/claude-code.md)** | ✔ | ✔ |
| **[Codex CLI](docs/clients/codex-cli.md)** | ✔ | ✔ |
| **[opencode](docs/clients/opencode.md)** | ✔ | ✔ |
| **Gemini** | [not tried yet](docs/workers/gemini.md) | [not tried yet](docs/clients/gemini-cli.md) |

✔ = done with real jobs. We use Muse, ChatGPT and Claude Code with Dalan every day. Dalan also has settings for [Cursor, VS Code, Zed and others](docs/clients/README.md) to send jobs, and [any agent that supports MCP](docs/workers/README.md) can do them.

<a id="quickstart"></a>

## Try it on your computer first

You don't need Muse or ChatGPT for this. Claude Code hands two failing tests of a small example shop to [opencode](https://opencode.ai), a coding agent with a free model.

You need Claude Code, macOS or Linux (on Windows, WSL), [Node.js](https://nodejs.org) 24 or newer, and Git. Linux also needs `bubblewrap`, which keeps opencode away from your other files; on Ubuntu, `sudo apt install bubblewrap`.

**1. Start Dalan** and leave it running.

```sh
npx @tnunamak/dalan try --local
```

**2. In a second terminal, let opencode wait for jobs.**

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker run local -- opencode run --standalone --auto
```

The first line installs opencode; `--allow-scripts` lets npm finish that. Both terminals then show a code. If it is the same, type `y` in the first terminal to let opencode in. It answers a one-line test job; type `y` again to accept the answer.

**3. In a third terminal, start Claude Code in the example** and say yes when it asks whether you trust the folder.

```sh
cd ~/.local/share/dalan-trial/example
claude mcp add dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- npx -y @tnunamak/dalan mcp
claude
```

Then say:

> npm test fails. Have another agent fix it with Dalan.

Claude Code waits for the fix, puts it in and runs the tests. In our runs this took less than two minutes.

<details>
<summary>Something looks different?</summary>

<br>

- **The folder.** The first line of step 1 names the trial's folder. If it is not `~/.local/share/dalan-trial`, use yours in the commands.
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

<details>
<summary>Remove the trial</summary>

<br>

Press Ctrl-C in the first two terminals and close Claude Code, which could otherwise write its entry back. Run `claude mcp remove dalan --scope local` in the example's folder, then delete `~/.local/share/dalan-trial`.

</details>

<a id="connect-your-own-worker"></a><a id="next-steps"></a>

## Connect Muse or ChatGPT

**[Connect it step by step](docs/connect-muse-or-chatgpt.md)**. After that, a job takes two sentences: "Have Muse fix it with Dalan" in Claude Code, and "Take the next Dalan job" in Muse.

We work this way every day, but with a Dalan that has been installed for longer. Nobody has yet followed the short guide from start to finish with a real Muse or ChatGPT. If a step looks different for you, please [tell us](https://github.com/tnunamak/dalan/issues/new/choose).

- **Muse** is not yet offered by Meta in every country.
- **ChatGPT** must let you add a [custom MCP server](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). It works with our personal plan. OpenAI's help page names only Business, Enterprise and Edu, so we can't promise it for every personal plan.
- **A web address** lets them reach Dalan on your computer from the cloud. Dalan can open a free, temporary one for up to three hours, after it has named the outside service behind it and you agree. An agent gets in only after you approve its code.

## Use it on your own repositories

Once you install Dalan, it runs in the background. Muse or ChatGPT can then read the GitHub repositories that you allow, and send back a patch. [Set it up for whole repositories](docs/whole-repositories.md)

## Where your code goes

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-dark.svg">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-light.svg" width="100%" alt="Claude Code sends a job to Dalan on your computer. Muse or ChatGPT takes the job from Dalan and sends the result back to it. Claude Code collects the result, and you decide whether to use it.">
</picture>

- Dalan has no server of its own, and nothing you send goes to its makers. If you use the temporary web address, the service behind it could in most cases read or change what passes through.
- What the other agent reads goes to the company behind it, such as Meta or OpenAI, as if you had pasted it into the chat. With opencode, it goes to the provider of the model.
- Dalan never sees your password for Muse or ChatGPT.
- An agent in the cloud cannot change your files through Dalan; it sends its fix back as text. Claude Code puts the fix in. To read it before that, add to your request: "Show me the fix before you put it in."

[What the other agent can see and do](docs/whole-repositories.md#what-the-other-agent-can-see-and-do)

## Good to know

- Dalan cannot start Muse or ChatGPT. You tell them to take a job, or [set up Muse once](docs/workers/muse.md#let-muse-check-by-itself) to look for jobs by itself.
- Your computer must be on and online while they work.
- Dalan is an independent project. Muse belongs to Meta, ChatGPT to OpenAI and Claude to Anthropic. It uses the custom connectors that they offer; we have not asked them about it, and their terms apply.
- On a Mac, the trial is tested with a script in the place of opencode, and not yet with real agents.
- Dalan is at version 0.9, and one person maintains it.

**Stuck?** See [Troubleshooting](docs/cookbook/08-troubleshooting.md), or [open an issue](https://github.com/tnunamak/dalan/issues/new/choose) with the step and the message you saw. Leave out private links and codes.

[Getting started](docs/getting-started.md) · [Recipes](docs/cookbook/README.md) · [What runs where](docs/compatibility.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · Apache-2.0
