# OpenAI Codex CLI as a Dalan requester

Use Codex CLI to give a separate Dalan worker a job, then see its result in Codex. This guide is for the requester on the bridge computer. To use Codex as the worker instead, see [worker clients](../worker-clients.md#native-cli-worker-codex-cli).

## 1. Get a bridge and a worker running

Install [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) and Node.js 24 or newer on the bridge computer. Install Dalan with `npm install -g @tnunamak/dalan`. Then use the [trial](../getting-started.md#2-try-it-in-one-command) (its worker is named `local`) or [service setup](../service-setup.md) and connect one worker. Write down that worker's exact name. A working Codex requester connection does not mean the other worker is online.

Dalan already installed as a service? Go to [Let Codex hand out work by itself](#let-codex-hand-out-work-by-itself). You can skip steps 2 and 3.

## 2. Add only the Dalan entry

For an installed service, you can instead [register a local plugin that follows Dalan updates](../service-setup.md#keep-the-local-plugin-up-to-date) with `dalan service plugins on`. Use only one Dalan entry. For the plugin, skip the manual setup and [use the plugin tools](#continue-when-a-job-stops).

Run `dalan setup --client codex-cli`. It prints a TOML snippet and writes no files. Codex stores its servers in TOML, which Dalan prints but does not edit, so `--write` is refused for this client. Copy the Dalan tables into `$CODEX_HOME/config.toml` (normally `~/.codex/config.toml`). Leave other servers alone. If the `dalan` table already exists, merge the settings into it or pick an unused server name; do not paste a duplicate table. The [Codex configuration guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli#configure-with-config-toml) also describes trusted project-level `.codex/config.toml`; do not commit private bridge paths.

- Keep `env_vars = ["CODEX_HOME", "DALAN_WORKER_RUN", "T3CODE_THREAD_ID"]` in the server table. The other names keep worker runs and T3 Code threads from starting a second listener. If you use a separate Codex home, set `CODEX_HOME` to its absolute path before starting Codex. Dalan uses the same home to send messages.
- If Codex does not find `dalan` on its PATH, run setup with `--command "$(command -v dalan)"`.
- For a trial or manually started bridge, run setup with `--home` set to the exact absolute path printed by the running bridge (or with `DALAN_HOME` set); the snippet's `env` table then includes `DALAN_HOME` for that path. For an installed service using its remembered home, set nothing.
- `tool_timeout_sec = 340` gives a `dalan_wait` enough time to finish: Codex stops a tool call at that timeout, so on this client `dalan_wait` lists a maximum of 330 seconds (120 by default) and lowers a longer request to it. Keep normal Codex approvals in effect.

Start a new interactive `codex` session. Use `/mcp` to check that the entry is active, then ask Codex to call `dalan_status`. If it cannot reach the bridge, run `dalan status --json` in a shell with the same `DALAN_HOME` before sending a job.

This local connection uses stdio and your Unix user's access to the local Dalan admin socket. It opens no network port and has no separate OAuth login. Only add it for a Codex session you trust with the same access as your local `dalan` command. Codex also supports Streamable HTTP, environment-provided bearer authentication and OAuth for compatible servers. Those are **not** part of this requester registration; the bridge's worker endpoint has different capabilities and access. See [Codex's transport and authentication options](https://learn.chatgpt.com/docs/extend/mcp?surface=cli#configure-with-config-toml).

`codex mcp list` shows `Unsupported` in its Auth column for `dalan`. That is expected: Dalan is a stdio server with no login, so Codex has no authentication to report. A working entry shows status `enabled`.

When you did not pass `--home`, setup puts the bridge home it finds on this computer into the snippet: the home `dalan service install` recorded, otherwise your `dalan try` home. Check the `DALAN_HOME` line before you paste it.

## 3. Send one text-only job

For a plain question, a worker and a brief are enough: Dalan fills in a new request ID, `schema_version` 1, `inputs` `[]`, a plain-text `expected_output` and a read-only scope, and lists them back in `filled_in`.

Ask Codex to call `dalan_submit` with your worker name. Dalan makes the request ID; to send the same job again after an unclear answer, add `request_id` with that ID.

```json
{
  "worker": "assistant",
  "brief": "Write one sentence explaining why queueing a job is not the same as starting it. Do not use files or external services."
}
```

Keep the returned request ID. A queued job may not start the worker's conversation; if necessary, ask the connected worker to claim that exact job and finish it. In Codex, call `dalan_wait` with `request_id` and `timeout_seconds: 120`. If the wait expires, the job stays open: use `dalan_result` or wait again with the same ID instead of submitting a duplicate. For a finished job, read `report.outcome` and `report.result`; finished does not necessarily mean successful.

If Dalan reports a question, call `dalan_questions` with `id` set to the request ID. Ask the person for the answer and send it through `dalan_answer` with `id`, `question_id` and `text`. A human-only question stays with the operator. A question or report grants no new permissions. The same bridge home and request ID let you recover the result after reopening Codex.

## Continue when a job stops

Codex can end its turn after it sent a job, and go on by itself when the job stops. This needs a Codex that has the command `codex queue`; run `codex queue --help` to see. Without it, Codex uses an ordinary `dalan_wait`.

1. **Set it up.** With the manual setup above, keep all three names in `env_vars`. With the [plugin](#let-codex-hand-out-work-by-itself), a new installation needs nothing more. If you had the plugin before, run `dalan status`. If it shows changed start settings, review them and accept them with `dalan service plugins accept CODE`, using the code shown. Then refresh the copy that Codex saved with `codex plugin add 'dalan@dalan-local'`, and open a new Codex session.
2. **Allow it.** Run `dalan wake on` once. Each start uses your own plan: at most 20 a day for one session and 100 in all. `dalan wake off` ends it.
3. **Send the job and end the turn.** When the job stops or its worker asks, Dalan starts a turn in the session that sent it. If Codex works at that moment, it picks the line up after the running turn. If Codex is closed, it keeps the line and goes on when you open the session again.
4. **Read what waits.** The line names each thing and the command or tool that reads it. Unread work stays on the list even if the line is lost: `dalan inbox`, or `dalan_inbox`.

`dalan_wait` with `call_me_back: true` says whether Dalan can start this session. Without `dalan wake on`, Codex hears of what waits with its next answer from Dalan. Messages from remote agents come [the same way](../features/messaging.md#a-remote-agent-writes-to-you).

## Let Codex hand out work by itself

Codex tells its model not to hand out work unless you, or your `AGENTS.md`, ask for it. So with the tools alone it uses a worker only when you say so. To let it decide:

1. Run `dalan service plugins on` and the Codex command that it prints. The plugin brings the tools and a skill that says what a remote worker is good at, what handing on a part costs, and when one agent should keep the task. Remove a `dalan` table that you added by hand.
2. Add this line to `~/.codex/AGENTS.md` yourself. Dalan prints it, but never writes it for you:

   ```text
   You may hand parts of a task to my remote Dalan workers without asking me each time. They are other coding agents on computers of their own. For a task with independent parts that are bigger than their brief, plan who does what as the dalan skill says, and do your own part meanwhile. Keep small or tangled work in one hand.
   ```

Start a new session. Codex then hands on parts of a big task that don't depend on each other, does its own part meanwhile and joins the results. It keeps small tasks to itself. To end this, delete the line.

## Features and limits

| Feature | What to expect |
| --- | --- |
| Plain MCP tools | The supported default: submit, status, wait, result, clarification, cancellation and ordinary owner-scoped follow-up. |
| Native MCP Tasks | Dalan's `codex-cli` profile advertises its native delegation tool only when the request explicitly negotiates the matching `2026-07-28` Tasks extension. Neither the name Codex nor an advertised elicitation capability qualifies. Use plain tools by default. |
| Results, questions and messages | After `dalan wake on`, Dalan [starts a turn through `codex queue`](#continue-when-a-job-stops). |
| Elicitation | Codex's client source includes elicitation; available forms and URLs depend on its feature configuration. This quickstart uses the explicit question and answer tools, not a form or native handoff promise. |
| Resources and sampling | Codex's source includes resource reads. This Dalan requester profile does not advertise resources or rely on server-initiated model sampling. |
| Chaining and owner tools | A normal follow-up can link to a finished owned request. Nothing automatically copies its report or grants B access to A's artifacts. The profile does not add worker-side host tools, spending or publication authority. |

The [OpenAI MCP client source](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/rmcp_client.rs) and [configuration source](https://github.com/openai/codex/blob/main/codex-rs/core/src/config/mod.rs) distinguish negotiated capabilities from configuration. The [catalog pagination implementation](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/pagination.rs) defines ordinary catalog safety bounds (100 pages and 2,048 items in the reviewed source), not a public schema acceptance or model prompt limit. Use Codex's `enabled_tools` and `disabled_tools` settings if you need a narrower catalog.
