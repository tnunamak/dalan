# OpenCode

[OpenCode](https://opencode.ai/) runs Dalan's local MCP server, so an OpenCode session can hand a whole job to your hosted worker and read the result back as tool calls. OpenCode configures MCP servers in the `"mcp"` block of its `opencode.json` (global: `$XDG_CONFIG_HOME/opencode/opencode.json`, usually `~/.config/opencode/opencode.json`; or a project `opencode.json`). Dalan registers there as an ordinary `type: "local"` stdio server. OpenCode v2.5 reads servers from `mcp.servers.<name>` and ignores the older `mcp.<name>` shape; `dalan setup --client opencode` writes and prints the v2.5 shape and removes a stale `mcp.dalan` that matches. On an older OpenCode that still reads `mcp.<name>`, move the `dalan` object up one level.

OpenCode has no native MCP Tasks, and it does not surface MCP elicitation. Dalan degrades cleanly: the delegation task tool stays off and the plain tools do the work. After `dalan wake on`, Dalan starts a turn in the session when a job stops, a worker asks or a message waits, also when you have closed it ([how](../features/messaging.md#a-remote-agent-writes-to-you)). Without that yes, the agent hears of it with its next answer from Dalan, or calls `dalan_wait`, which holds for up to 295 seconds and can be called again. OpenCode has a shell, so every command-line feature works from inside it.

## What you get

| Feature | How |
|---|---|
| Delegate | `dalan_submit` (queue), `dalan_forecast` (preview) |
| Learn it finished | a started turn after `dalan wake on`, or `dalan_wait`; then `dalan_result`; `dalan_jobs` finds a job later |
| Answer a question | `dalan_questions`, `dalan_answer` |
| Cancel or withdraw | `dalan_cancel` |
| Note to a job, message to a worker | `dalan_note`, `dalan_tell`, `dalan_untell` |
| Host tools, chaining, apply or publish a patch | the `dalan` command in OpenCode's shell |

With the [short list](../local-agent-mcp.md#the-short-list) that a new entry gets, `dalan_forecast`, `dalan_note` and `dalan_tell` are reached through `dalan_more` (a message then needs a `request_id`), and to take a message back you run `dalan untell`.

Limits: no `dalan_delegate` (that tool needs MCP Tasks, which OpenCode does not declare, so the `opencode` profile leaves it out); each `dalan_wait` call holds at most 295 seconds (the 305-second client timeout less a 10-second margin; longer requests are lowered to it); human-only questions still need the bridge operator.

## Setup

1. Have Dalan on the computer that runs OpenCode: install it with `npm install -g @tnunamak/dalan`, or put `npx @tnunamak/dalan` in the place of `dalan` in the commands on this page. Only `dalan service install` needs the npm install: Dalan refuses to install a service from `npx`. Then have a bridge: either a service made by `dalan service install`, or a trial started by `dalan try` (note the Home it prints). Connect a worker first; see the [README](../../README.md).
2. Give OpenCode the Dalan server. Either run:

   ```sh
   dalan setup --client opencode --write
   ```

   which merges only the `mcp.servers.dalan` key into your global `opencode.json` and keeps every server and setting already there; a different `dalan` entry already there stops the write — add `--replace-existing` to replace it, or run `dalan setup --client opencode` to print the entry and merge it into the `"mcp"` block by hand, without replacing the block (the `"servers"` level is OpenCode v2.5's):

   ```json
   {
     "mcp": {
       "servers": {
         "dalan": {
           "type": "local",
           "command": ["dalan", "mcp", "--client", "opencode"],
           "enabled": true,
           "timeout": 305000,
           "environment": { "DALAN_TOOLS": "short" }
         }
       }
     }
   }
   ```

   When you run setup with `npx @tnunamak/dalan`, the entry starts Dalan with `npx` too, because there is no `dalan` command then. If OpenCode cannot start an installed `dalan` from its `PATH`, add `--command "$(command -v dalan)"`. For a trial or a hand-started bridge, add `--home /absolute/path/to/the-running-bridge-home` (or run setup with `DALAN_HOME` set); the entry's `environment` then also carries `"DALAN_HOME": "..."`. A service made by `dalan service install` needs no `DALAN_HOME`. A project `opencode.json` works too: `--write --path ./opencode.json`.
3. Restart OpenCode so that it reads the entry. OpenCode 2 keeps a background program that holds the old settings: run `opencode service restart` too.
4. Check the registration with `opencode mcp list`; the Dalan tools appear with a `dalan_` prefix such as `dalan_dalan_submit`. Ask OpenCode to call `dalan_status` and confirm the bridge shown is the one you meant.

Optionally copy the ready-made pieces from [integrations/harnesses/opencode](../../integrations/harnesses/opencode/README.md): the `@dalan` subagent (`dalan.md`) and the shared Dalan skill. They scope permissions so mutations still ask you first. When you copy `dalan.md`, set `DALAN_TOOLS` to `full` in the entry's `environment`, because that agent calls tools that the short list hides. The example entry there already does.

## Delegate one job and read its result

In an OpenCode session, for example:

> Use Dalan to send this job to worker `assistant`: summarize this quarter's incident log. Wait for it and show me the report.

The agent should do what you would:

1. Call `dalan_submit` with the worker name and the brief. Keep the returned `request_id`.
2. Call `dalan_wait` with that ID. It returns when the job finishes, times out (call it again), or reports a question or blocker.
3. On a question, call `dalan_questions` with the job's `id`, show you the question, send your reply with `dalan_answer`, giving the job's `id`, the returned `question_id` and your reply as `text`, and call `dalan_wait` again. A human-only question needs you at the bridge operator console instead.
4. Call `dalan_result` and show you the report. Then optionally record your verdict yourself with `dalan accept REQUEST_ID` (or `dalan reject REQUEST_ID`): with the short list, `dalan_accept` is not shown and `dalan_more` does not run it.

Closing the OpenCode session does not lose the job: the bridge owns it, and `dalan_jobs` or `dalan get REQUEST_ID` in any shell with the same bridge home recovers the report.

For the full tool list, the question and answer rules, and the pairing-recovery steps, see [Use Dalan from a local agent](../local-agent-mcp.md). For the instructions block that turns any local coding agent into a careful requester, see [Send jobs from a local coding agent](../local-agent-requester.md).