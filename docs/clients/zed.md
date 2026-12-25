# Zed as the requester

Zed's agent panel can send Dalan jobs through Dalan's local MCP server (`dalan mcp`). Zed is a standard stdio MCP client: you register Dalan once in its settings file, and the agent can queue a job, wait for it and read the report as tool calls. Everything stays on your computer; Zed needs no URL or token.

Zed gets the plain-tool path: it has no native MCP Tasks and no push, so Dalan offers `dalan_submit`, `dalan_wait` and `dalan_result` instead of background delegation. Nothing is lost — the job lives in Dalan, and you can read its result later with `dalan get` or `dalan_jobs`.

## What Zed supports, and how Dalan degrades

| Capability | Zed | What Dalan offers instead |
|---|---|---|
| MCP tools | Yes | The short list a new entry gets: `dalan_submit`, `dalan_wait`, `dalan_result`, `dalan_questions`, `dalan_answer`, `dalan_inbox`, `dalan_jobs`, `dalan_cancel`, `dalan_publish`, `dalan_status`, `dalan_more` |
| Native MCP Tasks | No | `dalan_delegate` is not offered; use `dalan_submit`, then `dalan_wait` |
| Push (told when a job finishes) | No | The agent calls `dalan_wait`, which holds 120 seconds by default (at most 1800) and can be called again |
| Elicitation (server asks you questions) | No | The agent shows a waiting question with `dalan_questions` and sends your answer with `dalan_answer` |
| Notes and worker messages | Yes | `dalan_note`, `dalan_tell`, `dalan_untell` |
| Host tools, apply, publish | Partly MCP tools | `dalan_publish` publishes; saved host tools are listed through `dalan_more` (`dalan_tools`) and attached by name in `dalan_submit`'s `tools`; applying a patch still runs `dalan apply` in Zed's terminal tool |

With the [short list](../local-agent-mcp.md#the-short-list) that a new entry gets, `dalan_forecast`, `dalan_artifact`, `dalan_tools`, `dalan_note` and `dalan_tell` are reached through `dalan_more` (a message then needs a `request_id`). `dalan_more` does not run `dalan_accept` or `dalan_untell`: run `dalan accept REQUEST_ID` or `dalan untell MESSAGE_ID` instead.

Source note: Zed configures MCP servers under `context_servers` in its settings file (`~/.config/zed/settings.json` on Linux and macOS, `%APPDATA%\Zed\settings.json` on Windows). A local server is a `command` with `args` and an optional `env` object. Per the Zed documentation, Zed currently supports MCP's Tools and Prompts features and welcomes contributions toward Discovery, Sampling and Elicitation; it handles `notifications/tools/list_changed`. MCP Tasks are not part of its client support. See [zed.dev/docs/ai/mcp](https://zed.dev/docs/ai/mcp).

## From nothing to a delegated job

1. **Install Dalan and start a bridge.** `npm install -g @tnunamak/dalan`, then either `dalan service install --worker NAME` for a persistent bridge, or `dalan try` for a trial. Note the worker name you chose; the worker is the hosted agent that does the job. `dalan mcp` needs Node 24 or newer.
2. **Register Dalan in Zed.** The easy way:

   ```sh
   dalan setup --client zed          # prints the settings entry
   dalan setup --client zed --write  # merges it into your Zed settings file
   ```

   `--write` adds only the `dalan` entry under `context_servers` in `~/.config/zed/settings.json` (`%APPDATA%\Zed\settings.json` on Windows); every other server and setting you have is kept, and running it again changes nothing if the entry is the same; if an existing `dalan` entry differs, the write refuses and writes nothing — add `--replace-existing` to the same command to replace it. Zed allows comments in that file, but Dalan reads plain JSON only: if the file has comments or does not parse, the write refuses, leaves the file alone and tells you to paste the entry by hand.

   The entry looks like this, with the absolute paths of the Node and the Dalan launcher that ran setup:

   ```json
   {
     "context_servers": {
       "dalan": {
         "command": "/absolute/path/to/node",
         "args": ["/absolute/path/to/bin/dalan.mjs", "mcp", "--client", "zed"],
         "env": { "DALAN_TOOLS": "short" }
       }
     }
   }
   ```

   `"command": "dalan"` with `"args": ["mcp", "--client", "zed"]` also works when Zed can see the npm folder on its `PATH`; a GUI-built Zed often cannot, which is why setup writes absolute paths. When you run setup with `npx @tnunamak/dalan`, the entry names `npx` by absolute path, with a `PATH` in `env` that lets it find Node. Pass `--command "$(command -v dalan)"` to use the installed `dalan` program instead. For a `dalan try` bridge, add `--home /absolute/trial/home` (the exact home the trial printed) or run setup with `DALAN_HOME` set; `env` then also carries `"DALAN_HOME": "..."`. For a service made by `dalan service install`, you set nothing.
3. **Check the connection.** Restart Zed to load the entry, then open Settings → AI → MCP Servers in Zed and confirm the indicator next to `dalan` is green ("Server is active"). Then ask the agent panel to call `dalan_status` and confirm the bridge it names is yours. Tool approval: by default Zed confirms each tool call (`agent.tool_permissions.default`); you can allow specific tools with per-tool rules keyed `mcp:dalan:<tool_name>`.
4. **Delegate a job.** Ask the agent in plain words, for example: "Use Dalan to have worker assistant explain what a database index does, then show me its report." The agent calls `dalan_submit`, keeps the returned `request_id`, then calls `dalan_wait` until the job stops, then `dalan_result` for the report. If a wait returns a timeout, it calls `dalan_wait` again; if it returns a waiting question, see below.
5. **Read the result.** The report appears in the agent panel. To review it outside the chat, run `dalan get REQUEST_ID --json` in a terminal on the bridge computer and record your decision with `dalan decide REQUEST_ID accepted`.

### When the worker asks a question

Zed has no elicitation, so questions travel through ordinary tool calls: the agent calls `dalan_questions` with the job's `id`, shows you the waiting question, and sends your answer with `dalan_answer` using the returned `question_id`. It should not invent an answer, and a human-only question still needs the operator action. After answering, the agent calls `dalan_wait` again on the same `request_id`.

## Limits

- No background delegation: without MCP Tasks there is no `dalan_delegate` and no `/tasks`-style view; the agent's wait holds the turn. The job itself is durable — closing Zed does not lose it, and `dalan_jobs` finds it later.
- No push: Zed is not told when the job finishes; the agent must call `dalan_wait` or `dalan_result`.
- No elicitation: the agent must relay questions and answers through `dalan_questions` and `dalan_answer`.
- Applying a patch is not an MCP tool yet; it works when the agent runs `dalan apply` in Zed's terminal tool, or in your own terminal. Publishing is `dalan_publish`, and saved host tools are listed through `dalan_more` (`dalan_tools`) and attached by name in `dalan_submit`'s `tools`.

Full tool reference: [local MCP tools](../local-agent-mcp.md). Requester walkthroughs: [send jobs from a local coding agent](../local-agent-requester.md).