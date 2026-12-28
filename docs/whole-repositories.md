# Use Dalan on whole repositories

Once installed, Dalan runs in the background. Your coding agent hands out whole tasks by itself, and an agent in the cloud reads the repositories you allow and sends back a patch.

These steps are for Muse. For ChatGPT, type `chatgpt` wherever a command says `muse`. If the other agent runs on this computer, such as opencode, see [Getting started](getting-started.md#3-install-dalan-for-real-and-connect-a-worker): it needs no public address.

## Install it

Before you begin, check the [CLI prerequisites](getting-started.md#1-install), including Git and Python 3.8 or newer on Dalan’s service PATH.

**1. Get a web address that stays the same.** If you have none, start with step 2: the installer then changes nothing and prints your choices. [How this works](service-setup.md#how-your-bridge-gets-a-public-address)

**2. Install Dalan.** The installer asks you to accept that any program you run on this computer can use Dalan, and then to approve the address from step 1. `--enable-workspace` lets the other agent work on repositories you allow. On Linux, Dalan needs systemd.

```sh
npm install -g @tnunamak/dalan
dalan service install --worker muse --enable-workspace
```

**3. Connect Muse.** The first command allows a sign-in for the next ten minutes. The second prints your private link from the default folder; if you chose another one, use the path that the installer printed. Within that time, add it to Muse as in [step 2 of the trial](connect-muse-or-chatgpt.md#2-add-the-link-to-muse-or-chatgpt), but name it `Dalan`. You approve it differently, as shown below.

```sh
dalan connect start --worker muse
cat ~/.local/share/dalan-service/resource-url
```

Muse opens a page with a code. Run `dalan connect pending` and look for the same code. If the code is not there, start this step again. If it is, run the second command with that code in place of `CODE`, and type what it asks for.

```sh
dalan connect pending
dalan connect approve CODE --worker muse
```

**Let it take jobs by itself.** The approval prints a text. Paste it into Muse once: from then on, Muse looks for jobs every 15 minutes. [More, and how to stop it](workers/muse.md#let-muse-check-by-itself). ChatGPT takes a job when you tell it: "Take the next Dalan job."

**4. Allow a repository.** Write its name as on GitHub, for example `you/shop`. A fix starts from code that is on GitHub, so commit and push first. You need Git and Python 3.8 or newer. A private repository also needs the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

```sh
dalan worker allow muse OWNER/REPO
```

**5. Add Dalan to Claude Code,** for all your projects. If you did the trial and have not removed it yet, first [remove it](connect-muse-or-chatgpt.md#stop).

```sh
claude plugin install dalan --marketplace tnunamak/dalan
```

The command needs Claude Code 2.1.292 or newer. Now start a new Claude Code session in the repository and ask for a feature, as you always do. You don't have to mention Dalan or Muse. For another coding agent, see [its guide](clients/README.md).

<a id="remove-dalan"></a>

To remove Dalan, run these, and remove Dalan from Muse or ChatGPT. The first command asks whether to remove the public address; answer `y`. It also moves your jobs and private keys to a folder and prints its name. Delete that folder if you no longer want them.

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

A worker that looks for jobs by itself takes it. If yours does not, tell it: "Take the next Dalan job." `dalan inbox` lists what came back in the last 72 hours (older ones: `dalan inbox --all --since all`), `dalan get ID` shows it, and `dalan apply ID --dir /path/to/your-copy` puts the patch into your copy of the repository.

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

**On a Mac,** Dalan does not run its own checks on a patch, though the worker may have run tests, so run your tests after you apply one. On Linux, Dalan can [run them first](features/tested-results.md).
