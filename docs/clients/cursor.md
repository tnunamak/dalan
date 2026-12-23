# Send a Dalan job from Cursor

Use Cursor on the computer running the Dalan bridge to send work to a connected worker and read the report without leaving Cursor. Cursor is the requester here, not the worker. This setup doesn't give Cursor or the worker any new permission.

## 1. Start Dalan and connect a worker

On macOS or Linux with Node.js 24 or newer, run these commands in a terminal:

~~~sh
npm install -g @tnunamak/dalan
dalan try --local
~~~

Keep the trial terminal open. Follow [the worker guide](../worker-clients.md) to connect a separate local worker (for example, Claude Code or Codex CLI) as `local`. You can complete the trial's own example job to confirm that worker is connected. Copy the **Home** path from the trial output; Cursor needs the exact same bridge home. If you already have a running Dalan service and a connected worker, use those instead. The local Cursor server does not require a public route.

## 2. Add one server to Cursor

Run:

~~~sh
dalan setup --client cursor
~~~

This prints JSON for the `dalan` MCP server. By default it changes no file and selects no public route. In Cursor, `~/.cursor/mcp.json` serves all projects and `.cursor/mcp.json` in the project serves just that project. Run `dalan setup --client cursor --write` to merge only the `dalan` entry into `~/.cursor/mcp.json` (or `--write --path .cursor/mcp.json` for the project file); it keeps every other entry and setting, refuses a file that is not plain JSON, and changes nothing when the entry is already there. To merge by hand, copy only the new server entry into the `mcpServers` object. If `dalan` is already taken by something else, pick another unused name, such as `dalan-requester`. Do not add the same bridge twice.

For a trial, add `--home /absolute/trial/home` (the **Home** path the trial printed) or run setup with `DALAN_HOME` set, so the entry carries `env.DALAN_HOME`. If Cursor does not find `dalan` on its PATH, add `--command "$(command -v dalan)"`. The result looks like this:

~~~json
{
  "mcpServers": {
    "dalan": {
      "command": "/absolute/path/to/dalan",
      "args": ["mcp", "--client", "cursor"],
      "env": { "DALAN_TOOLS": "short", "DALAN_HOME": "/absolute/path/to/your/trial-home" }
    }
  }
}
~~~

For a remembered service home, omit `DALAN_HOME` unless you need to select a different home. Reload or re-enable the server in Cursor and start a new Agent chat if it doesn't appear. Ask Cursor to call `dalan_status`. Confirm it reports the bridge you just started and the worker you intend to use before submitting. The subprocess has the same local Dalan access as the user who launches it, so only enable it in Cursor environments you trust. Do not add a password, key, or private worker URL to this local entry.

## 3. Send one small job and read it back

Ask Cursor to call `dalan_submit` with this payload. Change `worker` if you are using a different worker, and replace the example request ID with a new one for each distinct job.

~~~json
{
  "worker": "local",
  "execution": "none",
  "assignment": {
    "schema_version": 1,
    "request_id": "req_REPLACE_WITH_NEW_UUID",
    "brief": "In one sentence, explain what a database index does. Use Dalan job tools only; do not read files, run commands, or call other services.",
    "inputs": [],
    "expected_output": "One plain-text sentence.",
    "execution_scope": "read-only"
  }
}
~~~

Save the returned request ID and read the admission result. A queued job doesn't start a worker or prove it has begun. In the separate worker chat, ask it to use Dalan to claim only that ID, then finish it with the requested sentence. In Cursor, call `dalan_wait` with the same `request_id` and, for example, `timeout_seconds: 10`. If the wait times out or Cursor interrupts it, use `dalan_result` with the same ID or wait again. Do not resubmit a job just because the wait ended.

A question can stop a wait before the report is ready. Call `dalan_questions` with the request ID as `id`, show the question to the user, send their reply via `dalan_answer` with the same `id` and returned `question_id`, then wait again. A human-only question still needs the operator's action. Finally check `dalan_result` for `status: "finished"` and read the report; the terminal status alone is not proof of a successful result.

## What this profile uses

| Feature | Cursor requester behavior |
| --- | --- |
| Ordinary MCP tools | Submit, inspect, wait, read a result, find recent jobs, and use existing cancellation and review tools. A result can be read in a new Cursor chat using the same bridge home and request ID. |
| Native MCP Tasks | This profile doesn't advertise or use Dalan's Tasks extension. We haven't verified Cursor's support for the exact revision and extension Dalan implements. |
| Push and notifications | No Dalan background completion or new Cursor turn is promised. Use a short wait or poll `dalan_result`; Cursor's own Agent notifications are separate. |
| Elicitation and messaging | Cursor has documented server elicitation, but here job questions and replies use Dalan's ordinary tools. The plain tools `dalan_note`, `dalan_tell` and `dalan_untell` send a note to a job or a message to a worker. Cursor receives no unsolicited messages. |
| Resources and sampling | Cursor has documented MCP Resources; this connector does not expose resources or request sampling. |
| Chaining and host calls | Ordinary tools can link a follow-up to an owned predecessor. The same bridge rules govern worker permissions and host execution; selecting this profile neither enables host checks nor exposes the owner's shell to Cursor. |
| Tool count and schemas | Cursor documents loading MCP descriptions on demand. No current numeric tool-count or schema-size limit was verified for this profile. If a tool is missing, check whether the server is enabled and use the Dalan CLI as a fallback instead of assuming the job failed. |

With the [short list](../local-agent-mcp.md#the-short-list) that a new entry gets, `dalan_note` and `dalan_tell` are reached through `dalan_more` (a message then needs a `request_id`), and to take a message back you run `dalan untell`.

[Cursor's MCP guide](https://cursor.com/guides/coding-agent-mcp) documents project and user `mcp.json` files, local stdio with `command` and `args` (optional `env`), and remote HTTP/SSE with `url` (OAuth or server-specific headers). This guide uses only local stdio and the bridge's existing owner socket; remote workers have a [separate OAuth flow](../worker-clients.md). See Cursor's [release notes for elicitation and Resources](https://cursor.com/changelog/page/15), and its [description of dynamic MCP tool discovery](https://cursor.com/blog/dynamic-context-discovery). These are client documentation, not a live Cursor test or a guarantee for every edition.
