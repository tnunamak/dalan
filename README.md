# Dalan

**Your coding agent gets more done at once. It hands parts of your request to other AI agents in the cloud, and their finished work comes back to it.**

You ask for two things: "Add CSV export and a dark theme, with tests." Your coding agent builds the dark theme. At the same time, another agent in the cloud builds the export. When the export is done, your agent gets it back and adds it to your project, ready for you to look at.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse-phone-dark.png">
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse-phone.png">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse-dark.png">
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse.png">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse-phone-dark.gif">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse-phone.gif">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse-dark.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/preview/readme-1225/.github/readme/muse.gif" width="100%" alt="Three steps. 1. In a terminal, two of three tests fail, and Claude Code is told: Have Muse fix it with Dalan. 2. In Muse's own app, Muse takes the job and says that the tests pass. 3. Back in the terminal, all three tests are green.">
</picture>

<sub>A real run. Only the waiting is cut out. <a href="docs/demo.md">How it was recorded</a></sub>

You ask as you always do. Your coding agent decides what to hand out, and it goes on working meanwhile. You carry nothing from one window to another.

An agent that does a part of the work for another one is called a subagent. Your coding agent may already start some on your own computer. Dalan gives it remote ones: they run in the cloud, for example in your own Muse account. Your coding agent starts them as it starts its own.

- **Whole features, on your own GitHub repositories.** A remote subagent reads the repository, makes the change and can run the tests on its own machine. You get a patch, or a [draft pull request](docs/features/steward.md#workers-you-trust) if you turn that on.
- **Several at once.** Connect more than one agent, and the parts of a big request run side by side.
- **The accounts you already have.** Any agent that speaks MCP can be a subagent, from any provider. No API key.

Dalan is a small open-source program on your own computer. It carries the jobs out and the results back.

[**Set it up**](#quickstart) · [Try it on an example project first](docs/getting-started.md#try-the-example)

<a id="quickstart"></a>

## Set it up

You need Claude Code, [Node.js](https://nodejs.org) 24 or newer, Git and Python 3.8 or newer, on macOS, Linux or [WSL](docs/compatibility.md). Another coding agent? [See its guide](docs/clients/README.md).

**1. Install Dalan.**

```sh
npm install -g @tnunamak/dalan
```

<a id="connect-your-own-worker"></a><a id="next-steps"></a>

**2. Connect a subagent.** Choose where it runs:

- **In the cloud:** [connect Muse, ChatGPT or another cloud agent](docs/whole-repositories.md), then go on with step 3. Muse looks for jobs by itself, every 15 minutes, after you paste one text; ChatGPT takes one when you ask it to.
- **On this computer:** Dalan starts an agent for each job. **It works with your rights,** like any program that you start, so it can read and change your files. With [opencode](https://opencode.ai) 2, once you have installed it:

  ```sh
  dalan service install --worker helper --local --enable-workspace
  dalan worker run helper -- opencode run --standalone --auto
  ```

  The first command asks you to accept that programs on this computer can use Dalan as you: type `y`. The second one asks for six characters that it shows, then says `Waiting for jobs`. Leave it running. It takes each job by itself. [Other agents, and what they may do](docs/worker-run.md)

**3. Choose a repository** that is on GitHub, and add Dalan to Claude Code. Use the name of your subagent in place of `helper`. A private repository also needs the [GitHub CLI](https://cli.github.com), signed in.

```sh
dalan worker allow helper OWNER/REPO
claude plugin install dalan --marketplace tnunamak/dalan
```

**4. Work as always.** Open Claude Code in that repository and ask for something, for example:

> Add CSV export and a dark theme, with tests.

You don't have to mention Dalan. Claude Code hands out whole parts, does others itself, and tells you when the work is back. Meanwhile, the list under the prompt shows what is out. Small edits stay with Claude Code.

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
| **[Gemini CLI](docs/workers/gemini.md)** | ✔ | ✔ |
| **[Cursor, VS Code, Zed and others](docs/clients/README.md)** | | ✔ |
| **[Any agent that supports MCP](docs/workers/README.md)** | ✔ | ✔ |

## More you can do

- **Ask for one agent by name:** "Have Muse review my change before I merge it."
- **Hand out work [from a terminal](docs/whole-repositories.md#from-a-terminal),** also when your coding agent has reached its limit.
- **Let Dalan run the tests too,** [on your own Linux computer](docs/features/tested-results.md), before a result comes back.
- **Answer a question** that a subagent asks [in the middle of its work](docs/features/messaging.md).

## Where your code goes

- **To the company behind the subagent,** as if you had pasted it into its chat. It can read the repositories that you allow, and the text of its jobs. opencode's free models have providers too.
- **Not to Dalan's makers.** Dalan has no server of its own and never sees your passwords.
- **A cloud agent cannot touch the files on your computer.** Its change comes back as a patch, and your coding agent puts it in.
- **A cloud agent reaches Dalan through a web address.** If you use a temporary one, the service behind it could read or change what passes through.
- **Read a change like a pull request from a stranger** before you run it.

[What a subagent can see and do](docs/whole-repositories.md#what-the-other-agent-can-see-and-do)

---

Keep the computer on while jobs run. **Stuck?** See [Troubleshooting](docs/cookbook/08-troubleshooting.md), or [open an issue](https://github.com/tnunamak/dalan/issues/new/choose) without private links and codes. To remove Dalan, [three commands](docs/whole-repositories.md#remove-dalan).

Independent project: Muse belongs to Meta, ChatGPT to OpenAI and Claude to Anthropic. Dalan uses the custom connectors that they offer, and their terms apply.

[Getting started](docs/getting-started.md) · [Recipes](docs/cookbook/README.md) · [What runs where](docs/compatibility.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · Apache-2.0
