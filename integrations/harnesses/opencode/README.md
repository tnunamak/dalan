# Dalan for OpenCode

Use the [native agent](https://opencode.ai/docs/agents/) and
[local MCP](https://opencode.ai/docs/mcp-servers/) configuration. Review
`mcp.example.json` and merge only its `mcp.servers.dalan` object into the owner-controlled
OpenCode config; don't overwrite existing definitions. The example uses the
OpenCode v2.5 shape, `mcp.servers.<name>`, which `opencode mcp add --global`
also writes. OpenCode v2.5.0 ignores the older `mcp.<name>` shape (qualified
on v2.5.0, 2026-12-14); on an older OpenCode that still reads `mcp.<name>`,
move the `dalan` object up to `mcp.dalan`. Use a trusted absolute
binary path if needed. The installed CLI must already use the intended bridge.

Copy `dalan.md` to `~/.config/opencode/agents/dalan.md`, and copy the canonical
`../shared/SKILL.md` unchanged to `~/.config/opencode/skills/dalan/SKILL.md`.
Keep `DALAN_TOOLS` at `full` in the `environment` of the `dalan` entry, because this
agent calls tools that the short list hides.
Use `opencode mcp list` and inspect the Dalan entry; use `@dalan` to select this
child. Mutations still require OpenCode policy approval. Continue in the same
child if the host can reopen it; otherwise recover using the saved Dalan
handles before issuing an explicitly requested new follow-up on that handle.
No automatic delivery, exact assistant-text rendering, or new wake after
process exit is qualified. Preserve the tool result and receipt; if the
assistant rendering changes it, use the saved handles to recover from Dalan.
