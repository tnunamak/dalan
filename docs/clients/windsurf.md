# Use Dalan from Windsurf

Windsurf's Cascade agent can hand a whole job to your Dalan worker and read the result back, as ordinary MCP tool calls from a local server on standard input and output. This page goes from nothing installed to one delegated job and its result, then lists what Windsurf supports and where Dalan degrades.

## What Windsurf supports, and how Dalan adapts

| Capability | Windsurf | What Dalan does |
| --- | --- | --- |
| Local stdio MCP server (`dalan mcp`) | yes | registered as the `dalan` server in `mcp_config.json` with `dalan mcp --client windsurf` |
| Remote MCP (Streamable HTTP, SSE) | yes | not needed: `dalan mcp` is local |
| MCP Tools | yes | the full [local tool set](../local-agent-mcp.md) |
| Native MCP Tasks (`dalan_delegate`) | no | the `windsurf` profile does not offer `dalan_delegate`; delegate with `dalan_submit` and follow with `dalan_wait` instead |
| Push / completion notifications | no | no wake when a job finishes; call `dalan_wait`, which returns on finish, a question, a blocker, cancellation or timeout |
| Elicitation (client-hosted questions) | no | worker questions arrive through `dalan_wait`; read them with `dalan_questions` and answer with `dalan_answer` |
| Tool-count ceiling | 100 tools in total, shared across all configured servers | Dalan shows 11 tools in this profile, or 27 with `DALAN_TOOLS=full`; both fit. If your total across servers exceeds 100, Cascade may not load every tool: disable servers or tools you do not use |

Every Windsurf tool call prompts for approval unless you allow the tool. Review each prompt; the submit, answer, cancel, publish and more tools can change state, the rest read.

## From nothing to a delegated job

1. Install Node.js 24 or newer and Dalan (`npm install -g @tnunamak/dalan`) on the computer that runs Windsurf and the bridge. Check with `node --version` and `dalan --version`.
2. Have a running bridge with a connected worker, as in the [README first-job path](../../README.md). A service made by `dalan service install` needs no environment; for a `dalan try` bridge, note the Home it printed.
3. Register Dalan with Windsurf. Either:

   ```sh
   dalan setup --client windsurf --write
   ```

   which merges the `dalan` key into `~/.codeium/windsurf/mcp_config.json` and keeps your other servers; a different `dalan` entry already there stops the write — add `--replace-existing` to replace it, or run `dalan setup --client windsurf` to print the entry and merge it into the `mcpServers` map of that file by hand:

   ```json
   {
     "mcpServers": {
       "dalan": {
         "command": "dalan",
         "args": ["mcp", "--client", "windsurf"],
         "env": { "DALAN_TOOLS": "short" }
       }
     }
   }
   ```

   For a `dalan try` bridge, pass `--home /absolute/path/to/the-running-bridge-home` (or run setup with `DALAN_HOME` set) so `env` also carries `"DALAN_HOME": "..."`. Use an absolute path; do not leave `$HOME` or `~` in it. If Windsurf cannot start `dalan`, add `--command "$(command -v dalan)"`. Newer builds also read `~/.config/devin/mcp_config.json`; use `--path FILE` with `--write` to target that file.
4. Restart Windsurf so it loads the server, open Cascade, and ask it to call `dalan_status`. Check that the returned status belongs to your bridge before submitting a job.
5. Delegate a job. Ask Cascade to run `dalan_submit` with your brief and your worker's name, then `dalan_wait` with the returned `request_id` (repeat it while it reports `timeout`), then `dalan_result` and show you the report. If `dalan_wait` reports a question, Cascade reads it with `dalan_questions`, asks you, and answers with `dalan_answer`, giving the job's `id`, the returned `question_id` and your reply as `text`, before waiting again.

Closing Windsurf does not cancel the job: the bridge owns it, and its result stays available through `dalan_result` with the request ID. To withdraw a job, ask Cascade to call `dalan_cancel` with its request ID.

## Limits and troubleshooting

- **No background completion.** Cascade is not woken when a job finishes; it learns the result only from a `dalan_wait` call or a later `dalan_result`. Keep the wait inside one conversation turn.
- **No native task handles.** There is no `tasks/get` recovery after a disconnect. Keep the `request_id`; a new session in the same bridge home recovers the job with `dalan_result`, or `dalan_jobs` finds it again.
- **Tool ceiling.** The 100-tool limit covers every configured server together. Dalan's 11 tools use a ninth of it; a test keeps the count under the limit recorded in the client table.
- **Server will not start.** Run `dalan status --json` in a terminal with the same home Windsurf uses. A wrong `DALAN_HOME` is the usual cause; for a service install, set nothing.

## Source note

Windsurf's MCP configuration facts come from the official Windsurf documentation, checked 2026-12-14:

- <https://docs.windsurf.com/windsurf/cascade/mcp> — Cascade's tool ceiling ("a limit of 100 total tools ... at any given time") and the `~/.codeium/windsurf/mcp_config.json` file with its Claude Desktop-style `mcpServers` schema (`command`, `args`, `env`).
- <https://docs.windsurf.com/plugins/cascade/mcp> — the three transports (stdio, Streamable HTTP, SSE), the `serverUrl`/`url` + `headers` form for remote servers, environment interpolation, and the newer Cortex-managed `~/.config/devin/mcp_config.json` location (use `dalan setup --client windsurf --write --path FILE` to target another file).

Windsurf's MCP surface is tools only: it declares no MCP Tasks extension, no elicitation and no notification channel, which is why this page routes delegation through `dalan_submit` and `dalan_wait`.