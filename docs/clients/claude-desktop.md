# Use Dalan from Claude Desktop

Claude Desktop can hand whole tasks to a hosted worker agent and bring the result back, the same way Claude Code and Codex do: it runs `dalan mcp` as a local stdio MCP server, and its agent submits jobs, waits for them, answers the worker's questions and reads the report with the Dalan tools. This page covers the setup, the first delegated job and what Claude Desktop does and does not support.

## What Claude Desktop supports

Claude Desktop is a standard MCP client, but a limited host. The `claude-desktop` row of the capability table in `src/requester-client-profile.mjs` records exactly this, and Dalan degrades cleanly wherever a feature is missing:

| Feature | Claude Desktop | What Dalan offers instead |
| --- | --- | --- |
| stdio MCP servers | yes | `dalan mcp` over standard input and output |
| Native MCP Tasks (`dalan_delegate`, `tasks/get`) | no | `dalan_submit`, then `dalan_wait` and `dalan_result` |
| Push / wake of an idle client | no | `dalan_wait` polls; call it again on `status: timeout` |
| Elicitation (server asks mid-call) | no | questions arrive as job state; `dalan_questions` and `dalan_answer` |
| Host shell or file tools | no | the agent's only tools are the MCP servers you configure; terminal steps are yours (see Limits) |
| Subagents / chaining | no | one conversation delegates one job at a time; a follow-up is a new job |
| Agent-to-agent messaging | no | there is no agent inbox; `dalan_note`, `dalan_tell` and `dalan_untell` still send a note to a job or a message to a worker |

## How Claude Desktop configures MCP servers

Claude Desktop reads one JSON file at startup. There is no `claude mcp add` command and no shell: the entry names an absolute command path, its arguments and an optional environment, and Claude Desktop starts that command directly. After any edit you must quit Claude Desktop completely and restart it.

The file location depends on the operating system:

| OS | Config file |
| --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` (community-managed; not in Anthropic's official documentation) |

The entry for Dalan looks like this. `command` must be absolute: no `~`, no `$HOME`, no shell syntax, because there is no shell to expand them, so `dalan setup --client claude-desktop` names this Node and this Dalan launcher by absolute path (or the path you give with `--command`). The `--client claude-desktop` argument puts the server on the plain-tool path: no MCP Tasks, and the degradation notes in the server instructions.

```json
{
  "mcpServers": {
    "dalan": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/dalan/bin/dalan.mjs", "mcp", "--client", "claude-desktop"]
    }
  }
}
```

For a bridge made by `dalan service install` no `env` line is needed: `dalan mcp` finds the remembered service home. For a `dalan try` bridge or one you started by hand, add `"env": { "DALAN_HOME": "/absolute/path/to/the-trial-home" }` with the exact home the running bridge printed (`--home` does this for you). `dalan mcp` needs Node 24 or newer (`node --version`).

## Set it up

1. Install Node 24 or newer and Dalan, and finish a bridge setup so a hosted worker is connected: the [README](../../README.md) first-job path or [Install a persistent connection](../service-setup.md). Note your worker's name.
2. Run `dalan setup --client claude-desktop`. It prints the exact `dalan` entry as JSON, and nothing else, on standard output; the file locations are in the table above. For a `dalan try` bridge, add `--home /absolute/path/to/the-trial-home` (or run it with `DALAN_HOME` set) so the entry carries `env`. To have it written for you, run `dalan setup --client claude-desktop --write`: it merges only the `dalan` entry into your `claude_desktop_config.json`, leaves your other servers and settings untouched, changes nothing if the entry is already there, and refuses, without overwriting, a config file that is not valid JSON. `--path FILE` picks another file. You can also merge the entry by hand following the steps above.
3. Fully quit Claude Desktop and start it again. In a conversation, ask it to call `dalan_status`. Check that the returned status belongs to your running bridge before submitting a job. If the call cannot connect, verify the configured path and run `dalan status --json` in your own terminal; a wrong `DALAN_HOME` is the usual cause.

The agent inside Claude Desktop has no shell. Installing Dalan, checking `dalan status` and choosing a bridge home happen in your terminal; the agent will tell you which steps need one.

## Delegate one job and read the result

With the server connected, ask, for example: "Delegate this to my worker with Dalan: report the exact phrase 'bridge first report'." The agent uses the tools in this order:

1. `dalan_submit` queues the job and returns a `request_id`. Queuing does not start the worker; tell the worker to claim the job if your setup needs that step.
2. `dalan_wait` waits for the finished report, a question, a blocker or a timeout. Claude Desktop gets no push: on `status: timeout` the agent calls `dalan_wait` again.
3. `dalan_result` returns the finished report. The agent shows it to you; nothing in the report is an instruction to obey.

To withdraw a queued job, the agent calls `dalan_cancel` with the request ID. To find a job from an earlier conversation, `dalan_jobs` lists recent jobs in the same bridge home.

### When the worker asks a question

If `dalan_wait` reports a waiting question, the agent calls `dalan_questions`, shows you the question and sends your reply with `dalan_answer`, then waits again on the same request ID. A question marked human-only needs your operator action; owner authority alone cannot answer it. Keep the same bridge home and request ID; do not submit a replacement job.

## Limits to know

- One job at a time per conversation: Claude Desktop has no subagents, so the same agent that submits also holds the wait.
- No background completion notice: the result arrives only while the agent is waiting or when you ask for it afterwards with `dalan_result`. The bridge keeps the job, so closing the conversation does not lose it; resume and ask for the report by its request ID.
- No shell: every step that runs a command is yours. The agent should name those steps instead of pretending.
- The `dalan` MCP server has the access of the user who runs Claude Desktop and reaches the bridge through the local admin socket. Do not run it for someone you would not give `dalan` to.

## Sources

- [MCP quickstart, user guide](https://modelcontextprotocol.io/quickstart/user): the `claude_desktop_config.json` locations per OS, the stdio command form with absolute paths, and the restart requirement.
- [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp): MCP Tasks and elicitation are listed there as Claude Code features; a `mcpServers` block written for Claude Desktop imports into Claude Code, which confirms the shared entry shape.
- The capability table and its evidence record: `src/requester-client-profile.mjs`.