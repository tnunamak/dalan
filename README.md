# Dalan

**Let Claude Code hand work to Muse or ChatGPT, and get the result back in your terminal.**

Claude Code is stuck on a bug, or you want another model to look at a change before you merge it. Tell Claude Code to give the job to [Muse](https://muse.ai), Meta's AI agent, or to ChatGPT. Dalan, a small open-source program on your computer, passes the job on and brings the answer back, so you don't copy files from one window to the other. Each agent works under the account that you have with it, without an API key.

You need macOS or Linux, [Node.js](https://nodejs.org) 24 or newer, and Git. On Linux, also install `bubblewrap`, which Dalan uses to keep an agent in its folder. [Try it without an account](#quickstart) first, then [connect Muse or ChatGPT](#connect-your-own-worker).

<picture>
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse-phone.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/muse.gif" width="100%" alt="Two windows. Left, a person asks Claude Code to have Muse fix a failing test. Right, Dalan reports on the job: queued, taken by Muse, finished. Claude Code puts the fix in, and all three tests pass.">
</picture>

<sub>A real run with Muse on a small example project. It took 2 minutes 46 seconds; the waiting is sped up. Here Muse was already looking for jobs. Otherwise you tell it: "Take the next Dalan job." <a href="docs/demo.md">How it was recorded</a></sub>

## What you can say to Claude Code

- "You've tried this test three times. Have Muse fix it with Dalan."
- "Have Muse review my uncommitted change with Dalan before I merge it."

When Claude has reached its limit, you can send a job [from a terminal](docs/whole-repositories.md#from-a-terminal) and read the result there.

<a id="quickstart"></a><a id="other-agents"></a>

## Try it without an account

This trial shows the whole way there and back, on an example project and without a public address. The job is done by [opencode](https://opencode.ai), a coding agent that you install on your own computer. It uses a free model on the internet, whose provider can read the example.

You need Claude Code, or opencode in its place. On Windows, use WSL.

**1. Start Dalan.** Leave it running after `✔ Self-check passed`. Its first line names the trial's folder, normally `~/.local/share/dalan-trial`; if yours is different, use it in the commands below.

```sh
npx @tnunamak/dalan try --local
```

**2. Let opencode do the jobs.** Run this in a second terminal. If the first terminal shows a line for Claude Code, it did not find opencode yet; use the lines below. With `--auto`, opencode works without asking you, but Dalan keeps it in its job's folder: it cannot change your other files or read your home folder. If your computer can't do that, Dalan says so and asks you before anything runs. opencode can still use the network, and servers on this computer.

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker run local -- opencode run --standalone --auto
```

This installs opencode 2. `--allow-scripts` lets its package finish the installation, which npm 12 otherwise prevents. Without `--standalone`, Dalan cannot stop its work.

If you already have opencode 1, the first line stops with `EEXIST`. Remove the old one with `npm uninstall -g opencode-ai` and run the line again. Or keep it, and use only the second line, without `--standalone`.

Both terminals now show a code, so that you know who asks to be let in. If it is the same, type `y` in the first one. opencode does a small test job; type `y` again to accept its report. The free model has a usage limit, which everyone behind the same internet address shares. When it is reached, the second terminal says so. You can wait, or let another agent on your computer do the job: that terminal shows the line for it. If Claude Code had already asked for a fix by then (step 3), tell it after you run that line: "The runner is back. Wait for the job again." If the job had already come back as blocked, ask for the fix again.

**3. Ask from Claude Code.** In a third terminal, go to the example project that Dalan has put on your computer. It is a small shop. In a new trial, two of its three tests fail.

```sh
cd ~/.local/share/dalan-trial/example
claude mcp add dalan --env DALAN_HOME="$HOME/.local/share/dalan-trial" -- npx -y @tnunamak/dalan mcp
claude
```

Claude Code first asks whether you trust this folder. Choose "Yes"; "No, exit" is preselected. Then say:

> npm test fails. Have another agent fix it with Dalan.

Claude Code may ask before it uses Dalan. It sends the files to opencode, waits for the fix, puts it in and runs the tests again, and all three should pass. To decide for yourself, add: "Show me the fix before you put it in."

<details>
<summary>You work in opencode, not in Claude Code?</summary>

<br>

In step 3, run this in the place of the two `claude` lines, then start `opencode` and say the same. Have 4 GB of memory free, because opencode then runs twice: once to ask, and once to do the job.

```sh
DALAN_HOME="$HOME/.local/share/dalan-trial" npx @tnunamak/dalan setup --client opencode --write
```

To take Dalan out again, delete the `dalan` entry in `~/.config/opencode/opencode.json`.

</details>

Once Muse or ChatGPT is connected, it takes the place of opencode here.

**To remove the trial,** press Ctrl-C in the first two terminals and close Claude Code, which could otherwise write its entry back. Run `claude mcp remove dalan --scope local` in the example's folder, then delete `~/.local/share/dalan-trial`.

<a id="connect-your-own-worker"></a><a id="next-steps"></a>

## Connect Muse or ChatGPT

You need one of these:

- **Muse,** which Meta doesn't offer everywhere yet.
- **ChatGPT,** where you can add a [custom MCP server](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). It works with our personal plan. OpenAI's help page names only Business, Enterprise and Edu, so we can't promise it for every personal plan.

[Claude Duet](docs/workers/claude-chat.md), Anthropic's cloud agent, does jobs too.

Both work in the cloud, so they need a web address to reach Dalan on your computer. Dalan can open a free, temporary address for up to three hours. An outside service provides it, and could in most cases read or change what passes through. Dalan names that service and asks you before it opens the address. An agent gets in only after you approve its code.

**[Connect Muse or ChatGPT, step by step](docs/connect-muse-or-chatgpt.md)**

After that, a job takes two sentences: "Have Muse fix it with Dalan" in Claude Code, and "Take the next Dalan job" in Muse.

Both do jobs every day on the maintainer's installed Dalan. The short setup on that page has not yet been done from start to finish with a real Muse or ChatGPT. If a step looks different for you, please [tell us](https://github.com/tnunamak/dalan/issues/new/choose).

## Use it on your own repositories

Once you install Dalan, it runs in the background. Muse or ChatGPT can then read the GitHub repositories that you allow, and send back a patch. [Set it up for whole repositories](docs/whole-repositories.md)

## Where your code goes

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-dark.svg">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/how-light.svg" width="100%" alt="Claude Code sends a job to Dalan on your computer. Muse or ChatGPT takes the job from Dalan and sends the result back to it. Claude Code collects the result, and you decide whether to use it.">
</picture>

- Dalan has no server of its own, and nothing you send goes to its makers.
- What the other agent reads goes to the company behind it, such as Meta or OpenAI, as if you had pasted it into the chat. With opencode, it goes to the provider of the model.
- Dalan never sees your password for Muse or ChatGPT.
- An agent in the cloud cannot change your files through Dalan. You or Claude Code put its fix in. Read it first, like a pull request from someone you don't know.

[What the other agent can see and do](docs/whole-repositories.md#what-the-other-agent-can-see-and-do)

## Good to know

- Dalan cannot start Muse or ChatGPT. You tell them to take a job, or [set up Muse once](docs/workers/muse.md#let-muse-check-by-itself) to look for jobs by itself.
- Your computer must be on and online while they work.
- Dalan uses the custom connectors that Muse and ChatGPT offer. We have not asked Meta or OpenAI about it; their terms apply.
- On a Mac, the trial is tested with a script in the place of opencode, and not yet with real agents.
- Dalan is at version 0.9, and one person maintains it.

You can also ask from [Codex CLI, Cursor, Gemini CLI, VS Code and others](docs/clients/README.md), and [other agents](docs/workers/README.md) can do the jobs.

**Stuck?** See [Troubleshooting](docs/cookbook/08-troubleshooting.md), or [open an issue](https://github.com/tnunamak/dalan/issues/new/choose) with the step and the message you saw. Leave out private links and codes.

[Getting started](docs/getting-started.md) · [Recipes](docs/cookbook/README.md) · [What runs where](docs/compatibility.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · Apache-2.0
