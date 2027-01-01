# Connect a worker client

A worker is any MCP client that signs in to a Dalan bridge with OAuth, claims a job, reports progress and finishes it. This guide has the exact steps for Claude Code, Codex CLI and opencode, and the requirements for any other client.

If your local agent only sends jobs to a hosted worker, skip this guide: see [Send jobs from a local coding agent](local-agent-requester.md).
Worker guides: [all workers](workers/README.md), [ChatGPT](workers/chatgpt.md), [Muse](workers/muse.md), [Strata](workers/strata.md), and [Claude chat](workers/claude-chat.md).


Start from the section that matches your bridge:

| Your bridge | Your client | Go to |
|---|---|---|
| `dalan try` is running on this computer | Claude Code or Codex CLI on this computer | [Claude Code](#native-cli-worker-claude-code) or [Codex CLI](#native-cli-worker-codex-cli), "From `dalan try`" |
| `dalan try` is running on this computer | opencode on this computer | [opencode](#cli-worker-opencode) |
| A bridge that you started by hand ([manual setup](manual-setup.md#step-by-step)) | Claude Code or Codex CLI on this computer | The same sections, "From a bridge you started by hand" |
| A bridge with a public HTTPS address ([service guide](service-setup.md)) | A client on another computer | [Native client on a remote HTTPS bridge](#native-client-on-a-remote-https-bridge) |
| A bridge with a public HTTPS address | ChatGPT, Muse (muse.ai), a hosted cloud agent, or Claude on the web | [Connect ChatGPT](connect-chatgpt.md), [Codex CLI to Muse](codex-to-muse.md) or [Claude cloud worker](claude-worker-onboarding.md) |

Install your client and sign in to it first: [Claude Code](https://code.claude.com/docs/en/quickstart), [Codex CLI](https://developers.openai.com/codex/cli/) or opencode. Check that `claude --version` or `codex --version` works; Dalan does not require a particular client.

## Requirements for any client

- **HTTP MCP with OAuth.** The client connects to the bridge's MCP URL and signs in through the bridge's built-in OAuth server.
- **An allowed callback.** OAuth returns to the client through a callback URI. The bridge accepts only the patterns that the owner allowed with `dalan connect allow-callback`; `dalan try` allows `http://127.0.0.1/callback` and `http://localhost/callback` on any port, and the [setup reference](setup-reference.md#callback-patterns) has the pattern rules.
- **A reachable bridge.** A client on the bridge computer can use `127.0.0.1`. A client on another computer needs a route to the bridge, and a hosted client needs a public HTTPS address.
- **A browser for sign-in.** For a native client with a loopback callback, open the sign-in page on the computer running that client's callback listener. For a hosted client, use the provider's browser sign-in flow.

The MCP URL contains a secret path, so give it only to the client that you connect.

### Hosted clients with a fixed run limit

If a hosted client stops each run after a fixed time, set its worker key and duration in milliseconds in `limits.json`, for example `"worker_run_cap_ms": {"hosted-worker": 600000}`. The bridge starts the clock when it first observes the acquisition; that is not the provider's session start or timeout receipt. Use one acquisition ID per run. A native batch shares one clock, and a job handed over in a finish reply inherits the same deadline. When no acquisition ID is supplied, a fresh standalone claim starts its own clock.

An unfinished claim loses authority at the deadline and returns to the queue on the next sweep, with its progress preserved. Existing checks for unsettled delivery or unverified host effects still apply. A lent command can continue under its own limits: reclaim the assignment in a new run and use `run_follow` rather than launching it again. Leave the setting absent for workers without a fixed cap. Set it before the next acquisition; it does not guess deadlines for work already claimed.

This timer does not depend on a final call from the client. Muse has no known fixed limit, so leave the setting out for it. See [Muse](workers/muse.md#what-to-expect).


## Job format versions

Workers receive assignments the bridge has already accepted, so a worker client does not negotiate the job format. A requester that builds jobs for another Dalan release can read the accepted versions and the `assignment_version_unsupported` refusal in [Versions](local-agent-mcp.md#versions). `GET /status` and the worker-facing server `serverInfo.version` both report the Dalan release.

## Native CLI worker: Claude Code

**From `dalan try`.** The bridge, the worker `local` and the callback pattern already exist. Register the server, then sign in:

```sh
claude mcp add --transport http --scope user local "$(cat ~/.local/share/dalan-trial/resource-url)"
claude mcp login local
```

If you passed `--home DIR` to `try`, read `DIR/resource-url` instead. `claude mcp login` opens the sign-in page and waits; in an interactive `claude` session, `/mcp`, then `local`, then **Authenticate** does the same. Approve the attempt by answering `y` in the `try` terminal; you do not run `dalan connect` commands.

**From a bridge you started by hand.** Allow the callback, open a pairing window, then register the server. Replace `WORKER` with the worker name that you initialized and `SECRET` with the `BRIDGE_PATH_SECRET` value (see [Worker setup](manual-setup.md#worker-setup)):

```sh
dalan connect allow-callback 'http://localhost/callback'
dalan connect start --worker WORKER
claude mcp add --transport http --scope user WORKER 'http://127.0.0.1:8799/SECRET/mcp'
```

Run `claude mcp login WORKER`; it opens the sign-in page and waits. (In an interactive `claude` session, `/mcp`, then `WORKER`, then **Authenticate** does the same.) In the owner shell, run `dalan connect pending --verbose`, check that the code, redirect and scopes match, and approve:

```sh
dalan connect approve CODE --worker WORKER --confirm-redirect REDIRECT
```

A native client needs the exact redirect that `pending` shows. Add `--replace` only to replace an existing connection.

**What you see.** Claude Code prints a sign-in URL and tries to open a browser. It uses `http://localhost:PORT/callback` with a random port, which is why the pattern uses `localhost`. It asks for the scopes `dalan.read dalan.work t3.read t3.write` (or the older `dot-bridge.*` names); Dalan accepts them, and the `t3.*` scopes give no extra access. The client name in `pending --verbose` is `Claude Code (WORKER)`.

**Check:** `claude mcp login` prints `Authenticated with "WORKER". Its tools are now available in Claude Code.`

**Run the job.** Submit a job with `--consumer owner-digest`, then prompt Claude Code to use only the Dalan server: list pending jobs, claim the job, report progress and finish it. If your Claude Code account has other MCP connectors, name the server in the prompt so the worker does not use them. `dalan wait REQUEST_ID` returns `finished` when the job is done.

To remove the registration later, run `claude mcp remove --scope user WORKER`.

## CLI worker: opencode

This recipe was tried with opencode 1.19.6, the version `npm install -g opencode-ai` gave on 2026-12-23. With npm 12, write `npm install -g --allow-scripts=opencode-ai opencode-ai`; without that, opencode does not start. opencode 2 is another package, `@opencode/cli`, and this recipe has not been tried with it. opencode's own free models work, so it needs no account. If `opencode --version` shows another version, check its documentation for the settings below.

Give the worker a folder of its own. Settings in that folder apply only to runs started there, so your other opencode sessions do not get the worker's tools. opencode can read files in the folder, so keep secrets out of it.

```sh
mkdir -p ~/dalan-worker && cd ~/dalan-worker
```

Write `opencode.json` there, with the bridge as its only extra server. `URL` is the worker connector URL: for `dalan try`, the text in `~/.local/share/dalan-trial/resource-url` (with `--home DIR`, `DIR/resource-url`); for a service, the text in the file whose path `dalan service install` printed (`~/.local/share/dalan-service/resource-url` by default).

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": { "local": { "type": "remote", "url": "URL" }, "dalan": { "enabled": false } },
  "permission": { "bash": "deny", "edit": "deny", "webfetch": "deny", "websearch": "deny", "execute": "deny", "external_directory": "deny" }
}
```

Keep the `dalan` line. `dalan setup --client opencode` puts the tools for *sending* jobs, under the name `dalan`, in your user-wide settings, and a worker that sees them calls them and does not take its own job. The line switches them off in this folder only. Do not use `opencode mcp add` for the worker: it writes to your user-wide settings.

For `dalan try`, also load the guidance it writes for the model, by adding `"instructions": ["~/.local/share/dalan-trial/worker-instructions.md"]` to the same file. If the trial home is not the default, use the `worker-instructions.md` file in the selected trial home.

Sign in from the worker folder, and approve the attempt: answer `y` in the `try` terminal, or run the `dalan connect approve` command that `dalan connect pending` shows. Wait for opencode to finish; running another `opencode mcp` command while it waits can break the sign-in.

```sh
opencode mcp auth local
```

Give it a job. Replace `PROMPT` with the prompt that `try` printed, or with the output of `dalan worker prompt NAME`:

```sh
opencode run --auto "PROMPT"
```

`--auto` approves every tool call that `opencode.json` does not deny, including the Dalan tools. With this configuration the worker cannot fetch a page, run a command or edit a file on its own computer. An opencode release that adds a tool can change this; check your configuration again after an upgrade. Add `-m PROVIDER/MODEL` to choose a model.

### Let Dalan start it for each job

opencode does not start by itself. On the bridge computer, this waits for jobs and starts it for each one. It then has your own rights, and can edit files and run any command without asking:

```sh
dalan worker run NAME -- opencode run --standalone --auto
```

This does not use the folder above: opencode runs in the job's folder, with your own opencode settings. OpenCode 1.x does not know `--standalone`; leave it out there, and use Dalan 0.9.112 or newer. **On a Mac, use opencode 2:** opencode 1 may not finish its job there, and can use many gigabytes of memory. Read [worker run](worker-run.md) first. For a worker on another computer, see [waking a worker](pull-workers.md).

To remove the worker, run `opencode mcp logout local` in its folder, then delete the folder.

## Native CLI worker: Codex CLI

This recipe uses a loopback bridge, built-in OAuth and a plain shell as the requester; it needs no public URL.

**From `dalan try`.** Register the server under the name `local`:

```sh
codex mcp add local --url "$(cat ~/.local/share/dalan-trial/resource-url)"
```

If you passed `--home DIR` to `try`, read `DIR/resource-url` instead. Approve the attempt by answering `y` in the `try` terminal, then send the worker the prompt that `try` printed.

**From a bridge you started by hand.** Allow the callback, open a pairing window, then register the server. Replace `WORKER` and `SECRET` as in the Claude Code section:

```sh
dalan connect allow-callback 'http://127.0.0.1/callback'
dalan connect start --worker WORKER
codex mcp add WORKER --url 'http://127.0.0.1:8799/SECRET/mcp'
```

**Sign in.** `codex mcp add` writes the server to `~/.codex/config.toml` and starts the OAuth sign-in at once. It prints an authorization URL and does not return until the attempt is approved. There is no separate `codex mcp login` step the first time; use `codex mcp login WORKER` only to sign in again later.

1. Open the printed URL once, in one browser on the same computer, and leave the tab open. The page shows a pairing code and checks again every few seconds. Codex picks a random callback port; the portless pattern admits it.
2. Approve that exact code: from `dalan try`, check that the code and redirect match the page, then answer `y` in the `try` terminal. From a bridge you started by hand, run `dalan connect pending`, match the code, and run the same `dalan connect approve` command as in the Claude Code section.
3. **Check:** the page finishes and `codex mcp add` returns with `Successfully logged in.`

Each visit to the URL starts a new attempt with its own code, and only a live attempt can be approved. The bridge answers `Connection attempt invalid or expired` for an attempt that it no longer holds, for example when a script fetched the URL without keeping the page open, or when a different attempt's code was approved. If you see that error, stop `codex mcp add` (Ctrl-C), run `codex mcp remove WORKER`, and start again from `codex mcp add`.

**Run the job in an interactive session.** Start `codex`, paste the job prompt, and allow the Dalan tool calls when Codex asks.

**Run the job without a screen (`codex exec`).** `codex exec` has no one to ask, so its approval policy is `never`, and Codex refuses every MCP tool call that needs approval:

```text
MCP tool call requires approval, but approval policy is never
```

Approve only the five tools that the job needs, for this server only. Add this to `$CODEX_HOME/config.toml` if `CODEX_HOME` is set, otherwise to `~/.codex/config.toml`, with the server name that you passed to `codex mcp add` in place of `acme`:

```toml
[mcp_servers.acme.tools.list_pending]
approval_mode = "approve"
[mcp_servers.acme.tools.get]
approval_mode = "approve"
[mcp_servers.acme.tools.claim]
approval_mode = "approve"
[mcp_servers.acme.tools.progress]
approval_mode = "approve"
[mcp_servers.acme.tools.finish]
approval_mode = "approve"
```

Every other tool of that server, and every other server, still needs approval and fails under `codex exec`. Do not use `--dangerously-bypass-approvals-and-sandbox` instead: it turns off all approvals and the sandbox for everything the model does. A job that uses repository tools (`list_files`, `read_file` and others) needs those names added the same way. `default_tools_approval_mode = "approve"` under `[mcp_servers.acme]` approves every tool of the server, including tools added later; prefer the per-tool list. Without one of these forms the call fails with the message above.

Run `codex exec` from a Git repository that you trust. Outside a Git repository, Codex stops with `Not inside a trusted directory and --skip-git-repo-check was not specified`. If you have no such repository, make an empty directory for the worker, change into it, and add `--skip-git-repo-check` after `codex exec`; add it only in a directory that you trust. Replace `REQUEST_ID` with the `request_id` that `dalan submit` returned and `acme` with your server name:

```sh
codex exec "Use the acme MCP server (Dalan) to list pending work. Find only REQUEST_ID, claim it, read its brief and cancellation state, report progress, and finish that repository-free text job exactly as instructed. Keep the returned claim_id for progress and finish. Do not claim other jobs, read files, run commands or call external services. If the job is missing or cancelled, stop and report that." < /dev/null
```

The `< /dev/null` stops Codex from waiting on standard input. **Check:** the worker calls `list_pending`, `claim`, `progress` and `finish`, and `dalan wait REQUEST_ID` returns `finished`.

To remove the registration later, run `codex mcp remove WORKER`, then delete any `[mcp_servers.WORKER.tools.*]` tables that remain in `config.toml`.

## Native client on a remote HTTPS bridge

A native client (Codex CLI, Claude Code) on another computer can use a bridge that has a public HTTPS address. The client still uses a loopback callback on its own computer, so the owner must allow that exact host and path on the bridge: `dalan connect allow-callback 'http://127.0.0.1/callback'` for Codex CLI, or `dalan connect allow-callback 'http://localhost/callback'` for Claude Code. Leave out the port; the client chooses it. `localhost` needs its own allow command and resolves on the client's computer. Other HTTP callbacks stay refused; a callback that is not loopback must use HTTPS.

Nothing proves who a native client is, neither its name nor its loopback host. The person at the client reads the pairing code from the browser page on their computer and tells the owner over a trusted channel. The owner compares it with `dalan connect pending` and approves that code with `--confirm-redirect` set to the exact redirect shown; the flag catches a typo only. Registration alone grants no access.

Each attempt has its own code: approving one code approves no other. Approve only the code that your own browser page shows, even if it is not the newest: anyone who has the connector address can start a newer one. Many attempts during an open window can fill the limit of five pending attempts; `dalan connect reset` clears them. If a code matches no pending entry, run `dalan connect pending` and compare the codes before you retry.

### Worked example: Codex CLI on another computer

This example uses a bridge from `dalan service install --worker NAME` ([service setup](service-setup.md)) and Codex CLI on the worker computer. No reverse proxy and no domain of your own are involved.

1. On the bridge computer, allow the callback and open a pairing window:

   ```sh
   dalan connect allow-callback 'http://127.0.0.1/callback'
   dalan connect start --worker NAME
   ```

2. Copy the private connector URL file that install printed (`resource-url` in the service home, `~/.local/share/dalan-service/resource-url` by default) to the worker computer over a trusted channel such as `scp`, and keep it at mode 0600, because it holds the bridge's secret path.
3. On the worker computer, add the server. The command prints an authorization URL and waits:

   ```sh
   codex mcp add NAME --url "$(cat resource-url)"
   ```

4. On the worker computer, open the printed URL once in a browser and leave the tab open. Read the pairing code from the page. Each visit starts a new attempt with a new code, so use the code from the page that you keep.
5. On the bridge computer, run `dalan connect pending`. Compare the code and the redirect with the page, then run `dalan connect approve CODE --worker NAME --confirm-redirect REDIRECT`.
6. **Check:** `codex mcp add` ends with `Successfully logged in.` Add the five tool approvals from the [Codex CLI section](#native-cli-worker-codex-cli) to the worker computer's `config.toml`. Submit the README's first job with `--worker NAME`, run `codex exec` on the worker computer, then use `dalan wait`, `get` and `decide` on the bridge computer.

To undo it, run `codex mcp remove NAME` on the worker computer, and `dalan service uninstall` on the bridge computer; that removes the service and its public route.

## Worker names and more than one worker

A worker name labels one connection and its job queue; it loads no vendor-specific code. Use a lowercase name of up to 32 characters that starts with a letter and contains letters, digits, `_` or `-`; `pool` and `unknown` are reserved.

`try` and the README use the name `local`. To use another name, initialize it in a new bridge home and use it in every command that names a worker.

From the Dalan source checkout, initialize the new home and start its bridge in the first terminal:

```sh
export DALAN_HOME="$HOME/.local/share/dalan-personal"
export DALAN_LOOPBACK=1 DALAN_AUTH_MODE=builtin DALAN_PORT=8799
dalan init --worker personal --public-url http://127.0.0.1:8799
HOME="$DALAN_HOME" node src/server.mjs
```

Leave that terminal running. If `8799` is occupied, choose a free port and use it in both `DALAN_PORT` and the public URL. In a second terminal, export the same `DALAN_HOME` and follow the [manual worker setup](manual-setup.md#worker-setup), replacing `local` with `personal`. That sequence allows the callback, opens a pairing window, registers the client, and approves its actual pending code.

Run one `allow-callback` command, for the callback that your client really uses. For a native client, add `--confirm-redirect REDIRECT` to the approve command, with the exact redirect that `pending` shows. A fresh `init` creates one worker, refuses to overwrite an existing profile, grants no repositories and no T3 Code access, and sets execution to `none`. Approval binds the connection to that worker. Changing the model or vendor in the client does not change the connection or its repository grants.

For repository work, grant exact repositories with `dalan worker allow personal OWNER/REPO`. Workspace tools, host checks and repository grants are separate controls; see the README's [repository job](getting-started.md#separate-repository-assignment) and [operations](operations.md) before you enable execution. A finished job is separate from owner acceptance, patch application and merge authority. See [pull workers](pull-workers.md) for schedules and wake signals after the first job works.

These examples use built-in OAuth, while an external OAuth issuer uses connection identity records in the worker profile; see [authentication profiles](portable-auth-profile.md). A deployment with several workers must configure each identity explicitly.

## Operator-registered tools

This is an advanced feature; a first job does not need it. The owner can give a worker an extra ability without making the worker's client refresh its tool list. The owner registers a tool on the bridge and grants it to a worker. The worker finds it with `list_tools` and runs it with `call_tool_read` or `call_tool_write`. These three tools are in every catalog profile except `legacy-v46`, and a registry change never changes `tools/list`.

The registry ships with one handler kind, `t3_post`. It posts a message to one fixed T3 Code thread. A `t3_post` tool must have `"class": "write"`, because a post is a write effect. Registration refuses any other class and names the class that is required. Custom handler kinds, for example a command handler, are planned. They are not available yet, and the registry cannot run an arbitrary command.

Save this as `owner_message.json` and replace `THREAD_ID` with the ID of the thread that receives the messages. The bridge computer needs the `t3-post` command on the bridge's `PATH`.

```json
{
  "name": "owner_message",
  "description": "Send a question or a blocker to the owner.",
  "class": "write",
  "inputSchema": {
    "type": "object",
    "properties": {
      "kind": { "type": "string", "enum": ["question", "blocker"] },
      "text": { "type": "string", "minLength": 1, "maxLength": 2000 }
    },
    "required": ["kind", "text"],
    "additionalProperties": false
  },
  "handler": { "kind": "t3_post", "thread_id": "THREAD_ID" }
}
```

On the bridge computer, run these commands. `WORKER` is the name of a configured worker.

```sh
dalan tool add --file owner_message.json
dalan tool grant owner_message WORKER
dalan tool list
```

A new tool is denied to every worker until you grant it. `dalan tool list` shows each tool, its class and its granted workers. There is no command to disable or edit a tool. To change one, remove it and add the new file. A grant is lost when you remove the tool, so grant it again.

The worker calls `list_tools`. The reply holds `registry_version` and, for each tool, its `class` and `schema_hash`. Then the worker calls `call_tool_write` with `tool`, `arguments`, the `schema_hash` from `list_tools`, and an `idempotency_key` that is new for each message:

```json
{ "tool": "owner_message", "arguments": { "kind": "question", "text": "Which branch should I use?" },
  "schema_hash": "<from list_tools>", "idempotency_key": "<new for each message>" }
```

**Remove it when you are done.** Run these only after completing the worker call:

```sh
dalan tool revoke owner_message WORKER
dalan tool remove owner_message
```

If the registry changed, the call fails with `stale_registry`. Call `list_tools` again and use the new `schema_hash`. Limits, retries and errors for `owner_message` are in [the T3 guide](t3-reverse-control.md#adding-abilities-without-a-refresh).

**A grant is standing authority.** The bridge has no per-call approval step. After you grant a tool, the worker can call it until you revoke the grant or remove the tool. A revoke or a remove also discards the messages that worker queued but the bridge has not yet delivered. A grant to a name that is not a configured worker has no effect, so check the spelling.

## Optional integrations and compatibility

Ordinary worker jobs need neither of these integrations.

- **T3 Code** is a separate desktop app for running coding agents. Dalan can give a worker tools that read T3 Code threads or post to one. These tools act outside a job claim. The registered `t3_post` tool above needs only its own tool grant and the `t3-post` command. The thread tools need the server setting `DALAN_ENABLE_T3_TOOLS=1`, the worker's `t3` capability and the `t3` command on the service's `PATH` (or `DALAN_T3_COMMAND`); with a named-worker profile, the bridge does not start if the setting is on, a worker has the capability and `t3` is missing. The `t3code` name is now the T3 desktop app; Dalan never calls it. Owner notification tools need the same capability. A fresh worker has none of this access. Grant it only deliberately; see [T3 authority](t3-reverse-control.md).
- **ACP** (Agent Client Protocol) is a separate protocol that Dalan's optional requester adapter uses to connect a background job to T3 Code. The `integrations/t3/acp-kit` source library supplies that adapter's session, locking and prompt helpers. It is not a worker SDK, and an MCP worker does not need it. Advanced adapter settings: `DALAN_ACP_BUILD_OWNERS` is the comma-separated allowlist of repository owners for builds, and `DALAN_ACP_REPO_CONFIG` selects the repository exclusion file. The older `DOT_ACP_*` names still work.

Use `dalan` and `DALAN_*` settings for new installations. `DOT_BRIDGE_*` settings, old data directories, `dot-bridge.*` OAuth scopes and installed `dot-bridge` unit names are compatibility names from earlier versions; they do not limit which client can be a worker. Do not rename populated directories or edit wire identifiers to match a worker's name.

Callback handling, tool-list refresh and wake support vary by client, so watch the first job in your client before you rely on unattended work.
