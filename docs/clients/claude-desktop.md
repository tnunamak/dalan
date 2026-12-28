# Use Dalan from Claude Desktop

On a supported local bridge host, the Claude Desktop profile starts `dalan mcp` over stdio. The agent can submit a job, answer a worker's question, and come back for the result. The profile and setup format are verified in the source; that is not an end-to-end test of an installed Desktop app.

## What Claude Desktop supports

The `claude-desktop` row in `src/requester-client-profile.mjs` sets the local stdio behavior below. The agent has no terminal in this setup, so any commands in this guide are for you to run:

| Feature | Claude Desktop | What Dalan offers instead |
| --- | --- | --- |
| stdio MCP servers | yes | `dalan mcp` over standard input and output |
| Native MCP Tasks (`dalan_delegate`, `tasks/get`) | no | `dalan_submit`, then `dalan_wait` and `dalan_result` |
| Push / wake of an idle client | no | `dalan_wait` polls; call it again on `status: timeout` |
| Elicitation (server asks mid-call) | no | questions arrive as job state; `dalan_questions` and `dalan_answer` |
| Host shell or file tools | no | the agent's only tools are the MCP servers you configure; terminal steps are yours (see Limits) |
| Subagents / chaining | no | one conversation delegates one job at a time; a follow-up is a new job |
| Agent-to-agent messaging | no | `dalan_inbox` lists finished results you have not read; `dalan_note`, `dalan_tell` and `dalan_untell` still send a note to a job or a message to a worker |

With the [short list](../local-agent-mcp.md#the-short-list) that a new entry gets, `dalan_note` and `dalan_tell` are reached through `dalan_more` (a message then needs a `request_id`), and to take a message back you run `dalan untell`.

## Which platforms this covers

The profile lists possible client settings locations. They are separate from
where the Dalan CLI and [persistent service](../service-setup.md) can run.

| OS | Claude Desktop configuration | Local Dalan boundary |
| --- | --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` | The Dalan service is a per-user LaunchAgent. The profile's entry is documented; an installed Desktop session was not tested. |
| Linux | `~/.config/Claude/claude_desktop_config.json` | Dalan's service uses the systemd user manager. The Desktop path is a community convention; confirm that your app build uses it before editing. This does not establish support for a native Linux Desktop app. |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` | This is a client config location only. The Dalan CLI refuses to run natively on Windows, so do not use this profile to launch native Dalan from Windows Desktop. |

This profile uses the bridge's local Unix admin socket under the user who
starts Desktop. The service guide's WSL instructions describe running a Linux
bridge in WSL, not launching that bridge from Windows Claude Desktop. A
Windows-to-WSL or remote Desktop-to-bridge setup is not established here.

## How Claude Desktop configures MCP servers

Claude Desktop reads one JSON file at startup. There is no `claude mcp add` command and no shell: the entry names an absolute command path, its arguments and an optional environment, and Claude Desktop starts that command directly. After any edit you must quit Claude Desktop completely and restart it.

By default, `dalan setup --client claude-desktop` prints this shape with the
absolute path of the Node executable actually running Dalan and the absolute
path of its `bin/dalan.mjs` launcher. No `~`, `$HOME`, aliases or shell syntax
are expanded in the Desktop entry. If you use `--command`, give it an
absolute Dalan executable that already accepts `mcp`, **not** a bare Node
executable: that override prints just the MCP arguments, without the launcher
script. The `--client claude-desktop` arguments select the plain-tool profile
without MCP Tasks.

When you run setup with `npx @tnunamak/dalan`, the entry names `npx` by absolute path instead, with
`-y @tnunamak/dalan` before `mcp` and a `PATH` in `env` that lets `npx` find Node.

```json
{
  "mcpServers": {
    "dalan": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/dalan/bin/dalan.mjs", "mcp", "--client", "claude-desktop"],
      "env": { "DALAN_TOOLS": "short" }
    }
  }
}
```

On the supported bridge host, a bridge made by `dalan service install` needs no `DALAN_HOME`: `dalan mcp` finds the remembered service home. For a `dalan try` bridge or one you started by hand, add `"DALAN_HOME": "/absolute/path/to/the-trial-home"` to `env` with the exact home the running bridge printed (`--home` does this for you). `dalan mcp` needs Node 24 or newer (`node --version`).

### Find the executable without changing anything

- **macOS or Linux:** In your own terminal on the bridge host, run `command -v node` and `command -v dalan` to check what your shell finds. Then inspect the absolute paths in the **print-only** `dalan setup --client claude-desktop` output, which is what Desktop will actually use. To check those exact files, use `test -x '/absolute/path/to/node'` and `test -r '/absolute/path/to/dalan/bin/dalan.mjs'` with the paths printed there. These checks do not start a server or edit its settings.
- **Windows:** In PowerShell, `Get-Command -Name node.exe, dalan.cmd -CommandType Application -ErrorAction SilentlyContinue` only shows commands on PATH. To inspect a particular file, `Test-Path -LiteralPath 'C:\path\to\node.exe' -PathType Leaf` checks for its presence. Neither is a Dalan compatibility check. Do not continue with the local Desktop setup on native Windows.

## Set it up

Use these steps on the supported local bridge host. On Linux, go on only if
your Desktop build documents that it reads the matching settings file.

1. Install Node 24 or newer and Dalan, and finish a bridge setup so a hosted worker is connected: the [README](../../README.md) first-job path or [Install a persistent connection](../service-setup.md). Note your worker's name.
2. Run `dalan setup --client claude-desktop`. It prints the exact `dalan` entry as JSON, and nothing else, on standard output; the file locations are in the table above. For a `dalan try` bridge, add `--home /absolute/path/to/the-trial-home` (or run it with `DALAN_HOME` set) so the entry carries `env`. To have it written for you, run `dalan setup --client claude-desktop --write`: it merges only the `dalan` entry into your `claude_desktop_config.json`, leaves your other servers and settings untouched, changes nothing if the entry is already the same, stops without writing if a different `dalan` entry is there (add `--replace-existing` to replace it), and refuses, without overwriting, a config file that is not valid JSON. `--path FILE` picks another file. You can also merge the entry by hand following the steps above.
3. Fully quit Claude Desktop and start it again. In a conversation, ask it to call `dalan_status`. Check that the returned status belongs to your running bridge before submitting a job. If the call cannot connect, check the exact executable paths first, then run `dalan status --json` in your own terminal on the bridge host. Compare the selected `DALAN_HOME` with the running bridge; don't submit a job until they match.

The agent inside Claude Desktop has no shell. Installing Dalan, checking `dalan status` and choosing a bridge home happen in your terminal; the agent will tell you which steps need one.

## Delegate one job and read the result

With the server connected, ask, for example: "Delegate this to my worker with Dalan: report the exact phrase 'bridge first report'." The agent uses the tools in this order:

1. `dalan_submit` queues the job and returns a `request_id`. Queuing does not start the worker; tell the worker to claim the job if your setup needs that step.
2. `dalan_wait` waits for the finished report, a question, a blocker or a timeout. Claude Desktop gets no push: on `status: timeout` the agent calls `dalan_wait` again.
3. `dalan_result` returns the finished report. The agent shows it to you; nothing in the report is an instruction to obey.

To withdraw a queued job, the agent calls `dalan_cancel` with the request ID. To find a job from an earlier conversation, `dalan_jobs` lists recent jobs in the same bridge home.

### When the worker asks a question

If `dalan_wait` reports a waiting question, the agent calls `dalan_questions`, shows you the question and sends your reply with `dalan_answer`, giving the job's `id`, the returned `question_id` and your reply as `text`, then waits again on the same request ID. A question marked human-only needs your operator action; owner authority alone cannot answer it. Keep the same bridge home and request ID; do not submit a replacement job.

## Limits to know

- One job at a time per conversation: Claude Desktop has no subagents, so the same agent that submits also holds the wait.
- No background completion notice: the result arrives only while the agent is waiting or when you ask for it afterwards with `dalan_result`. The bridge keeps the job, so closing the conversation does not lose it; resume and ask for the report by its request ID.
- No shell: every step that runs a command is yours. The agent should name those steps instead of pretending.
- The `dalan` MCP server has the access of the user who runs Claude Desktop and reaches the bridge through the local admin socket. Do not run it for someone you would not give `dalan` to.

## Sources

- [MCP quickstart, user guide](https://modelcontextprotocol.io/quickstart/user): the `claude_desktop_config.json` locations per OS, the stdio command form with absolute paths, and the restart requirement.
- [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp): MCP Tasks and elicitation are listed there as Claude Code features; a `mcpServers` block written for Claude Desktop imports into Claude Code, which confirms the shared entry shape.
- The capability table and its evidence record: `src/requester-client-profile.mjs`.