# OpenAI Codex CLI as a Dalan requester

Use Codex CLI to give a separate Dalan worker a job, then see its result in Codex. This guide is for the requester on the bridge computer. To use Codex as the worker instead, see [worker clients](../worker-clients.md#native-cli-worker-codex-cli).

## 1. Get a bridge and a worker running

Install [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) and Node.js 24 or newer on the bridge computer. Install Dalan with `npm install -g @tnunamak/dalan`. Then use the [hosted trial](../../README.md#quickstart) or [service setup](../service-setup.md) and connect one worker. Write down that worker's exact name. A working Codex requester connection does not mean the other worker is online.

## 2. Add only the Dalan entry

Run `dalan setup --client codex-cli`. It prints a TOML snippet and writes no files. Codex stores its servers in TOML, which Dalan prints but does not edit, so `--write` is refused for this client. Copy the Dalan tables into `$CODEX_HOME/config.toml` (normally `~/.codex/config.toml`). Leave other servers alone. If the `dalan` table already exists, merge the settings into it or pick an unused server name; do not paste a duplicate table. The [Codex configuration guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli#configure-with-config-toml) also describes trusted project-level `.codex/config.toml`; do not commit private bridge paths.

- If Codex does not find `dalan` on its PATH, run setup with `--command "$(command -v dalan)"`.
- For a trial or manually started bridge, run setup with `--home` set to the exact absolute path printed by the running bridge (or with `DALAN_HOME` set); the snippet's `env` table then includes `DALAN_HOME` for that path. For an installed service using its remembered home, set nothing.
- `tool_timeout_sec = 340` gives a `dalan_wait` enough time to finish: Codex stops a tool call at that timeout, so on this client `dalan_wait` lists a maximum of 330 seconds (120 by default) and lowers a longer request to it. Keep normal Codex approvals in effect.

Start a new interactive `codex` session. Use `/mcp` to check that the entry is active, then ask Codex to call `dalan_status`. If it cannot reach the bridge, run `dalan status --json` in a shell with the same `DALAN_HOME` before sending a job.

This local connection uses stdio and your Unix user's access to the local Dalan admin socket. It opens no network port and has no separate OAuth login. Only add it for a Codex session you trust with the same access as your local `dalan` command. Codex also supports Streamable HTTP, environment-provided bearer authentication and OAuth for compatible servers. Those are **not** part of this requester registration; the bridge's worker endpoint has different capabilities and access. See [Codex's transport and authentication options](https://learn.chatgpt.com/docs/extend/mcp?surface=cli#configure-with-config-toml).

`codex mcp list` shows `Unsupported` in its Auth column for `dalan`. That is expected: Dalan is a stdio server with no login, so Codex has no authentication to report. A working entry shows status `enabled`.

When you did not pass `--home`, setup puts the bridge home it finds on this computer into the snippet: the home `dalan service install` recorded, otherwise your `dalan try` home. Check the `DALAN_HOME` line before you paste it.

## 3. Send one text-only job

For a plain question, the shortest call is `{"brief": "Your question", "worker": "assistant"}`: Dalan fills in a new request ID, `schema_version` 1, `inputs` `[]`, a plain-text `expected_output` and a read-only scope, and lists them back in `filled_in`. The full form is below.

Ask Codex to call `dalan_submit` with your worker name and a fresh `req_` plus UUID instead of the example ID:

```json
{
  "worker": "assistant",
  "execution": "none",
  "assignment": {
    "schema_version": 1,
    "request_id": "req_REPLACE_WITH_NEW_UUID",
    "brief": "Write one sentence explaining why queueing a job is not the same as starting it. Do not use files or external services.",
    "inputs": [],
    "expected_output": "One sentence.",
    "execution_scope": "read-only"
  }
}
```

Keep the returned request ID. A queued job may not start the worker's conversation; if necessary, ask the connected worker to claim that exact job and finish it. In Codex, call `dalan_wait` with `request_id` and `timeout_seconds: 120`. If the wait expires, the job stays open: use `dalan_result` or wait again with the same ID instead of submitting a duplicate. For a finished job, read `report.outcome` and `report.result`; finished does not necessarily mean successful.

If Dalan reports a question, call `dalan_questions` with `id` set to the request ID. Ask the person for the answer and send it through `dalan_answer` with `id`, `question_id` and `text`. A human-only question stays with the operator. A question or report grants no new permissions. The same bridge home and request ID let you recover the result after reopening Codex.

## Features and limits

| Feature | What to expect |
| --- | --- |
| Plain MCP tools | The supported default: submit, status, wait, result, clarification, cancellation and ordinary owner-scoped follow-up. |
| Native MCP Tasks | Dalan's `codex-cli` profile advertises its native delegation tool only when the request explicitly negotiates the matching `2026-07-28` Tasks extension. Neither the name Codex nor an advertised elicitation capability qualifies. Native Tasks on an installed Codex version were not verified here; use plain tools by default. |
| Result notifications | No Dalan MCP result push or idle wake is enabled by this profile. Use wait or poll with the original request ID. Codex's optional tool-catalog change handling is a different feature. |
| Elicitation | Codex's client source includes elicitation; available forms and URLs depend on its feature configuration. This quickstart uses the explicit question and answer tools, not a form or native handoff promise. |
| Resources and sampling | Codex's source includes resource reads. This Dalan requester profile does not advertise resources or rely on server-initiated model sampling. |
| Chaining and owner tools | A normal follow-up can link to a finished owned request. Nothing automatically copies its report or grants B access to A's artifacts. The profile does not add worker-side host tools, spending or publication authority. |

The [OpenAI MCP client source](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/rmcp_client.rs) and [configuration source](https://github.com/openai/codex/blob/main/codex-rs/core/src/config/mod.rs) distinguish negotiated capabilities from configuration. The [catalog pagination implementation](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/pagination.rs) defines ordinary catalog safety bounds (100 pages and 2,048 items in the reviewed source), not a public schema acceptance or model prompt limit. No stable universal schema-size limit was verified. Use Codex's `enabled_tools` and `disabled_tools` settings if you need a narrower catalog.

The setup and fallback were tested with offline Dalan fixtures. No actual Codex CLI session, OAuth connection or live worker round trip was checked for this profile.
