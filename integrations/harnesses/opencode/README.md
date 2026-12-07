# Dalan for OpenCode

Use the [native agent](https://opencode.ai/docs/agents/) and
[local MCP](https://opencode.ai/docs/mcp-servers/) configuration. Review
`mcp.example.json` and merge only its `mcp.dalan` object into the owner-controlled
OpenCode config; don't overwrite existing definitions. Use a trusted absolute
binary path if needed. The installed CLI must already use the intended bridge.

Copy `dalan.md` to `~/.config/opencode/agents/dalan.md`, and copy the canonical
`../shared/SKILL.md` unchanged to `~/.config/opencode/skills/dalan/SKILL.md`.
Use `opencode mcp list` and inspect the Dalan entry; use `@dalan` to select this
child. Mutations still require OpenCode policy approval. Continue in the same
child if the host can reopen it; otherwise recover using the saved Dalan
handles before issuing an explicitly requested new follow-up on that handle.
No automatic delivery, exact assistant-text rendering, or new wake after
process exit is qualified. Preserve the tool result and receipt; if the
assistant rendering changes it, use the saved handles to recover from Dalan.
