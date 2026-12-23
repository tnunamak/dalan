# Use Dalan from Gemini CLI

Gemini CLI runs Dalan as a local MCP requester. It can submit a job to your connected Dalan worker, ask for the result later, and recover it by ID if you close Gemini CLI. The worker, not Gemini CLI, runs the job.

## Connect on the bridge computer

1. Install [Gemini CLI](https://geminicli.com/docs/get-started/installation/) using its normal sign-in. Install Node.js 24 or newer and Dalan, then [finish setting up a Dalan bridge and worker](../getting-started.md#expose-your-bridge). Note the bridge home and exact worker name. A visible pairing page alone does not mean the worker is connected.
2. On the bridge computer, run `dalan setup --client gemini-cli`. If your running bridge uses a separate home, set `DALAN_HOME` to the absolute path the bridge reported before running setup. The snippet will include that home (or pass `--home DIR`). For a service with a recorded default home, the snippet can omit it.
3. In `~/.gemini/settings.json` (user settings) or `.gemini/settings.json` in this project, merge just the printed `mcpServers.dalan` entry into the existing JSON, or run `dalan setup --client gemini-cli --write` to merge it into the user settings file for you (add `--path .gemini/settings.json` for the project file). Keep every other server and setting; `--write` refuses a file that is not plain JSON and changes nothing when the entry is already there. Do not overwrite an existing entry of the same name without reviewing it, or enable `trust` to bypass confirmation. If Gemini CLI cannot resolve `dalan` on its PATH, use the absolute path from `command -v dalan` in `command` (`--command "$(command -v dalan)"`).
4. Start Gemini CLI and use `/mcp` to check discovery (`/mcp reload` refreshes it). Ask it to call `dalan_status` and confirm it sees the expected bridge/worker before submitting. Gemini CLI may display that tool as `mcp_dalan_dalan_status`.

## Send one job and read its result

1. Ask Gemini CLI to call `dalan_submit` with the input below. Replace `WORKER` with the connected worker’s name and `NEW_REQUEST_ID` with a fresh ID for this job.

```json
{
  "worker": "WORKER",
  "execution": "none",
  "assignment": {
    "request_id": "NEW_REQUEST_ID",
    "request_id": "gemini-first-job-001",
    "brief": "Name one reason to index a database column and one tradeoff.",
    "inputs": [],
    "expected_output": "Two bullets, with no repository or external work.",
    "execution_scope": "read-only"
  }
}
```

2. Save the returned `request_id`. Submitting does not prove the worker has picked it up. If your worker does not poll automatically, give it the ID yourself.
3. Call `dalan_wait` with `{"request_id":"REQUEST_ID","timeout_seconds":30}`, replacing `REQUEST_ID` with the ID returned by `dalan_submit`. A wait timeout does not cancel the job. Call again later or use `dalan_result` with that same ID to read the current state and finished report. If you reopen Gemini CLI, keep the same bridge home and use your saved ID or find it with `dalan_jobs`.
4. If the worker asks for clarification, call `dalan_questions` with `id` set to the job ID, then call `dalan_answer` with that `id`, the returned `question_id` and your answer text. Questions that require a human still need one.

## What this profile does and does not do

| Feature | What Gemini CLI gets with Dalan |
| --- | --- |
| Native MCP Tasks | Not enabled for this profile. Ordinary submit, wait and result tools stay available. |
| Push and notifications | Gemini CLI handles discovery updates and in-call progress; those are not Dalan completion delivery. Use wait or poll by request ID. |
| Elicitation and sampling | Not relied on. The upstream client initialization examined advertises roots, not either capability. Use Dalan's question/answer tools. |
| Resources | Gemini CLI can discover/read resources from servers that expose them. Dalan's local requester endpoint returns job results through tools, not MCP resources. |
| Owner host tools | Not provided directly to Gemini CLI. A Dalan worker's tools, checks and permissions remain independently authorized by the bridge. |
| Chaining and messages | Ordinary Dalan follow-up and clarification tools work by ID, subject to existing authorization. `dalan_note`, `dalan_tell` and `dalan_untell` send a note to a job or a message to a worker. There is no agent inbox or unsolicited completion in this profile. |

With the [short list](../local-agent-mcp.md#the-short-list) that a new entry gets, `dalan_note` and `dalan_tell` are reached through `dalan_more` (a message then needs a `request_id`), and to take a message back you run `dalan untell`.

Gemini CLI configures stdio with `command`, `args` and optional `env`. Its remote settings are separate: `httpUrl` for Streamable HTTP or `url` for SSE, with OAuth available for compatible remote servers. Dalan's local requester uses stdio and the existing local owner boundary; it needs no remote MCP OAuth setup. Gemini model sign-in is separate. This does not qualify Gemini CLI as a Dalan worker.

Gemini CLI converts tool schemas for its model API and scopes names by configured server alias. Its docs describe normalization and shortening names above 63 characters; they do not establish a Gemini CLI-specific MCP tool-count cap. Local tests cover Dalan's configuration and wire behavior, not a live Gemini session or all model/schema combinations.

Primary sources: [Gemini CLI MCP transports, configuration, tool discovery and OAuth](https://geminicli.com/docs/tools/mcp-server/), [user and project settings locations](https://geminicli.com/docs/reference/configuration/#settings-files), [resource tools](https://geminicli.com/docs/tools/mcp-resources/), and [client capability registration and notification handlers](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/mcp-client.ts).
