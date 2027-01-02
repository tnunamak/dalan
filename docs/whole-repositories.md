# Use Dalan on whole repositories

An agent in the cloud reads the GitHub repository you allow and sends back a patch. Send the job from your coding agent or a terminal.

Choose [Muse](workers/muse.md) in a country where it is available, or [ChatGPT](workers/chatgpt.md) on the web. Your account must allow custom MCP connectors with OAuth and tool calls. [Other agents](workers/README.md) have their own guides.

<a id="check-first"></a>

**Check this first for ChatGPT.** Open [Plugins](https://chatgpt.com/plugins) and look for **+ → Add custom MCP server**. If it is not there, and **Settings → Apps → Advanced → Developer mode** is not there either, this account cannot do Dalan jobs. Use [an agent on this computer](../README.md#connect-your-own-worker) instead.

The commands name the worker `muse`. The line for ChatGPT stands below each one in the setup; later, put `chatgpt` in place of `muse`. Keep that name where other guides use `assistant` or `helper`. In the app, name the connector **Dalan**. **Dalan Trial** is for the trial only.

## Install it

<a id="systemd"></a>

- On Linux, run `systemctl --user --no-pager status` before you install. A list of services means that Dalan can stay running here. If it says that it cannot connect, log in to this computer as your usual user, not through `su` or `sudo -i`, and run it again. On WSL, [turn on systemd](https://learn.microsoft.com/windows/wsl/systemd). If it still fails, as in most containers, use another computer for a cloud agent. [The trial](getting-started.md#try-the-example) works here.
- On a Mac, install as your usual user and stay logged in while jobs run.
- Already installed Dalan from the README? Skip `npm install -g @tnunamak/dalan`. Otherwise run it once. [Check where Dalan looks for Git and Python](getting-started.md#1-install).
- Have your repository on GitHub with your work committed and pushed. For a private repository, sign in with the [GitHub CLI](https://cli.github.com) on this computer using `gh auth login`.
- If you did the public trial, [save any results you want](service-setup.md#move-from-a-trial-to-a-service), then [stop and remove it](connect-muse-or-chatgpt.md#stop). If you set `DALAN_HOME` for the trial, run `unset DALAN_HOME`.

**1. Choose a web address.** The installer offers a public HTTPS address that stays the same. It tells you the cost and who can read the traffic. The usual offer is Tailscale, free for personal use. You need a Tailscale account, its app on this computer and, on Linux, `sudo` once. In a company's Tailscale network, an administrator must allow it. You don't need to buy a domain.

**2. Install the service.** Every program running under your account can use Dalan as you. If you accept that, type `y` at `Accept this and install?`. Use the command below unless you already run an HTTPS address.

```sh
dalan service install --worker muse --enable-workspace
```

For ChatGPT: `dalan service install --worker chatgpt --enable-workspace`

Follow the prompts to install the provider's app, sign in and allow the address. After each step, return to the terminal and type `y` when asked. Review the terms at `Use this route?` and type `y` to continue. If setup stops, finish the step it names and run the same command again. A cloud agent cannot reach `--local`.

<details>
<summary>I already run an HTTPS address</summary>

[Configure your server](service-setup.md#an-existing-reverse-proxy) to forward to `127.0.0.1:8789` and keep the public `Host` header. Dalan does not check that the address reaches it. Replace `YOUR_HOST` with your server's public name, and `muse` with `chatgpt` for ChatGPT, and run this instead:

```sh
dalan service install --worker muse --enable-workspace --public-url https://YOUR_HOST --port 8789 --target 127.0.0.1:8789
```

</details>

Look for `Dalan is installed and running.` It also names a file with a private link, for agents that cannot use the address of step 3. Leave that one closed.

<a id="connect"></a>

**3. Connect your agent.** Stay at the computer where you installed Dalan, and have the app ready. In a terminal, run:

```sh
dalan connect --worker muse
```

For ChatGPT: `dalan connect --worker chatgpt`

It prints an address that ends in `/mcp`, and waits. You have ten minutes. The address is no secret, so you can paste it into a chat. The code is one: type it only into this terminal.

- **Muse.** Ask in a chat, "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan. The address is ADDRESS", with the printed address in place of `ADDRESS`. When the card appears, press **Connect**.
- **ChatGPT.** In [Plugins](https://chatgpt.com/plugins), choose **+ → Add custom MCP server**. Review the warning and choose **Create as a plugin**. Name it `Dalan`, paste the address and select **OAuth** if asked. [If you see Developer mode instead](connect-chatgpt.md#chatgpt-user-setup).

Dalan's sign-in page opens and shows a code. Type the code in the terminal and press Enter. Dalan shows which app asks and what it may do. Type `yes` only if you started this sign-in. Look for `Connected as worker` and let the browser return to the app. For Muse, the command also prints a text that lets it look for jobs by itself. Keep it for step 7.

**Time over, or no sign-in has the code?** Nothing was connected. Run the command again and start the sign-in again in the app. To connect from your phone, see [this guide](workers/README.md#connect-from-your-phone).

**4. Allow a repository.** `--enable-workspace` turned on repository tools. Now choose what the worker may read. Replace `OWNER/REPO` with its name on GitHub, for example `you/shop`. Check that the reply lists your worker and repository.

```sh
dalan worker allow muse OWNER/REPO
```

For ChatGPT: `dalan worker allow chatgpt OWNER/REPO`

For a [draft pull request](getting-started.md#apply-or-publish-a-patch), request it when you send the job. This needs permission to publish and passing checks on your Linux computer.

**5. Send your first job.** Choose [a terminal](#from-a-terminal) or your coding agent. For Claude Code 2.1.292 or newer, install the plugin once:

```sh
claude plugin install dalan --marketplace tnunamak/dalan
```

Did you already run `dalan service plugins on` and the Claude Code line it printed? Then skip this command: two Dalan plugins show every tool twice.

For Codex CLI, run `dalan service plugins on`, then the `Codex:` line that it prints. To let Codex hand out work by itself, also add the Dalan line to `~/.codex/AGENTS.md`. [More about Codex](clients/codex-cli.md#let-codex-hand-out-work-by-itself)

Start a new session of your coding agent in the repository. For [another coding agent](clients/README.md), follow its guide. For this example, substitute your worker and your test command.

> Use Dalan to have Muse add a section to the README explaining how to run the tests. Have Muse run npm test on the change and return the patch, command, exit code and last lines of output. If it can't run the tests, ask it to say why. Show me the job ID and the patch before you apply it.

If your coding agent starts waiting without showing the job ID, run `dalan recent-jobs` in another terminal. If you see no job, check `/mcp` for Dalan in the new session. You can also [ask a question without sharing a repository](getting-started.md#give-your-connected-agent-a-job). [Background jobs](clients/claude-code.md#delegate-and-get-the-result) appear in `/tasks` on Claude Code 2.1.332 or newer. For later work you can ask as usual. Your coding agent may do small edits itself.

<a id="start-the-job"></a>

**Start the job.** Open the Muse chat with the connector, or type `@` in a ChatGPT chat and choose **Dalan**. Say "Take the next Dalan job." ChatGPT starts no job before you say it, so do this for each job. Review any requests to let the agent use Dalan. The job waits for your answer.

<a id="results"></a>

**6. Read what came back.** Replace `ID` with the job ID. You can run this even while your coding agent waits:

```sh
dalan get ID
```

Look for `Worker:` and the job's state. `queued` means it is waiting, `claimed` means a worker took it, and `finished` means a report came back. [If it stays queued](cookbook/08-troubleshooting.md#a-job-nobody-picks-up), check the same ID again. If the report says `blocked` or `failed`, read the reason before going on.

- **The worker's tests.** Read its report. If it sent the commands separately, look for `worker runs` and `output 1` below it. [See an example and how to read more output](features/reading-results.md#test-output).
- **Tests on your computer.** On Linux you can [let Dalan run them too](features/tested-results.md). The `Tests:` line tells you what Dalan recorded for the patch. This line is about tests that Dalan ran itself, not about the worker's. `Dalan has no test result for this change` is normal when you have not turned them on. On a Mac, Dalan does not run these checks.

Review the patch: `dalan apply ID --dry-run` names its files and the command that saves it for reading. Ask your coding agent to apply it if you want it, or run `dalan apply ID` yourself. Check `git diff` and run your project's tests after applying.

**7. Let Muse take jobs by itself.** Paste the text from the approval once into the same chat. `dalan worker prompt muse --for muse` prints it again. Muse then looks for jobs every 15 minutes, and you no longer have to ask for each one. Each check uses some of your allowance even when there is no job. Checks can run late and continue [until you stop them](workers/muse.md#let-muse-check-by-itself). In ChatGPT, ask in the chat for each job.

<a id="remove-dalan"></a>

**Remove Dalan.** Stop any [worker schedule](workers/README.md) and remove the connector in the app. The commands below remove the [service](service-setup.md#remove-the-service), plugin and command. Keep the folder the service names if you need its saved jobs or keys.

```sh
dalan service uninstall
claude plugin uninstall dalan
npm uninstall -g @tnunamak/dalan
```

With Codex CLI, use `codex plugin remove dalan@dalan-local && codex plugin marketplace remove dalan-local` in place of the second line, and delete the Dalan line from `~/.codex/AGENTS.md`.

<a id="from-a-terminal"></a>

## Ask from a terminal

After step 4, you can send the job yourself. In your repository, on the branch you pushed, replace `OWNER/REPO`, the worker name and the test command as needed. The command uses your current commit. Leave out `--change` for an answer without a patch. The worker gets the repository from GitHub, not the files in your folder.

```sh
dalan submit --worker muse --repo OWNER/REPO --base "$(git rev-parse HEAD)" --change --brief "Add a README section on running the tests. Run npm test on the change. Return the patch, command, exit code and last lines of output. If you cannot run it, say why."
```

Copy the `Request ID:` value for `ID`. [Ask the worker to start](#start-the-job), then run:

```sh
dalan wait ID
dalan get ID
```

If the wait times out, wait again with the same ID. [Read the report and test output](#results). For a completed patch, preview the files first:

```sh
dalan apply ID --dry-run
```

To read the patch, use the `dalan artifact` command it prints with a new filename in place of `NEW_FILE`. To keep the change, run the following in the same clean checkout, then run your tests:

```sh
dalan apply ID
git diff
```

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
