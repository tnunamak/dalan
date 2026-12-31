# Use Dalan on whole repositories

Once installed, Dalan runs in the background. Your coding agent hands out whole tasks by itself, and an agent in the cloud reads the repositories you allow and sends back a patch.

These steps are for Muse. For ChatGPT, type `chatgpt` wherever a command says `muse`. If the other agent runs on this computer, such as opencode, see [Getting started](getting-started.md#3-install-dalan-for-real-and-connect-a-worker): it needs no public address.

## Install it

Before you begin, check the [CLI prerequisites](getting-started.md#1-install), including Git and Python 3.8 or newer on Dalan’s service PATH. If you did the public trial, first [save the results you want to keep](service-setup.md#move-from-a-trial-to-a-service), then [stop and remove it](connect-muse-or-chatgpt.md#stop).

**1. Know what the web address needs.** An agent in the cloud reaches Dalan through a public web address that stays the same. The installer offers to set one up. It names the provider and says what that costs and who can read the traffic, before you agree. The usual offer is free for personal use; you need an account with that provider and its app on this computer. If you already have an HTTPS address that leads to this computer, use the second command in step 2.

**2. Install Dalan.** The installer first asks you to accept that any program you run on this computer can use Dalan. Then it leads you through what is missing for the address: usually the provider's app, the sign-in, and one page where you allow the address. At the end it shows the terms and asks `Use this route?`. If it stops at a step, finish that step and run the same command again. `--enable-workspace` lets the other agent work on repositories you allow. On Linux, Dalan needs systemd.

```sh
npm install -g @tnunamak/dalan
dalan service install --worker muse --enable-workspace
```

With an address that you already have, let it send everything to `127.0.0.1:8789` on this computer and keep the public `Host` header. Dalan does not check whether the address arrives. Put your address in place of `YOUR_HOST` ([what your server must pass on](service-setup.md#an-existing-reverse-proxy)):

```sh
npm install -g @tnunamak/dalan
dalan service install --worker muse --enable-workspace --public-url https://YOUR_HOST --port 8789 --target 127.0.0.1:8789
```

**3. Connect Muse.** The first command allows a sign-in for the next ten minutes. The second prints your private link from the default folder; if you chose another one, use the path that the installer printed.

```sh
dalan connect start --worker muse
cat ~/.local/share/dalan-service/resource-url
```

Within the ten minutes, add the link:

- **In Muse,** ask in a chat: "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan. Ask me for the URL in a form." Put the link in the form, not in the chat. Tell Muse that you are done, then press Connect on the card.
- **In ChatGPT,** in a browser: open [Plugins](https://chatgpt.com/plugins), then **+ → Add custom MCP server**. Accept the warning and choose **Create as a plugin**. Name it `Dalan`, paste the link, and choose OAuth if you are asked how to sign in.

Dalan's sign-in page opens in your browser and shows a code. Run `dalan connect pending` and look for the same code. If it is there, run the second command with that code in place of `CODE`. It shows a few characters and asks you to type them. If the code is not there, or the ten minutes are over, run `dalan connect start` again and connect once more; the link stays the same.

```sh
dalan connect pending
dalan connect approve CODE --worker muse
```

**Let it take jobs by itself.** The approval prints a text. Paste it into Muse once to request a check every 15 minutes. The checks go on until you stop them, and each one uses some of your Muse allowance. A check can run late or skip a turn; a queued job does not prove a worker has claimed it. If a job does not move, look in Muse for a question whether it may use Dalan: jobs wait until you allow it. [More, and how to stop it](workers/muse.md#let-muse-check-by-itself). For manual ChatGPT pickup, tell it: "Take the next Dalan job."

**4. Allow a repository.** Write its name as on GitHub, for example `you/shop`. A fix starts from code that is on GitHub, so commit and push first. You need Git and Python 3.8 or newer. A private repository also needs the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

```sh
dalan worker allow muse OWNER/REPO
```

**5. Add Dalan to Claude Code,** for all your projects.

```sh
claude plugin install dalan --marketplace tnunamak/dalan
```

The command needs Claude Code 2.1.292 or newer. Now start a new Claude Code session in the repository and ask for a feature, as you always do. You don't have to mention Dalan or Muse. For another coding agent, see [its guide](clients/README.md).

<a id="results"></a>

**6. Read what came back.** Claude Code tells you when a job is finished, shows you the change and, when you agree, puts it into your project. `dalan inbox` lists the finished jobs, and `dalan get ID` shows one: the report of the agent, which should name the tests it ran on its own computer and what came out, and a line that starts with `Tests:`. If that line says that Dalan has no test result, Dalan itself ran none; run your project's tests before you keep the change.

<a id="remove-dalan"></a>

Before removing Dalan, review the parts you actually use: worker schedules, client integrations, bridge service and saved job history. They have separate lifetimes. The commands below cover the installed service, Claude Code plugin and npm CLI, not every external schedule or client connection. Review the service’s questions and the printed location of preserved jobs and private keys before deciding what to retain. See the relevant [worker guide](workers/README.md), [client guide](clients/README.md) and [service guide](service-setup.md) for other installed pieces.

```sh
dalan service uninstall
claude plugin uninstall dalan
npm uninstall -g @tnunamak/dalan
```

[Getting started](getting-started.md) has the same steps in more detail, and says how Dalan can open a draft pull request from a patch.

<a id="from-a-terminal"></a>

## Ask from a terminal

This works with the installed version. Leave out `--change` to ask for an answer instead of a patch:

```sh
dalan submit --worker muse --repo you/shop --change --brief "Fix the failing cart test"
```

The job now waits until a worker takes it. A worker that looks for jobs by itself does that. If yours does not, tell it: "Take the next Dalan job." `dalan inbox` lists what came back in the last 72 hours (older ones: `dalan inbox --all --since all`), `dalan get ID` shows it, and `dalan apply ID --dir /path/to/your-copy` puts the patch into your copy of the repository. Review the diff and run your usual tests before treating the change as done.

In `dalan get ID --json`, a progress item with `source: "dalan"` was recorded by the bridge, not written as a worker note. Ordinary worker notes remain in the same progress history. Older items may not have a source marker; identical wording is not evidence that a note came from Dalan.

[Codex CLI, Cursor, Gemini CLI, VS Code, Zed and others](clients/README.md) work as well. To take a trial out of Codex CLI again, run `codex mcp remove dalan`.

## What the other agent can see and do

| It can | It cannot, through Dalan |
|---|---|
| Read the text of the jobs you send | Read a repository you have not allowed |
| Read files in the repositories you allow, except files with a usual name for secrets, such as `.env` | See changes you have not pushed, unless your agent puts them in the job |
| Send back a report or a patch | Change your files: you or your agent apply the patch |
| Ask you a question, if it is an agent in the cloud, such as ChatGPT | Merge anything, ever |
| On Linux, have Dalan run your tests, if you turn that on | Have Dalan run any other command, unless you add it |

**Secrets in a repository.** Dalan withholds files with the usual names for secrets, such as `.env`, `prod.env`, `terraform.tfvars` or `serviceAccountKey.json`. In the files it does pass on, it hides the passwords and keys that it recognizes. Both work from a [list of names and shapes](usage.md#what-counts-as-sensitive), so a secret with another name or shape can be read. Keep secrets out of the repository.

Treat a result like a pull request from someone you don't know: once it is applied, its code runs with your rights when the tests run. And every program that runs as you can use your Dalan as you.

**On a Mac,** Dalan does not run owner-host checks on a patch. No owner-host check does not mean no tests ran: a worker may report tests it ran on its own computer. Review that evidence and run your own tests before relying on the patch. On Linux, Dalan can [run checks first](features/tested-results.md).
