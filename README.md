# Dalan

**Your coding agent gets more done at once. It hands parts of your request to other AI agents in the cloud, and their finished work comes back to it.**

For example, you ask: "Make this library work in German, French, Spanish and Italian too. Each language gets its own grammar rules, a test file with at least 250 words, and a page in the docs." Your coding agent builds two of the languages, while another agent in the cloud builds the other two. They come back as a patch, and your agent adds them to your project, ready for you to look at.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature-phone-dark.png">
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature-phone.png">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature-dark.png">
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature.png">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature-phone-dark.gif">
  <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature-phone.gif">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature-dark.gif">
  <img src="https://raw.githubusercontent.com/tnunamak/dalan/main/.github/readme/feature.gif" width="100%" alt="Three steps. 1. Claude Code is asked: Add two things to this library, with tests. 2. It hands one of them to an agent in the cloud and builds the other itself. Its list shows both at work, side by side: main and dalan:dalan. 3. Both are in the project, and all 129 tests pass.">
</picture>

<sub>A real run with two other features, played faster. <a href="docs/demo.md">How it was recorded</a></sub>

Dalan is a small open-source program on your own computer. It works with your GitHub repositories and the accounts you already have. No API key.

[**Set it up**](#quickstart) · [Try it on an example project first](docs/getting-started.md#try-the-example)

You ask as you always do. Your coding agent decides what to hand out. Muse and agents on your computer then start by themselves; ChatGPT needs one short message from you for each job. The work comes back to the session that asked.

An agent that does a part of the work for another one is called a subagent. Your coding agent may already start some on your own computer. Dalan adds remote ones, in the cloud accounts that you already have, from any provider. They work side by side with the local ones, and your coding agent uses them in the same way.

- **Whole features, on your own GitHub repositories.** A remote subagent reads the repository and makes the change. Its report says which tests it ran, if any. You get a patch, or a [draft pull request](docs/features/steward.md#workers-you-trust) if you turn that on.
- **Several at once.** Connect more than one agent, and the parts of a big request run side by side.
- **From any provider.** Any agent that speaks MCP can be a subagent, under the account you have with it.

<a id="quickstart"></a>

## Set it up

You need Claude Code 2.1.292 or newer, or [Codex CLI](docs/clients/codex-cli.md), [Node.js](https://nodejs.org) 24 or newer, Git and Python 3.8 or newer, on macOS, Linux with systemd, or [WSL](docs/compatibility.md). Another coding agent? [See its guide](docs/clients/README.md).

For a subagent in the cloud, check two things first. For one on this computer, skip them.

- **Your cloud account can add a custom MCP connector.** In ChatGPT, open [Plugins](https://chatgpt.com/plugins) and look for **+ → Add custom MCP server**. [Not there?](docs/whole-repositories.md#check-first)
- **You can use Tailscale, or already run a public HTTPS address.** The cloud agent reaches your computer through that address. The installer can set one up with Tailscale, free for personal use. You need a Tailscale account, its app on this computer and, on Linux, `sudo` once. In a company's Tailscale network, an administrator must allow it.

**1. Install Dalan.** On Linux, run `systemctl --user --no-pager status` first. It must show a list of services. [An error instead?](docs/whole-repositories.md#systemd)

```sh
npm install -g @tnunamak/dalan
```

npm reports a permissions error, or `dalan` is not found? [Two lines repair it](docs/getting-started.md#1-install). Do not use `sudo`.

<a id="connect-your-own-worker"></a><a id="next-steps"></a>

**2. Connect a subagent.** Choose where the subagent runs:

- **In the cloud:** [Connect Muse, ChatGPT or another cloud agent and get your first change back](docs/whole-repositories.md). Finish there, including the steps for your repository and coding agent. After you paste one text, Muse looks for jobs every 15 minutes; a check can run late. ChatGPT takes a job only when you ask it: "Take the next Dalan job."
- **On this computer:** Dalan starts an agent for each job. **It works with your rights,** like any program that you start, so it can read and change your files and run commands without asking. With [opencode](https://opencode.ai) 2, once you have installed it and checked the version that runs in your shell (on a Mac, opencode 1 may not finish a job and can use many gigabytes of memory):

  ```sh
  dalan service install --worker helper --local --enable-workspace
  dalan worker run helper -- opencode run --standalone --auto
  ```

  The first command asks you to accept that programs on this computer can use Dalan as you: type `y`. The second one asks for six characters that it shows, then says `Waiting for jobs`. Leave it running. It takes each job by itself. [Other agents, and what they may do](docs/worker-run.md)

**3. Choose a repository.** Did you follow the guide for a cloud agent? Then this is done: go to step 4. Otherwise choose one that is on GitHub, with your latest work pushed, and add Dalan to Claude Code. A remote agent sees the allowed repository snapshots on GitHub and the job inputs you send; it does not see unpushed changes unless you include them in the job. Use the name of your subagent in place of `helper`. A private repository also needs the [GitHub CLI](https://cli.github.com), signed in.

```sh
dalan worker allow helper OWNER/REPO
claude plugin install dalan --marketplace tnunamak/dalan
```

**Codex CLI instead of Claude Code:** in place of the second line, run `dalan service plugins on`, then the `Codex:` line that it prints. To let Codex hand out work by itself, also add the line it prints to `~/.codex/AGENTS.md`. [More about Codex](docs/clients/codex-cli.md#let-codex-hand-out-work-by-itself)

**4. Work as always.** Start a new session of your coding agent in that repository, because an open one does not hand out work yet, and ask for something, for example:

> Make this library work in German, French, Spanish and Italian too. Each language gets its own grammar rules, a test file with at least 250 words, and a page in the docs.

You don't have to mention Dalan. An agent on this computer takes each job by itself. With ChatGPT, do mention Dalan: "Use Dalan for one part of this." Then open ChatGPT, type `@`, choose **Dalan** and say "Take the next Dalan job." Until you do, the job waits.

Your coding agent does small edits itself, hands out whole parts, and tells you when the work is back and [which tests ran](docs/whole-repositories.md#results). On Claude Code 2.1.332 or newer, [background jobs](docs/clients/claude-code.md#delegate-and-get-the-result) appear in `/tasks`.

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

Keep the computer on while jobs run. **Stuck?** See [Troubleshooting](docs/cookbook/08-troubleshooting.md), or [open an issue](https://github.com/tnunamak/dalan/issues/new/choose) without private links and codes. To remove Dalan, see [what to review first](docs/whole-repositories.md#remove-dalan).

Independent project: Muse belongs to Meta, ChatGPT to OpenAI and Claude to Anthropic. Dalan uses the custom connectors that they offer, and their terms apply.

[Getting started](docs/getting-started.md) · [Recipes](docs/cookbook/README.md) · [What runs where](docs/compatibility.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · Apache-2.0
