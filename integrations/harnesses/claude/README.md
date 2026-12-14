# Claude Code: Dalan

Install this local plugin only in the operator-authorized Claude environment where the intended Dalan executable and private bridge already exist. For a one-session inspection, launch the existing authorized Claude client with `--plugin-dir` pointing to this directory. Confirm `dalan:dalan` and the Dalan tools in that client's native picker. No credential or URL is embedded; the plugin-scoped MCP server uses the installed `dalan mcp`.

Use native Agent with type `dalan:dalan`, then SendMessage to the original native handle with the Dalan handle and predecessor. Normal background completion delivers the result; do not infer a remote cancellation on a host wait limit. A timeout is pending, not fallback authorization. The generated per-call wait is 120 seconds unless regenerated with `node integrations/harnesses/generate-claude.mjs OUTPUT_DIRECTORY SECONDS`. Keep an appropriate host-level deadline in the parent. The shared skill specifies exact selected context, recoverable identity and terminal report text.

At session start, the plugin's `SessionStart` hook runs `dalan inbox --notice` through `session-start-inbox.mjs`. If finished jobs from an earlier session are unread, it shows one line naming them to you and to Claude. Each job is named once. With no bridge or nothing new, it prints nothing.

Host support: [plugin reference](https://code.claude.com/docs/en/plugins-reference), [native agents](https://code.claude.com/docs/en/sub-agents), [plugin MCP tool names](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/plugin-dev/skills/mcp-integration/references/tool-usage.md). Local package shape does not verify live tool discovery, completion bytes or the host wait budget.
