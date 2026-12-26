# Claude Code: Dalan

```sh
claude plugin install dalan --marketplace tnunamak/dalan
```

It needs the `dalan` command and a running Dalan. Then ask Claude Code for something normal: it hands whole tasks to the `dalan:dalan` subagent by itself, in each repository that a worker may use (`dalan worker allow NAME OWNER/REPO`). To take it out: `claude plugin uninstall dalan`.

At the start of a session, the plugin tells Claude Code that remote subagents may work on this repository, and names them. It names only workers that are there: one that `dalan worker run` keeps running, one with a live connection, or one that called Dalan within the last hour. It says nothing when there is none, when Dalan does not answer, or inside a job.

## For operators

Install a copy of your own only in the operator-authorized Claude environment where the intended Dalan executable and private bridge already exist. For a one-session inspection, launch the existing authorized Claude client with `--plugin-dir` pointing to this directory. Confirm `dalan:dalan` and the Dalan tools in that client's native picker. No credential or URL is embedded; the plugin-scoped MCP server uses the installed `dalan mcp`.

Use native Agent with type `dalan:dalan`, then SendMessage to the original native handle with the Dalan handle and predecessor. Normal background completion delivers the result; do not infer a remote cancellation on a host wait limit. A timeout is pending, not fallback authorization. The generated per-call wait is 120 seconds unless regenerated with `node integrations/harnesses/generate-claude.mjs OUTPUT_DIRECTORY SECONDS`. Keep an appropriate host-level deadline in the parent. The shared skill specifies exact selected context, recoverable identity and terminal report text.

At session start, the plugin's `SessionStart` hook runs `dalan inbox --notice` through `session-start-inbox.mjs`. If finished jobs for this session are unread, it shows one line naming them to you and to Claude. Each job is named once.

Host support: [plugin reference](https://code.claude.com/docs/en/plugins-reference), [native agents](https://code.claude.com/docs/en/sub-agents), [plugin MCP tool names](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/plugin-dev/skills/mcp-integration/references/tool-usage.md). Local package shape does not verify live tool discovery, completion bytes or the host wait budget.
