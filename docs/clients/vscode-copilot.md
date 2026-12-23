# VS Code with GitHub Copilot (Agent mode)

Use Copilot Chat as the **requester** and a separate Dalan worker to do the job. Copilot calls Dalan over local standard input and output (stdio); it does not connect to the worker URL or get the worker's credentials.

## Set up one bridge and one requester

1. On the computer that will run the Copilot session, install Node.js 24 or newer and Dalan (`npm install -g @tnunamak/dalan`). Start a bridge and connect one worker using the [first-job setup](../../README.md#quickstart). To keep the bridge running, use the [service guide](../service-setup.md). Note the exact worker name and wait for it to finish pairing before submitting. Copilot is not that worker.
2. In a terminal, print a private config snippet. For a service installed with Dalan:

   ```sh
   dalan setup --client vscode-copilot --command "$(command -v dalan)"
   ```

   For a trial or manually started bridge, add `--home "/absolute/path/from-the-bridge-Home-line"`. The snippet sets `DALAN_HOME` for this server only; printing does not read, create, or replace any VS Code files or start an MCP server. Keep the paths absolute and literal (no `${...}`), and keep private bridge paths out of checked-in files. Run the same command with `--write` to merge only the `dalan` entry into the Copilot global file described in the next step; it keeps your other servers, refuses a file that is not plain JSON, and changes nothing when the entry is already there.
3. In current VS Code with the **Copilot** harness selected, open **Chat: Open Customizations > MCP Servers**. The **Global > Copilot Global** destination uses `$COPILOT_HOME/mcp-config.json` (or `~/.copilot/mcp-config.json` when unset) on the computer running the session. Open that file and **merge only the `dalan` entry** into the existing `mcpServers` object (or let `--write` do it). If a `dalan` entry exists, review it or name the new server differently rather than replacing it. The other native destination is workspace-root `.mcp.json`; keep this local requester in your private user config instead.
4. Open Copilot Chat in **Agent** mode. Enable just the Dalan server for this test and ask for an actual `dalan_status` call. Expand its result and verify that it is the bridge and worker you intended. If nothing shows up, check the active harness, server output, and tool availability. The Dalan executable, Node, and the private bridge home/socket must all be available on that session's host. A remote workspace or container does not automatically inherit your computer's private config or socket.

### Which file `--write` changes

`dalan setup --client vscode-copilot --write` writes only the Copilot CLI harness file (`$COPILOT_HOME/mcp-config.json`, or `~/.copilot/mcp-config.json`). It does not touch VS Code's own `mcp.json` or `.vscode/mcp.json`. If you use VS Code's own MCP file, paste this entry yourself into the `servers` object of your user `mcp.json` (Command Palette: **MCP: Open User Configuration**) or of the workspace's `.vscode/mcp.json`. Use the absolute path that `command -v dalan` prints, and drop the `env` block when you use the service's default home:

```json
{
  "servers": {
    "dalan": {
      "type": "stdio",
      "command": "/absolute/path/to/dalan",
      "args": ["mcp", "--client", "vscode-copilot"],
      "env": { "DALAN_TOOLS": "short", "DALAN_HOME": "/absolute/path/from-the-bridge-Home-line" }
    }
  }
}
```

The top-level key is `servers`, not `mcpServers`, and there is no `tools` field.

An older VS Code session using the editor-managed **Local** harness reads its profile `mcp.json` or the workspace's `.vscode/mcp.json` instead. Its top-level key is `servers`; if maintaining one, copy the same stdio `type`, `command`, `args`, and optional `env` under that key, not the native `mcpServers` wrapper or `tools` field. VS Code's current documentation marks the Local harness deprecated. VS Code supports stdio and Streamable HTTP, with browser-mediated OAuth for remote servers where configured, but the Dalan requester recipe is **stdio only**. It uses the same local user/owner access as the Dalan CLI, without its own OAuth or bearer token. Only configure it where you would grant access to the CLI. The remote [worker endpoint](../worker-clients.md) is not a remote requester endpoint.

## Send one job and read the report

Ask Copilot to call `dalan_submit` using parameters like these. Replace `WORKER` and choose a fresh request ID for this job; keep the same ID when recovering a missing reply.

```json
{
  "worker": "WORKER",
  "execution": "none",
  "assignment": {
    "schema_version": 1,
    "request_id": "vscode_first_0001",
    "brief": "Reply with: VS Code received the result. Do not read files, run commands, or use external services.",
    "inputs": [],
    "expected_output": "One plain-text sentence.",
    "execution_scope": "read-only"
  }
}
```

Save the returned `request_id`. Queuing doesn't launch a worker: if the worker isn't polling, tell it to claim this exact ID, follow the brief and finish. In Copilot, call `dalan_wait` with that ID and a short `timeout_seconds` (for example 15). A timeout does not mean the job stopped; call `dalan_result` to check and wait again if needed. When finished, expand the result and read the report. If the Copilot session closes, the bridge can finish the job; reopen with the same bridge home and call `dalan_result` with the saved ID.

If the worker asks a question, call `dalan_questions`, show the question to the person, then use `dalan_answer` with their answer and the unchanged IDs. Human-only questions require the operator's action. Read the [continuing requester guide](../local-agent-requester.md#work-with-a-continuing-subagent) for chaining work by handle; freeform job notes go through `dalan_note`, which the short list reaches through `dalan_more` (or `dalan note REQUEST_ID "text"` on the owner machine). Neither starts a new Copilot turn.

## What the profile uses

| Feature | What to expect |
| --- | --- |
| Tools and approvals | Ordinary MCP calls: submit, wait/check result, cancel, questions/answers, and continuing work. Copilot's tool enablement, approval prompts and organization policies still apply. Dalan uses its existing tool schemas and bridge permission checks; there is no new allowance for owner host tools. |
| Tasks and notifications | Dalan does not advertise native MCP Tasks in the `vscode-copilot` profile. The exact Tasks extension, Dalan completion push, and idle-turn wake are not qualified for Copilot. Keep the request ID and wait or poll; a refresh or progress indicator is not delivery of a finished result. |
| Elicitation and sampling | Current Copilot supports form/URL elicitation and approved sampling in compatible active turns. This profile needs neither: request clarifications through the Dalan tools and don't use sampling to complete a job. |
| Resources | Native Copilot resources have host-dependent presentation; MCP Apps can read resources but aren't required. Dalan returns the report in a tool result. |
| Tool/schema budget | VS Code documents a 128-tool limit for a chat request and a virtual-tool option; the active harness and tool configuration determine availability. Keep the enabled set small. No portable Copilot-specific JSON-schema limit is assumed here. |

The checked sources are VS Code's [MCP setup in the editor](https://code.visualstudio.com/docs/agent-customization/mcp-servers), [configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration), [Copilot MCP capabilities](https://code.visualstudio.com/api/extension-guides/ai/mcp#mcp-support-in-copilot), and [AI settings](https://code.visualstudio.com/docs/agents/reference/ai-settings) (reviewed December 14, 2026). Dalan's automated test checks emitted config, non-overwrite and protocol discovery/refusal against its own CLI. It does not sign in to Copilot or prove behavior of a particular live editor build. The status call and first job above are the checks to run on your installation.
